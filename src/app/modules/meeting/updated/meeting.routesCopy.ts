import { Router } from "express";
import { DataPacket_Kind, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { conversationRoutesCopy } from "./conversation.routesCopy.js";
import { ConversationEventCopy } from "./conversation.modelCopy.js";
import type { RecordingServiceCopy } from "./recording-serviceCopy.js";
import { meetingRecordingRoutesCopy } from "./recording.routesCopy.js";
import { rateLimit } from "express-rate-limit";
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../../../config/env.js";
import { HttpError } from "../../../shared/errors.js";
import { requireAuth, saveSession } from "../../auth/session.js";
import { User, publicUser } from "../../user/user.model.js";
import {
  liveKitService,
  type RoomProvisioner,
} from "../../livekit/livekit.service.js";
import {
  roomTermination,
  type RoomTerminator,
} from "../../livekit/room-termination.js";
import { endMeetingService } from "../end-meeting.js";
import {
  acquireOperation,
  assertTokenAllowed,
  createMeetingRecord,
  releaseOperation,
  requireActive,
  validateRoomId,
} from "../meeting.lifecycle.js";
import { Meeting, publicMeeting } from "../meeting.model.js";
import { JoinRequestCopy } from "./join-request.modelCopy.js";
import {
  publishJoinRequestCopy,
  joinRequestEventsCopy,
} from "./join-request-eventsCopy.js";

const guestInput = z
  .object({
    displayName: z.string().trim().min(1).max(50),
    requestKey: z.string().regex(/^[a-f0-9]{64}$/),
    recordingNoticeAcknowledged: z.literal(true).optional(),
  })
  .strict();
// Ignore legacy client fields (such as spoofable identity/isHost flags); only
// the explicit notice bit is ever used by the server.
const noticeInput = z.object({ recordingNoticeAcknowledged: z.literal(true).optional() });
const credentialsUser = (id: string, displayName: string) => ({
  id,
  displayName,
  email: "",
  hasLocalPassword: false,
});
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const matchesSecret = (stored: string, provided: string) => {
  const a = Buffer.from(stored),
    b = Buffer.from(hash(provided));
  return a.length === b.length && timingSafeEqual(a, b);
};
async function rememberGuestAdmission(req: import("express").Request, roomId: string, requestId: string) {
  const admissions = { ...req.session.guestMeetingAdmissions, [roomId]: requestId };
  // Bounded session metadata; no model, camera data or raw guest proof is stored.
  const keys = Object.keys(admissions);
  for (const key of keys.slice(0, Math.max(0, keys.length - 64))) delete admissions[key];
  req.session.guestMeetingAdmissions = admissions;
  await saveSession(req);
}
function isGuestSessionOwner(req: import("express").Request, record: { _id: unknown; userId?: string | null }, roomId: string) {
  return !record.userId && req.session.guestMeetingAdmissions?.[roomId] === String(record._id);
}
const safeRequest = (request: {
  _id: unknown;
  displayName: string;
  participantType: string;
  status: string;
  createdAt: Date;
}) => ({
  id: String(request._id),
  displayName: request.displayName,
  participantType: request.participantType,
  status: request.status,
  createdAt: request.createdAt,
});

function logModerationFailure(fields: {
  operation: string;
  action: string;
  roomId: string;
  identity: string;
  trackSid?: string;
  source?: string;
  error: unknown;
}) {
  const error = fields.error as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    status?: unknown;
    cause?: unknown;
    stack?: unknown;
  };
  console.error("[meeting moderation] provider operation failed", {
    operation: fields.operation,
    action: fields.action,
    roomId: fields.roomId,
    identity: fields.identity,
    ...(fields.trackSid ? { trackSid: fields.trackSid } : {}),
    ...(fields.source ? { source: fields.source } : {}),
    errorName: typeof error?.name === "string" ? error.name : undefined,
    errorMessage: typeof error?.message === "string" ? error.message : String(fields.error),
    errorCode: error?.code,
    errorStatus: error?.status,
    errorCause: error?.cause instanceof Error ? error.cause.message : error?.cause,
    stack: typeof error?.stack === "string" ? error.stack : undefined,
  });
}

export function meetingRoutesCopy(
  config: AppConfig,
  provisioner?: RoomProvisioner,
  terminator?: RoomTerminator,
  recordings?: RecordingServiceCopy,
) {
  const router = Router();
  const join = liveKitService(config, provisioner);
  const terminate = roomTermination(config, terminator);
  const end = endMeetingService(async roomId => {
    // EndMeeting owns the lifecycle lease here. A provider failure must not trap
    // everyone in a room; DeleteRoom still stops room composite Egress.
    try { await recordings?.stopRoom(roomId, "meeting-ended"); }
    catch { console.error("Recording stop awaiting provider reconciliation."); }
    await terminate(roomId);
  });
  const requestLimit = rateLimit({
    windowMs: 60_000,
    limit: 12,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many join requests. Please wait." },
  });
  const optionalAuth = async (
    req: import("express").Request,
    res: import("express").Response,
    next: import("express").NextFunction,
  ) => {
    if (!req.session.userId) {
      next();
      return;
    }
    const user = await User.findById(req.session.userId);
    if (!user)
      throw new HttpError(
        401,
        "Your session is no longer valid. Please sign in.",
      );
    req.authUser = publicUser(user);
    next();
  };

  router.post(
    "/",
    requireAuth,
    rateLimit({
      windowMs: 60_000,
      limit: 10,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    async (req, res) => {
      const input = z
        .object({ title: z.string().trim().max(120).optional() })
        .strict()
        .parse(req.body);
      const meeting = await createMeetingRecord(
        req.authUser!.id,
        input.title || "Bangla accessible meeting",
      );
      res
        .status(201)
        .json({
          meeting: publicMeeting(meeting),
          inviteUrl: `${config.frontendOrigin}/meeting/${meeting.roomId}`,
        });
    },
  );
  router.get("/", requireAuth, async (req, res) => {
    const page = z.coerce
      .number()
      .int()
      .min(1)
      .max(10000)
      .default(1)
      .parse(req.query.page);
    const rows = await Meeting.find({ hostUserId: req.authUser!.id })
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * 20)
      .limit(21)
      .lean();
    res.json({
      meetings: rows.slice(0, 20).map(publicMeeting),
      page,
      hasMore: rows.length > 20,
    });
  });
  router.use("/:roomId/conversation", conversationRoutesCopy());
  if (recordings) router.use("/:roomId/recordings", meetingRecordingRoutesCopy(recordings));
  // Public metadata contains no participant or private user data.
  router.get("/:roomId", async (req, res) => {
    validateRoomId(req.params.roomId);
    const meeting = await requireActive(req.params.roomId);
    res.json({ meeting: publicMeeting(meeting) });
  });
  router.post(
    "/:roomId/end",
    requireAuth,
    rateLimit({
      windowMs: 60_000,
      limit: 20,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    async (req, res) => {
      validateRoomId(req.params.roomId);
      z.object({})
        .strict()
        .parse(req.body ?? {});
      const result = await end(req.params.roomId, req.authUser!.id);
      await JoinRequestCopy.updateMany(
        { meetingId: req.params.roomId, status: "pending" },
        { $set: { status: "expired", respondedAt: new Date() } },
      );
      await JoinRequestCopy.updateMany({ meetingId: req.params.roomId, status: "accepted" }, { $set: { status: "revoked", respondedAt: new Date() } });
      await ConversationEventCopy.updateMany({ meetingId: req.params.roomId }, { $set: { expiresAt: new Date() } });
      publishJoinRequestCopy(req.params.roomId, { type: "meeting-ended" });
      res.json(result);
    },
  );

  router.post(
    "/:roomId/join-requests",
    optionalAuth,
    requestLimit,
    async (req, res) => {
      validateRoomId(req.params.roomId);
      const meeting = await requireActive(req.params.roomId);
      const authenticated = req.authUser;
      const recordingNoticeAcknowledged = authenticated
        ? noticeInput.parse(req.body).recordingNoticeAcknowledged === true
        : guestInput.parse(req.body).recordingNoticeAcknowledged === true;
      // Host may immediately request a normal LiveKit credential for their own meeting.
      if (authenticated?.id === meeting.hostUserId.toString()) {
        if (recordingNoticeAcknowledged) await Meeting.updateOne({ roomId: req.params.roomId, hostUserId: authenticated.id }, { $set: { recordingNoticeAcknowledgedAt: new Date() } });
        return res.json({ host: true });
      }
      if (req.session.guestMeetingAdmissions?.[req.params.roomId]) {
        const previous = await JoinRequestCopy.findOne({ _id: req.session.guestMeetingAdmissions[req.params.roomId], meetingId: req.params.roomId, userId: null, participantType: "guest", $or: [{ status: "accepted" }, { status: "pending", expiresAt: { $gt: new Date() } }] });
        if (previous) {
          if (recordingNoticeAcknowledged && !previous.recordingNoticeAcknowledgedAt) {
            previous.recordingNoticeAcknowledgedAt = new Date(); await previous.save();
          }
          return res.json({ request: safeRequest(previous), secret: null, reused: true });
        }
      }
      const guest = authenticated ? undefined : guestInput.parse(req.body);
      const displayName = authenticated?.displayName ?? guest!.displayName;
      await JoinRequestCopy.updateMany(
        {
          meetingId: req.params.roomId,
          status: "pending",
          expiresAt: { $lte: new Date() },
        },
        { $set: { status: "expired", respondedAt: new Date() } },
      );
      if (authenticated) {
        const prior = await JoinRequestCopy.findOne({
          meetingId: req.params.roomId,
          userId: authenticated.id,
           $or: [{ status: "accepted" }, { status: "pending", expiresAt: { $gt: new Date() } }],
        }).select("+secretHash");
        if (prior) {
          if (recordingNoticeAcknowledged && !prior.recordingNoticeAcknowledgedAt) {
            prior.recordingNoticeAcknowledgedAt = new Date(); await prior.save();
          }
          return res
            .status(200)
            .json({ request: safeRequest(prior), secret: null, reused: true });
        }
      }
      const secret = guest?.requestKey ?? randomBytes(32).toString("hex");
      if (!authenticated) {
        const duplicate = await JoinRequestCopy.findOne({
          meetingId: req.params.roomId,
          userId: null,
          secretHash: hash(secret),
           $or: [{ status: "accepted" }, { status: "pending", expiresAt: { $gt: new Date() } }],
        }).select("+secretHash");
        if (duplicate) {
          if (recordingNoticeAcknowledged && !duplicate.recordingNoticeAcknowledgedAt) {
            duplicate.recordingNoticeAcknowledgedAt = new Date(); await duplicate.save();
          }
          await rememberGuestAdmission(req, req.params.roomId, String(duplicate._id));
          return res.status(200).json({ request: safeRequest(duplicate), secret, reused: true });
        }
      }
      const participantIdentity = authenticated?.id ?? `guest_${randomUUID()}`;
      let record;
      try {
        record = await JoinRequestCopy.create({
          meetingId: req.params.roomId,
          participantIdentity,
          displayName,
          userId: authenticated?.id ?? null,
          participantType: authenticated ? "authenticated" : "guest",
          recordingNoticeAcknowledgedAt: recordingNoticeAcknowledged ? new Date() : null,
          secretHash: hash(secret),
          status: "pending",
          expiresAt: new Date(Date.now() + 30 * 60_000),
        });
      } catch (failure) {
        if (
          !failure ||
          typeof failure !== "object" ||
          !("code" in failure) ||
          failure.code !== 11000
        )
          throw failure;
        const duplicate = authenticated
          ? await JoinRequestCopy.findOne({
              meetingId: req.params.roomId,
              userId: authenticated.id,
              participantType: "authenticated",
              status: "pending",
              expiresAt: { $gt: new Date() },
            })
          : await JoinRequestCopy.findOne({
              meetingId: req.params.roomId,
              userId: null,
              secretHash: hash(secret),
              participantType: "guest",
              status: "pending",
              expiresAt: { $gt: new Date() },
            });
        if (!duplicate) throw failure;
        return res
          .status(200)
          .json({
            request: safeRequest(duplicate),
            secret: authenticated ? null : secret,
            reused: true,
          });
      }
      if (!authenticated) await rememberGuestAdmission(req, req.params.roomId, String(record._id));
      const result = {
        request: safeRequest(record),
        secret: authenticated ? null : secret,
      };
      publishJoinRequestCopy(req.params.roomId, {
        type: "new",
        request: result.request,
      });
      res.status(201).json(result);
    },
  );

  router.get(
    "/:roomId/join-requests/pending",
    requireAuth,
    async (req, res) => {
      validateRoomId(req.params.roomId);
      const meeting = await requireActive(req.params.roomId);
      if (meeting.hostUserId.toString() !== req.authUser!.id)
        throw new HttpError(
          403,
          "Only the meeting host can manage the waiting room.",
          "HOST_REQUIRED",
        );
      await JoinRequestCopy.updateMany(
        {
          meetingId: req.params.roomId,
          status: "pending",
          expiresAt: { $lte: new Date() },
        },
        { $set: { status: "expired", respondedAt: new Date() } },
      );
      const requests = await JoinRequestCopy.find({
        meetingId: req.params.roomId,
        status: "pending",
        expiresAt: { $gt: new Date() },
      })
        .sort({ createdAt: 1 })
        .lean();
      res.json({ requests: requests.map(safeRequest) });
    },
  );
  router.get("/:roomId/join-requests/events", requireAuth, async (req, res) => {
    validateRoomId(req.params.roomId);
    const meeting = await requireActive(req.params.roomId);
    if (meeting.hostUserId.toString() !== req.authUser!.id)
      throw new HttpError(
        403,
        "Only the meeting host can manage the waiting room.",
        "HOST_REQUIRED",
      );
    res
      .status(200)
      .set({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    res.flushHeaders();
    res.write(`event: ready\ndata: {}\n\n`);
    const topic = `meeting:${req.params.roomId}`;
    const send = (payload: unknown) =>
      res.write(`event: update\ndata: ${JSON.stringify(payload)}\n\n`);
    joinRequestEventsCopy.on(topic, send);
    // Local events make actions immediate; this small server-side reconciliation also
    // covers reconnects and deployments with more than one API process.
    let lastSnapshot = "";
    const sync = async () => {
      await JoinRequestCopy.updateMany(
        {
          meetingId: req.params.roomId,
          status: "pending",
          expiresAt: { $lte: new Date() },
        },
        { $set: { status: "expired", respondedAt: new Date() } },
      );
      const pending = await JoinRequestCopy.find({
        meetingId: req.params.roomId,
        status: "pending",
        expiresAt: { $gt: new Date() },
      })
        .sort({ createdAt: 1 })
        .select("_id updatedAt")
        .lean();
      const snapshot = JSON.stringify(
        pending.map((item) => [String(item._id), item.updatedAt?.getTime()]),
      );
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        send({ type: "refresh" });
      }
    };
    void sync().catch(() => {});
    const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 20_000);
    const reconciliation = setInterval(() => {
      void sync().catch(() => {});
    }, 3_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      clearInterval(reconciliation);
      joinRequestEventsCopy.off(topic, send);
    });
  });
  // Keep the notice endpoint ahead of the parameterized host decision route.
  // Express matches routes in registration order; otherwise `/notice` is
  // consumed as `:decision` and the decision handler returns a misleading 404.
  router.post("/:roomId/join-requests/:requestId/notice", async (req, res) => {
    validateRoomId(req.params.roomId);
    noticeInput.parse(req.body ?? {});
    const record = await JoinRequestCopy.findOne({ _id: req.params.requestId, meetingId: req.params.roomId }).select("+secretHash");
    if (!record) throw new HttpError(404, "Join request not found.");
    const authenticatedOwner = record.userId && req.session.userId === record.userId && !!(await User.exists({ _id: req.session.userId }));
    const rawSecret = req.get("x-join-secret");
    const guestSecret = !record.userId && rawSecret && record.secretHash && matchesSecret(record.secretHash, rawSecret);
    const guestSessionOwner = isGuestSessionOwner(req, record, req.params.roomId);
    if (!authenticatedOwner && !guestSecret && !guestSessionOwner) throw new HttpError(403, "This join request does not belong to you.");
    if (record.status !== "accepted" && record.status !== "pending") throw new HttpError(409, "This join request is no longer active.");
    record.recordingNoticeAcknowledgedAt ??= new Date();
    await record.save();
    res.json({ ok: true });
  });
  router.post(
    "/:roomId/join-requests/:requestId/:decision",
    requireAuth,
    async (req, res) => {
      validateRoomId(req.params.roomId);
      const decision = Array.isArray(req.params.decision)
        ? req.params.decision[0]
        : req.params.decision;
      if (!["accept", "reject"].includes(decision)) {
        throw new HttpError(404, "Endpoint not found.");
      }
      const meeting = await requireActive(req.params.roomId);
      if (meeting.hostUserId.toString() !== req.authUser!.id)
        throw new HttpError(
          403,
          "Only the meeting host can manage the waiting room.",
          "HOST_REQUIRED",
        );
      const status = decision === "accept" ? "accepted" : "rejected";
      const decide = async () => {
        await requireActive(String(req.params.roomId));
        return JoinRequestCopy.findOneAndUpdate(
          {
            _id: req.params.requestId,
            meetingId: req.params.roomId,
            status: "pending",
            expiresAt: { $gt: new Date() },
          },
          { $set: { status, respondedAt: new Date() } },
          { new: true },
        );
      };
      const record = recordings?.enabled ? await recordings.locked(req.params.roomId, decide) : await decide();
      if (!record)
        throw new HttpError(
          409,
          "This join request is no longer pending.",
          "REQUEST_NOT_PENDING",
        );
      const result = safeRequest(record);
      publishJoinRequestCopy(req.params.roomId, {
        type: "updated",
        request: result,
      });
      res.json({ request: result });
    },
  );
  router.get("/:roomId/join-requests/current", optionalAuth, async (req, res) => {
    validateRoomId(req.params.roomId); await requireActive(req.params.roomId);
    const guestRequestId = req.session.guestMeetingAdmissions?.[req.params.roomId];
    const guestRecord = guestRequestId
      ? await JoinRequestCopy.findOne({
          _id: guestRequestId,
          meetingId: req.params.roomId,
          userId: null,
          participantType: "guest",
          $or: [
            { status: "accepted" },
            { status: "pending", expiresAt: { $gt: new Date() } },
          ],
        })
      : null;
    const record = guestRecord ?? (req.authUser
      ? await JoinRequestCopy.findOne({ meetingId: req.params.roomId, userId: req.authUser.id, status: { $in: ["accepted", "pending"] }, $or: [{ status: "accepted" }, { expiresAt: { $gt: new Date() } }] })
      : null);
    res.json({ request: record ? safeRequest(record) : null });
  });
  router.get("/:roomId/join-requests/:requestId", async (req, res) => {
    validateRoomId(req.params.roomId);
    const meeting = await requireActive(req.params.roomId);
    const record = await JoinRequestCopy.findOne({
      _id: req.params.requestId,
      meetingId: req.params.roomId,
    }).select("+secretHash");
    if (!record) throw new HttpError(404, "Join request not found.");
    const authenticatedOwner =
      record.userId && req.session.userId === record.userId && !!(await User.exists({ _id: req.session.userId }));
    const guestSecret =
      !record.userId && typeof req.get("x-join-secret") === "string" &&
      record.secretHash &&
      matchesSecret(record.secretHash, req.get("x-join-secret")!);
    const guestSessionOwner = isGuestSessionOwner(req, record, req.params.roomId);
    if (!authenticatedOwner && !guestSecret && !guestSessionOwner)
      throw new HttpError(403, "This join request does not belong to you.");
    if (record.expiresAt <= new Date() && record.status === "pending") {
      record.status = "expired";
      record.respondedAt = new Date();
      await record.save();
    }
    if (!["accepted"].includes(record.status))
      return res.json({ request: safeRequest(record) });
    const owner = await acquireOperation(req.params.roomId, "active");
    if (!owner)
      throw new HttpError(410, "This meeting has ended.", "MEETING_ENDED");
    let credentials;
    try {
      const currentMeeting = await assertTokenAllowed(
        req.params.roomId,
        owner,
        meeting.hostUserId.toString(),
      );
      await recordings?.beforeJoin(req.params.roomId, record.participantIdentity);
      credentials = await join(
        currentMeeting,
        credentialsUser(record.participantIdentity, record.displayName),
      );
      const stillAccepted = await JoinRequestCopy.exists({
        _id: record._id,
        meetingId: req.params.roomId,
        status: "accepted",
      });
      await assertTokenAllowed(
        req.params.roomId,
        owner,
        meeting.hostUserId.toString(),
      );
      if (!stillAccepted)
        throw new HttpError(409, "The join request is no longer accepted.");
    } finally {
      await releaseOperation(req.params.roomId, owner);
    }
    res.json({ request: safeRequest(record), credentials });
  });
  router.post("/:roomId/join-requests/:requestId/cancel", async (req, res) => {
    validateRoomId(req.params.roomId);
    await requireActive(req.params.roomId);
    const record = await JoinRequestCopy.findOne({
      _id: req.params.requestId,
      meetingId: req.params.roomId,
      status: "pending",
    }).select("+secretHash");
    if (!record)
      throw new HttpError(409, "This join request is no longer pending.");
    const authOwner = record.userId && req.session.userId === record.userId;
    const raw = req.get("x-join-secret");
    const guestOwner =
      !record.userId &&
      raw &&
      record.secretHash &&
      matchesSecret(record.secretHash, raw);
    const guestSessionOwner = isGuestSessionOwner(req, record, req.params.roomId);
    if (!authOwner && !guestOwner && !guestSessionOwner)
      throw new HttpError(403, "This join request does not belong to you.");
    const changed = await JoinRequestCopy.findOneAndUpdate(
      { _id: record._id, status: "pending" },
      { $set: { status: "cancelled", respondedAt: new Date() } },
      { new: true },
    );
    if (!changed)
      throw new HttpError(409, "This join request is no longer pending.");
    publishJoinRequestCopy(req.params.roomId, {
      type: "updated",
      request: safeRequest(changed),
    });
    res.json({ request: safeRequest(changed) });
  });

  router.post("/:roomId/admissions/:requestId/revoke", requireAuth, async (req, res) => {
    validateRoomId(req.params.roomId);
    if (!/^[a-f0-9]{24}$/i.test(String(req.params.requestId))) throw new HttpError(400, "Invalid admission ID.");
    const meeting = await requireActive(req.params.roomId);
    if (meeting.hostUserId.toString() !== req.authUser!.id) throw new HttpError(403, "Only the host can revoke admission.");
    const owner = await acquireOperation(req.params.roomId, "active");
    if (!owner) throw new HttpError(410, "This meeting has ended.");
    let revoked;
    try {
      await requireActive(req.params.roomId);
      const record = await JoinRequestCopy.findOneAndUpdate({ _id: req.params.requestId, meetingId: req.params.roomId, status: { $in: ["accepted", "revoked"] } }, { $set: { status: "revoked", respondedAt: new Date() } }, { returnDocument: "after" });
      if (!record) throw new HttpError(404, "Admission not found.");
      // Earlier rejoin behavior could create multiple accepted requests for one
      // authenticated identity. Revocation must invalidate every such grant.
      await JoinRequestCopy.updateMany({ meetingId: req.params.roomId, participantIdentity: record.participantIdentity, status: { $in: ["accepted", "pending"] } }, { $set: { status: "revoked", respondedAt: new Date() } });
      const rooms = provisioner ?? (config.livekit ? new RoomServiceClient(config.livekit.url.replace(/^ws/, "http"), config.livekit.apiKey, config.livekit.apiSecret, { requestTimeout: 8, failover: false }) : undefined);
      if (rooms?.removeParticipant) {
        const present = await rooms.listParticipants(req.params.roomId);
        if (present.some(p => p.identity === record.participantIdentity)) await rooms.removeParticipant(req.params.roomId, record.participantIdentity, { revokeTokenTs: BigInt(Math.floor(Date.now() / 1000)) });
      }
      publishJoinRequestCopy(req.params.roomId, { type: "updated", request: safeRequest(record) });
      revoked = safeRequest(record);
    } finally { await releaseOperation(req.params.roomId, owner); }
    res.json({ request: revoked });
  });

  // Existing direct token API is retained for hosts only. Participants require an accepted request.
  router.post(
    "/:roomId/token",
    requireAuth,
    rateLimit({
      windowMs: 60_000,
      limit: 30,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    async (req, res) => {
      validateRoomId(req.params.roomId);
      const noticeAcknowledged = noticeInput.parse(req.body ?? {}).recordingNoticeAcknowledged === true;
      const meeting = await requireActive(req.params.roomId, req.authUser!.id);
      if (
        meeting.hostUserId.toString() !== req.authUser!.id &&
        !(await JoinRequestCopy.exists({
          meetingId: req.params.roomId,
          userId: req.authUser!.id,
          status: "accepted",
        }))
      )
        throw new HttpError(
          403,
          "Host approval is required before joining.",
          "APPROVAL_REQUIRED",
        );
      const owner = await acquireOperation(req.params.roomId, "active");
      if (!owner)
        throw new HttpError(410, "This meeting has ended.", "MEETING_ENDED");
      let credentials;
      try {
        if (meeting.hostUserId.toString() === req.authUser!.id && noticeAcknowledged) {
          await Meeting.updateOne({ roomId: req.params.roomId, hostUserId: req.authUser!.id }, { $set: { recordingNoticeAcknowledgedAt: new Date() } });
        } else if (noticeAcknowledged) {
          await JoinRequestCopy.updateMany({ meetingId: req.params.roomId, userId: req.authUser!.id, status: "accepted", recordingNoticeAcknowledgedAt: null }, { $set: { recordingNoticeAcknowledgedAt: new Date() } });
        }
        await assertTokenAllowed(req.params.roomId, owner, req.authUser!.id);
        await recordings?.beforeJoin(req.params.roomId, req.authUser!.id);
        credentials = await join(meeting, req.authUser!);
        await assertTokenAllowed(req.params.roomId, owner, req.authUser!.id);
        if (meeting.hostUserId.toString() !== req.authUser!.id && !(await JoinRequestCopy.exists({ meetingId: req.params.roomId, userId: req.authUser!.id, status: "accepted" }))) throw new HttpError(403, "Admission was revoked.");
      } finally {
        await releaseOperation(req.params.roomId, owner);
      }
      res.json(credentials);
    },
  );
  router.post("/:roomId/moderation", requireAuth, rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    const { identity, action } = z.object({ identity: z.string().min(1).max(128), action: z.enum(["mute-microphone", "turn-off-camera", "unmute-microphone", "turn-on-camera", "allow-camera", "remove"]) }).strict().parse(req.body);
    const roomId = req.params.roomId;
    validateRoomId(roomId);
    const meeting = await requireActive(roomId, req.authUser!.id);
    if (String(meeting.hostUserId) !== req.authUser!.id) throw new HttpError(403, "Only the meeting host can moderate participants.", "HOST_REQUIRED");
    if (identity === req.authUser!.id || identity === String(meeting.hostUserId)) throw new HttpError(400, "The host cannot moderate their own participant.");
    const admission = await JoinRequestCopy.findOne({ meetingId: roomId, participantIdentity: identity, status: "accepted" });
    if (!admission) throw new HttpError(404, "Participant admission was not found.");
    if (!config.livekit) throw new HttpError(503, "LiveKit moderation is unavailable.");
    const rooms = provisioner ?? new RoomServiceClient(config.livekit.url.replace(/^ws/, "http"), config.livekit.apiKey, config.livekit.apiSecret, { requestTimeout: 8, failover: false });
    let participant;
    try {
      participant = (await rooms.listParticipants(roomId)).find(item => item.identity === identity);
    } catch (error) {
      logModerationFailure({ operation: "listParticipants", action, roomId, identity, error });
      throw new HttpError(503, "Live meeting moderation could not be completed. Please retry.");
    }
    if (!participant) throw new HttpError(404, "Participant is no longer connected.");
    try {
      if (action === "remove") {
        try {
          await rooms.sendData?.(roomId, new TextEncoder().encode(JSON.stringify({ type: "host-moderation", action })), DataPacket_Kind.RELIABLE, { destinationIdentities: [identity], topic: "host-moderation" });
        } catch (error) {
          logModerationFailure({ operation: "sendData", action, roomId, identity, error });
        }
        await JoinRequestCopy.updateMany({ meetingId: roomId, participantIdentity: identity, status: { $in: ["accepted", "pending"] } }, { $set: { status: "revoked", respondedAt: new Date() } });
        if (!rooms.removeParticipant) throw new HttpError(503, "Participant removal is unavailable.");
        try {
          await rooms.removeParticipant(roomId, identity, { revokeTokenTs: BigInt(Math.floor(Date.now() / 1000)) });
        } catch (error) {
          logModerationFailure({ operation: "removeParticipant", action, roomId, identity, error });
          throw error;
        }
      } else {
        const microphoneAction = action === "mute-microphone" || action === "unmute-microphone";
        const cameraOnAction = action === "turn-on-camera" || action === "allow-camera";
        const source = microphoneAction ? TrackSource.MICROPHONE : TrackSource.CAMERA;
        const tracks = (participant.tracks ?? []).filter(track => track.source === source && !!track.sid);
        if (!tracks.length && !cameraOnAction && action !== "unmute-microphone") throw new HttpError(409, microphoneAction ? "Participant has no active microphone." : "Participant has no active camera.");
        if (!rooms.mutePublishedTrack) throw new HttpError(503, "Participant track moderation is unavailable.");
        if (!tracks.length) throw new HttpError(409, microphoneAction ? "Participant has no published microphone track." : "Participant has no published camera track.");
        const muted = action === "mute-microphone" || action === "turn-off-camera";
        for (const track of tracks) {
          try {
            await rooms.mutePublishedTrack(roomId, identity, track.sid, muted);
          } catch (error) {
            logModerationFailure({ operation: "mutePublishedTrack", action, roomId, identity, trackSid: track.sid, source: String(track.source), error });
            throw error;
          }
        }
      }
      if (action !== "remove") {
        try {
          await rooms.sendData?.(roomId, new TextEncoder().encode(JSON.stringify({ type: "host-moderation", action })), DataPacket_Kind.RELIABLE, { destinationIdentities: [identity], topic: "host-moderation" });
        } catch (error) {
          logModerationFailure({ operation: "sendData", action, roomId, identity, error });
        }
      }
      res.json({ ok: true });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      logModerationFailure({ operation: action === "remove" ? "removeParticipant" : "moderation", action, roomId, identity, error });
      throw new HttpError(503, "Live meeting moderation could not be completed. Please retry.");
    }
  });
  return router;
}
