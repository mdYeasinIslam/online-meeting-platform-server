import { randomUUID } from "node:crypto";
import mongoose, { type ClientSession } from "mongoose";
import { MeetingAttendance, MeetingAttendanceEvent, MeetingAttendanceLock } from "./attendance.model.js";
import { Meeting } from "./meeting.model.js";
import { User } from "../user/user.model.js";
import { JoinRequestCopy } from "./updated/join-request.modelCopy.js";

type AttendanceKind = "joined" | "left" | "room_finished";
export async function recordLiveKitAttendance(input: { providerEventId: string; meetingId: string; identity?: string; kind: AttendanceKind; occurredAt: Date; leaveReason?: string | null }) {
  try {
    await MeetingAttendanceEvent.create({ ...input, participantIdentity: input.identity ?? null });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  if (input.kind === "room_finished") {
    // Rebuild from the durable event inbox so a room_finished event received
    // before an earlier participant_joined event still closes that interval.
    const identities = await MeetingAttendanceEvent.distinct("participantIdentity", { meetingId: input.meetingId, kind: "joined", participantIdentity: { $ne: null } });
    await Promise.all(identities.map(identity => withIdentityLock(input.meetingId, identity, (session) => rebuildIdentity(input.meetingId, identity, session))));
    await MeetingAttendanceEvent.updateOne({ providerEventId: input.providerEventId }, { $set: { processedAt: new Date() } });
    return;
  }
  if (!input.identity) { await MeetingAttendanceEvent.updateOne({ providerEventId: input.providerEventId }, { $set: { processedAt: new Date() } }); return; }
  await withIdentityLock(input.meetingId, input.identity, (session) => rebuildIdentity(input.meetingId, input.identity!, session));
}

async function rebuildIdentity(meetingId: string, identity: string, session: ClientSession) {
  const participantEvents = await MeetingAttendanceEvent.find({ meetingId, participantIdentity: identity }).session(session).sort({ occurredAt: 1, providerEventId: 1 }).lean();
  const roomEndEvents = await MeetingAttendanceEvent.find({ meetingId, kind: "room_finished" }).session(session).sort({ occurredAt: 1, providerEventId: 1 }).lean();
  const events = [...participantEvents, ...roomEndEvents.map(event => ({ ...event, kind: "left" as const, participantIdentity: identity, leaveReason: "room_finished" }))].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.providerEventId.localeCompare(b.providerEventId));
  const meeting = await Meeting.findOne({ roomId: meetingId }).select("hostUserId").session(session).lean();
  if (!meeting) { await MeetingAttendanceEvent.updateMany({ meetingId, participantIdentity: identity }, { $set: { processedAt: new Date() } }, { session }); return; }
  const hostId = String(meeting.hostUserId);
  let participant: { userId: string | null; participantType: "authenticated" | "guest"; displayName: string } | null = null;
  if (identity === hostId) {
    const user = await User.findById(hostId).select("displayName").session(session).lean();
    if (user) participant = { userId: hostId, participantType: "authenticated", displayName: user.displayName };
  } else {
    const admission = await JoinRequestCopy.findOne({ meetingId, participantIdentity: identity }).session(session).sort({ createdAt: -1 }).lean();
    if (admission) participant = { userId: admission.userId ?? null, participantType: admission.participantType, displayName: admission.displayName };
  }
  if (!participant) { await MeetingAttendanceEvent.updateMany({ meetingId, participantIdentity: identity }, { $set: { processedAt: new Date() } }, { session }); return; }

  const intervals: Array<Record<string, unknown>> = [];
  for (const event of events) {
    if (event.kind === "joined") {
      intervals.push({ meetingId, participantIdentity: identity, ...participant, joinedAt: event.occurredAt, joinedEventId: event.providerEventId, leftAt: null, leftEventId: null, durationSeconds: null, leaveReason: null, incomplete: false });
    } else if (event.kind === "left") {
      const open = [...intervals].reverse().find(interval => interval.leftAt === null && (interval.joinedAt as Date) <= event.occurredAt);
      if (open) {
        open.leftAt = event.occurredAt;
        open.leftEventId = event.providerEventId;
        open.leaveReason = event.leaveReason ?? "participant_left";
        open.durationSeconds = Math.max(0, Math.floor((event.occurredAt.getTime() - (open.joinedAt as Date).getTime()) / 1000));
      }
    }
  }
  // A later join with no matching leave means the previous interval is incomplete;
  // leaveAt and duration remain unknown rather than being inferred.
  for (let i = 0; i < intervals.length - 1; i++) {
    const current = intervals[i], next = intervals[i + 1];
    if (current.leftAt === null && (next.joinedAt as Date) > (current.joinedAt as Date)) current.incomplete = true;
  }
  const firstValidJoin = intervals[0]?.joinedAt as Date | undefined;
  if (firstValidJoin) {
    // Events can arrive out of order. Keep the earliest trusted joined event,
    // and never use meeting creation time as a substitute.
    await Meeting.updateOne(
      { roomId: meetingId, $or: [{ startedAt: null }, { startedAt: { $exists: false } }, { startedAt: { $gt: firstValidJoin } }] },
      { $set: { startedAt: firstValidJoin } },
      { session },
    );
  }
  // The replacement and inbox acknowledgement commit together. MongoDB readers
  // see either the prior interval set or the complete rebuilt set.
  await MeetingAttendance.deleteMany({ meetingId, participantIdentity: identity }, { session });
  if (intervals.length) await MeetingAttendance.insertMany(intervals, { session });
  await MeetingAttendanceEvent.updateMany({ meetingId, participantIdentity: identity }, { $set: { processedAt: new Date() } }, { session });
}

const ATTENDANCE_LOCK_LEASE_MS = 30_000;

async function withIdentityLock<T>(meetingId: string, identity: string, action: (session: ClientSession) => Promise<T>): Promise<T> {
  const key = `${meetingId}:${identity}`, owner = randomUUID(), deadline = Date.now() + 2500;
  let fence: number | undefined;
  while (Date.now() < deadline) {
    try {
      const lock = await MeetingAttendanceLock.findOneAndUpdate(
        { key, $or: [{ owner: null }, { expiresAt: { $lte: new Date() } }] },
        { $set: { owner, expiresAt: new Date(Date.now() + ATTENDANCE_LOCK_LEASE_MS) }, $setOnInsert: { key }, $inc: { fence: 1 } },
        { upsert: true, returnDocument: "after" },
      );
      if (lock?.owner === owner) {
        fence = lock.fence;
        break;
      }
    } catch (error) { if ((error as { code?: number }).code !== 11000) throw error; }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  if (fence === undefined) throw new Error("Attendance processing lock is busy; webhook can retry.");

  const session = await mongoose.startSession();
  try {
    let result!: T;
    // Transactions are required. Unsupported standalone MongoDB deployments
    // fail here and the webhook is retried; no non-atomic fallback is allowed.
    await session.withTransaction(async () => {
      result = await action(session);
      // This conditional write is the fencing check. If a lease expired and a
      // newer worker claimed it, that worker changed this document; the stale
      // transaction conflicts or matches zero and cannot publish its snapshot.
      const fenced = await MeetingAttendanceLock.updateOne(
        { key, owner, fence },
        { $set: { expiresAt: new Date(Date.now() + ATTENDANCE_LOCK_LEASE_MS) } },
        { session },
      );
      if (fenced.matchedCount !== 1) throw new Error("Attendance processing lock was superseded; webhook can retry.");
    });
    return result;
  } finally {
    await session.endSession();
    await MeetingAttendanceLock.updateOne({ key, owner, fence }, { $set: { owner: null, expiresAt: new Date(0) } });
  }
}
