import { z } from "zod";

const settings = z.object({
  RECORDING_ENABLED: z.literal("true"),
  RECORDING_LIVEKIT_PLAN: z.literal("build"),
  RECORDING_B2_PRIVATE_BUCKET_VERIFIED: z.literal("true"),
  RECORDING_B2_ZERO_DOLLAR_CAPS_VERIFIED: z.literal("true"),
  RECORDING_QUOTA_VERIFIED_AT: z.iso.datetime(),
  RECORDING_LIVEKIT_REMAINING_SECONDS: z.coerce
    .number()
    .int()
    .min(360)
    .max(3600),
  RECORDING_B2_REMAINING_BYTES: z.coerce
    .number()
    .int()
    .min(268435456)
    .max(10_000_000_000),
  RECORDING_B2_REMAINING_DOWNLOAD_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000_000),
  RECORDING_B2_REMAINING_CLASS_B: z.coerce.number().int().min(1).max(2500),
  RECORDING_B2_REMAINING_CLASS_C: z.coerce.number().int().min(1).max(2500),
  RECORDING_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(15).default(15),
  B2_BUCKET: z.literal("video-conference"),
  B2_REGION: z.literal("us-east-005"),
  B2_ENDPOINT: z.literal("https://s3.us-east-005.backblazeb2.com"),
  B2_APPLICATION_KEY_ID: z.string().min(1),
  B2_APPLICATION_KEY: z.string().min(1),
});
export type RecordingConfigCopy = z.infer<typeof settings>;

export function readRecordingConfigCopy(
  env: NodeJS.ProcessEnv = process.env,
): RecordingConfigCopy | undefined {
  if (env.RECORDING_ENABLED !== "true") return undefined;
  const result = settings.safeParse(env);
  // Optional feature configuration never prevents the existing application starting.
  return result.success ? result.data : undefined;
}
export function quotaIsCurrentCopy(
  config: RecordingConfigCopy,
  now = Date.now(),
) {
  const age = now - Date.parse(config.RECORDING_QUOTA_VERIFIED_AT);
  return age >= 0 && age <= 24 * 60 * 60 * 1000;
}
export const RECORDING_MAX_SECONDS_COPY = 300;
export const RECORDING_RESERVED_SECONDS_COPY = 360;
export const RECORDING_RESERVED_BYTES_COPY = 256 * 1024 * 1024;
