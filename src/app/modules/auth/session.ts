import { randomBytes } from "node:crypto";
import type { Request, RequestHandler } from "express";
import { User, publicUser } from "../user/user.model.js";
import { HttpError } from "../../shared/errors.js";
import { JoinRequestCopy } from "../meeting/updated/join-request.modelCopy.js";
import { ROOM_ID_PATTERN } from "../../shared/return-path.js";
export const requireAuth: RequestHandler = async (request, _response, next) => {
  if (!request.session.userId) throw new HttpError(401, "Sign in to continue.");
  const user = await User.findById(request.session.userId);
  if (!user || user.status !== "active") throw new HttpError(401, "Your session is no longer valid. Please sign in.");
  request.authUser = publicUser(user); next();
};
async function validatedGuestAdmissions(request: Request): Promise<Record<string, string> | undefined> {
  const previous = request.session.guestMeetingAdmissions;
  if (!previous) return undefined;
  const entries = Object.entries(previous).slice(-64).filter(
    ([roomId, requestId]) =>
      ROOM_ID_PATTERN.test(roomId) && /^[a-f0-9]{24}$/i.test(requestId),
  );
  if (!entries.length) return undefined;
  const requestIdByRoom = new Map(entries);
  const now = new Date();
  const admissions = await JoinRequestCopy.find({
    _id: { $in: entries.map(([, requestId]) => requestId) },
    meetingId: { $in: entries.map(([roomId]) => roomId) },
    userId: null,
    participantType: "guest",
    $or: [
      { status: "accepted" },
      { status: "pending", expiresAt: { $gt: now } },
    ],
  }).select("_id meetingId").lean();
  const valid: Record<string, string> = {};
  for (const admission of admissions) {
    const roomId = admission.meetingId;
    if (requestIdByRoom.get(roomId) === String(admission._id))
      valid[roomId] = String(admission._id);
  }
  return Object.keys(valid).length ? valid : undefined;
}

export async function establishSession(request: Request, userId: string): Promise<void> {
  // Session regeneration prevents fixation. Carry forward only guest admission
  // references validated against live database records; never copy old session data.
  const guestMeetingAdmissions = await validatedGuestAdmissions(request);
  await new Promise<void>((resolve, reject) => request.session.regenerate(error => error ? reject(error) : resolve()));
  request.session.userId = userId;
  if (guestMeetingAdmissions) request.session.guestMeetingAdmissions = guestMeetingAdmissions;
  request.session.csrfToken = randomBytes(32).toString("hex");
  await new Promise<void>((resolve, reject) => request.session.save(error => error ? reject(error) : resolve()));
}
export async function saveSession(request: Request): Promise<void> {
  await new Promise<void>((resolve, reject) => request.session.save(error => error ? reject(error) : resolve()));
}
