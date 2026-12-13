import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import mongoose from "mongoose";
import MongoStore from "connect-mongo";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createAppCopy } from "../src/App.js";
import { readConfig } from "../src/app/config/env.js";
import { User } from "../src/app/modules/user/user.model.js";
import { Meeting } from "../src/app/modules/meeting/meeting.model.js";
import { JoinRequestCopy } from "../src/app/modules/meeting/updated/join-request.modelCopy.js";
import { MeetingAttendance, MeetingAttendanceEvent, MeetingAttendanceLock } from "../src/app/modules/meeting/attendance.model.js";
import { AdminAuditEvent } from "../src/app/modules/admin/admin-audit.model.js";
import { AdminOperationLock } from "../src/app/modules/admin/admin-operation-lock.model.js";
import { bootstrapAdmin } from "../src/app/modules/admin/admin-bootstrap.service.js";
import { recordLiveKitAttendance } from "../src/app/modules/meeting/attendance.service.js";

const origin="http://localhost:3000";
let database:MongoMemoryReplSet; let store:MongoStore; let adminStore:MongoStore; let app:ReturnType<typeof createAppCopy>; let config:ReturnType<typeof readConfig>;
before(async()=>{
  database=await MongoMemoryReplSet.create({replSet:{count:1}}); const mongoUri=database.getUri("admin_attendance_tests"); await mongoose.connect(mongoUri);
  await Promise.all([User.init(),Meeting.init(),JoinRequestCopy.init(),MeetingAttendance.init(),MeetingAttendanceEvent.init(),MeetingAttendanceLock.init(),AdminAuditEvent.init(),AdminOperationLock.init()]);
  config=readConfig({NODE_ENV:"test",MONGODB_URI:mongoUri,SESSION_SECRET:"normal-session-secret-at-least-32-characters",ADMIN_SESSION_SECRET:"admin-session-secret-at-least-32-characters",ADMIN_EMAILS:"root@example.com,staff@example.com",ADMIN_BOOTSTRAP_EMAIL:"root@example.com",ADMIN_BOOTSTRAP_PASSWORD:"long bootstrap password" ,FRONTEND_URL:origin});
  await bootstrapAdmin(config); const firstHash=(await User.findOne({email:"root@example.com"}).select("+passwordHash"))!.passwordHash; await bootstrapAdmin(config); assert.equal((await User.findOne({email:"root@example.com"}).select("+passwordHash"))!.passwordHash,firstHash);
  store=MongoStore.create({mongoUrl:mongoUri,collectionName:"user_sessions"});adminStore=MongoStore.create({mongoUrl:mongoUri,collectionName:"admin_sessions"});
  app=createAppCopy(config,store,undefined,undefined,undefined,adminStore);
});
after(async()=>{await store?.close();await adminStore?.close();await mongoose.disconnect();await database?.stop()});
async function token(agent:ReturnType<typeof request.agent>,admin=false){return (await agent.get(admin?"/api/admin/auth/csrf":"/api/auth/csrf").expect(200)).body.csrfToken as string}
async function post(agent:ReturnType<typeof request.agent>,path:string,body:object={},admin=false){const csrf=await token(agent,admin);return agent.post(path).set("Origin",origin).set("X-CSRF-Token",csrf).send(body)}

test("bootstrap is idempotent and normal user sessions cannot enter Admin",async()=>{
  const userSession=request.agent(app);
  const normalLogin=await post(userSession,"/api/auth/login",{email:"root@example.com",password:"long bootstrap password"});assert.equal(normalLogin.status,200,JSON.stringify(normalLogin.body));
  await userSession.get("/api/dashboard/overview").expect(200);
  await userSession.get("/api/admin/auth/me").expect(401);
  const adminSession=request.agent(app);
  const adminLogin=await post(adminSession,"/api/admin/auth/login",{email:"root@example.com",password:"long bootstrap password"},true);assert.equal(adminLogin.status,200);
  assert.deepEqual(Object.keys(adminLogin.body.admin).sort(),["displayName","email","id"]);
  await adminSession.get("/api/admin/auth/me").expect(200);
  await adminSession.get("/api/auth/me").expect(401);
  const audit=await AdminAuditEvent.find({action:"admin.authenticated"}).lean();assert.equal(audit.length,1);
  const staff=await User.create({email:"staff@example.com",displayName:"Staff",googleId:"google-staff-identity",role:"user",status:"active"});
  const grant=await post(adminSession,`/api/admin/users/${staff.id}/role`,{role:"admin"},true);assert.equal(grant.status,200,JSON.stringify(grant.body));
  const disable=await post(adminSession,`/api/admin/users/${staff.id}/status`,{status:"disabled"},true);assert.equal(disable.status,200,JSON.stringify(disable.body));
  assert.equal((await User.findById(staff.id)).status,"disabled");
  assert.equal(await AdminAuditEvent.countDocuments({action:"admin.admin_access_granted",targetId:staff.id,outcome:"succeeded"}),1);
  assert.equal(await AdminAuditEvent.countDocuments({action:"admin.user_status_changed",targetId:staff.id,outcome:"succeeded"}),1);
  const unchangedHash=(await User.findOne({email:"root@example.com"}).select("+passwordHash"))!.passwordHash;
  await bootstrapAdmin({...config,adminBootstrap:{email:"root@example.com",password:"different bootstrap password"}});
  assert.equal((await User.findOne({email:"root@example.com"}).select("+passwordHash"))!.passwordHash,unchangedHash);
  await User.create({email:"existing@example.com",displayName:"Existing",passwordHash:unchangedHash,role:"user",status:"active"});
  await assert.rejects(bootstrapAdmin({...config,adminEmails:[...config.adminEmails,"existing@example.com"],adminBootstrap:{email:"existing@example.com",password:"new bootstrap credential"}}),/already exists/);
});

test("LiveKit attendance deduplicates delivery and rebuilds reconnect intervals under out-of-order events",async()=>{
  const host=await User.create({email:"host@example.com",displayName:"Host"});
  const attendee=await User.create({email:"attendee@example.com",displayName:"Attendee"});
  const meetingId=randomUUID();await Meeting.create({roomId:meetingId,hostUserId:host._id,title:"Attendance",status:"active",maxParticipants:7});
  assert.equal((await Meeting.findOne({ roomId: meetingId }).lean())?.startedAt, null);
  const identity=attendee.id;
  await JoinRequestCopy.create({meetingId,participantIdentity:identity,userId:identity,participantType:"authenticated",displayName:"Attendee",status:"accepted",expiresAt:new Date(Date.now()+60_000)});
  const t0=new Date("2026-12-01T10:00:00Z"),t1=new Date("2026-12-01T10:10:00Z"),t2=new Date("2026-12-01T10:20:00Z"),t3=new Date("2026-12-01T10:30:00Z");
  const left={providerEventId:"leave-1",meetingId,identity,kind:"left" as const,occurredAt:t1};
  await recordLiveKitAttendance(left);await recordLiveKitAttendance(left);
  const firstJoin={providerEventId:"join-1",meetingId,identity,kind:"joined" as const,occurredAt:t0};
  await recordLiveKitAttendance(firstJoin);await recordLiveKitAttendance(firstJoin);
  await recordLiveKitAttendance({providerEventId:"join-2",meetingId,identity,kind:"joined",occurredAt:t2});
  await recordLiveKitAttendance({providerEventId:"room-end",meetingId,kind:"room_finished",occurredAt:t3});
  const intervals=await MeetingAttendance.find({meetingId,participantIdentity:identity}).sort({joinedAt:1}).lean();
  assert.equal(intervals.length,2);assert.equal(intervals[0]!.durationSeconds,600);assert.equal(intervals[0]!.incomplete,false);assert.equal(intervals[1]!.durationSeconds,600);assert.equal(intervals[1]!.leaveReason,"room_finished");
  assert.equal((await Meeting.findOne({ roomId: meetingId }).lean())?.startedAt?.toISOString(), t0.toISOString());
  assert.equal(await MeetingAttendanceEvent.countDocuments({providerEventId:"leave-1"}),1);
});

test("admin CRUD safety rules protect the signed-in and active meeting records", async () => {
  const admin = request.agent(app);
  assert.equal((await post(admin, "/api/admin/auth/login", { email: "root@example.com", password: "long bootstrap password" }, true)).status, 200);
  const selfDelete = await post(admin, "/api/admin/users/000000000000000000000000/delete", {}, true);
  assert.equal(selfDelete.status, 404);
  const selfId = (await User.findOne({ email: "root@example.com" }))!.id;
  const selfDeleteActual = await post(admin, `/api/admin/users/${selfId}/delete`, {}, true);
  assert.equal(selfDeleteActual.status, 400);
  const roomId = randomUUID();
  await Meeting.create({ roomId, hostUserId: selfId, title: "Active", status: "active", maxParticipants: 2 });
  const blocked = await post(admin, `/api/admin/meetings/${roomId}/delete`, {}, true);
  assert.equal(blocked.status, 409);
  const settings = await admin.get("/api/admin/settings").expect(200);
  assert.equal(settings.body.hasLocalPassword, true);
  const mismatch = await post(admin, "/api/admin/settings/password", { currentPassword: "long bootstrap password", newPassword: "new password one", confirmPassword: "new password two" }, true);
  assert.equal(mismatch.status, 400);
  await Meeting.deleteOne({ roomId });
});
