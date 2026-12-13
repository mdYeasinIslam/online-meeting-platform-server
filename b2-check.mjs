import { S3Client, ListObjectVersionsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
const s3 = new S3Client({
  region: process.env.B2_REGION,
  endpoint: process.env.B2_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.B2_APPLICATION_KEY_ID,
    secretAccessKey: process.env.B2_APPLICATION_KEY,
  },
  maxAttempts: 1,
  requestHandler: { requestTimeout: 60000, connectionTimeout: 10000 },
});
async function run(label, command) {
  const t = Date.now();
  try {
    const r = await s3.send(command);
    console.log(label, "OK", Date.now() - t, "ms",
      "items:", (r.Versions ?? r.Contents ?? []).length,
      "markers:", (r.DeleteMarkers ?? []).length);
  } catch (e) {
    console.log(label, "FAIL", Date.now() - t, "ms", e.name, e.$metadata?.httpStatusCode, e.message);
  }
}
await run("ListObjectsV2     ", new ListObjectsV2Command({ Bucket: process.env.B2_BUCKET, Prefix: "recordings/", MaxKeys: 5 }));
await run("ListObjectVersions", new ListObjectVersionsCommand({ Bucket: process.env.B2_BUCKET, Prefix: "recordings/", MaxKeys: 5 }));
