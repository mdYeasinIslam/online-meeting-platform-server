import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { AccessToken } from "livekit-server-sdk";
import { createAppCopy } from "../src/updated/AppCopy.js";
import { readConfig } from "../src/app/config/env.js";
import { User } from "../src/app/modules/user/user.model.js";
import { Meeting } from "../src/app/modules/meeting/meeting.model.js";
import { JoinRequestCopy } from "../src/app/modules/meeting/updated/join-request.modelCopy.js";
import { MeetingAttendance, MeetingAttendanceEvent, MeetingAttendanceLock } from "../src/app/modules/meeting/attendance.model.js";
import { RecordingCopy } from "../src/app/modules/meeting/updated/recording.modelCopy.js";
import { RecordingServiceCopy } from "../src/app/modules/meeting/updated/recording-serviceCopy.js";
import { hashPassword } from "../src/app/modules/auth/password.js";

const key = "phase3-webhook-key", secret = "phase3-webhook-signing-secret-0123456789";
let database: MongoMemoryReplSet, store: MongoStore, app: ReturnType<typeof createAppCopy>;
let host: InstanceType<typeof User>, attendee: InstanceType<typeof User>, roomId: string;
before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const mongoUri = database.getUri("phase3_webhook_http"); await mongoose.connect(mongoUri);
  await Promise.all([User.init(), Meeting.init(), JoinRequestCopy.init(), MeetingAttendance.init(), MeetingAttendanceEvent.init(), MeetingAttendanceLock.init(), RecordingCopy.init()]);
  const config = readConfig({ NODE_ENV: "test", MONGODB_URI: mongoUri, SESSION_SECRET: "phase3-normal-session-signing-secret-12345", ADMIN_SESSION_SECRET: "phase3-admin-session-signing-secret-67890", FRONTEND_URL: "http://localhost:3000", LIVEKIT_URL: "wss://local.invalid", LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret });
  host = await User.create({ email: "host@webhook.test", displayName: "Host", passwordHash: await hashPassword("webhook host password") }); attendee = await User.create({ email: "attendee@webhook.test", displayName: "Attendee" });
  roomId = randomUUID(); await Meeting.create({ roomId, hostUserId: host._id, title: "Webhook room", status: "active", maxParticipants: 7 });
  await JoinRequestCopy.create({ meetingId: roomId, participantIdentity: attendee.id, userId: attendee.id, participantType: "authenticated", displayName: attendee.displayName, status: "accepted", expiresAt: new Date(Date.now() + 60_000) });
  store = MongoStore.create({ mongoUrl: mongoUri });
  app = createAppCopy(config, store, undefined, undefined, new RecordingServiceCopy());
});
after(async () => { await store?.close(); await mongoose.disconnect(); await database?.stop(); });
async function send(event: Record<string, unknown>, invalid = false, status = 204) {
  const body = JSON.stringify(event), token = new AccessToken(key, secret, { identity: "webhook-test", ttl: 60 });
  token.sha256 = createHash("sha256").update(body).digest("base64");
  return request(app).post("/webhooks/livekit/recordings").set("Authorization", invalid ? "Bearer invalid" : await token.toJwt()).set("Content-Type", "application/webhook+json").send(body).expect(status);
}
function event(id: string, kind: string, timestamp: number, identity?: string) {
  return { id, event: kind, createdAt: timestamp, room: { name: roomId }, ...(identity ? { participant: { identity, name: "Attendee" } } : {}) };
}
const time = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

test("LiveKit webhook HTTP route validates signature, deduplicates events and works without recording", async () => {
  const join = event("http-join", "participant_joined", time("2026-01-01T10:00:00Z"), attendee.id);
  await send(join, true, 401);
  assert.equal(await MeetingAttendanceEvent.countDocuments(), 0);
  await send(join); await send(join);
  const row = await MeetingAttendance.findOne({ meetingId: roomId, participantIdentity: attendee.id }).lean();
  assert.equal(row?.joinedAt.toISOString(), "2026-01-01T10:00:00.000Z");
  assert.equal(await MeetingAttendanceEvent.countDocuments({ providerEventId: "http-join" }), 1);
  assert.equal(await RecordingCopy.countDocuments(), 0);
});

test("signed LiveKit joins flow through persisted attendance into the Meeting Details API", async () => {
  const detailsRoomId = randomUUID();
  await Meeting.create({ roomId: detailsRoomId, hostUserId: host._id, title: "Details room", status: "active", maxParticipants: 7 });
  await JoinRequestCopy.create({ meetingId: detailsRoomId, participantIdentity: attendee.id, userId: attendee.id, participantType: "authenticated", displayName: "Attendee", status: "accepted", expiresAt: new Date(Date.now() + 60_000) });
  const agent = request.agent(app);
  const csrf = (await agent.get("/api/auth/csrf").expect(200)).body.csrfToken;
  await agent.post("/api/auth/login").set("Origin", "http://localhost:3000").set("X-CSRF-Token", csrf).send({ email: host.email, password: "webhook host password" }).expect(200);
  const first = time("2026-02-01T09:00:00Z");
  const detailEvent = (id: string, kind: string, timestamp: number, identity?: string) => ({ ...event(id, kind, timestamp, identity), room: { name: detailsRoomId } });
  await send(detailEvent("details-host-join", "participant_joined", first, host.id));
  await send(detailEvent("details-attendee-join-1", "participant_joined", first + 10, attendee.id));
  await send(detailEvent("details-attendee-leave-1", "participant_left", first + 100, attendee.id));
  await send(detailEvent("details-attendee-join-2", "participant_joined", first + 200, attendee.id));

  const rows = await MeetingAttendance.find({ meetingId: detailsRoomId }).sort({ joinedAt: 1 }).lean();
  assert.equal(rows.length, 3);
  const details = (await agent.get(`/api/dashboard/meetings/${detailsRoomId}?page=1`).expect(200)).body;
  assert.equal(details.totalParticipants, 2);
  assert.equal(details.participantSessions, 3);
  assert.deepEqual(details.participantCounts, { authenticated: 2 });
  assert.equal(details.attendance.state, "available");
  assert.equal(details.pageSize, 8);
  assert.equal(details.participants.length, 3);
  assert.equal(details.participants.find((row: { displayName: string }) => row.displayName === "Attendee").sessionCount, 2);
  assert.equal(details.participants.find((row: { displayName: string }) => row.displayName === "Host").email, host.email);
  await MeetingAttendance.deleteMany({ meetingId: detailsRoomId });
  await MeetingAttendanceEvent.deleteMany({ meetingId: detailsRoomId });
  await JoinRequestCopy.deleteMany({ meetingId: detailsRoomId });
  await Meeting.deleteOne({ roomId: detailsRoomId });
  await MeetingAttendanceEvent.deleteMany({ providerEventId: { $in: ["details-host-join", "details-attendee-join-1", "details-attendee-leave-1", "details-attendee-join-2"] } });
});

test("HTTP delivery converges out-of-order leave/join, reconnects and closes on provider room timestamp", async () => {
  const secondJoin = event("http-join-2", "participant_joined", time("2026-01-01T10:20:00Z"), attendee.id);
  const firstLeave = event("http-leave-1", "participant_left", time("2026-01-01T10:10:00Z"), attendee.id);
  await send(secondJoin); await send(firstLeave);
  const roomEnd = event("http-room-finished", "room_finished", time("2026-01-01T10:30:00Z"));
  await send(roomEnd);
  const rows = await MeetingAttendance.find({ meetingId: roomId, participantIdentity: attendee.id }).sort({ joinedAt: 1 }).lean();
  assert.equal(rows.length, 2); assert.equal(rows[0]?.leftAt?.toISOString(), "2026-01-01T10:10:00.000Z");
  assert.equal(rows[1]?.leftAt?.toISOString(), "2026-01-01T10:30:00.000Z");
  assert.equal(rows[1]?.leaveReason, "room_finished"); assert.equal(rows[1]?.durationSeconds, 600);
  await send(roomEnd); assert.equal(await MeetingAttendance.countDocuments({ meetingId: roomId, participantIdentity: attendee.id }), 2);
});

test("admission approval without a participant webhook creates no attendance; failed processing retries over HTTP", async () => {
  const guest = "retry-guest-identity";
  await JoinRequestCopy.create({ meetingId: roomId, participantIdentity: guest, userId: null, participantType: "guest", displayName: "Guest", status: "accepted", expiresAt: new Date(Date.now() + 60_000) });
  assert.equal(await MeetingAttendance.countDocuments({ participantIdentity: guest }), 0);
  const original = MeetingAttendance.insertMany; let fail = true;
  (MeetingAttendance as unknown as { insertMany: typeof MeetingAttendance.insertMany }).insertMany = async (...args: Parameters<typeof MeetingAttendance.insertMany>) => { if (fail) { fail = false; throw new Error("injected materialization failure"); } return original.apply(MeetingAttendance, args); };
  const join = event("retry-guest-join", "participant_joined", time("2026-01-01T11:00:00Z"), guest);
  try { await send(join, false, 503); } finally { (MeetingAttendance as unknown as { insertMany: typeof MeetingAttendance.insertMany }).insertMany = original; }
  assert.equal(await MeetingAttendance.countDocuments({ participantIdentity: guest }), 0);
  await send(join); await send(join);
  assert.equal(await MeetingAttendance.countDocuments({ participantIdentity: guest }), 1);
  assert.equal(await MeetingAttendanceEvent.countDocuments({ providerEventId: "retry-guest-join" }), 1);
});
