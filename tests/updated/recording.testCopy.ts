import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import mongoose from "mongoose";
import request from "supertest";
import MongoStore from "connect-mongo";
import { MongoMemoryServer } from "mongodb-memory-server";
import { EgressStatus, type EgressInfo } from "livekit-server-sdk";
import { createAppCopy } from "../../src/updated/AppCopy.js";
import { readConfig } from "../../src/app/config/env.js";
import { Meeting } from "../../src/app/modules/meeting/meeting.model.js";
import { User } from "../../src/app/modules/user/user.model.js";
import { JoinRequestCopy } from "../../src/app/modules/meeting/updated/join-request.modelCopy.js";
import { RecordingBudgetCopy, RecordingCopy, RecordingDailyBudgetCopy } from "../../src/app/modules/meeting/updated/recording.modelCopy.js";
import { deleteAllObjectVersionsCopy, egressResultCopy } from "../../src/app/modules/meeting/updated/recording-providerCopy.js";
import { RecordingServiceCopy } from "../../src/app/modules/meeting/updated/recording-serviceCopy.js";
import { quotaIsCurrentCopy, readRecordingConfigCopy } from "../../src/app/modules/meeting/updated/recording-configCopy.js";
import type { EgressResultCopy, RecordingProviderCopy } from "../../src/app/modules/meeting/updated/recording-providerCopy.js";

let hostId: string;
let memberId: string;
const origin = "http://localhost:3000";
let db: MongoMemoryServer;
let store: MongoStore;
let service: RecordingServiceCopy;
let app: ReturnType<typeof createAppCopy>;
let hostAgent: ReturnType<typeof request.agent>;
let memberAgent: ReturnType<typeof request.agent>;
let people: string[];
let startCalls = 0;
let headFails = false;
let headFailuresRemaining = 0;
let headContentType = "video/mp4";
let deleteFailure: Error | null = null;
let deleteBeforeFailure = false;
const quota = () => readRecordingConfigCopy({ RECORDING_ENABLED: "true", RECORDING_LIVEKIT_PLAN: "build", RECORDING_B2_PRIVATE_BUCKET_VERIFIED: "true", RECORDING_B2_ZERO_DOLLAR_CAPS_VERIFIED: "true", RECORDING_QUOTA_VERIFIED_AT: new Date().toISOString(), RECORDING_LIVEKIT_REMAINING_SECONDS: "3600", RECORDING_B2_REMAINING_BYTES: "10000000000", RECORDING_B2_REMAINING_DOWNLOAD_BYTES: "1000000000", RECORDING_B2_REMAINING_CLASS_B: "2500", RECORDING_B2_REMAINING_CLASS_C: "2500", B2_BUCKET: "video-conference", B2_REGION: "us-east-005", B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com", B2_APPLICATION_KEY_ID: "test", B2_APPLICATION_KEY: "test" })!;
const jobs = new Map<string, EgressResultCopy>();
const provider: RecordingProviderCopy = {
  async participants() { return people; },
  async start(roomId, key) { startCalls++; const result = { id: randomUUID(), roomId, status: "recording" as const, file: { key, size: 0, duration: 0, startedAt: null, endedAt: null } }; jobs.set(result.id, result); return result; },
  async list(roomId) { return [...jobs.values()].filter(job => job.roomId === roomId); },
  async stop(id) { return jobs.get(id)!; },
  async head() { if (headFails || headFailuresRemaining > 0) { headFailuresRemaining--; throw new Error("object not visible yet"); } return { size: 389560, contentType: headContentType }; },
  async url() { return "https://private.invalid/signed"; },
  async delete(_key, beforeListPage, onVersionDeleted) {
    await beforeListPage();
    if (deleteFailure && deleteBeforeFailure) throw deleteFailure;
    if (deleteFailure) { await onVersionDeleted?.(); throw deleteFailure; }
    await onVersionDeleted?.();
  },
};

before(async () => {
  db = await MongoMemoryServer.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY || (existsSync("/usr/bin/mongod") ? "/usr/bin/mongod" : undefined) }, instance: { ip: "127.0.0.1" } });
  await mongoose.connect(db.getUri("recording-phase-r12"));
  await Promise.all([User.init(), Meeting.init(), JoinRequestCopy.init(), RecordingCopy.init(), RecordingBudgetCopy.init(), RecordingDailyBudgetCopy.init()]);
  service = new RecordingServiceCopy(quota(), provider);
  const config = readConfig({ NODE_ENV: "test", MONGODB_URI: db.getUri("recording-phase-r12"), SESSION_SECRET: "recording-test-session-secret-long-enough", FRONTEND_URL: origin, LIVEKIT_URL: "wss://livekit.example.test", LIVEKIT_API_KEY: "test-key", LIVEKIT_API_SECRET: "test-livekit-secret-at-least-32-characters" });
  store = MongoStore.create({ mongoUrl: db.getUri("recording-phase-r12") });
  app = createAppCopy(config, store, { async createRoom() { return { maxParticipants: 20 }; }, async listParticipants() { return []; } }, { async deleteRoom() {} }, service);
  hostAgent = request.agent(app); memberAgent = request.agent(app);
  const register = async (agent: typeof hostAgent, name: string) => {
    const response = await apiPost(agent, "/api/auth/register", { email: `${randomUUID()}@example.test`, displayName: name, password: "temporary password 123" });
    assert.equal(response.status, 201);
    return response.body.user.id as string;
  };
  hostId = await register(hostAgent, "Host");
  memberId = await register(memberAgent, "Member");
});
beforeEach(async () => {
  await Promise.all([Meeting.deleteMany({}), JoinRequestCopy.deleteMany({}), RecordingCopy.deleteMany({}), RecordingBudgetCopy.deleteMany({}), RecordingDailyBudgetCopy.deleteMany({})]);
  people = [hostId]; startCalls = 0; headFails = false; headFailuresRemaining = 0; headContentType = "video/mp4"; deleteFailure = null; deleteBeforeFailure = false; jobs.clear();
});
after(async () => { service?.close(); await store?.close(); await mongoose.disconnect(); await db?.stop(); });

async function apiPost(agent: ReturnType<typeof request.agent>, path: string, body: object = {}) {
  const csrf = await agent.get("/api/auth/csrf");
  return agent.post(path).set("Origin", origin).set("X-CSRF-Token", csrf.body.csrfToken).send(body);
}

test("optional recording configuration fails closed and rejects stale quota verification", () => {
  assert.equal(readRecordingConfigCopy({}), undefined);
  assert.equal(readRecordingConfigCopy({ RECORDING_ENABLED: "true" }), undefined);
  assert.equal(quotaIsCurrentCopy({ ...quota(), RECORDING_QUOTA_VERIFIED_AT: new Date(Date.now() - 86_400_001).toISOString() }), false);
});

test("LiveKit completed singleton result.file is parsed when fileResults is empty", () => {
  const key = "recordings/host/room/recording.mp4";
  const info = { egressId: "egress-legacy-result", roomName: "room", status: EgressStatus.EGRESS_COMPLETE, fileResults: [], request: { case: "roomComposite", value: { output: { case: "file", value: { filepath: key } } } }, result: { case: "file", value: { filename: key, location: "private location omitted", size: 389560n, duration: 23_775_669_979n, startedAt: 1_796_323_613_227_374_325n, endedAt: 1_796_323_637_003_044_304n } } } as unknown as EgressInfo;
  const parsed = egressResultCopy(info);
  assert.equal(parsed.status, "completed");
  assert.deepEqual(parsed.file, { key, size: 389560, duration: 23.775669979, startedAt: new Date(1_796_323_613_227), endedAt: new Date(1_796_323_637_003) });
});

test("completed Egress without a file result is never converted to a zero-byte MP4", () => {
  const result = egressResultCopy({
    egressId: "empty", roomName: "room", status: EgressStatus.EGRESS_COMPLETE,
    fileResults: [],
    request: { case: "roomComposite", value: { output: { case: "file", value: { filepath: "recordings/expected.mp4" } } } },
    result: { case: undefined },
  } as unknown as EgressInfo);
  assert.equal(result.status, "completed");
  assert.equal(result.file, undefined);
});

test("host starts directly after notice; unacknowledged admitted participant blocks capture", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Regression", recordingNoticeAcknowledgedAt: new Date() });
  const member = new mongoose.Types.ObjectId().toString();
  people = [hostId, member];
  await JoinRequestCopy.create({ meetingId: roomId, participantIdentity: member, userId: member, displayName: "Member", participantType: "authenticated", status: "accepted", expiresAt: new Date(Date.now() + 60000) });
  await assert.rejects(service.start(roomId, hostId), /acknowledge the recording notice/i);
  assert.equal(startCalls, 0);
  await JoinRequestCopy.updateOne({ meetingId: roomId, participantIdentity: member }, { $set: { recordingNoticeAcknowledgedAt: new Date() } });
  const row = await service.start(roomId, hostId);
  assert.equal(row.status, "recording");
  assert.equal(startCalls, 1);
  await assert.rejects(service.start(roomId, new mongoose.Types.ObjectId().toString()), /Only the meeting host/i);
});

test("moderation rejects anonymous, nonhost, host-self and cross-meeting targets before provider access", async () => {
  const roomId = randomUUID(), otherRoomId = randomUUID();
  await Promise.all([Meeting.create({ roomId, hostUserId: hostId }), Meeting.create({ roomId: otherRoomId, hostUserId: hostId })]);
  await JoinRequestCopy.create({ meetingId: otherRoomId, participantIdentity: memberId, userId: memberId, displayName: "Member", participantType: "authenticated", status: "accepted", expiresAt: new Date(Date.now() + 60000) });
  const path = `/api/meetings/${roomId}/moderation`;
  const anonymous = request.agent(app);
  assert.equal((await apiPost(anonymous, path, { identity: memberId, action: "remove" })).status, 401);
  assert.equal((await apiPost(hostAgent, path, { identity: memberId, action: "remove" })).status, 404);
  await JoinRequestCopy.create({ meetingId: roomId, participantIdentity: memberId, userId: memberId, displayName: "Member", participantType: "authenticated", status: "accepted", expiresAt: new Date(Date.now() + 60000) });
  assert.equal((await apiPost(memberAgent, path, { identity: memberId, action: "remove" })).status, 403);
  assert.equal((await apiPost(hostAgent, path, { identity: hostId, action: "remove" })).status, 400);
  assert.equal((await apiPost(hostAgent, path, { identity: memberId, action: "remove" })).status, 404);
  assert.equal(startCalls, 0);
});

test("stop finalization remains processing until exact MP4 metadata is verified in B2", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Regression", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  const complete = { id: row.egressId!, roomId, status: "completed" as const, file: { key: row.objectKey, size: 389560, duration: 23.775669979, startedAt: new Date(Date.now() - 24000), endedAt: new Date() } };
  headFails = true;
  await service.apply(row, complete);
  assert.equal(row.status, "processing");
  assert.equal(row.open, true);
  headFails = false;
  row.lastHeadAttemptAt = new Date(Date.now() - 2000);
  await service.apply(row, complete);
  assert.equal(row.status, "completed");
  assert.equal(row.open, false);
  assert.equal(row.sizeBytes, 389560);
});

test("transient HEAD failures remain processing and complete after a later retry", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Transient", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  const complete = { id: row.egressId!, roomId, status: "completed" as const, file: { key: row.objectKey, size: 389560, duration: 10, startedAt: new Date(), endedAt: new Date() } };
  headFailuresRemaining = 1;
  await service.apply(row, complete);
  assert.equal(row.status, "processing");
  row.lastHeadAttemptAt = new Date(Date.now() - 60_000);
  await service.apply(row, complete);
  assert.equal(row.status, "completed");
});

test("octet-stream storage is accepted when the verified size matches", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Octet", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  headContentType = "application/octet-stream";
  await service.apply(row, { id: row.egressId!, roomId, status: "completed", file: { key: row.objectKey, size: 389560, duration: 10, startedAt: new Date(), endedAt: new Date() } });
  assert.equal(row.status, "completed");
});

test("storage size mismatch fails without accepting the recording", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Mismatch", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  provider.head = async () => ({ size: 1, contentType: "video/mp4" });
  await service.apply(row, { id: row.egressId!, roomId, status: "completed", file: { key: row.objectKey, size: 389560, duration: 10, startedAt: new Date(), endedAt: new Date() } });
  assert.equal(row.status, "failed");
  assert.match(row.failure ?? "", /content length mismatch/i);
  provider.head = async () => ({ size: 389560, contentType: headContentType });
});

test("finalization window expiry marks an unverifiable recording failed", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Timeout", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  row.finalizationStartedAt = new Date(Date.now() - 11 * 60_000);
  await row.save();
  headFails = true;
  await service.apply(row, { id: row.egressId!, roomId, status: "completed", file: { key: row.objectKey, size: 389560, duration: 10, startedAt: new Date(), endedAt: new Date() } });
  assert.equal(row.status, "failed");
  assert.match(row.failure ?? "", /timed out|verification failed/i);
});

test("failed uploaded recording can be recovered idempotently after B2 verification", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Recovery", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  row.status = "failed";
  row.open = false;
  row.globalSlot = undefined;
  row.providerFileKey = row.objectKey;
  row.providerFileSize = 389560;
  row.providerDurationSeconds = 23.7;
  row.failure = "Private MP4 verification failed: timeout";
  await row.save();
  const recovered = await service.recoverFailed(String(row._id), hostId);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.sizeBytes, 389560);
  assert.equal((await service.recoverFailed(String(row._id), hostId)).status, "completed");
});

test("a participant joining during capture must acknowledge the notice; admission alone is not consent", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Notice", recordingNoticeAcknowledgedAt: new Date() });
  const recording = await service.start(roomId, hostId);
  const member = new mongoose.Types.ObjectId().toString();
  await assert.rejects(service.beforeJoin(roomId, member), /acknowledge the recording notice/i);
  assert.equal(recording.open, true);
  const admission = await JoinRequestCopy.create({ meetingId: roomId, participantIdentity: member, userId: member, displayName: "Member", participantType: "authenticated", status: "accepted", recordingNoticeAcknowledgedAt: new Date(), expiresAt: new Date(Date.now() + 60000) });
  assert.ok(admission.recordingNoticeAcknowledgedAt);
  await service.beforeJoin(roomId, member);
  assert.equal(recording.open, true);
});

test("B2 deletion walks exact-key versions and delete markers across pages", async () => {
  const key = "recordings/owner/meeting/file.mp4";
  const removed: string[] = [], markers: (string | undefined)[] = [];
  let page = 0;
  await deleteAllObjectVersionsCopy(key, async cursor => {
    markers.push(cursor.KeyMarker);
    page++;
    return page === 1 ? { Versions: [{ Key: key, VersionId: "v1" }, { Key: `${key}.other`, VersionId: "ignore" }], IsTruncated: true, NextKeyMarker: key, NextVersionIdMarker: "v1" } : { DeleteMarkers: [{ Key: key, VersionId: "marker" }] };
  }, async version => { removed.push(version); }, async () => {});
  assert.deepEqual(removed, ["v1", "marker"]);
  assert.deepEqual(markers, [undefined, key]);
});

test("storage deletion maps provider errors to a retryable 502 and resets deleting before first version", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Delete failure", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  row.status = "completed";
  row.open = false;
  row.sizeBytes = 389560;
  row.deleting = false;
  await row.save();
  const providerError = Object.assign(new Error("access denied"), { name: "AccessDenied", Code: "AccessDenied", $metadata: { httpStatusCode: 403 } });
  deleteFailure = providerError;
  deleteBeforeFailure = true;
  await assert.rejects(service.deleteRecording(row), (error: unknown) => {
    assert.equal((error as { status: number }).status, 502);
    assert.equal((error as { code: string }).code, "RECORDING_STORAGE_DELETE_FAILED");
    return true;
  });
  assert.equal(row.deleting, false);
  assert.equal(row.deletedAt, null);
});

test("storage deletion keeps deleting state after a partial version deletion", async () => {
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: hostId, title: "Partial delete", recordingNoticeAcknowledgedAt: new Date() });
  const row = await service.start(roomId, hostId);
  row.status = "completed";
  row.open = false;
  row.sizeBytes = 389560;
  await row.save();
  deleteFailure = new Error("network failure after first delete");
  await assert.rejects(service.deleteRecording(row), /Could not delete the stored video/);
  assert.equal(row.deleting, true);
  assert.equal(row.deletedAt, null);
});
