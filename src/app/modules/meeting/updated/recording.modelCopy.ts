import { Schema, model } from "mongoose";

const consentSchema = new Schema({
  identity: { type: String, required: true },
  agreedAt: { type: Date, default: null },
  withdrawnAt: { type: Date, default: null },
}, { _id: false });
const schema = new Schema({
  roomId: { type: String, required: true, immutable: true },
  hostUserId: { type: String, required: true, immutable: true },
  title: { type: String, required: true },
  status: { type: String, enum: ["awaiting_consent", "starting", "recording", "processing", "completed", "failed"], required: true },
  open: { type: Boolean, default: true },
  // A sparse unique slot also caps this small demonstration to one global Egress.
  globalSlot: { type: String },
  consentVersion: { type: String, default: "recording-v1" },
  consents: { type: [consentSchema], required: true },
  egressId: { type: String, default: null },
  objectKey: { type: String, required: true, immutable: true },
  requestedAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  deadlineAt: { type: Date, default: null },
  endedAt: { type: Date, default: null },
  lastHeadAttemptAt: { type: Date, default: null },
  finalizationStartedAt: { type: Date, default: null },
  finalizationChecks: { type: Number, default: 0 },
  providerFileKey: { type: String, default: null },
  providerFileSize: { type: Number, default: null },
  providerDurationSeconds: { type: Number, default: null },
  providerStartedAt: { type: Date, default: null },
  providerEndedAt: { type: Date, default: null },
  stopRequestedAt: { type: Date, default: null },
  stopReason: { type: String, default: null },
  failure: { type: String, default: null },
  durationSeconds: { type: Number, default: null },
  sizeBytes: { type: Number, default: null },
  quotaReserved: { type: Boolean, default: false },
  deleting: { type: Boolean, default: false },
  deletedAt: { type: Date, default: null },
}, { timestamps: true });
schema.index({ roomId: 1 }, { unique: true, partialFilterExpression: { open: true } });
schema.index({ globalSlot: 1 }, { unique: true, sparse: true });
schema.index({ hostUserId: 1, createdAt: -1 });
schema.index({ egressId: 1 });
export const RecordingCopy = model("RecordingCopy", schema);
export type RecordingDocumentCopy = InstanceType<typeof RecordingCopy>;

const budgetSchema = new Schema({
  _id: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  seconds: { type: Number, default: 0 },
  bytes: { type: Number, default: 0 },
});
export const RecordingBudgetCopy = model("RecordingBudgetCopy", budgetSchema);

const dailyBudgetSchema = new Schema({
  _id: { type: String, required: true }, // UTC day; provider counters reset at 00:00 GMT.
  classB: { type: Number, default: 0 },
  classC: { type: Number, default: 0 },
  downloadBytes: { type: Number, default: 0 },
});
export const RecordingDailyBudgetCopy = model("RecordingDailyBudgetCopy", dailyBudgetSchema);
