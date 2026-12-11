import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createAppCopy } from "../../src/updated/AppCopy.js";
import { readConfig } from "../../src/app/config/env.js";
import { User } from "../../src/app/modules/user/user.model.js";
import { Meeting } from "../../src/app/modules/meeting/meeting.model.js";
import { JoinRequestCopy } from "../../src/app/modules/meeting/updated/join-request.modelCopy.js";

const origin = "http://localhost:3000";
let database: MongoMemoryServer;
let store: MongoStore;
let app: ReturnType<typeof createAppCopy>;
let host: ReturnType<typeof request.agent>;
let member: ReturnType<typeof request.agent>;
let anonymous: ReturnType<typeof request.agent>;
let hostId: string;
async function post(agent: ReturnType<typeof request.agent>, path: string, body = {}) {
  const csrf = await agent.get("/api/auth/csrf");
  return agent.post(path).set("Origin", origin).set("X-CSRF-Token", csrf.body.csrfToken).send(body);
}
before(async () => {
  database = await MongoMemoryServer.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY || (existsSync("/usr/bin/mongod") ? "/usr/bin/mongod" : undefined) } });
  const mongoUri = database.getUri("waiting-room");
  await mongoose.connect(mongoUri);
  await Promise.all([User.init(), Meeting.init(), JoinRequestCopy.init()]);
  store = MongoStore.create({ mongoUrl: mongoUri });
  const config = readConfig({ NODE_ENV: "test", MONGODB_URI: mongoUri, SESSION_SECRET: "waiting-room-test-session-secret-long-enough", FRONTEND_URL: origin, LIVEKIT_URL: "wss://livekit.example.test", LIVEKIT_API_KEY: "test-key", LIVEKIT_API_SECRET: "test-livekit-secret-at-least-32-characters" });
  app = createAppCopy(config, store, { async createRoom() { return { maxParticipants: 20 }; }, async listParticipants() { return []; } });
  host = request.agent(app); member = request.agent(app); anonymous = request.agent(app);
  const registered = await post(host, "/api/auth/register", { email: "waiting-host@example.com", displayName: "Meeting host", password: "temporary password 123" });
  assert.equal(registered.status, 201); hostId = registered.body.user.id;
  assert.equal((await post(member, "/api/auth/register", { email: "waiting-member@example.com", displayName: "Signed in member", password: "temporary password 123" })).status, 201);
});
after(async () => { await store?.close(); await mongoose.disconnect(); await database?.stop(); });

test("guest request is private, requires host approval, and receives scoped credentials only after acceptance", async () => {
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Public meeting" });
  assert.equal((await anonymous.get(`/api/meetings/${meeting.roomId}`)).status, 200);
  const requestKey = "a".repeat(64);
  const created = await post(anonymous, `/api/meetings/${meeting.roomId}/join-requests`, { displayName: "  Guest One  ", requestKey });
  assert.equal(created.status, 201); assert.equal(created.body.request.displayName, "Guest One");
  const duplicate = await post(anonymous, `/api/meetings/${meeting.roomId}/join-requests`, { displayName: "Guest One", requestKey });
  assert.equal(duplicate.status, 200); assert.equal(duplicate.body.request.id, created.body.request.id);
  assert.equal((await post(anonymous, `/api/meetings/${meeting.roomId}/token`)).status, 401);
  const requestId = created.body.request.id;
  assert.equal((await post(member, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/accept`)).status, 403);
  const pending = await host.get(`/api/meetings/${meeting.roomId}/join-requests/pending`).expect(200);
  assert.equal(pending.body.requests.length, 1); assert.equal(pending.body.requests[0].participantType, "guest");
  assert.equal((await member.get(`/api/meetings/${meeting.roomId}/join-requests/pending`)).status, 403);
  const statusBefore = await anonymous.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).set("X-Join-Secret", created.body.secret).expect(200);
  assert.equal(statusBefore.body.request.status, "pending"); assert.equal(statusBefore.body.credentials, undefined);
  assert.equal((await post(host, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/accept`)).status, 200);
  const notice = await post(anonymous, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/notice`, { recordingNoticeAcknowledged: true });
  assert.equal(notice.status, 200);
  assert.deepEqual(notice.body, { ok: true });
  assert.equal((await post(request.agent(app), `/api/meetings/${meeting.roomId}/join-requests/${requestId}/notice`, { recordingNoticeAcknowledged: true })).status, 403);
  const accepted = await anonymous.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).set("X-Join-Secret", created.body.secret).expect(200);
  assert.equal(accepted.body.request.status, "accepted"); assert.equal(accepted.body.credentials.roomId, meeting.roomId); assert.equal(typeof accepted.body.credentials.token, "string");
  assert.equal((await request.agent(app).get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).expect(403)).body.credentials, undefined);
  const payload = JSON.parse(Buffer.from(accepted.body.credentials.token.split(".")[1], "base64url").toString());
  assert.match(payload.sub, /^guest_/); assert.equal(payload.name, "Guest One");
});

test("authenticated participants cannot use the legacy token endpoint until approval; rejection is terminal", async () => {
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Approval required" });
  const created = await post(member, `/api/meetings/${meeting.roomId}/join-requests`, {});
  assert.equal(created.status, 201);
  assert.equal((await post(member, `/api/meetings/${meeting.roomId}/token`)).status, 403);
  const requestId = created.body.request.id;
  assert.equal((await post(host, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/reject`)).status, 200);
  const state = await member.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).expect(200);
  assert.equal(state.body.request.status, "rejected"); assert.equal(state.body.credentials, undefined);
  assert.equal((await post(member, `/api/meetings/${meeting.roomId}/token`)).status, 403);
  assert.equal((await post(host, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/accept`)).status, 409);
});

test("guest names are validated and host credentials remain immediately available", async () => {
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Host access" });
  const requestKey = "b".repeat(64);
  assert.equal((await post(anonymous, `/api/meetings/${meeting.roomId}/join-requests`, { displayName: "  ", requestKey })).status, 400);
  assert.equal((await post(anonymous, `/api/meetings/${meeting.roomId}/join-requests`, { displayName: "x".repeat(51), requestKey })).status, 400);
  const hostRequest = await post(host, `/api/meetings/${meeting.roomId}/join-requests`, {});
  assert.equal(hostRequest.body.host, true);
  const token = await post(host, `/api/meetings/${meeting.roomId}/token`);
  assert.equal(token.status, 200); assert.equal(token.body.roomId, meeting.roomId);
});

test("accepted guest admission survives voluntary leave and login without changing identity or creating a second admission", async () => {
  const guest = request.agent(app);
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Guest rejoin" });
  const requestKey = "c".repeat(64);
  const created = await post(guest, `/api/meetings/${meeting.roomId}/join-requests`, {
    displayName: "Returning guest",
    requestKey,
    recordingNoticeAcknowledged: true,
  });
  assert.equal(created.status, 201);
  const requestId = created.body.request.id as string;
  const originalCookie = (created.headers["set-cookie"] as string[])
    .map(value => value.split(";", 1)[0])
    .join("; ");
  assert.equal((await post(host, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/accept`)).status, 200);

  const firstJoin = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`)
    .set("X-Join-Secret", created.body.secret).expect(200);
  const firstIdentity = JSON.parse(Buffer.from(firstJoin.body.credentials.token.split(".")[1], "base64url").toString()).sub;
  assert.match(firstIdentity, /^guest_/);

  // A new tab has no sessionStorage, but the same browser session cookie can recover the admission.
  const reopenedTab = await request(app)
    .get(`/api/meetings/${meeting.roomId}/join-requests/current`)
    .set("Cookie", originalCookie)
    .expect(200);
  assert.equal(reopenedTab.body.request.id, requestId);
  assert.equal(reopenedTab.body.request.status, "accepted");
  const rejoined = await request(app)
    .get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`)
    .set("Cookie", originalCookie)
    .expect(200);
  assert.equal(JSON.parse(Buffer.from(rejoined.body.credentials.token.split(".")[1], "base64url").toString()).sub, firstIdentity);

  // Login regenerates the session, but only the database-validated guest mapping is carried forward.
  assert.equal((await post(guest, "/api/auth/register", {
    email: "guest-rejoin@example.com",
    displayName: "Returning guest account",
    password: "temporary password 123",
  })).status, 201);
  const restoredAfterLogin = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/current`).expect(200);
  assert.equal(restoredAfterLogin.body.request.id, requestId);
  assert.equal(restoredAfterLogin.body.request.participantType, "guest");
  const reused = await post(guest, `/api/meetings/${meeting.roomId}/join-requests`, {
    recordingNoticeAcknowledged: true,
  });
  assert.equal(reused.status, 200);
  assert.equal(reused.body.reused, true);
  assert.equal(reused.body.request.id, requestId);
  assert.equal(reused.body.request.participantType, "guest");
  const authenticatedRejoin = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).expect(200);
  assert.equal(JSON.parse(Buffer.from(authenticatedRejoin.body.credentials.token.split(".")[1], "base64url").toString()).sub, firstIdentity);
  assert.equal(await JoinRequestCopy.countDocuments({ meetingId: meeting.roomId }), 1);

  // A different browser cannot claim the request using its ID alone.
  await request(app).get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).expect(403);
});

test("rejected guest admission cannot be restored or reused through its old secret", async () => {
  const guest = request.agent(app);
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Rejected guest" });
  const created = await post(guest, `/api/meetings/${meeting.roomId}/join-requests`, {
    displayName: "Rejected guest",
    requestKey: "d".repeat(64),
    recordingNoticeAcknowledged: true,
  });
  assert.equal(created.status, 201);
  const requestId = created.body.request.id as string;
  assert.equal((await post(host, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/reject`)).status, 200);
  const rejected = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`)
    .set("X-Join-Secret", created.body.secret).expect(200);
  assert.equal(rejected.body.request.status, "rejected");
  assert.equal(rejected.body.credentials, undefined);
  await post(guest, "/api/auth/register", {
    email: "rejected-rejoin@example.com",
    displayName: "Rejected guest account",
    password: "temporary password 123",
  });
  const afterAuthentication = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/current`).expect(200);
  assert.equal(afterAuthentication.body.request, null);
  const stillRejected = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`)
    .set("X-Join-Secret", created.body.secret).expect(200);
  assert.equal(stillRejected.body.request.status, "rejected");
  assert.equal(stillRejected.body.credentials, undefined);
});

test("pending guest admission restores after login and becomes joinable after host approval", async () => {
  const guest = request.agent(app);
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Pending guest restore" });
  const created = await post(guest, `/api/meetings/${meeting.roomId}/join-requests`, {
    displayName: "Pending guest",
    requestKey: "f".repeat(64),
  });
  assert.equal(created.status, 201);
  const requestId = created.body.request.id as string;
  await post(guest, "/api/auth/register", {
    email: "pending-rejoin@example.com",
    displayName: "Pending guest account",
    password: "temporary password 123",
  });
  const restored = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/current`).expect(200);
  assert.equal(restored.body.request.id, requestId);
  assert.equal(restored.body.request.status, "pending");
  assert.equal(await JoinRequestCopy.countDocuments({ meetingId: meeting.roomId }), 1);
  await post(host, `/api/meetings/${meeting.roomId}/join-requests/${requestId}/accept`);
  const admitted = await guest.get(`/api/meetings/${meeting.roomId}/join-requests/${requestId}`).expect(200);
  assert.equal(admitted.body.request.status, "accepted");
  assert.match(admitted.body.credentials.token, /^.+\..+\..+$/);
});

test("invalid admission decisions return a correlated 404", async () => {
  const priorFlag = process.env.ROUTE_404_DIAGNOSTICS;
  const originalInfo = console.info;
  const diagnostics: unknown[][] = [];
  process.env.ROUTE_404_DIAGNOSTICS = "1";
  console.info = (...args: unknown[]) => { diagnostics.push(args); };
  try {
  const meeting = await Meeting.create({ roomId: randomUUID(), hostUserId: hostId, title: "Invalid decision route" });
  const created = await post(anonymous, `/api/meetings/${meeting.roomId}/join-requests`, {
    displayName: "Waiting guest",
    requestKey: "e".repeat(64),
  });
  assert.equal(created.status, 201);
  const response = await post(host, `/api/meetings/${meeting.roomId}/join-requests/${created.body.request.id}/approve`);
  assert.equal(response.status, 404);
  assert.match(response.headers["x-request-id"], /^[0-9a-f-]{36}$/i);
  assert.equal(response.body.error, "Endpoint not found.");
  const diagnostic = diagnostics.find(([message]) => message === "[route 404 diagnostic]");
  assert.ok(diagnostic);
  assert.deepEqual(diagnostic[1], {
    requestId: response.headers["x-request-id"],
    method: "POST",
    path: "/:roomId/join-requests/:requestId/:decision",
    status: 404,
    source: "route:/:roomId/join-requests/:requestId/:decision",
  });
  const pathSecret = "path-token-must-not-be-logged";
  const querySecret = "query-token-must-not-be-logged";
  const unmatched = await request(app).get(`/api/session/${pathSecret}?secret=${querySecret}`);
  assert.equal(unmatched.status, 404);
  const catchall = diagnostics.find(([message, fields]) =>
    message === "[route 404 diagnostic]" &&
    fields && typeof fields === "object" && "source" in fields && fields.source === "app-catchall",
  );
  assert.ok(catchall);
  assert.deepEqual(catchall[1], {
    requestId: unmatched.headers["x-request-id"],
    method: "GET",
    path: "<unmatched:3-segments>",
    status: 404,
    source: "app-catchall",
  });
  assert.equal(JSON.stringify(catchall[1]).includes(pathSecret), false);
  assert.equal(JSON.stringify(catchall[1]).includes(querySecret), false);
  } finally {
    console.info = originalInfo;
    if (priorFlag === undefined) delete process.env.ROUTE_404_DIAGNOSTICS;
    else process.env.ROUTE_404_DIAGNOSTICS = priorFlag;
  }
});
