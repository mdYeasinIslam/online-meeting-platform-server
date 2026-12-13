import { Types } from "mongoose";
import { HttpError } from "../../../shared/errors.js";
import {
  acquireOperation,
  loadMeeting,
  releaseOperation,
  requireActive,
} from "../meeting.lifecycle.js";
import { JoinRequestCopy } from "./join-request.modelCopy.js";
import {
  RecordingBudgetCopy,
  RecordingCopy,
  RecordingDailyBudgetCopy,
  type RecordingDocumentCopy,
} from "./recording.modelCopy.js";
import {
  quotaIsCurrentCopy,
  RECORDING_MAX_SECONDS_COPY,
  RECORDING_RESERVED_BYTES_COPY,
  RECORDING_RESERVED_SECONDS_COPY,
  type RecordingConfigCopy,
} from "./recording-configCopy.js";
import type {
  EgressResultCopy,
  RecordingProviderCopy,
} from "./recording-providerCopy.js";

const FINALIZATION_WINDOW_MS_COPY = 10 * 60_000;
const HEAD_BACKOFF_MS_COPY = (checks: number) =>
  Math.min(30_000, 1000 * 2 ** Math.min(Math.max(checks - 1, 0), 5));
const acceptedContentTypeCopy = (value: string) =>
  ["video/mp4", "application/octet-stream", "binary/octet-stream"].includes(
    value.trim().toLowerCase(),
  );
class StorageVerificationMismatchCopy extends Error {}
const live = (result: EgressResultCopy) =>
  ["starting", "recording"].includes(result.status);
const safeError = () =>
  new HttpError(
    503,
    "Recording provider is unavailable. Your meeting can continue. Recording state will be checked again.",
    "RECORDING_UNAVAILABLE",
  );

export const publicRecordingCopy = (r: RecordingDocumentCopy) => ({
  id: String(r._id),
  roomId: r.roomId,
  title: r.title,
  status: r.status,
  createdAt: r.createdAt,
  startedAt: r.startedAt,
  endedAt: r.endedAt,
  deadlineAt: r.deadlineAt,
  durationSeconds: r.durationSeconds,
  sizeBytes: r.sizeBytes,
  failure: r.status === "failed" ? r.failure : null,
});

export class RecordingServiceCopy {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  constructor(
    readonly config?: RecordingConfigCopy,
    readonly provider?: RecordingProviderCopy,
  ) {}
  get enabled() {
    return !!this.config && !!this.provider;
  }
  private ready() {
    if (!this.enabled)
      throw new HttpError(
        503,
        "Recording is disabled. The host must configure private storage and verify free allowances first.",
        "RECORDING_DISABLED",
      );
    if (!quotaIsCurrentCopy(this.config!))
      throw new HttpError(
        503,
        "The recording free-quota verification has expired. Ask the server owner to verify remaining allowances.",
        "RECORDING_QUOTA_EXPIRED",
      );
  }
  private async reserveB2Usage(classB = 0, classC = 0, downloadBytes = 0) {
    const day = new Date().toISOString().slice(0, 10);
    try {
      await RecordingDailyBudgetCopy.updateOne(
        { _id: day },
        { $setOnInsert: { classB: 0, classC: 0, downloadBytes: 0 } },
        { upsert: true },
      );
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    const limits = this.config!;
    const reserved = await RecordingDailyBudgetCopy.findOneAndUpdate(
      {
        _id: day,
        $expr: {
          $and: [
            {
              $lte: [
                { $add: ["$classB", classB] },
                limits.RECORDING_B2_REMAINING_CLASS_B,
              ],
            },
            {
              $lte: [
                { $add: ["$classC", classC] },
                limits.RECORDING_B2_REMAINING_CLASS_C,
              ],
            },
            {
              $lte: [
                { $add: ["$downloadBytes", downloadBytes] },
                limits.RECORDING_B2_REMAINING_DOWNLOAD_BYTES,
              ],
            },
          ],
        },
      },
      { $inc: { classB, classC, downloadBytes } },
      { new: true },
    );
    if (!reserved)
      throw new HttpError(
        409,
        "The verified daily B2 operation or download allowance is reserved. Try after the provider's UTC daily reset.",
        "RECORDING_STORAGE_BUDGET_EXHAUSTED",
      );
  }
  async accessUrl(row: RecordingDocumentCopy, download: boolean) {
    this.ready();
    if (!this.provider || !row.sizeBytes)
      throw new HttpError(503, "Private recording storage is unavailable.");
    // Reserve the full object size for each signed URL, including watch URLs.
    await this.reserveB2Usage(1, 0, row.sizeBytes);
    return this.provider.url(row.objectKey, download);
  }
  async deleteObject(key: string, onVersionDeleted?: () => void) {
    if (!this.enabled)
      throw new HttpError(503, "Private recording storage is unavailable.");
    try {
      await this.provider!.delete(
        key,
        () => this.reserveB2Usage(0, 1),
        async () => { onVersionDeleted?.(); },
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const details = error as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } };
      console.error("Recording storage deletion failed", {
        name: typeof details.name === "string" ? details.name : "UnknownError",
        httpStatusCode: details.$metadata?.httpStatusCode,
        code: details.Code,
      });
      throw new HttpError(
        502,
        "Could not delete the stored video from Backblaze. Check that the storage key allows listing and deleting files.",
        "RECORDING_STORAGE_DELETE_FAILED",
      );
    }
  }
  /** Shared tombstone and private object deletion lifecycle for owner and admin actions. */
  async deleteRecording(row: RecordingDocumentCopy) {
    if (row.deletedAt) return;
    if (row.open) throw new HttpError(409, "Wait for provider completion before deleting a recording.");
    row.deleting = true;
    await row.save();
    let deletedAny = false;
    try {
      await this.deleteObject(row.objectKey, () => { deletedAny = true; });
    } catch (error) {
      if (!deletedAny) {
        row.deleting = false;
        await row.save();
      }
      throw error;
    }
    row.deletedAt = new Date();
    await row.save();
  }
  /** Verify and promote a failed record whose LiveKit output was already uploaded. */
  async recoverFailed(recordingId: string, hostId: string) {
    this.ready();
    const row = await RecordingCopy.findOne({ _id: recordingId, hostUserId: hostId, deletedAt: null });
    if (!row) throw new HttpError(404, "Recording not found.");
    if (row.status === "completed") return row;
    if (row.open || row.status !== "failed") throw new HttpError(409, "Recording is not eligible for recovery.");
    if (!row.providerFileKey || !row.providerFileSize || !row.providerDurationSeconds)
      throw new HttpError(409, "The failed recording has no trusted provider metadata for recovery.");
    await this.verifyFailedRow(row);
    return row;
  }
  private async verifyFailedRow(row: RecordingDocumentCopy) {
    await this.reserveB2Usage(1);
    const object = await this.provider!.head(row.objectKey);
    if (object.size !== row.providerFileSize || !acceptedContentTypeCopy(object.contentType))
      throw new HttpError(409, "Private storage metadata does not match the completed LiveKit output.", "RECORDING_STORAGE_MISMATCH");
    row.status = "completed";
    row.sizeBytes = row.providerFileSize;
    row.durationSeconds = row.providerDurationSeconds;
    row.startedAt ??= row.providerStartedAt;
    row.endedAt ??= row.providerEndedAt ?? new Date();
    row.failure = null;
    await row.save();
  }
  async locked<T>(roomId: string, operation: () => Promise<T>) {
    const meeting = await loadMeeting(roomId);
    if (meeting.status === "ended") return operation();
    const owner = await acquireOperation(
      roomId,
      meeting.status === "ending" ? "ending" : "active",
    );
    if (!owner) return operation();
    try {
      return await operation();
    } finally {
      await releaseOperation(roomId, owner);
    }
  }
  async host(roomId: string, userId: string) {
    const m = await loadMeeting(roomId);
    if (String(m.hostUserId) !== userId)
      throw new HttpError(
        403,
        "Only the meeting host can manage recordings.",
        "HOST_REQUIRED",
      );
    return m;
  }
  private async ensureNoticeForCurrentParticipants(
    roomId: string,
    hostId: string,
  ) {
    const meeting = await loadMeeting(roomId);
    if (!meeting.recordingNoticeAcknowledgedAt)
      throw new HttpError(
        409,
        "Read and acknowledge the recording notice before starting.",
        "RECORDING_NOTICE_REQUIRED",
      );
    const people = await this.provider!.participants(roomId);
    if (!people.includes(hostId))
      throw new HttpError(
        409,
        "The host must be connected to start recording.",
      );
    const others = people.filter((identity) => identity !== hostId);
    if (!others.length) return people;
    const admitted = await JoinRequestCopy.find({
      meetingId: roomId,
      participantIdentity: { $in: others },
      status: "accepted",
    })
      .select("participantIdentity recordingNoticeAcknowledgedAt")
      .lean();
    const acknowledged = new Set(
      admitted
        .filter((a) => a.recordingNoticeAcknowledgedAt)
        .map((a) => a.participantIdentity),
    );
    if (others.some((identity) => !acknowledged.has(identity)))
      throw new HttpError(
        409,
        "A participant must acknowledge the recording notice before recording starts.",
        "RECORDING_NOTICE_REQUIRED",
      );
    return people;
  }
  async start(roomId: string, hostId: string) {
    this.ready();
    await this.host(roomId, hostId);
    return this.locked(roomId, async () => {
      await requireActive(roomId, hostId);
      const existing = await RecordingCopy.findOne({ roomId, open: true });
      if (existing) {
        // Safely retire unstarted records from the former consent-request flow.
        if (existing.status === "awaiting_consent" && !existing.egressId) {
          existing.status = "failed";
          existing.failure =
            "The old recording request was canceled before capture.";
          existing.open = false;
          existing.globalSlot = undefined;
          existing.endedAt = new Date();
          await existing.save();
        } else return existing;
      }
      const people = await this.ensureNoticeForCurrentParticipants(
        roomId,
        hostId,
      );
      if ((await this.provider!.list(roomId)).some(live))
        throw new HttpError(
          409,
          "An existing provider recording must stop first.",
        );
      const meeting = await requireActive(roomId, hostId);
      const recordingId = new Types.ObjectId();
      const row = new RecordingCopy({
        _id: recordingId,
        roomId,
        hostUserId: hostId,
        title: meeting.title || "Meeting recording",
        status: "starting",
        open: true,
        globalSlot: "r1-demo",
        objectKey: `recordings/${hostId}/${roomId}/${recordingId}.mp4`,
        requestedAt: new Date(),
        quotaReserved: false,
        deadlineAt: new Date(Date.now() + RECORDING_MAX_SECONDS_COPY * 1000),
      });
      // Reuse the already-verified connected participant snapshot to avoid a
      // start race with an unexpected, unannounced attendee.
      if (!people.includes(hostId))
        throw new HttpError(
          409,
          "The host must be connected to start recording.",
        );
      try {
        await row.save();
      } catch {
        const concurrent = await RecordingCopy.findOne({ roomId, open: true });
        if (concurrent) return concurrent;
        throw new HttpError(
          409,
          "Another recording is active. Please wait for it to finish.",
        );
      }
      try {
        await RecordingBudgetCopy.updateOne(
          { _id: "r1-demo" },
          { $setOnInsert: { attempts: 0, seconds: 0, bytes: 0 } },
          { upsert: true },
        );
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
      const budget = await RecordingBudgetCopy.findOneAndUpdate(
        {
          _id: "r1-demo",
          attempts: { $lt: this.config!.RECORDING_MAX_ATTEMPTS },
          seconds: {
            $lte:
              this.config!.RECORDING_LIVEKIT_REMAINING_SECONDS -
              RECORDING_RESERVED_SECONDS_COPY,
          },
          bytes: {
            $lte:
              this.config!.RECORDING_B2_REMAINING_BYTES -
              RECORDING_RESERVED_BYTES_COPY,
          },
        },
        {
          $inc: {
            attempts: 1,
            seconds: RECORDING_RESERVED_SECONDS_COPY,
            bytes: RECORDING_RESERVED_BYTES_COPY,
          },
        },
      );
      if (!budget) {
        row.status = "failed";
        row.failure =
          "The conservative free recording budget is exhausted. No provider request was made.";
        row.open = false;
        row.globalSlot = undefined;
        row.endedAt = new Date();
        await row.save();
        throw new HttpError(409, row.failure, "RECORDING_BUDGET_EXHAUSTED");
      }
      row.quotaReserved = true;
      await row.save();
      let result: EgressResultCopy;
      try {
        result = await this.provider!.start(roomId, row.objectKey);
      } catch {
        row.failure =
          "The start result is being checked with LiveKit. Duplicate starts are blocked while it is unresolved.";
        row.stopRequestedAt = new Date();
        row.stopReason = "start-unconfirmed";
        await row.save();
        return row;
      }
      if (result.roomId !== roomId || !result.id) {
        row.failure =
          "The start result is being checked with LiveKit. Duplicate starts are blocked while it is unresolved.";
        row.stopRequestedAt = new Date();
        row.stopReason = "start-unconfirmed";
        await row.save();
        return row;
      }
      row.egressId = result.id;
      await row.save();
      await this.apply(row, result);
      return (await RecordingCopy.findById(row._id))!;
    });
  }
  async apply(r: RecordingDocumentCopy, result: EgressResultCopy) {
    if (
      !r.open ||
      r.deletedAt ||
      r.deleting ||
      result.roomId !== r.roomId ||
      result.id !== r.egressId
    )
      return;
    if (result.status === "completed") {
      r.status = "processing";
      r.finalizationStartedAt ??= new Date();
      r.finalizationChecks = (r.finalizationChecks ?? 0) + 1;
      const finalizationExpired =
        Date.now() - r.finalizationStartedAt.getTime() >= FINALIZATION_WINDOW_MS_COPY;
      const f = result.file;
      if (!f) {
        if (finalizationExpired) {
          r.status = "failed";
          r.failure =
            "LiveKit finished but did not return a verifiable MP4 result.";
          r.open = false;
          r.globalSlot = undefined;
          r.endedAt = new Date();
        }
        await r.save();
        return;
      }
      if (
        f.key !== r.objectKey ||
        f.size <= 0 ||
        !Number.isFinite(f.duration) ||
        f.duration <= 0
      ) {
        console.warn("LiveKit returned invalid recording output", {
          recordingId: String(r._id), egressId: r.egressId,
          expectedKey: r.objectKey, returnedKey: f.key,
          egressSize: f.size, egressDuration: f.duration,
        });
        r.status = "failed";
        r.failure = f.key !== r.objectKey
          ? "LiveKit returned an MP4 key different from the requested private object key."
          : "LiveKit returned an empty or invalid MP4 result.";
        r.open = false;
        r.globalSlot = undefined;
        r.endedAt = new Date();
        await r.save();
        return;
      }
      r.providerFileKey = f.key;
      r.providerFileSize = f.size;
      r.providerDurationSeconds = f.duration;
      r.providerStartedAt = f.startedAt;
      r.providerEndedAt = f.endedAt;
      if (r.lastHeadAttemptAt && Date.now() - r.lastHeadAttemptAt.getTime() < HEAD_BACKOFF_MS_COPY(r.finalizationChecks)) {
        await r.save();
        return;
      }
      if (finalizationExpired) {
        r.status = "failed";
        r.failure = "Private MP4 verification timed out before storage became verifiable.";
        r.open = false;
        r.globalSlot = undefined;
        r.endedAt = new Date();
        await r.save();
        return;
      }
      r.lastHeadAttemptAt = new Date();
      await r.save();
      try {
        await this.reserveB2Usage(1);
        const object = await this.provider!.head(r.objectKey);
        console.info("Recording storage verification", {
          recordingId: String(r._id), egressId: r.egressId,
          attempt: r.finalizationChecks, expectedKey: r.objectKey,
          returnedKey: f.key, egressSize: f.size,
          b2ContentLength: object.size, b2ContentType: object.contentType,
        });
        if (object.size !== f.size)
          throw new StorageVerificationMismatchCopy(`B2 content length mismatch (expected ${f.size}, received ${object.size}).`);
        if (!acceptedContentTypeCopy(object.contentType))
          throw new StorageVerificationMismatchCopy(`B2 content type mismatch (received ${object.contentType || "empty"}).`);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "unknown storage verification error";
        console.warn("Recording storage verification failed", {
          recordingId: String(r._id), egressId: r.egressId,
          attempt: r.finalizationChecks, expectedKey: r.objectKey,
          returnedKey: f.key, egressSize: f.size,
          errorName: error instanceof Error ? error.name : "UnknownError",
          error: detail,
          status: (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ?? null,
        });
        if (error instanceof StorageVerificationMismatchCopy || Date.now() - r.finalizationStartedAt.getTime() >= FINALIZATION_WINDOW_MS_COPY) {
          r.status = "failed";
          r.failure = `Private MP4 verification failed: ${detail}`;
          r.open = false;
          r.globalSlot = undefined;
          r.endedAt = new Date();
        } else {
          r.failure = null;
        }
        await r.save();
        return;
      }
      r.status = "completed";
      r.durationSeconds = f.duration;
      r.sizeBytes = f.size;
      r.startedAt = f.startedAt ?? r.startedAt;
      r.endedAt = f.endedAt ?? new Date();
      r.failure =
        f.duration > RECORDING_MAX_SECONDS_COPY + 5
          ? "The provider exceeded the requested duration; the private file is retained for review."
          : null;
      r.open = false;
      r.globalSlot = undefined;
    } else if (result.status === "failed") {
      r.status = "failed";
      r.failure =
        "Recording was interrupted or failed at the provider. Partial output is not marked completed.";
      r.open = false;
      r.globalSlot = undefined;
      r.endedAt = new Date();
    } else {
      r.status =
        result.status === "processing" || r.status === "processing"
          ? "processing"
          : result.status;
      if (result.status === "recording" && !r.startedAt)
        r.startedAt = new Date();
    }
    await r.save();
  }
  /** Called while admission/token issuance owns the meeting lifecycle lease. */
  async beforeJoin(roomId: string, identity: string) {
    if (!this.enabled) return;
    const r = await RecordingCopy.findOne({ roomId, open: true });
    if (!r || r.status === "awaiting_consent") return;
    const meeting = await loadMeeting(roomId);
    const acknowledged =
      identity === String(meeting.hostUserId)
        ? !!meeting.recordingNoticeAcknowledgedAt
        : !!(await JoinRequestCopy.exists({
            meetingId: roomId,
            participantIdentity: identity,
            status: "accepted",
            recordingNoticeAcknowledgedAt: { $ne: null },
          }));
    if (!acknowledged)
      throw new HttpError(
        409,
        "Acknowledge the recording notice before joining an active recording.",
        "RECORDING_NOTICE_REQUIRED",
      );
  }
  async stopRoom(roomId: string, reason: string) {
    if (!this.enabled) return;
    const r = await RecordingCopy.findOne({ roomId, open: true });
    if (!r) return;
    if (!r.stopRequestedAt) {
      r.stopRequestedAt = new Date();
      r.stopReason = reason;
      await r.save();
    }
    if (r.status === "awaiting_consent") {
      r.status = "failed";
      r.failure = "The old recording request was canceled before capture.";
      r.open = false;
      r.globalSlot = undefined;
      r.endedAt = new Date();
      await r.save();
      return;
    }
    try {
      if (!r.egressId) {
        const matches = (await this.provider!.list(roomId)).filter(
          (e) => e.file?.key === r.objectKey,
        );
        if (matches.length !== 1) throw safeError();
        r.egressId = matches[0].id;
        await r.save();
      }
      const result = await this.provider!.stop(r.egressId!);
      await this.apply(r, result);
      if (live(result)) throw safeError();
    } catch {
      throw safeError();
    }
  }
  async stop(roomId: string, hostId: string) {
    await this.host(roomId, hostId);
    return this.locked(roomId, async () => {
      await this.stopRoom(roomId, "host-stopped");
    });
  }
  /** Run on startup and periodically to recover provider state after restarts. */
  async tick() {
    if (!this.enabled || this.ticking) return;
    this.ticking = true;
    try {
      const recoveryCutoff = new Date(Date.now() - 24 * 60 * 60_000);
      const rows = await RecordingCopy.find({
        $or: [
          { open: true },
          {
            status: "failed",
            open: false,
            createdAt: { $gte: recoveryCutoff },
            providerFileKey: { $exists: true, $ne: null },
            providerFileSize: { $gt: 0 },
            providerDurationSeconds: { $gt: 0 },
          },
        ],
      })
        .sort({ globalSlot: -1, createdAt: 1 })
        .limit(10);
      for (const row of rows) {
        try {
          await this.locked(row.roomId, async () => {
            const r = await RecordingCopy.findById(row._id);
            if (!r) return;
            if (r.status === "failed" && !r.open) {
              if (r.createdAt < recoveryCutoff) return;
              if (r.lastHeadAttemptAt && Date.now() - r.lastHeadAttemptAt.getTime() < 30_000) return;
              r.lastHeadAttemptAt = new Date();
              await r.save();
              try {
                await this.verifyFailedRow(r);
              } catch {
                // Keep failed rows retryable while their provider metadata remains available.
              }
              return;
            }
            if (!r.open) return;
            const meeting = await loadMeeting(r.roomId);
            if (r.status === "awaiting_consent" && !r.egressId) {
              if (
                meeting.status !== "active" ||
                Date.now() - r.createdAt.getTime() > 600_000
              )
                await this.stopRoom(r.roomId, "request-expired");
              return;
            }
            const results = await this.provider!.list(r.roomId);
            const result = results.find(
              (e) =>
                e.id === r.egressId ||
                (!r.egressId && e.file?.key === r.objectKey),
            );
            if (result) {
              if (!r.egressId) {
                r.egressId = result.id;
                await r.save();
              }
              await this.apply(r, result);
            }
            if (!r.open) return;
            if (
              r.stopRequestedAt ||
              meeting.status !== "active" ||
              (r.deadlineAt && r.deadlineAt <= new Date())
            ) {
              await this.stopRoom(
                r.roomId,
                r.stopReason ||
                  (meeting.status !== "active"
                    ? "meeting-ended"
                    : "duration-limit"),
              );
              return;
            }
            const people = await this.provider!.participants(r.roomId);
            if (!people.includes(r.hostUserId))
              await this.stopRoom(r.roomId, "host-left");
          });
        } catch {
          /* Keep the persistent slot until LiveKit and B2 can be checked again. */
        }
      }
    } finally {
      this.ticking = false;
    }
  }
  startSupervisor() {
    if (!this.enabled || this.timer) return;
    void this.tick().catch(() =>
      console.error("Recording reconciliation unavailable."),
    );
    this.timer = setInterval(() => {
      void this.tick().catch(() =>
        console.error("Recording reconciliation unavailable."),
      );
    }, 2000);
    this.timer.unref();
  }
  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
  async shutdown() {
    this.close();
    if (!this.enabled) return;
    const rows = await RecordingCopy.find({ open: true })
      .sort({ globalSlot: -1 })
      .limit(10);
    await Promise.allSettled(
      rows.map((r) =>
        this.locked(r.roomId, () => this.stopRoom(r.roomId, "server-shutdown")),
      ),
    );
  }
}
