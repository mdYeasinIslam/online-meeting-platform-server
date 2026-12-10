/** Phase 3 only: loopback, disposable MongoDB, fixture accounts, no provider credentials. */
import express from "express";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { existsSync } from "node:fs";
import { createAppCopy } from "../src/updated/AppCopy.js";
import { readConfig } from "../src/app/config/env.js";
import { hashPassword } from "../src/app/modules/auth/password.js";
import { User } from "../src/app/modules/user/user.model.js";
import { Meeting } from "../src/app/modules/meeting/meeting.model.js";
import { MeetingAttendance } from "../src/app/modules/meeting/attendance.model.js";
import { RecordingCopy } from "../src/app/modules/meeting/updated/recording.modelCopy.js";
import { RecordingServiceCopy } from "../src/app/modules/meeting/updated/recording-serviceCopy.js";
import { AdminAuditEvent } from "../src/app/modules/admin/admin-audit.model.js";

const systemBinary = process.env.MONGOMS_SYSTEM_BINARY || (existsSync("/usr/bin/mongod") ? "/usr/bin/mongod" : undefined);
if (!systemBinary) throw new Error("Phase 3 local E2E needs a preinstalled MongoDB binary; network downloads are disabled.");
const database = await MongoMemoryReplSet.create({ binary: { systemBinary }, replSet: { count: 1 } });
const mongoUri = database.getUri("phase3_browser_disposable");
await mongoose.connect(mongoUri);
await Promise.all([User.init(), Meeting.init(), MeetingAttendance.init(), RecordingCopy.init(), AdminAuditEvent.init()]);
const passwordHash = await hashPassword("phase3 disposable password");
const emails = ["admin", "revoked", "disabled", "delisted", "alice", "bob"];
const users = await User.create(emails.map(name => ({ email: `${name}@phase3.test`, displayName: `Phase3 ${name}`, passwordHash, role: ["alice", "bob"].includes(name) ? "user" : "admin" })));
const [root, , , , alice, bob] = users;
await User.insertMany(Array.from({ length: 41 }, (_, i) => ({ email: `filtered-${i}@phase3.test`, displayName: `Filter Person ${i}`, status: "disabled", role: "user" })));
const at = new Date("2026-01-01T00:00:00Z");
await Meeting.insertMany([
  ...Array.from({ length: 24 }, (_, i) => ({ roomId: `alice-hosted-${i}`, hostUserId: alice._id, title: `Alice hosted ${i}`, status: "active", createdAt: at })),
  ...Array.from({ length: 501 }, (_, i) => ({ roomId: `alice-attended-${i}`, hostUserId: bob._id, title: `Alice attended ${i}`, status: "ended", createdAt: at })),
  { roomId: "alice-historical", hostUserId: alice._id, title: "Historical coverage unknown", status: "ended", createdAt: at },
  { roomId: "bob-private", hostUserId: bob._id, title: "Bob private meeting", status: "active", createdAt: at },
]);
await MeetingAttendance.insertMany(Array.from({ length: 501 }, (_, i) => [
  { meetingId: `alice-attended-${i}`, participantIdentity: alice.id, userId: alice.id, participantType: "authenticated", displayName: alice.displayName, joinedEventId: `alice-${i}`, joinedAt: at },
  { meetingId: `alice-attended-${i}`, participantIdentity: `guest-${i}`, participantType: "guest", displayName: `Guest ${i}`, joinedEventId: `guest-${i}`, joinedAt: at },
]).flat());
await RecordingCopy.insertMany([
  ...Array.from({ length: 25 }, (_, i) => ({ roomId: `recording-${i}`, hostUserId: i < 23 ? alice.id : bob.id, title: i < 23 ? `Alice recording ${i}` : `Bob private recording ${i}`, status: "completed", open: false, consents: [], objectKey: `disposable-fixtures/${i}`, createdAt: at })),
  { roomId: "delete-success", hostUserId: alice.id, title: "Delete success fixture", status: "completed", open: false, consents: [], objectKey: "disposable-fixtures/delete-success" },
  { roomId: "delete-failure", hostUserId: alice.id, title: "Delete failure fixture", status: "completed", open: false, consents: [], objectKey: "disposable-fixtures/delete-failure" },
]);
await AdminAuditEvent.insertMany(Array.from({ length: 25 }, (_, i) => ({ action: "admin.fixture", actorUserId: root.id, targetType: "meeting", targetId: `fixture-${i}`, outcome: "succeeded", createdAt: at })));
const config = readConfig({ NODE_ENV: "test", PORT: "5018", MONGODB_URI: mongoUri, SESSION_SECRET: "phase3-user-session-disposable-secret-123", ADMIN_SESSION_SECRET: "phase3-admin-session-disposable-secret-456", ADMIN_EMAILS: users.slice(0, 4).map(u => u.email).join(","), FRONTEND_URL: "http://localhost:3000", API_URL: "http://localhost:5018" });
// Dummy OAuth client only allows testing browser redirects and state rejection.
// No Google token exchange or real credentials are configured.
config.google = { clientId: "phase3-dummy-client", clientSecret: "phase3-dummy-secret", callbackURL: "http://localhost:5018/api/auth/google/callback", proxy: false };
config.apiOrigin = "http://localhost:5018";
const store = MongoStore.create({ mongoUrl: mongoUri, collectionName: "user_sessions" });
const adminStore = MongoStore.create({ mongoUrl: mongoUri, collectionName: "admin_sessions" });
const recordingService = new RecordingServiceCopy();
recordingService.deleteRecording = async row => {
  if (row.title === "Delete failure fixture") throw new Error("private disposable B2 provider failure");
  row.deleting = true; await row.save(); row.deletedAt = new Date(); await row.save();
};
const application = createAppCopy(config, store, { async createRoom(options) { return { maxParticipants: options.maxParticipants }; }, async listParticipants() { return []; } }, undefined, recordingService, adminStore);
const harness = express();
harness.post("/__test/admin-state", express.json(), async (req, res) => {
  if (req.get("x-isolated-test") !== "phase3-disposable-fixtures") return res.sendStatus(403);
  const { kind, restore } = req.body;
  if (!["revoked", "disabled", "delisted"].includes(kind)) return res.sendStatus(400);
  const email = `${kind}@phase3.test`;
  if (kind === "delisted") config.adminEmails = restore ? [...new Set([...config.adminEmails, email])] : config.adminEmails.filter(e => e !== email);
  else await User.updateOne({ email }, { $set: kind === "revoked" ? { role: restore ? "admin" : "user" } : { status: restore ? "active" : "disabled" } });
  res.json({ ok: true });
});
harness.use(application);
const server = harness.listen(5018, "localhost", () => console.info("Phase 3 disposable API ready (providers disabled)."));
let closing = false;
async function close() {
  if (closing) return; closing = true;
  server.close(); await store.close(); await adminStore.close(); await mongoose.disconnect(); await database.stop(); process.exit(0);
}
process.on("SIGTERM", () => { void close(); }); process.on("SIGINT", () => { void close(); });
