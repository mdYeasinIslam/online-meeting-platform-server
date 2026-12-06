import express from "express";
import cors from "cors";
import helmet from "helmet";
import session, { type Store } from "express-session";
import type { AppConfig } from "../app/config/env.js";
import { csrfProtection } from "../app/middleware/csrf.js";
import { authRoutes } from "../app/modules/auth/auth.routes.js";
import { configureGoogle } from "../app/modules/auth/google.js";
import { meetingRoutesCopy } from "../app/modules/meeting/updated/meeting.routesCopy.js";
import type { RoomProvisioner } from "../app/modules/livekit/livekit.service.js";
import type { RoomTerminator } from "../app/modules/livekit/room-termination.js";
import { errorHandler, HttpError } from "../app/shared/errors.js";
import { readRecordingConfigCopy } from "../app/modules/meeting/updated/recording-configCopy.js";
import { recordingProviderCopy } from "../app/modules/meeting/updated/recording-providerCopy.js";
import { RecordingServiceCopy } from "../app/modules/meeting/updated/recording-serviceCopy.js";
import { recordingLibraryRoutesCopy } from "../app/modules/meeting/updated/recording.routesCopy.js";
import { recordingWebhookCopy } from "../app/modules/meeting/updated/recording-webhookCopy.js";

export function createAppCopy(
  config: AppConfig,
  store: Store,
  provisioner?: RoomProvisioner,
  terminator?: RoomTerminator,
  recordingService?: RecordingServiceCopy,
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
  app.use(helmet());
  app.use(
    cors({
      origin: [
        config.frontendOrigin,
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
  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  app.use("/api", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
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
  app.use((_req, _res, next) =>
    next(new HttpError(404, "Endpoint not found.")),
  );
  app.use(errorHandler);
  return app;
}
