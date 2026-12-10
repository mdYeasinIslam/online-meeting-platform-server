import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { HttpError } from "../../../shared/errors.js";
import { requireAuth } from "../../auth/session.js";
import { loadMeeting, validateRoomId } from "../meeting.lifecycle.js";
import { meetingPrincipalCopy } from "./meeting-accessCopy.js";
import { RecordingCopy } from "./recording.modelCopy.js";
import { publicRecordingCopy, type RecordingServiceCopy } from "./recording-serviceCopy.js";

import { pageInput, pageMetadata, pageSize } from "../../../shared/dashboard-data.js";

const objectId = z.string().regex(/^[a-f0-9]{24}$/i);
export function meetingRecordingRoutesCopy(service: RecordingServiceCopy) {
  const router = Router({ mergeParams: true });
  router.use(async (req, res, next) => {
    const roomId = req.params.roomId; validateRoomId(roomId);
    const m = await loadMeeting(roomId);
    res.locals.principal = await meetingPrincipalCopy(req, roomId, String(m.hostUserId));
    res.locals.hostId = String(m.hostUserId);
    next();
  });
  router.get("/", async (req, res) => {
    const r = service.enabled ? await RecordingCopy.findOne({ roomId: (req.params as { roomId: string }).roomId, deletedAt: null }).sort({ createdAt: -1 }) : null;
    res.json({ enabled: service.enabled, recording: r ? publicRecordingCopy(r) : null });
  });
  router.post("/start", requireAuth, rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    z.object({}).strict().parse(req.body);
    res.json({ recording: publicRecordingCopy(await service.start(String(req.params.roomId), req.authUser!.id)) });
  });
  router.post("/stop", requireAuth, async (req, res) => {
    z.object({}).strict().parse(req.body);
    await service.stop(String(req.params.roomId), req.authUser!.id);
    res.json({ ok: true });
  });
  return router;
}

/** Private owner library endpoints are ready for R3; no public storage URLs. */
export function recordingLibraryRoutesCopy(service: RecordingServiceCopy) {
  const router = Router();
  router.use(requireAuth);
  router.get("/", async (req, res) => {
    const page = pageInput(req.query.page);
    const filter = { hostUserId: req.authUser!.id, deletedAt: null };
    const [rows, total] = await Promise.all([
      RecordingCopy.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize),
      RecordingCopy.countDocuments(filter),
    ]);
    res.json({ recordings: rows.map(publicRecordingCopy), ...pageMetadata(page, total) });
  });
  router.post("/:id/access", rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    const { download } = z.object({ download: z.boolean().default(false) }).strict().parse(req.body);
    const row = await RecordingCopy.findOne({ _id: objectId.parse(req.params.id), hostUserId: req.authUser!.id, status: "completed", deletedAt: null, deleting: false });
    if (!row) throw new HttpError(404, "Completed recording not found.");
    res.json({ url: await service.accessUrl(row, download), expiresIn: 300 });
  });
  router.post("/:id/recover", rateLimit({ windowMs: 10 * 60_000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    z.object({}).strict().parse(req.body);
    const row = await service.recoverFailed(objectId.parse(req.params.id), req.authUser!.id);
    res.json({ recording: publicRecordingCopy(row) });
  });
  router.post("/:id/delete", rateLimit({ windowMs: 10 * 60_000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    z.object({}).strict().parse(req.body);
    const row = await RecordingCopy.findOne({ _id: objectId.parse(req.params.id), hostUserId: req.authUser!.id });
    if (!row) throw new HttpError(404, "Recording not found.");
    if (row.deletedAt) return res.json({ ok: true });
    // Hide access before deleting; on failure the tombstone remains retryable.
    await service.deleteRecording(row);
    res.json({ ok: true });
  });
  return router;
}
