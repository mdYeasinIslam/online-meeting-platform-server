import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { HttpError } from "../../../shared/errors.js";
import { acquireOperation, releaseOperation, requireActive, validateRoomId } from "../meeting.lifecycle.js";
import { Meeting } from "../meeting.model.js";
import { ConversationEventCopy } from "./conversation.modelCopy.js";
import { meetingPrincipalCopy } from "./meeting-accessCopy.js";

const cursor = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional();
const body = z.object({
  id: z.string().uuid().regex(/^[0-9a-f-]{14}4[0-9a-f-]{21}$/i),
  kind: z.enum(["message", "sign"]),
  text: z.string().trim().min(1).max(4000).refine(s => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s)),
}).strict();
export const publicConversationEventCopy = (row: { _id: unknown; sequence: number; eventId: string; kind: string; participantId: string; participantName: string; text: string; createdAt: Date }) => ({
  id: row.eventId, sequence: String(row.sequence), kind: row.kind, participantId: row.participantId, participantName: row.participantName, text: row.text, timestamp: row.createdAt.getTime(),
});
export function conversationRoutesCopy() {
  const router = Router({ mergeParams: true });
  router.get("/", async (req, res) => {
    const roomId = (req.params as { roomId?: string }).roomId; validateRoomId(roomId);
    const meeting = await requireActive(roomId);
    await meetingPrincipalCopy(req, roomId, meeting.hostUserId.toString());
    const query = z.object({ after: cursor, before: cursor, limit: z.coerce.number().int().min(1).max(100).default(100) }).strict().parse(req.query);
    if (query.after && query.before) throw new HttpError(400, "Choose one history cursor.");
    const ascending = !!query.after;
    const rows = await ConversationEventCopy.find({ meetingId: roomId, ...(query.after ? { sequence: { $gt: query.after } } : query.before ? { sequence: { $lt: query.before } } : {}) })
      .sort({ sequence: ascending ? 1 : -1 }).limit(query.limit + 1).lean();
    // Recheck lifecycle and admission after database work (end/revoke may race reads).
    await requireActive(roomId);
    await meetingPrincipalCopy(req, roomId, meeting.hostUserId.toString());
    const page = rows.slice(0, query.limit); if (!ascending) page.reverse();
    res.json({ events: page.map(publicConversationEventCopy), hasMore: rows.length > query.limit });
  });
  router.post("/", rateLimit({ windowMs: 10_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false }), async (req, res) => {
    const roomId = (req.params as { roomId?: string }).roomId; validateRoomId(roomId);
    const input = body.parse(req.body), text = input.text.normalize("NFC");
    if (Array.from(text).length > (input.kind === "sign" ? 500 : 2000)) throw new HttpError(400, "Conversation text is too long.");
    const owner = await acquireOperation(roomId, "active");
    if (!owner) throw new HttpError(410, "This meeting has ended.");
    let saved;
    try {
      const meeting = await requireActive(roomId);
      const sender = await meetingPrincipalCopy(req, roomId, meeting.hostUserId.toString());
      const key = { meetingId: roomId, participantId: sender.id, eventId: input.id.toLowerCase() };
      // The meeting lease serializes writers and end/revoke; the unique index also
      // protects retries across processes. An existing event's content is immutable.
      let row = await ConversationEventCopy.findOne(key);
      if (!row) {
        const counter = await Meeting.findOneAndUpdate({ roomId, "operationLease.owner": owner, "operationLease.expiresAt": { $gt: new Date() } }, { $inc: { conversationSequence: 1 } }, { returnDocument: "after" });
        if (!counter || !Number.isSafeInteger(counter.conversationSequence)) throw new HttpError(503, "Conversation ordering is unavailable. Please retry.");
        row = await ConversationEventCopy.create({ ...key, sequence: counter.conversationSequence, kind: input.kind, text, participantName: sender.name });
      }
      if (row.kind !== input.kind || row.text !== text) throw new HttpError(409, "This event ID already has different content.");
      saved = publicConversationEventCopy(row);
    } finally { await releaseOperation(roomId, owner); }
    res.json({ event: saved });
  });
  return router;
}
