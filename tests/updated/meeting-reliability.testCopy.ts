import { before, after, test, mock } from "node:test";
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
import { ConversationEventCopy } from "../../src/app/modules/meeting/updated/conversation.modelCopy.js";
const origin = "http://localhost:3000";
let database: MongoMemoryServer, store: MongoStore;
let host: ReturnType<typeof request.agent>, member: typeof host, stranger: typeof host, guest: typeof host, freshGuest: typeof host;
let hostId: string, memberId: string;
const removed: string[] = [];
async function post(agent: typeof host, path: string, body = {}, headers: Record<string, string> = {}) {
  const csrf = await agent.get("/api/auth/csrf");
  return agent.post(path).set("Origin", origin).set("X-CSRF-Token", csrf.body.csrfToken).set(headers).send(body);
}
before(async () => {
  database = await MongoMemoryServer.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY || (existsSync("/usr/bin/mongod") ? "/usr/bin/mongod" : undefined) } });
  const mongoUri = database.getUri("phase62_isolated"); await mongoose.connect(mongoUri);
  await Promise.all([User.init(), Meeting.init(), JoinRequestCopy.init(), ConversationEventCopy.init()]);
  store = MongoStore.create({ mongoUrl: mongoUri });
  const config = readConfig({ NODE_ENV: "test", MONGODB_URI: mongoUri, SESSION_SECRET: "phase62-isolated-test-session-secret-long-enough", FRONTEND_URL: origin, LIVEKIT_URL: "wss://livekit.example.test", LIVEKIT_API_KEY: "test-key", LIVEKIT_API_SECRET: "test-livekit-secret-at-least-32-characters" });
  const app = createAppCopy(config, store, { async createRoom() { return { maxParticipants: 20 }; }, async listParticipants() { return [{ identity: memberId }]; }, async removeParticipant(_room, id) { removed.push(id); } }, { async deleteRoom() {} });
  host = request.agent(app); member = request.agent(app); stranger = request.agent(app); guest = request.agent(app); freshGuest = request.agent(app);
  for (const [agent, name] of [[host,"Host"],[member,"Member"],[stranger,"Stranger"]] as const) {
    const r = await post(agent,"/api/auth/register",{ email:`${name.toLowerCase()}@phase62.test`, displayName:name,password:"temporary secure password 123" }); assert.equal(r.status,201);
    if(name === "Host")hostId=r.body.user.id;if(name === "Member")memberId=r.body.user.id;
  }
});
after(async () => { await store?.close(); await mongoose.disconnect(); await database?.stop(); });

test("active-meeting history and persistent admission use server identity, guest proof, idempotency, pagination, revocation and expiry", async () => {
  const room = await Meeting.create({ roomId:randomUUID(),hostUserId:hostId,title:"Phase62 isolated room" });
  const other = await Meeting.create({ roomId:randomUUID(),hostUserId:hostId,title:"Separate meeting" });
  const base = `/api/meetings/${room.roomId}`, events = base+"/conversation";
  assert.equal((await member.get(events)).status,403);
  assert.equal((await post(member,base+"/token")).status,403);
  const first = await post(member,base+"/join-requests"); assert.equal(first.status,201);
  const mid = first.body.request.id;
  assert.equal((await post(host,base+`/join-requests/${mid}/accept`)).status,200);
  // Accepted admission survives the original pending timeout, leave and fresh credential requests.
  await JoinRequestCopy.updateOne({_id:mid},{$set:{expiresAt:new Date(Date.now()-86400000)}});
  const reused = await post(member,base+"/join-requests"); assert.equal(reused.status,200);assert.equal(reused.body.request.id,mid);assert.equal(reused.body.request.status,"accepted");
  assert.equal((await member.get(base+`/join-requests/${mid}`)).body.credentials.roomId,room.roomId);
  assert.equal((await post(member,base+"/token")).status,200);
  const secret="c".repeat(64);
  const gr = await post(guest,base+"/join-requests",{displayName:"Guest",requestKey:secret});assert.equal(gr.status,201);
  const gid=gr.body.request.id, proof={"x-meeting-request":gid,"x-join-secret":secret};
  await post(host,base+`/join-requests/${gid}/accept`);
  await JoinRequestCopy.updateOne({_id:gid},{$set:{expiresAt:new Date(0)}});
  assert.equal((await guest.get(base+"/join-requests/current")).body.request.id,gid);
  assert.equal((await guest.get(events)).status,200);
  assert.equal((await guest.get(base+`/join-requests/${gid}`)).status,200);
  const gAgain=await post(guest,base+"/join-requests",{displayName:"Guest",requestKey:secret});assert.equal(gAgain.body.request.id,gid);
  assert.equal((await guest.get(base+`/join-requests/${gid}`).set("x-join-secret",secret)).status,200);
  assert.equal((await freshGuest.get(events).set("x-meeting-request",gid).set("x-join-secret","d".repeat(64))).status,403);
  const lookalike=await post(freshGuest,base+"/join-requests",{displayName:"Guest",requestKey:"e".repeat(64)});assert.equal(lookalike.body.request.status,"pending");assert.notEqual(lookalike.body.request.id,gid);
  const denial=await post(stranger,base+"/join-requests");await post(host,base+`/join-requests/${denial.body.request.id}/reject`);
  assert.equal((await post(stranger,base+"/token")).status,403);
  assert.equal((await stranger.get(events)).status,403);
  const chat={id:randomUUID(),kind:"message",text:"A normal typed message"};
  const a=await post(member,events,chat);assert.equal(a.status,200);assert.equal(a.body.event.participantId,memberId);assert.equal(a.body.event.participantName,"Member");
  const retry=await post(member,events,chat);assert.deepEqual(retry.body.event,a.body.event);
  assert.equal((await post(member,events,{...chat,text:"changed"})).status,409);
  assert.equal((await post(member,events,{...chat,id:randomUUID(),participantId:hostId})).status,400);
  assert.equal((await post(member,events,{...chat,id:randomUUID(),landmarks:[]})).status,400);
  const caption=await post(guest,events,{id:randomUUID(),kind:"sign",text:"হ্যালো"},proof);assert.equal(caption.status,200);assert.match(caption.body.event.participantId,/^guest_/);assert.equal(caption.body.event.participantName,"Guest");
  assert.equal((await ConversationEventCopy.countDocuments({meetingId:room.roomId})),2);
  const restored=await member.get(events);assert.equal(restored.body.events.length,2);assert.deepEqual(restored.body.events.map((e:{kind:string})=>e.kind),["message","sign"]);
  const firstPage=await member.get(events+"?limit=1");assert.equal(firstPage.body.hasMore,true);assert.equal(firstPage.body.events[0].id,caption.body.event.id);
  const previous=await member.get(events+`?before=${caption.body.event.sequence}&limit=1`);assert.equal(previous.body.events[0].id,chat.id);
  const after=await guest.get(events+`?after=${a.body.event.sequence}`).set(proof);assert.equal(after.body.events.length,1);
  assert.equal((await member.get(`/api/meetings/${other.roomId}/conversation`)).status,403);
  assert.equal((await guest.get(`/api/meetings/${other.roomId}/conversation`).set(proof)).status,403);
  assert.equal((await host.get(`/api/meetings/${other.roomId}/conversation`)).body.events.length,0);
  const uncertain = { id: randomUUID(), kind: "message", text: "Retry after a failed storage write" };
  const failure = mock.method(ConversationEventCopy, "create", async () => { throw new Error("Isolated injected storage failure"); });
  try { assert.equal((await post(host, events, uncertain)).status, 503); }
  finally { failure.mock.restore(); }
  const recovered = await post(host, events, uncertain); assert.equal(recovered.status, 200);
  assert.deepEqual((await post(host, events, uncertain)).body.event, recovered.body.event);
  assert.equal(await ConversationEventCopy.countDocuments({ meetingId: room.roomId, eventId: uncertain.id }), 1);
  // A failed write can leave a counter gap; incremental history still returns it once.
  const recoveredPage = await host.get(events+`?after=${caption.body.event.sequence}`);
  assert.equal(recoveredPage.body.events.length, 1); assert.equal(recoveredPage.body.events[0].id, uncertain.id);
  assert.equal((await post(stranger,base+`/admissions/${mid}/revoke`)).status,403);
  await JoinRequestCopy.create({ meetingId: room.roomId, participantIdentity: memberId, displayName: "Member", userId: memberId, participantType: "authenticated", status: "accepted", expiresAt: new Date(0) });
  assert.equal((await post(host,base+`/admissions/${mid}/revoke`)).status,200);
  assert.equal(await JoinRequestCopy.countDocuments({ meetingId: room.roomId, participantIdentity: memberId, status: "accepted" }), 0);assert.deepEqual(removed,[memberId]);
  assert.equal((await post(member,base+"/token")).status,403);assert.equal((await member.get(events)).status,403);
  assert.equal((await member.get(base+`/join-requests/${mid}`)).body.credentials,undefined);
  assert.equal((await post(host,base+`/admissions/${gid}/revoke`)).status,200);
  assert.equal((await guest.get(events).set(proof)).status,403);assert.equal((await guest.get(base+`/join-requests/${gid}`).set("x-join-secret",secret)).body.credentials,undefined);
  const ending=await post(host,base+"/end");assert.equal(ending.status,200);
  assert.equal((await host.get(events)).status,410);assert.equal((await post(host,events,{...chat,id:randomUUID()})).status,410);
  assert.equal((await guest.get(base+`/join-requests/${gid}`).set("x-join-secret",secret)).status,410);
  assert.equal((await post(host,base+"/token")).status,410);
  const scheduled=await ConversationEventCopy.find({meetingId:room.roomId});assert.ok(scheduled.every(e=>e.expiresAt instanceof Date));
});
