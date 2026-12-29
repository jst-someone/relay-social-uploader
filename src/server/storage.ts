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

const DEFAULT_S3_STREAM_IDLE_TIMEOUT_MS = 60_000;

export function attachStreamIdleTimeout(
  stream: Readable,
  idleTimeoutMs = DEFAULT_S3_STREAM_IDLE_TIMEOUT_MS
): () => void {
  let idleTimer: NodeJS.Timeout | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      stream.destroy(
        new Error(`Backblaze B2 stream idle for ${idleTimeoutMs}ms (no progress).`)
      );
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const cleanup = () => {
    if (idleTimer) clearTimeout(idleTimer);
    stream.removeListener("data", resetIdle);
    stream.removeListener("end", cleanup);
    stream.removeListener("error", cleanup);
    stream.removeListener("close", cleanup);
  };
  resetIdle();
  stream.on("data", resetIdle);
  // Keep stream paused until the consumer (for-await / pipe) attaches so no chunks are dropped.
  if (typeof stream.pause === "function") {
    stream.pause();
  }
  stream.once("end", cleanup);
  stream.once("error", cleanup);
  stream.once("close", cleanup);
  return cleanup;
}

export async function getObjectRangeStream(
  key: string,
  start: number,
  endInclusive: number,
  abortSignal?: AbortSignal
): Promise<{ stream: Readable; contentLength: number }> {
  // Dedicated header/connect timeout cleared as soon as headers arrive so slow-but-progressing
  // body reads are never aborted at 60s; parent abortSignal remains wired for lock cancellation.
  const headerController = new AbortController();
  const onParentAbort = () =>
    headerController.abort(abortSignal?.reason ?? new Error("Storage stream aborted."));
  if (abortSignal) {
    if (abortSignal.aborted) {
      onParentAbort();
    } else {
      abortSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const headerTimer = setTimeout(() => {
    headerController.abort(
      new Error(`Backblaze B2 range header timed out after ${DEFAULT_S3_OP_TIMEOUT_MS}ms.`)
    );
  }, DEFAULT_S3_OP_TIMEOUT_MS);
  headerTimer.unref?.();

  let res;
  try {
    res = await getB2Client().send(
      new GetObjectCommand({
        Bucket: config.b2.bucket,
        Key: key,
        Range: `bytes=${start}-${endInclusive}`
      }),
      { abortSignal: headerController.signal }
    );
  } finally {
    clearTimeout(headerTimer);
    if (abortSignal) {
      abortSignal.removeEventListener("abort", onParentAbort);
    }
  }

  if (!res.Body) {
    throw new Error(`Backblaze B2 returned empty body for range ${start}-${endInclusive}`);
  }
  const stream = res.Body as Readable;
  attachStreamIdleTimeout(stream, DEFAULT_S3_STREAM_IDLE_TIMEOUT_MS);
  if (abortSignal) {
    const onStreamAbort = () =>
      stream.destroy(abortSignal.reason ?? new Error("Storage stream aborted."));
    if (abortSignal.aborted) {
      onStreamAbort();
    } else {
      abortSignal.addEventListener("abort", onStreamAbort, { once: true });
      stream.once("close", () => abortSignal.removeEventListener("abort", onStreamAbort));
    }
  }
  return {
    stream,
    contentLength: Number(res.ContentLength ?? endInclusive - start + 1)
  };
}

export async function getObjectBuffer(key: string, abortSignal?: AbortSignal): Promise<Buffer> {
  const { stream } = await getObjectRangeStream(key, 0, Number.MAX_SAFE_INTEGER, abortSignal).catch(
    async () => {
      // Fallback plain GetObject if Range header isn't accepted for full object
      const res = await getB2Client().send(
        new GetObjectCommand({
          Bucket: config.b2.bucket,
          Key: key
        }),
        { abortSignal: withS3TimeoutSignal(abortSignal, DEFAULT_S3_OP_TIMEOUT_MS) }
      );
      if (!res.Body) {
        throw new Error(`Backblaze B2 returned empty body for key ${key}`);
      }
      return { stream: res.Body as Readable, contentLength: Number(res.ContentLength ?? 0) };
    }
  );
  return readPausedStreamToBuffer(stream, DEFAULT_S3_STREAM_IDLE_TIMEOUT_MS, abortSignal);
}

export function readPausedStreamToBuffer(
  stream: Readable,
  idleTimeoutMs = DEFAULT_S3_STREAM_IDLE_TIMEOUT_MS,
  abortSignal?: AbortSignal
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let idleTimer: NodeJS.Timeout | undefined;
  const resetIdle = (rejectFn: (e: Error) => void) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const err = new Error(`Backblaze B2 buffer read idle for ${idleTimeoutMs}ms.`);
      stream.destroy(err);
      rejectFn(err);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      abortSignal?.removeEventListener("abort", onAbort);
      reject(err);
    };
    const onAbort = () => {
      stream.destroy();
      fail(abortSignal?.reason ?? new Error("Storage buffer read aborted."));
    };
    if (abortSignal?.aborted) {
      onAbort();
      return;
    }
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    resetIdle(fail);
    stream.on("data", (chunk: Buffer | Uint8Array) => {
      resetIdle(fail);
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.once("end", () => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      abortSignal?.removeEventListener("abort", onAbort);
      resolve(Buffer.concat(chunks));
    });
    stream.once("error", (err) => {
      fail(err);
    });
    // getObjectStream() pauses the stream after attaching its idle listener to prevent data loss;
    // resume explicitly now that our data/end/error handlers are attached.
    stream.resume();
  });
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
