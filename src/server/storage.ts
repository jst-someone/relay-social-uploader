import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  ListMultipartUploadsCommand
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import { config, isB2EndpointRegionConsistent } from "./config.js";

const DEFAULT_S3_OP_TIMEOUT_MS = 60_000;
const DEFAULT_S3_STREAM_TIMEOUT_MS = 120_000;

function withS3TimeoutSignal(abortSignal?: AbortSignal, timeoutMs = DEFAULT_S3_OP_TIMEOUT_MS): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!abortSignal) return timeoutSignal;
  return AbortSignal.any([abortSignal, timeoutSignal]);
}

export const DEFAULT_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB parts (S3/B2 minimum; more resilient on mobile/flaky networks)

let clientInstance: S3Client | null = null;

export function isB2Configured(): boolean {
  return Boolean(
    config.b2.endpoint &&
      config.b2.region &&
      isB2EndpointRegionConsistent(config.b2.endpoint, config.b2.region) &&
      config.b2.keyId &&
      config.b2.appKey &&
      config.b2.bucket
  );
}

// Backward-compatible alias for existing internal callers
export const isR2Configured = isB2Configured;

export function getB2Client(): S3Client {
  if (!clientInstance) {
    if (!isB2Configured()) {
      throw new Error(
        "Backblaze B2 is not configured. Set B2_ENDPOINT, B2_REGION, B2_KEY_ID, B2_APP_KEY, and B2_BUCKET."
      );
    }
    clientInstance = new S3Client({
      region: config.b2.region,
      endpoint: config.b2.endpoint,
      // Backblaze B2 S3-compatible endpoints work most reliably with path-style URLs.
      forcePathStyle: true,
      // AWS SDK v3 defaults to CRC32 checksum query params that break presigned multipart uploads on Backblaze B2.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      credentials: {
        accessKeyId: config.b2.keyId,
        secretAccessKey: config.b2.appKey
      }
    });
  }
  return clientInstance;
}

// Backward-compatible alias for existing internal callers
export const getR2Client = getB2Client;

export async function createMultipartUpload(
  key: string,
  contentType: string,
  abortSignal?: AbortSignal
): Promise<string> {
  const res = await getB2Client().send(
    new CreateMultipartUploadCommand({
      Bucket: config.b2.bucket,
      Key: key,
      ContentType: contentType
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
  if (!res.UploadId) {
    throw new Error("Backblaze B2 did not return an UploadId.");
  }
  return res.UploadId;
}

export async function signMultipartPartUrls(
  key: string,
  uploadId: string,
  partNumbers: number[],
  expiresInSec = 3600
): Promise<Array<{ partNumber: number; url: string }>> {
  const client = getB2Client();
  const signed = await Promise.all(
    partNumbers.map(async (partNumber) => {
      const cmd = new UploadPartCommand({
        Bucket: config.b2.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber
      });
      const url = await getSignedUrl(client, cmd, { expiresIn: expiresInSec });
      return { partNumber, url };
    })
  );
  return signed;
}

export async function completeMultipartUpload(
  key: string,
  uploadId: string,
  parts: Array<{ partNumber: number; etag: string }>,
  abortSignal?: AbortSignal
): Promise<void> {
  const sorted = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => ({
      PartNumber: p.partNumber,
      ETag: p.etag.replace(/^"+|"+$/g, "").length > 0 ? `"${p.etag.replace(/^"+|"+$/g, "")}"` : p.etag
    }));

  await getB2Client().send(
    new CompleteMultipartUploadCommand({
      Bucket: config.b2.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: sorted }
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
}

export async function abortMultipartUpload(
  key: string,
  uploadId: string,
  abortSignal?: AbortSignal
): Promise<void> {
  await getB2Client().send(
    new AbortMultipartUploadCommand({
      Bucket: config.b2.bucket,
      Key: key,
      UploadId: uploadId
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
}

export async function headObject(
  key: string,
  abortSignal?: AbortSignal
): Promise<{ sizeBytes: number; contentType: string | null }> {
  const res = await getB2Client().send(
    new HeadObjectCommand({
      Bucket: config.b2.bucket,
      Key: key
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
  return {
    sizeBytes: Number(res.ContentLength ?? 0),
    contentType: res.ContentType ?? null
  };
}

export async function getPresignedGetUrl(
  key: string,
  expiresInSec = 7200,
  downloadFilename?: string
): Promise<string> {
  const cmd = new GetObjectCommand({
    Bucket: config.b2.bucket,
    Key: key,
    ...(downloadFilename
      ? { ResponseContentDisposition: `attachment; filename="${downloadFilename.replace(/"/g, "")}"` }
      : {})
  });
  return getSignedUrl(getB2Client(), cmd, { expiresIn: expiresInSec });
}

export async function getObjectRangeStream(
  key: string,
  start: number,
  endInclusive: number,
  abortSignal?: AbortSignal
): Promise<{ stream: Readable; contentLength: number }> {
  const res = await getB2Client().send(
    new GetObjectCommand({
      Bucket: config.b2.bucket,
      Key: key,
      Range: `bytes=${start}-${endInclusive}`
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal, DEFAULT_S3_STREAM_TIMEOUT_MS) }
  );
  if (!res.Body) {
    throw new Error(`Backblaze B2 returned empty body for range ${start}-${endInclusive}`);
  }
  return {
    stream: res.Body as Readable,
    contentLength: Number(res.ContentLength ?? endInclusive - start + 1)
  };
}

export async function getObjectBuffer(key: string, abortSignal?: AbortSignal): Promise<Buffer> {
  const effectiveSignal = withS3TimeoutSignal(abortSignal, DEFAULT_S3_STREAM_TIMEOUT_MS);
  const res = await getB2Client().send(
    new GetObjectCommand({
      Bucket: config.b2.bucket,
      Key: key
    }),
    { abortSignal: effectiveSignal }
  );
  if (!res.Body) {
    throw new Error(`Backblaze B2 returned empty body for key ${key}`);
  }
  if (effectiveSignal.aborted) {
    (res.Body as { destroy?: () => void }).destroy?.();
    throw effectiveSignal.reason ?? new Error("Storage buffer read aborted.");
  }
  let onAbort: (() => void) | undefined;
  try {
    const bytes = await Promise.race([
      res.Body.transformToByteArray(),
      new Promise<never>((_, reject) => {
        onAbort = () => {
          (res.Body as { destroy?: () => void }).destroy?.();
          reject(effectiveSignal.reason ?? new Error("Storage buffer read aborted."));
        };
        effectiveSignal.addEventListener("abort", onAbort, { once: true });
      })
    ]);
    return Buffer.from(bytes);
  } finally {
    if (onAbort) effectiveSignal.removeEventListener("abort", onAbort);
  }
}

export async function getPresignedPutUrl(
  key: string,
  contentType: string,
  expiresInSec = 900
): Promise<string> {
  const cmd = new PutObjectCommand({
    Bucket: config.b2.bucket,
    Key: key,
    ContentType: contentType
  });
  return getSignedUrl(getB2Client(), cmd, { expiresIn: expiresInSec });
}

export async function deleteObject(key: string, abortSignal?: AbortSignal): Promise<void> {
  await getB2Client().send(
    new DeleteObjectCommand({
      Bucket: config.b2.bucket,
      Key: key
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
}

export async function listObjectsByPrefix(
  prefix: string,
  maxKeys = 200,
  abortSignal?: AbortSignal
): Promise<Array<{ key: string; lastModified: Date | null }>> {
  const page = await listObjectsPageByPrefix(prefix, maxKeys, undefined, abortSignal);
  return page.items;
}

export async function listObjectsPageByPrefix(
  prefix: string,
  maxKeys = 200,
  continuationToken?: string,
  abortSignal?: AbortSignal
): Promise<{
  items: Array<{ key: string; lastModified: Date | null }>;
  nextContinuationToken: string | undefined;
}> {
  const res = await getB2Client().send(
    new ListObjectsV2Command({
      Bucket: config.b2.bucket,
      Prefix: prefix,
      MaxKeys: maxKeys,
      ...(continuationToken ? { ContinuationToken: continuationToken } : {})
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
  const items: Array<{ key: string; lastModified: Date | null }> = [];
  for (const obj of res.Contents ?? []) {
    if (obj.Key) {
      items.push({ key: obj.Key, lastModified: obj.LastModified ?? null });
    }
  }
  return {
    items,
    nextContinuationToken: res.IsTruncated ? res.NextContinuationToken : undefined
  };
}

export async function listMultipartUploads(
  prefix = "videos/",
  maxUploads = 100,
  abortSignal?: AbortSignal
): Promise<Array<{ key: string; uploadId: string; initiated: Date | null }>> {
  const res = await getB2Client().send(
    new ListMultipartUploadsCommand({
      Bucket: config.b2.bucket,
      Prefix: prefix,
      MaxUploads: maxUploads
    }),
    { abortSignal: withS3TimeoutSignal(abortSignal) }
  );
  const uploads: Array<{ key: string; uploadId: string; initiated: Date | null }> = [];
  for (const u of res.Uploads ?? []) {
    if (u.Key && u.UploadId) {
      uploads.push({
        key: u.Key,
        uploadId: u.UploadId,
        initiated: u.Initiated ?? null
      });
    }
  }
  return uploads;
}
