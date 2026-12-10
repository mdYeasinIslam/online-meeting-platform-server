import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createAppCopy } from "../src/updated/AppCopy.js";
import { readConfig } from "../src/app/config/env.js";
import { User } from "../src/app/modules/user/user.model.js";
import { Meeting } from "../src/app/modules/meeting/meeting.model.js";
import { JoinRequestCopy } from "../src/app/modules/meeting/updated/join-request.modelCopy.js";
import { MeetingAttendance, MeetingAttendanceEvent, MeetingAttendanceLock } from "../src/app/modules/meeting/attendance.model.js";
import { RecordingCopy } from "../src/app/modules/meeting/updated/recording.modelCopy.js";
import { RecordingServiceCopy } from "../src/app/modules/meeting/updated/recording-serviceCopy.js";
import { AdminAuditEvent } from "../src/app/modules/admin/admin-audit.model.js";
import { AdminOperationLock } from "../src/app/modules/admin/admin-operation-lock.model.js";
import { bootstrapAdmin } from "../src/app/modules/admin/admin-bootstrap.service.js";
import { recordLiveKitAttendance } from "../src/app/modules/meeting/attendance.service.js";

const origin = "http://localhost:3000";
let database: MongoMemoryReplSet;
let store: MongoStore;
let adminStore: MongoStore;
let config: ReturnType<typeof readConfig>;
let app: ReturnType<typeof createAppCopy>;
let recordingService: RecordingServiceCopy;
let admin: ReturnType<typeof request.agent>;
let stopFailure = false;
let roomFailure = false;
let stopCalls = 0;
let roomCalls = 0;
let roomGate: Promise<void> | undefined;
let roomEntered: (() => void) | undefined;

before(async () => {
  database = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const mongoUri = database.getUri("critical_reliability_tests");
  await mongoose.connect(mongoUri);
  await Promise.all([User.init(), Meeting.init(), JoinRequestCopy.init(), MeetingAttendance.init(), MeetingAttendanceEvent.init(), MeetingAttendanceLock.init(), RecordingCopy.init(), AdminAuditEvent.init(), AdminOperationLock.init()]);
  config = readConfig({ NODE_ENV: "test", MONGODB_URI: mongoUri, SESSION_SECRET: "normal-session-secret-at-least-32-characters", ADMIN_SESSION_SECRET: "admin-session-secret-at-least-32-characters", ADMIN_EMAILS: "root@example.com", ADMIN_BOOTSTRAP_EMAIL: "root@example.com", ADMIN_BOOTSTRAP_PASSWORD: "long bootstrap password", FRONTEND_URL: origin, LIVEKIT_URL: "wss://livekit.example.test", LIVEKIT_API_KEY: "test-key", LIVEKIT_API_SECRET: "test-livekit-secret-at-least-32-characters" });
  await bootstrapAdmin(config);
  store = MongoStore.create({ mongoUrl: mongoUri, collectionName: "user_sessions" });
  adminStore = MongoStore.create({ mongoUrl: mongoUri, collectionName: "admin_sessions" });
  recordingService = new RecordingServiceCopy();
  Object.defineProperty(recordingService, "enabled", { configurable: true, value: true });
  recordingService.locked = async (_roomId, operation) => operation();
  recordingService.stopRoom = async (roomId: string) => { stopCalls++; if (stopFailure) throw new Error("private recording provider detail"); await RecordingCopy.updateOne({ roomId, open: true }, { $set: { status: "processing" } }); };
  app = createAppCopy(config, store, undefined, { async deleteRoom() { roomCalls++; roomEntered?.(); roomEntered = undefined; await roomGate; if (roomFailure) throw new Error("private LiveKit provider detail"); } }, recordingService, adminStore);
  admin = request.agent(app);
  const csrf = (await admin.get("/api/admin/auth/csrf").expect(200)).body.csrfToken as string;
  await admin.post("/api/admin/auth/login").set("Origin", origin).set("X-CSRF-Token", csrf).send({ email: "root@example.com", password: "long bootstrap password" }).expect(200);
});

after(async () => { await store?.close(); await adminStore?.close(); await mongoose.disconnect(); await database?.stop(); });

async function postAdmin(path: string, expectedStatus = 200) {
  const csrf = (await admin.get("/api/admin/auth/csrf").expect(200)).body.csrfToken as string;
  const response = await admin.post(path).set("Origin", origin).set("X-CSRF-Token", csrf).send({});
  const roomId = path.split("/")[4];
  const audit = await AdminAuditEvent.find({ targetId: roomId }).select("action outcome errorCode after").lean();
  assert.equal(response.status, expectedStatus, JSON.stringify({ body: response.body, audit }));
  return response;
}

async function attendanceFixture() {
  const host = await User.create({ email: `${randomUUID()}@example.com`, displayName: "Host" });
  const attendee = await User.create({ email: `${randomUUID()}@example.com`, displayName: "Attendee" });
  const meetingId = randomUUID(), identity = attendee.id;
  await Meeting.create({ roomId: meetingId, hostUserId: host._id, title: "Atomic attendance", status: "active", maxParticipants: 7 });
  await JoinRequestCopy.create({ meetingId, participantIdentity: identity, userId: identity, participantType: "authenticated", displayName: "Attendee", status: "accepted", expiresAt: new Date(Date.now() + 60_000) });
  return { meetingId, identity };
}

test("attendance transactions roll back an interval replacement when materialization fails", async () => {
  const { meetingId, identity } = await attendanceFixture();
  const first = new Date("2026-12-01T10:00:00Z"), left = new Date("2026-12-01T10:05:00Z");
  await recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "joined", occurredAt: first });
  await recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "left", occurredAt: left });
  const beforeRows = await MeetingAttendance.find({ meetingId, participantIdentity: identity }).lean();
  const original = MeetingAttendance.insertMany;
  let failOnce = true;
  (MeetingAttendance as unknown as { insertMany: typeof MeetingAttendance.insertMany }).insertMany = async (...args: Parameters<typeof MeetingAttendance.insertMany>) => {
    if (failOnce) { failOnce = false; throw new Error("injected materialization failure"); }
    return original.apply(MeetingAttendance, args);
  };
  const later = { providerEventId: randomUUID(), meetingId, identity, kind: "joined" as const, occurredAt: new Date("2026-12-01T11:00:00Z") };
  try { await assert.rejects(recordLiveKitAttendance(later), /injected materialization failure/); }
  finally { (MeetingAttendance as unknown as { insertMany: typeof MeetingAttendance.insertMany }).insertMany = original; }
  assert.deepEqual(await MeetingAttendance.find({ meetingId, participantIdentity: identity }).lean(), beforeRows);
  await recordLiveKitAttendance(later);
  assert.equal(await MeetingAttendance.countDocuments({ meetingId, participantIdentity: identity }), 2);
});

test("same-identity workers serialize and duplicate, out-of-order and reconnect events materialize once", async () => {
  const { meetingId, identity } = await attendanceFixture();
  const t0 = new Date("2026-12-02T10:00:00Z"), t1 = new Date("2026-12-02T10:05:00Z"), t2 = new Date("2026-12-02T10:10:00Z"), t3 = new Date("2026-12-02T10:15:00Z");
  const leave = { providerEventId: randomUUID(), meetingId, identity, kind: "left" as const, occurredAt: t1 };
  await Promise.all([
    recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "joined", occurredAt: t2 }),
    recordLiveKitAttendance(leave),
    recordLiveKitAttendance(leave),
    recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "joined", occurredAt: t0 }),
    recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "left", occurredAt: t3 }),
  ]);
  const rows = await MeetingAttendance.find({ meetingId, participantIdentity: identity }).sort({ joinedAt: 1 }).lean();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.durationSeconds, 300);
  assert.equal(rows[1]!.durationSeconds, 300);
  assert.equal(await MeetingAttendanceEvent.countDocuments({ providerEventId: leave.providerEventId }), 1);
});

test("a worker whose lock lease expires cannot commit over a newer fenced worker", async () => {
  const { meetingId, identity } = await attendanceFixture();
  let unblock!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const original = MeetingAttendance.insertMany;
  let delayed = false;
  (MeetingAttendance as unknown as { insertMany: typeof MeetingAttendance.insertMany }).insertMany = async (...args: Parameters<typeof MeetingAttendance.insertMany>) => {
    if (!delayed) { delayed = true; entered(); await gate; }
    return original.apply(MeetingAttendance, args);
  };
  const first = recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "joined", occurredAt: new Date("2026-12-03T10:00:00Z") });
  try {
    await blocked;
    const lock = await MeetingAttendanceLock.findOne({ key: `${meetingId}:${identity}` });
    assert.ok(lock);
    await MeetingAttendanceLock.updateOne({ _id: lock!._id }, { $set: { expiresAt: new Date(0) } });
    const second = recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "joined", occurredAt: new Date("2026-12-03T10:05:00Z") });
    for (let tries = 0; tries < 100; tries++) {
      const claimed = await MeetingAttendanceLock.findById(lock!._id).lean();
      if (claimed?.fence && claimed.fence > lock!.fence) break;
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(tries < 99, "new worker did not acquire the expired lease");
    }
    unblock();
    await Promise.allSettled([first, second]);
  } finally {
    unblock();
    (MeetingAttendance as unknown as { insertMany: typeof MeetingAttendance.insertMany }).insertMany = original;
  }
  const rows = await MeetingAttendance.find({ meetingId, participantIdentity: identity }).lean();
  assert.equal(rows.length, 2);
  assert.equal(await MeetingAttendanceEvent.countDocuments({ meetingId, participantIdentity: identity }), 2);
});

test("an unmatched join remains open with no fabricated leave time or duration", async () => {
  const { meetingId, identity } = await attendanceFixture();
  await recordLiveKitAttendance({ providerEventId: randomUUID(), meetingId, identity, kind: "joined", occurredAt: new Date("2026-12-04T10:00:00Z") });
  const row = await MeetingAttendance.findOne({ meetingId, participantIdentity: identity }).lean();
  assert.ok(row);
  assert.equal(row!.leftAt, null);
  assert.equal(row!.durationSeconds, null);
  assert.equal(row!.incomplete, false);
});

async function terminationFixture(withRecording = true) {
  const host = await User.findOne({ email: "root@example.com" }).orFail();
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: host._id, title: "Admin termination", status: "active", maxParticipants: 7 });
  if (withRecording) await RecordingCopy.create({ roomId, hostUserId: String(host._id), title: "Private recording", status: "recording", open: true, consents: [], objectKey: `recordings/${host.id}/${roomId}/${randomUUID()}.mp4` });
  return roomId;
}

test("Admin termination records independent outcomes for all provider combinations and retries", async () => {
  stopFailure = false; roomFailure = false; stopCalls = 0; roomCalls = 0;
  const fullSuccessRoom = await terminationFixture();
  const fullSuccess = await postAdmin(`/api/admin/meetings/${fullSuccessRoom}/terminate`);
  assert.equal(stopCalls, 1);
  assert.equal(roomCalls, 1);
  assert.deepEqual(fullSuccess.body.termination, { recordingStop: "succeeded", recordingStatus: "processing", roomTermination: "succeeded" });
  const fullSuccessEvent = await AdminAuditEvent.findOne({ targetId: fullSuccessRoom, action: "admin.meeting_terminated" }).lean();
  assert.equal(fullSuccessEvent?.outcome, "succeeded");

  stopFailure = true; roomFailure = false;
  const partialRoom = await terminationFixture();
  const partial = await postAdmin(`/api/admin/meetings/${partialRoom}/terminate`, 207);
  assert.equal(stopCalls, 2);
  assert.equal(roomCalls, 2);
  assert.equal(partial.body.termination.recordingStop, "failed");
  assert.equal(partial.body.termination.roomTermination, "succeeded");
  assert.equal((await Meeting.findOne({ roomId: partialRoom }))?.status, "ended");
  const partialEvent = await AdminAuditEvent.findOne({ targetId: partialRoom, action: "admin.meeting_termination_partial" }).lean();
  assert.equal(partialEvent?.outcome, "partially_succeeded");
  assert.equal(JSON.stringify(partialEvent).includes("private recording provider detail"), false);
  stopFailure = false;
  const retried = await postAdmin(`/api/admin/meetings/${partialRoom}/terminate`);
  assert.equal(stopCalls, 3);
  assert.equal(roomCalls, 2);
  assert.deepEqual(retried.body.termination, { recordingStop: "succeeded", recordingStatus: "processing", roomTermination: "already_ended" });
  const operationIds = await AdminAuditEvent.find({ targetId: partialRoom, action: { $in: ["admin.meeting_termination_partial", "admin.meeting_terminated"] } }).distinct("operationId");
  assert.equal(operationIds.length, 2);
  for (const operationId of operationIds) assert.equal(await AdminAuditEvent.countDocuments({ targetId: partialRoom, operationId, action: { $in: ["admin.meeting_termination_partial", "admin.meeting_terminated", "admin.meeting_termination_failed"] } }), 1);

  stopFailure = false; roomFailure = true;
  const roomFailed = await terminationFixture();
  await postAdmin(`/api/admin/meetings/${roomFailed}/terminate`, 503);
  const roomFailureEvent = await AdminAuditEvent.findOne({ targetId: roomFailed, action: "admin.meeting_termination_failed" }).lean();
  assert.equal(roomFailureEvent?.after && (roomFailureEvent.after as { recordingStop: string }).recordingStop, "succeeded");
  assert.equal((roomFailureEvent?.after as { roomTermination: string }).roomTermination, "failed");
  assert.equal((await Meeting.findOne({ roomId: roomFailed }))?.status, "ending");
  roomFailure = false;
  await postAdmin(`/api/admin/meetings/${roomFailed}/terminate`);

  stopFailure = true; roomFailure = true;
  const bothFailed = await terminationFixture();
  await postAdmin(`/api/admin/meetings/${bothFailed}/terminate`, 503);
  const bothFailureEvent = await AdminAuditEvent.findOne({ targetId: bothFailed, action: "admin.meeting_termination_failed" }).lean();
  assert.equal((bothFailureEvent?.after as { recordingStop: string }).recordingStop, "failed");
  assert.equal((bothFailureEvent?.after as { roomTermination: string }).roomTermination, "failed");
  stopFailure = false; roomFailure = false;
});

test("a concurrent Admin request cannot claim success while another termination is in progress", async () => {
  let unblock!: () => void, entered!: () => void;
  roomGate = new Promise<void>(resolve => { unblock = resolve; });
  const atRoomProvider = new Promise<void>(resolve => { entered = resolve; });
  roomEntered = entered;
  const roomId = await terminationFixture(false);
  const firstRequest = postAdmin(`/api/admin/meetings/${roomId}/terminate`);
  try {
    await atRoomProvider;
    const concurrent = await postAdmin(`/api/admin/meetings/${roomId}/terminate`, 503);
    assert.ok(["MEETING_BUSY", "MEETING_END_RETRY"].includes(concurrent.body.code));
    const concurrentAudit = await AdminAuditEvent.findOne({ targetId: roomId, action: "admin.meeting_termination_failed" }).lean();
    assert.equal(concurrentAudit?.errorCode, concurrent.body.code);
    assert.equal(concurrentAudit?.after, null);
  } finally {
    unblock();
    roomGate = undefined;
  }
  const first = await firstRequest;
  assert.equal(first.status, 200);
  assert.equal(first.body.termination.roomTermination, "succeeded");
  assert.equal(await AdminAuditEvent.countDocuments({ targetId: roomId, action: "admin.meeting_terminated", outcome: "succeeded" }), 1);
});
