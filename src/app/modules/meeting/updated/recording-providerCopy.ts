import {
  EgressClient,
  EgressStatus,
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptionsPreset,
  RoomServiceClient,
  S3Upload,
  type EgressInfo,
} from "livekit-server-sdk";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { AppConfig } from "../../../config/env.js";
import type { RecordingConfigCopy } from "./recording-configCopy.js";

export type EgressResultCopy = {
  id: string;
  roomId: string;
  status: "starting" | "recording" | "processing" | "completed" | "failed";
  file?: { key: string; size: number; duration: number; startedAt: Date | null; endedAt: Date | null };
};
export interface RecordingProviderCopy {
  participants(roomId: string): Promise<string[]>;
  start(roomId: string, objectKey: string): Promise<EgressResultCopy>;
  list(roomId: string): Promise<EgressResultCopy[]>;
  stop(egressId: string): Promise<EgressResultCopy>;
  head(key: string): Promise<{ size: number; contentType: string }>;
  url(key: string, download: boolean): Promise<string>;
  delete(key: string, beforeListPage: () => Promise<void>, onVersionDeleted?: () => Promise<void>): Promise<void>;
}

export function egressResultCopy(info: EgressInfo): EgressResultCopy {
  const statuses: Record<number, EgressResultCopy["status"]> = {
    [EgressStatus.EGRESS_STARTING]: "starting",
    [EgressStatus.EGRESS_ACTIVE]: "recording",
    [EgressStatus.EGRESS_ENDING]: "processing",
    [EgressStatus.EGRESS_COMPLETE]: "completed",
    [EgressStatus.EGRESS_FAILED]: "failed",
    [EgressStatus.EGRESS_ABORTED]: "failed",
    [EgressStatus.EGRESS_LIMIT_REACHED]: "failed",
  };
  // LiveKit currently returns terminal file output in EgressInfo.result.file on
  // some Cloud/API versions. Newer responses expose fileResults[]. Keep both
  // forms: looking only at fileResults turns a successful Egress into a
  // zero-byte placeholder and incorrectly marks its MP4 as failed.
  const file = info.fileResults?.[0] ??
    (info.result?.case === "file" ? info.result.value : undefined);
  const requestedKey = info.request?.case === "roomComposite"
    ? (info.request.value.fileOutputs?.[0]?.filepath ?? (info.request.value.output?.case === "file" ? info.request.value.output.value.filepath : undefined))
    : undefined;
  const date = (ns: bigint) => ns > 0n ? new Date(Number(ns / 1_000_000n)) : null;
  return {
    id: info.egressId,
    roomId: info.roomName,
    status: statuses[info.status] ?? "failed",
    file: file
      ? { key: file.filename || file.location || requestedKey || "", size: Number(file.size), duration: Number(file.duration) / 1e9, startedAt: date(file.startedAt), endedAt: date(file.endedAt) }
      : requestedKey && statuses[info.status] !== "completed"
        ? { key: requestedKey, size: 0, duration: 0, startedAt: null, endedAt: null }
        : undefined,
  };
}

/** Permanently remove every version and delete marker for the one opaque object key. */
export async function deleteAllObjectVersionsCopy(
  key: string,
  listPage: (markers: { KeyMarker?: string; VersionIdMarker?: string }) => Promise<{
    Versions?: { Key?: string; VersionId?: string }[];
    DeleteMarkers?: { Key?: string; VersionId?: string }[];
    IsTruncated?: boolean;
    NextKeyMarker?: string;
    NextVersionIdMarker?: string;
  }>,
  deleteVersion: (versionId: string) => Promise<void>,
  beforeListPage: () => Promise<void>,
) {
  let markers: { KeyMarker?: string; VersionIdMarker?: string } = {};
  let pages = 0;
  do {
    if (++pages > 100) throw new Error("B2 object version history exceeds the safe deletion page limit.");
    await beforeListPage();
    const page = await listPage(markers);
    const versions = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter((item) => item.Key === key);
    for (const version of versions) {
      if (!version.VersionId) throw new Error("B2 returned an object version without an ID.");
      await deleteVersion(version.VersionId);
    }
    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker) throw new Error("B2 truncated object version listing without a continuation marker.");
    markers = { KeyMarker: page.NextKeyMarker, VersionIdMarker: page.NextVersionIdMarker };
  } while (true);
}

export function recordingProviderCopy(app: AppConfig, config: RecordingConfigCopy): RecordingProviderCopy {
  const lk = app.livekit!;
  const host = lk.url.replace(/^ws/, "http");
  const egress = new EgressClient(host, lk.apiKey, lk.apiSecret, { requestTimeout: 8, failover: false });
  const rooms = new RoomServiceClient(host, lk.apiKey, lk.apiSecret, { requestTimeout: 8, failover: false });
  const s3 = new S3Client({
    region: config.B2_REGION,
    endpoint: config.B2_ENDPOINT,
    credentials: { accessKeyId: config.B2_APPLICATION_KEY_ID, secretAccessKey: config.B2_APPLICATION_KEY },
    forcePathStyle: true,
    // B2 can take a few seconds to expose a freshly completed Egress object.
    // Keep retries bounded so a provider outage never creates an unbounded
    // recording request or bypasses the existing finalization safeguards.
    maxAttempts: 2,
    requestHandler: { requestTimeout: 15000, connectionTimeout: 5000 },
  });
  const object = (Key: string) => ({ Bucket: config.B2_BUCKET, Key });
  return {
    async participants(roomId) {
      return (await rooms.listParticipants(roomId)).filter((p) => p.kind !== 2).map((p) => p.identity);
    },
    async start(roomId, objectKey) {
      const output = new EncodedFileOutput({
        fileType: EncodedFileType.MP4,
        filepath: objectKey,
        disableManifest: true,
        output: {
          case: "s3",
          value: new S3Upload({
            accessKey: config.B2_APPLICATION_KEY_ID,
            secret: config.B2_APPLICATION_KEY,
            bucket: config.B2_BUCKET,
            region: config.B2_REGION,
            endpoint: config.B2_ENDPOINT,
            forcePathStyle: true,
          }),
        },
      });
      return egressResultCopy(await egress.startRoomCompositeEgress(roomId, output, {
        layout: "grid",
        encodingOptions: EncodingOptionsPreset.H264_720P_30,
      }));
    },
    async list(roomId) { return (await egress.listEgress({ roomName: roomId })).map(egressResultCopy); },
    async stop(id) { return egressResultCopy(await egress.stopEgress(id)); },
    async head(key) {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const result = await s3.send(new HeadObjectCommand(object(key)));
          return { size: result.ContentLength ?? 0, contentType: (result.ContentType ?? "").split(";", 1)[0].trim().toLowerCase() };
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Backblaze object verification failed.");
    },
    async url(key, download) {
      return getSignedUrl(s3, new GetObjectCommand({ ...object(key), ResponseContentType: "video/mp4",
        ResponseContentDisposition: `${download ? "attachment" : "inline"}; filename="meeting-recording.mp4"` }), { expiresIn: 300 });
    },
    async delete(key, beforeListPage, onVersionDeleted) {
      await deleteAllObjectVersionsCopy(
        key,
        async (markers) => s3.send(new ListObjectVersionsCommand({ Bucket: config.B2_BUCKET, Prefix: key, ...markers, MaxKeys: 1000 })),
        async (versionId) => { await beforeListPage(); await s3.send(new DeleteObjectCommand({ ...object(key), VersionId: versionId })); await onVersionDeleted?.(); },
        beforeListPage,
      );
    },
  };
}
