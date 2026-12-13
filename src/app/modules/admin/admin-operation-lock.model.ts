import { Schema, model } from "mongoose";
const schema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    owner: { type: String, default: null },
    expiresAt: { type: Date, default: new Date(0) },
  },
  { timestamps: true },
);
export const AdminOperationLock = model("AdminOperationLock", schema);
