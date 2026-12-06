import { Schema, model } from "mongoose";

/** Text only. Active meeting history; expiration is scheduled when the host ends it. */
const schema = new Schema({
  meetingId: { type: String, required: true },
  eventId: { type: String, required: true },
  sequence: { type: Number, required: true, min: 1 },
  kind: { type: String, enum: ["message", "sign"], required: true },
  participantId: { type: String, required: true },
  participantName: { type: String, required: true, maxlength: 120 },
  text: { type: String, required: true, maxlength: 4000 },
  expiresAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({ meetingId: 1, participantId: 1, eventId: 1 }, { unique: true });
schema.index({ meetingId: 1, sequence: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ConversationEventCopy = model("MeetingConversationEvent", schema);
