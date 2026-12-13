import express from "express";
import cors from "cors";
import helmet from "helmet";
import session, { type Store } from "express-session";
import type { AppConfig } from "./app/config/env.js";
import { csrfProtection } from "./app/middleware/csrf.js";
import { authRoutes } from "./app/modules/auth/auth.routes.js";
import { configureGoogle } from "./app/modules/auth/google.js";
import { meetingRoutesCopy } from "./app/modules/meeting/updated/meeting.routesCopy.js";
import type { RoomProvisioner } from "./app/modules/livekit/livekit.service.js";
import type { RoomTerminator } from "./app/modules/livekit/room-termination.js";
import { errorHandler, HttpError } from "./app/shared/errors.js";
import { readRecordingConfigCopy } from "./app/modules/meeting/updated/recording-configCopy.js";
import { recordingProviderCopy } from "./app/modules/meeting/updated/recording-providerCopy.js";
import { RecordingServiceCopy } from "./app/modules/meeting/updated/recording-serviceCopy.js";
import { recordingLibraryRoutesCopy } from "./app/modules/meeting/updated/recording.routesCopy.js";
import { recordingWebhookCopy } from "./app/modules/meeting/updated/recording-webhookCopy.js";
import { adminRoutes } from "./app/modules/admin/admin.routes.js";
import { endMeetingService } from "./app/modules/meeting/end-meeting.js";
import { roomTermination } from "./app/modules/livekit/room-termination.js";
import { JoinRequestCopy } from "./app/modules/meeting/updated/join-request.modelCopy.js";
import { ConversationEventCopy } from "./app/modules/meeting/updated/conversation.modelCopy.js";
import { dashboardRoutes } from "./app/modules/dashboard/dashboard.routes.js";
import { RecordingCopy } from "./app/modules/meeting/updated/recording.modelCopy.js";
import { AdminMeetingTerminationError, type AdminMeetingTerminationOutcomes } from "./app/modules/admin/admin-meeting-termination.js";
import { assignRequestId } from "./app/shared/route-diagnostics.js";

export function createApp(
  config: AppConfig,
  store: Store,
  provisioner?: RoomProvisioner,
  terminator?: RoomTerminator,
  recordingService?: RecordingServiceCopy,
  adminStore?: Store,
) {
  const recordingConfig = readRecordingConfigCopy();
  const recordings =
    recordingService ??
    new RecordingServiceCopy(
      recordingConfig,
      recordingConfig && config.livekit
        ? recordingProviderCopy(config, recordingConfig)
        : undefined,
    );
  const app = express();
  app.locals.recordings = recordings;
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(assignRequestId);
  app.use(helmet());
  app.use(
     cors({
       origin: [
         config.frontendOrigin,
         "https://let-talk.vercel.app",
         "http://localhost:3000",
         "http://192.168.10.186:3000",
       ],
       credentials: true,
     }),
   );
  // LiveKit signs the raw body. This route uses provider authentication rather
  // than browser cookies/CSRF, and must precede the JSON parser.
  app.use(
    "/webhooks/livekit/recordings",
    recordingWebhookCopy(config, recordings),
  );
  app.use(express.json());
  app.get("/health", (_req, res) =>
    res.json({
      status: "ok",
      commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null,
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const terminateRoom = roomTermination(config, terminator);
  const stopAdminRecording = async (roomId: string): Promise<Pick<AdminMeetingTerminationOutcomes, "recordingStop" | "recordingStatus" | "recordingErrorCode">> => {
    const active = await RecordingCopy.findOne({ roomId, open: true }).select("_id status").lean();
    if (!active) return { recordingStop: "not_required" };
    if (!recordings.enabled) return { recordingStop: "failed", recordingStatus: active.status, recordingErrorCode: "RECORDING_SERVICE_UNAVAILABLE" };
    try {
      await recordings.locked(roomId, () => recordings.stopRoom(roomId, "meeting-ended"));
      const current = await RecordingCopy.findById(active._id).select("status").lean();
      if (!current || current.status === "starting" || current.status === "recording")
        return { recordingStop: "failed", recordingStatus: current?.status ?? "missing", recordingErrorCode: "RECORDING_STOP_UNCONFIRMED" };
      return { recordingStop: "succeeded", recordingStatus: current.status };
    } catch (error) {
      return { recordingStop: "failed", recordingStatus: active.status, recordingErrorCode: error instanceof HttpError && error.code ? error.code : "RECORDING_STOP_FAILED" };
    }
  };
  const terminateAdminMeeting = async (roomId: string, actorId: string) => {
    let callbackOutcomes: AdminMeetingTerminationOutcomes | undefined;
    const adminEnd = endMeetingService(async id => {
      const recording = await stopAdminRecording(id);
      try {
        await terminateRoom(id);
        callbackOutcomes = { ...recording, roomTermination: "succeeded" };
      } catch (error) {
        callbackOutcomes = { ...recording, roomTermination: "failed", roomErrorCode: error instanceof HttpError && error.code ? error.code : "ROOM_TERMINATION_FAILED" };
        throw new AdminMeetingTerminationError(callbackOutcomes, callbackOutcomes.roomErrorCode);
      }
    });
    try {
      const result = await adminEnd(roomId, actorId, true);
      // endMeetingService returns immediately for an already-ended meeting. Retry
      // recording reconciliation anyway, but do not repeat or claim DeleteRoom.
      if (!callbackOutcomes) {
        if (result.meeting.status !== "ended") throw new HttpError(503, "Meeting termination is already in progress. Retry shortly.", "MEETING_END_RETRY");
        callbackOutcomes = { ...(await stopAdminRecording(roomId)), roomTermination: "already_ended" };
      }
      await JoinRequestCopy.updateMany({ meetingId: roomId, status: "pending" }, { $set: { status: "expired", respondedAt: new Date() } });
      await JoinRequestCopy.updateMany({ meetingId: roomId, status: "accepted" }, { $set: { status: "revoked", respondedAt: new Date() } });
      await ConversationEventCopy.updateMany({ meetingId: roomId }, { $set: { expiresAt: new Date() } });
      return { ...result, termination: callbackOutcomes };
    } catch (error) {
      if (error instanceof AdminMeetingTerminationError) throw error;
      if (callbackOutcomes) throw new AdminMeetingTerminationError(callbackOutcomes, error instanceof HttpError && error.code ? error.code : "MEETING_CLEANUP_FAILED");
      throw error;
    }
  };
  // Admin requests get a distinct cookie, CSRF token, store and principal. Mount
  // this before the normal session middleware so the two sessions never overlap.
  app.use("/api/admin", session({
    name: "lets-talk.admin.sid",
    secret: config.adminSessionSecret,
    store: adminStore ?? store,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, secure: config.production, sameSite: config.cookieSameSite, maxAge: 8 * 60 * 60 * 1000, path: "/api/admin" },
  }));
  app.use("/api/admin", csrfProtection(config.frontendOrigin));
  const adminGoogle = config.google ? configureGoogle({ ...config, google: { ...config.google, callbackURL: `${config.apiOrigin}/api/admin/auth/google/callback` } }, { allowCreate: false }) : undefined;
  app.use("/api/admin", adminRoutes(config, recordings, terminateAdminMeeting, adminGoogle));
  app.use(
    session({
      name: "lets-talk.sid",
      secret: config.sessionSecret,
      store,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: config.production,
        sameSite: config.cookieSameSite,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    }),
  );
  const passport = configureGoogle(config);
  app.use(passport.initialize());
  app.use("/api", csrfProtection(config.frontendOrigin));
  app.use("/api/auth", authRoutes(config, passport));
  app.use(
    "/api/meetings",
    meetingRoutesCopy(config, provisioner, terminator, recordings),
  );
  app.use("/api/recordings", recordingLibraryRoutesCopy(recordings));
  app.use("/api/dashboard", dashboardRoutes());
  app.use((_req, _res, next) => next(new HttpError(404, "Endpoint not found.")));
  app.use(errorHandler);
  return app;
}

export const createAppCopy = createApp;
