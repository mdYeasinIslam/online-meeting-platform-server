import { createHash, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { HttpError } from "../../../shared/errors.js";
import { User } from "../../user/user.model.js";
import { JoinRequestCopy } from "./join-request.modelCopy.js";

export function matchesGuestSecretCopy(stored: string | null | undefined, raw: string | undefined) {
  if (!stored || !raw || !/^[a-f0-9]{64}$/.test(raw)) return false;
  const expected = Buffer.from(stored), actual = Buffer.from(createHash("sha256").update(raw).digest("hex"));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
/** Display names/participant IDs supplied by a browser never establish admission. */
export async function meetingPrincipalCopy(req: Request, roomId: string, hostUserId: string) {
  // A login may preserve a server-validated guest admission. Keep that identity
  // explicit for this meeting instead of silently switching it to the user ID.
  const guestRequestId = req.session.guestMeetingAdmissions?.[roomId];
  if (guestRequestId) {
    const guestAdmission = await JoinRequestCopy.findOne({
      _id: guestRequestId,
      meetingId: roomId,
      userId: null,
      participantType: "guest",
      status: "accepted",
    });
    if (guestAdmission)
      return { id: guestAdmission.participantIdentity, name: guestAdmission.displayName };
  }
  if (req.session.userId) {
    const user = await User.findById(req.session.userId);
    if (!user) throw new HttpError(401, "Your session is no longer valid. Please sign in.");
    if (String(user._id) === hostUserId) return { id: String(user._id), name: user.displayName };
    const admission = await JoinRequestCopy.findOne({ meetingId: roomId, userId: String(user._id), status: "accepted" });
    if (admission) return { id: admission.participantIdentity, name: user.displayName };
  } else {
    const sessionId = req.session.guestMeetingAdmissions?.[roomId];
    const requestId = sessionId ?? req.get("x-meeting-request");
    if (requestId && /^[a-f0-9]{24}$/i.test(requestId)) {
      const admission = await JoinRequestCopy.findOne({ _id: requestId, meetingId: roomId, userId: null, participantType: "guest", status: "accepted" }).select("+secretHash");
      if (admission && (sessionId === String(admission._id) || matchesGuestSecretCopy(admission.secretHash, req.get("x-join-secret")))) return { id: admission.participantIdentity, name: admission.displayName };
    }
  }
  throw new HttpError(403, "Host approval is required for this meeting.", "APPROVAL_REQUIRED");
}
