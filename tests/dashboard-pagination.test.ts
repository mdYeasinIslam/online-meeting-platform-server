import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createAppCopy } from "../src/updated/AppCopy.js";
import { readConfig } from "../src/app/config/env.js";
import { hashPassword } from "../src/app/modules/auth/password.js";
import { User } from "../src/app/modules/user/user.model.js";
import { Meeting } from "../src/app/modules/meeting/meeting.model.js";
import { MeetingAttendance } from "../src/app/modules/meeting/attendance.model.js";
import { RecordingCopy } from "../src/app/modules/meeting/updated/recording.modelCopy.js";
import { AdminAuditEvent } from "../src/app/modules/admin/admin-audit.model.js";
import { attendanceSummary } from "../src/app/shared/dashboard-data.js";

const origin = "http://localhost:3000";
let database: MongoMemoryServer, store: MongoStore, adminStore: MongoStore;
let app: ReturnType<typeof createAppCopy>;
let admin: ReturnType<typeof request.agent>, user: ReturnType<typeof request.agent>, outsider: ReturnType<typeof request.agent>;
let userId: string, otherId: string;
const at = new Date("2026-01-01T00:00:00Z");
before(async () => {
  database = await MongoMemoryServer.create();
  const mongoUri = database.getUri("dashboard_pagination");
  await mongoose.connect(mongoUri);
  await Promise.all([User.init(), Meeting.init(), MeetingAttendance.init(), RecordingCopy.init(), AdminAuditEvent.init()]);
  const passwordHash = await hashPassword("dashboard test password");
  const [root, member, other] = await User.create([
    { email: "admin@example.com", displayName: "Admin", role: "admin", passwordHash },
    { email: "user@example.com", displayName: "User", passwordHash },
    { email: "other@example.com", displayName: "Other", passwordHash },
  ]);
  userId = member.id; otherId = other.id;
  await User.insertMany(Array.from({ length: 41 }, (_, i) => ({ email: `search+${i}@example.com`, displayName: "Search [literal]", role: "user", status: "disabled", createdAt: at })));
  const hosted = Array.from({ length: 23 }, (_, i) => ({ roomId: `hosted-${i}`, title: `Hosted ${i}`, hostUserId: member._id, status: "active", createdAt: at }));
  const attended = Array.from({ length: 501 }, (_, i) => ({ roomId: `attended-${i}`, title: `Attended ${i}`, hostUserId: other._id, status: "ended", createdAt: at }));
  await Meeting.insertMany([...hosted, ...attended, { roomId: "private", title: "Private", hostUserId: other._id, status: "active" }, { roomId: "historical", title: "Historical unknown", hostUserId: member._id, status: "ended", createdAt: at }]);
  const interval = (meetingId: string, identity: string, accountId: string | null = null) => ({ meetingId, participantIdentity: identity, userId: accountId, participantType: accountId ? "authenticated" : "guest", displayName: identity, joinedAt: at, joinedEventId: `${meetingId}-${identity}`, incomplete: true });
  await MeetingAttendance.insertMany([
    ...attended.flatMap(m => [interval(m.roomId, userId, userId), interval(m.roomId, `guest-${m.roomId}`)]),
    ...hosted.map(m => interval(m.roomId, `guest-${m.roomId}`)),
    interval("private", "private-guest"),
    { ...interval("attended-0", userId, userId), joinedEventId: "reconnect", joinedAt: new Date(at.getTime() + 1000) },
  ]);
  await RecordingCopy.insertMany(Array.from({ length: 25 }, (_, i) => ({ roomId: `recording-${i}`, hostUserId: i < 23 ? userId : otherId, title: `Recording ${i}`, status: "completed", open: false, consents: [], objectKey: `private/object-${i}`, createdAt: at })));
  await AdminAuditEvent.insertMany(Array.from({ length: 25 }, (_, i) => ({ action: "admin.test", actorUserId: root.id, targetType: "meeting", targetId: `audit-${i}`, outcome: "succeeded", createdAt: at })));
  const config = readConfig({ NODE_ENV: "test", MONGODB_URI: mongoUri, SESSION_SECRET: "user-session-secret-at-least-32-characters", ADMIN_SESSION_SECRET: "admin-session-secret-at-least-32-characters", ADMIN_EMAILS: "admin@example.com", FRONTEND_URL: origin });
  store = MongoStore.create({ mongoUrl: mongoUri, collectionName: "sessions" });
  adminStore = MongoStore.create({ mongoUrl: mongoUri, collectionName: "admin_sessions" });
  app = createAppCopy(config, store, undefined, undefined, undefined, adminStore);
  admin = request.agent(app); user = request.agent(app); outsider = request.agent(app);
  for (const [agent, prefix, email] of [[admin, "/api/admin/auth", root.email], [user, "/api/auth", member.email], [outsider, "/api/auth", other.email]] as const) {
    const csrf = (await agent.get(`${prefix}/csrf`).expect(200)).body.csrfToken;
    await agent.post(`${prefix}/login`).set("Origin", origin).set("X-CSRF-Token", csrf).send({ email, password: "dashboard test password" }).expect(200);
  }
});
after(async () => { await store?.close(); await adminStore?.close(); await mongoose.disconnect(); await database?.stop(); });

test("Admin lists paginate with deterministic tie ordering and accurate metadata", async () => {
  for (const endpoint of ["users", "meetings", "participants", "recordings", "activity"]) {
    const first = (await admin.get(`/api/admin/${endpoint}?page=1`).expect(200)).body;
    const second = (await admin.get(`/api/admin/${endpoint}?page=2`).expect(200)).body;
    assert.equal(first.pageSize, 8); assert.equal(first.page, 1); assert.equal(second.page, 2);
    assert.equal(first.items.length, 8); assert.ok(second.items.length > 0); assert.equal(first.hasMore, true);
    assert.equal(first.total, second.total);
    const id = (row: Record<string, string>) => row.id ?? row._id ?? row.roomId;
    const ids = new Set(first.items.map(id));
    assert.ok(second.items.every((row: Record<string, string>) => !ids.has(id(row))), endpoint);
    const again = (await admin.get(`/api/admin/${endpoint}?page=2`).expect(200)).body;
    assert.deepEqual(second.items.map(id), again.items.map(id));
    const last = (await admin.get(`/api/admin/${endpoint}?page=${Math.ceil(first.total / 8)}`).expect(200)).body;
    assert.equal(last.hasMore, false);
  }
});

test("Admin supported search/role/status/meeting filters persist across pages", async () => {
  for (const page of [1, 2, 3]) {
    const result = (await admin.get("/api/admin/users").query({ search: "[literal]", role: "user", status: "disabled", page }).expect(200)).body;
    assert.equal(result.total, 41); assert.equal(result.items.length, page === 3 ? 8 : 8);
    assert.ok(result.items.every((row: { status: string; role: string }) => row.status === "disabled" && row.role === "user"));
  }
  const active = (await admin.get("/api/admin/meetings?status=active&page=2").expect(200)).body;
  assert.equal(active.total, 24); assert.equal(active.items.length, 8); assert.ok(active.items.every((row: { status: string }) => row.status === "active"));
  const participants = (await admin.get("/api/admin/participants?meetingId=attended-0").expect(200)).body;
  assert.equal(participants.total, 3); assert.ok(participants.items.every((row: { meetingId: string }) => row.meetingId === "attended-0"));
  const empty = (await admin.get("/api/admin/users?search=does-not-exist").expect(200)).body;
  assert.equal(empty.total, 0); assert.deepEqual(empty.items, []); assert.equal(empty.hasMore, false);
  await admin.get("/api/admin/meetings?page=0").expect(400);
});

test("User meeting history paginates hosted and attended meetings without reconnect duplication", async () => {
  const hosted = (await user.get("/api/dashboard/meetings?type=hosted&page=2").expect(200)).body;
    assert.equal(hosted.total, 24); assert.equal(hosted.pageSize, 8); assert.equal(hosted.meetings.length, 8); assert.equal(hosted.hasMore, true);
  assert.ok(hosted.meetings.every((row: { type: string }) => row.type === "hosted"));
  const attended = (await user.get("/api/dashboard/meetings?type=attended&page=63").expect(200)).body;
  assert.equal(attended.total, 501); assert.equal(attended.meetings.length, 5); assert.equal(attended.hasMore, false);
  assert.ok(attended.meetings.some((row: { roomId: string }) => row.roomId === "attended-0"));
  const exactPage = (await user.get("/api/dashboard/meetings?type=attended&page=25").expect(200)).body;
  assert.equal(exactPage.meetings.length, 8); assert.equal(exactPage.hasMore, true);
});

test("User meeting details enforce ownership and paginate participant sessions", async () => {
  const details = (await user.get("/api/dashboard/meetings/hosted-0?page=1").expect(200)).body;
  assert.equal(details.meeting.roomId, "hosted-0");
  assert.equal(details.meeting.host.displayName, "User");
  assert.equal(details.pageSize, 8);
  assert.equal(details.participants.length, 1);
  assert.equal(details.totalParticipants, 1);
  assert.equal(details.participantSessions, 1);
  assert.equal(details.participantCounts.guest, 1);
  assert.equal(details.recording, null);
  await user.get("/api/dashboard/meetings/private").expect(404);
});

test("meeting details count unique authenticated people, guests and reconnect sessions accurately", async () => {
  const meetings = [
    { roomId: "details-authenticated", hostUserId: userId, status: "ended", title: "Authenticated", maxParticipants: 10, createdAt: at, startedAt: at, endedAt: new Date(at.getTime() + 3_600_000) },
    { roomId: "details-guest", hostUserId: userId, status: "ended", title: "Guest", maxParticipants: 10, createdAt: at, startedAt: at, endedAt: new Date(at.getTime() + 3_600_000) },
    { roomId: "details-host-absent", hostUserId: userId, status: "ended", title: "Host absent", maxParticipants: 10, createdAt: at, startedAt: at, endedAt: new Date(at.getTime() + 3_600_000) },
  ];
  await Meeting.insertMany(meetings);
  const session = (meetingId: string, identity: string, accountId: string | null, suffix: string) => ({
    meetingId, participantIdentity: identity, userId: accountId,
    participantType: accountId ? "authenticated" as const : "guest" as const,
    displayName: identity, joinedAt: new Date(at.getTime() + Number(suffix) * 1000),
    joinedEventId: `${meetingId}-${identity}-${suffix}`, leftAt: new Date(at.getTime() + 60_000), durationSeconds: 60,
  });
  await MeetingAttendance.insertMany([
    session("details-authenticated", userId, userId, "1"),
    session("details-authenticated", otherId, otherId, "2"),
    session("details-guest", userId, userId, "1"),
    session("details-guest", otherId, otherId, "2"),
    session("details-guest", otherId, otherId, "3"),
    session("details-guest", "guest-identity", null, "4"),
    // The meeting host is not counted unless a real attendance interval exists.
    session("details-host-absent", otherId, otherId, "5"),
  ]);

  const authenticated = (await user.get("/api/dashboard/meetings/details-authenticated").expect(200)).body;
  assert.equal(authenticated.totalParticipants, 2);
  assert.equal(authenticated.participantSessions, 2);
  assert.deepEqual(authenticated.participantCounts, { authenticated: 2 });
  assert.equal(authenticated.meeting.startedAt, at.toISOString());
  assert.equal(authenticated.meeting.endedAt, meetings[0]!.endedAt.toISOString());

  const guestAndReconnect = (await user.get("/api/dashboard/meetings/details-guest").expect(200)).body;
  assert.equal(guestAndReconnect.totalParticipants, 3);
  assert.equal(guestAndReconnect.participantSessions, 4);
  assert.deepEqual(guestAndReconnect.participantCounts, { authenticated: 2, guest: 1 });
  const reconnect = guestAndReconnect.participants.find((row: { displayName: string; joinedAt: string }) => row.displayName === otherId && row.joinedAt !== at.toISOString());
  assert.equal(reconnect.sessionCount, 2);
  assert.equal(reconnect.email, "other@example.com");

  const hostAbsent = (await outsider.get("/api/dashboard/meetings/details-host-absent").expect(200)).body;
  assert.equal(hostAbsent.totalParticipants, 1);
  assert.equal(hostAbsent.participantSessions, 1);
  assert.deepEqual(hostAbsent.participantCounts, { authenticated: 1 });
  await MeetingAttendance.deleteMany({ meetingId: { $in: meetings.map(meeting => meeting.roomId) } });
  await Meeting.deleteMany({ roomId: { $in: meetings.map(meeting => meeting.roomId) } });
});

test("User participants include history beyond 500 intervals and hosted meetings, with server pagination", async () => {
  const seen = new Set<string>();
  for (let page = 1; page <= 66; page++) {
    const result = (await user.get(`/api/dashboard/participants?page=${page}`).expect(200)).body;
    assert.equal(result.total, 524); assert.equal(result.pageSize, 8);
    assert.equal(result.items.length, page === 66 ? 4 : 8);
    assert.equal(result.hasMore, page < 66);
    for (const item of result.items) { assert.ok(!seen.has(item.id)); seen.add(item.id); assert.notEqual(item.meetingId, "private"); assert.equal(item.durationSeconds, null); }
  }
  assert.equal(seen.size, 524);
  const last = (await user.get("/api/dashboard/participants?page=66").expect(200)).body;
  assert.ok(last.items.some((item: { meetingId: string }) => item.meetingId === "attended-0"));
  const overview = (await user.get("/api/dashboard/overview").expect(200)).body;
  assert.equal(overview.counts.participants, 524); assert.equal(overview.counts.attendedMeetings, 501);
});

test("User authorization ignores client user IDs and recording pages expose only owned safe DTOs", async () => {
  for (const endpoint of ["/api/dashboard/meetings", "/api/dashboard/participants", "/api/recordings"]) {
    const baseline = (await user.get(endpoint).expect(200)).body;
    assert.deepEqual((await user.get(endpoint).query({ userId: otherId }).expect(200)).body, baseline);
    await request(app).get(endpoint).expect(401);
  }
  const recordings = (await user.get("/api/recordings?page=2").expect(200)).body;
  assert.equal(recordings.total, 23); assert.equal(recordings.recordings.length, 8); assert.equal(recordings.hasMore, true);
  assert.doesNotMatch(JSON.stringify(recordings), /objectKey|private\/object|signedUrl|consents|passwordHash/);
  const attended = (await outsider.get("/api/dashboard/meetings?type=attended").expect(200)).body;
  assert.equal(attended.total, 0);
  await user.get("/api/admin/users").expect(401);
});

test("Historical missing attendance is unavailable; observed intervals do not imply complete coverage", async () => {
  const userRows = (await user.get("/api/dashboard/meetings").expect(200)).body.meetings;
  const historical = userRows.find((row: { roomId: string }) => row.roomId === "historical");
  assert.equal(historical.participantCount, null);
  assert.deepEqual(historical.attendance, { state: "unavailable", coverage: "unknown", intervalCount: null });
  const adminRows = (await admin.get("/api/admin/meetings?status=ended").expect(200)).body.items;
  assert.deepEqual(adminRows.find((row: { roomId: string }) => row.roomId === "historical").attendance, historical.attendance);
  const observed = userRows.find((row: { roomId: string }) => row.roomId !== "historical");
  assert.deepEqual(observed.attendance, { state: "available", coverage: "unknown", intervalCount: 1 });
  const details = (await user.get("/api/dashboard/meetings/historical?page=1").expect(200)).body;
  assert.deepEqual(details.attendance, { state: "unavailable", coverage: "unknown" });
  assert.equal(details.totalParticipants, null);
  assert.equal(details.participantSessions, null);
  assert.equal(details.participantCounts, null);
});

test("Confirmed zero requires explicit complete coverage; unknown empty history never claims zero", () => {
  assert.deepEqual(attendanceSummary(0, "complete"), { state: "confirmed_zero", coverage: "complete", intervalCount: 0 });
  assert.deepEqual(attendanceSummary(0), { state: "unavailable", coverage: "unknown", intervalCount: null });
  assert.deepEqual(attendanceSummary(2), { state: "available", coverage: "unknown", intervalCount: 2 });
});
