import "dotenv/config";
import { ConversationEventCopy } from "./app/modules/meeting/updated/conversation.modelCopy.js";
import http from "node:http";
import net from "node:net";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { createApp } from "./App.js";
import { readConfig } from "./app/config/env.js";
import connectDB from "./app/config/database.js";
import { User } from "./app/modules/user/user.model.js";
import { Meeting } from "./app/modules/meeting/meeting.model.js";
import { JoinRequestCopy } from "./app/modules/meeting/updated/join-request.modelCopy.js";
import {
  RecordingCopy,
  RecordingBudgetCopy,
} from "./app/modules/meeting/updated/recording.modelCopy.js";
import { AdminAuditEvent } from "./app/modules/admin/admin-audit.model.js";
import { AdminOperationLock } from "./app/modules/admin/admin-operation-lock.model.js";
import { bootstrapAdmin } from "./app/modules/admin/admin-bootstrap.service.js";
import {
  MeetingAttendance,
  MeetingAttendanceEvent,
  MeetingAttendanceLock,
} from "./app/modules/meeting/attendance.model.js";

// Some networks have slow/broken IPv6; Node 22's default happy-eyeballs then makes
// requests to Backblaze fail with TimeoutError. Prefer a plain sequential lookup.
net.setDefaultAutoSelectFamily(false);

async function main() {
  const config = readConfig();
  await connectDB(config.mongoUri);
  await Promise.all([
    User.init(),
    Meeting.init(),
    JoinRequestCopy.init(),
    ConversationEventCopy.init(),
    RecordingCopy.init(),
    RecordingBudgetCopy.init(),
    AdminAuditEvent.init(),
    AdminOperationLock.init(),
    MeetingAttendance.init(),
    MeetingAttendanceEvent.init(),
    MeetingAttendanceLock.init(),
  ]);
  await bootstrapAdmin(config);
  const store = MongoStore.create({
    mongoUrl: config.mongoUri,
    collectionName: "sessions",
    ttl: 7 * 24 * 60 * 60,
    mongoOptions: { serverSelectionTimeoutMS: 5000, maxPoolSize: 5 },
  });
  store.on("error", () => console.error("Session database unavailable."));
  await store.collectionP;
  const adminStore = MongoStore.create({
    mongoUrl: config.mongoUri,
    collectionName: "admin_sessions",
    ttl: 8 * 60 * 60,
    mongoOptions: { serverSelectionTimeoutMS: 5000, maxPoolSize: 5 },
  });
  adminStore.on("error", () =>
    console.error("Admin session database unavailable."),
  );
  await adminStore.collectionP;
  const app = createApp(
    config,
    store,
    undefined,
    undefined,
    undefined,
    adminStore,
  );
  const server = http.createServer(app);
  app.locals.recordings.startSupervisor();
  server.listen(config.port, () =>
    console.info(
      `API is listening on port ${config.port}; Google ${config.google ? "enabled" : "not configured"}; LiveKit ${config.livekit ? "configured" : "not configured"}.`,
    ),
  );
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    app.locals.recordings.close();
    // Start stopping capture immediately; an open SSE connection must not delay it.
    const recordingShutdown = app.locals.recordings
      .shutdown()
      .catch(() =>
        console.error("Recording shutdown needs provider verification."),
      );
    const timeout = setTimeout(() => process.exit(1), 10_000);
    timeout.unref();
    server.close(() => {
      void recordingShutdown
        .then(() =>
          Promise.all([
            store.close(),
            adminStore.close(),
            mongoose.disconnect(),
          ]),
        )
        .then(() => process.exit(0));
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.on("error", () => {
    console.error("Could not start HTTP server.");
    shutdown();
  });
}

main().catch(async (error) => {
  console.error(
    error instanceof Error && error.name === "Error"
      ? error.message
      : "Startup failed: check MongoDB credentials, network access, and server configuration.",
  );
  await mongoose.disconnect();
  process.exitCode = 1;
});
