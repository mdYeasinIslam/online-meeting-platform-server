import express, { Router } from "express";
import { WebhookReceiver } from "livekit-server-sdk";
import type { AppConfig } from "../../../config/env.js";
import { HttpError } from "../../../shared/errors.js";
import { RecordingCopy } from "./recording.modelCopy.js";
import type { RecordingServiceCopy } from "./recording-serviceCopy.js";
import { recordLiveKitAttendance } from "../attendance.service.js";

export function recordingWebhookCopy(config: AppConfig, service: RecordingServiceCopy) {
  const router = Router();
  router.post("/", express.text({ type: ["application/webhook+json", "application/json"], limit: "256kb" }), async (req, res) => {
    if (!config.livekit) return res.sendStatus(503);
    let event;
    try {
      if (typeof req.body !== "string") throw new Error("Missing body");
      event = await new WebhookReceiver(config.livekit.apiKey, config.livekit.apiSecret).receive(req.body, req.get("authorization"));
    } catch { throw new HttpError(401, "Invalid LiveKit webhook."); }
    const eventMs = Number(event.createdAt) * 1000;
    if (!Number.isFinite(eventMs)) return res.sendStatus(204);
    const roomId = event.room?.name ?? event.egressInfo?.roomName;
    if (!roomId) return res.sendStatus(204);
    if (event.id && (event.event === "participant_joined" || event.event === "participant_left" || event.event === "room_finished")) {
      const kind = event.event === "participant_joined" ? "joined" : event.event === "participant_left" ? "left" : "room_finished";
      await recordLiveKitAttendance({
        providerEventId: event.id,
        meetingId: roomId,
        identity: event.participant?.identity,
        kind,
        occurredAt: new Date(eventMs),
        leaveReason: event.participant?.disconnectReason ? String(event.participant.disconnectReason) : null,
      });
    }
    if (!service.enabled || Math.abs(Date.now() - eventMs) > 300_000) return res.sendStatus(204);
    if (!(await RecordingCopy.exists({ roomId, open: true }))) return res.sendStatus(204);
    await service.locked(roomId, async () => {
      const row = await RecordingCopy.findOne({ roomId, open: true });
      if (!row || eventMs < row.createdAt.getTime() - 1000) return;
      if (event.event === "room_finished" || (event.event === "participant_left" && event.participant?.identity === row.hostUserId)) {
        await service.stopRoom(roomId, "room-or-participant-changed");
      }
    });
    // Provider state is fetched by the reconciler rather than trusting delayed
    // event ordering or any browser-supplied completion notification.
    await service.tick();
    res.sendStatus(204);
  });
  return router;
}
