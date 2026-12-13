import { Schema, model } from "mongoose";
const schema = new Schema(
  {
    action: { type: String, required: true, index: true },
    actorUserId: { type: String, required: true, index: true },
    targetType: { type: String, required: true },
    targetId: { type: String, required: true, index: true },
    operationId: { type: String, default: null },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    outcome: {
      type: String,
      enum: ["pending", "succeeded", "partially_succeeded", "failed"],
      required: true,
    },
    errorCode: { type: String, default: null },
  },
  { timestamps: true },
);
schema.index({ createdAt: -1, _id: -1 });
export const AdminAuditEvent = model("AdminAuditEvent", schema);
