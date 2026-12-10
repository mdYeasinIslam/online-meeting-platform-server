import { Schema, model } from "mongoose";

const eventSchema = new Schema({
  providerEventId: { type: String, required: true, unique: true },
  meetingId: { type: String, required: true, index: true },
  participantIdentity: { type: String, default: null },
  kind: { type: String, enum: ["joined", "left", "room_finished"], required: true },
  occurredAt: { type: Date, required: true },
  leaveReason: { type: String, default: null },
  processedAt: { type: Date, default: null },
}, { timestamps: true });
eventSchema.index({ meetingId:  1, participantIdentity: 1, occurredAt: 1 });
export const MeetingAttendanceEvent = model("MeetingAttendanceEvent", eventSchema);

const attendanceSchema = new Schema({
  meetingId: { type: String, required: true, index: true },
  participantIdentity: { type: String, required: true },
  userId: { type: String, default: null, index: true },
  participantType: { type: String, enum: ["authenticated", "guest"], required: true },
  displayName: { type: String, required: true, maxlength: 80 },
  joinedAt: { type: Date, required: true },
  leftAt: { type: Date, default: null },
  durationSeconds: { type: Number, default: null },
  leaveReason: { type: String, default: null },
  incomplete: { type: Boolean, default: false },
  joinedEventId: { type: String, required: true },
  leftEventId: { type: String, default: null },
}, { timestamps: true });
attendanceSchema.index({ meetingId: 1, participantIdentity: 1, joinedEventId: 1 }, { unique: true });
attendanceSchema.index({ userId: 1, joinedAt: -1 });
attendanceSchema.index({ meetingId: 1, joinedAt: -1 });
export const MeetingAttendance = model("MeetingAttendance", attendanceSchema);

const lockSchema = new Schema({
  key: { type: String, required: true, unique: true },
  owner: { type: String, default: null },
  fence: { type: Number, default: 0 },
  expiresAt: { type: Date, default: new Date(0) },
}, { timestamps: true });
export const MeetingAttendanceLock = model("MeetingAttendanceLock", lockSchema);
