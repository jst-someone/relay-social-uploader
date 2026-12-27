import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "node:stream";
import { config } from "./config.js";

export const DEFAULT_PART_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB parts (supports 200 MB+ easily)

let clientInstance: S3Client | null = null;

export function isR2Configured(): boolean {
  return Boolean(
    config.r2.accountId &&
      config.r2.accessKeyId &&
      config.r2.secretAccessKey &&
      config.r2.bucket
  );
}

export function getR2Client(): S3Client {
  if (!clientInstance) {
    if (!isR2Configured()) {
      throw new Error(
        "Cloudflare R2 is not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET."
      );
    }
    clientInstance = new S3Client({
      region: "auto",
      endpoint: `https://${config.r2.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.r2.accessKeyId,
        secretAccessKey: config.r2.secretAccessKey
      }
    });
  }
  return clientInstance;
}

export async function createMultipartUpload(
  key: string,
  contentType: string
): Promise<string> {
  const res = await getR2Client().send(
    new CreateMultipartUploadCommand({
      Bucket: config.r2.bucket,
      Key: key,
      ContentType: contentType
    })
  );
  if (!res.UploadId) {
    throw new Error("R2 did not return an UploadId.");
  }
  return res.UploadId;
}

export async function signMultipartPartUrls(
  key: string,
  uploadId: string,
  partNumbers: number[],
  expiresInSec = 3600
): Promise<Array<{ partNumber: number; url: string }>> {
  const client = getR2Client();
  const signed = await Promise.all(
    partNumbers.map(async (partNumber) => {
      const cmd = new UploadPartCommand({
        Bucket: config.r2.bucket,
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
  parts: Array<{ partNumber: number; etag: string }>
): Promise<void> {
  const sorted = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => ({
      PartNumber: p.partNumber,
      ETag: p.etag.replace(/^"+|"+$/g, "").length > 0 ? `"${p.etag.replace(/^"+|"+$/g, "")}"` : p.etag
    }));

  await getR2Client().send(
    new CompleteMultipartUploadCommand({
      Bucket: config.r2.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: sorted }
    })
  );
}

export async function abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  await getR2Client().send(
    new AbortMultipartUploadCommand({
      Bucket: config.r2.bucket,
      Key: key,
      UploadId: uploadId
    })
  );
}

export async function headObject(
  key: string
): Promise<{ sizeBytes: number; contentType: string | null }> {
  const res = await getR2Client().send(
    new HeadObjectCommand({
      Bucket: config.r2.bucket,
      Key: key
    })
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
    Bucket: config.r2.bucket,
    Key: key,
    ...(downloadFilename
      ? { ResponseContentDisposition: `attachment; filename="${downloadFilename.replace(/"/g, "")}"` }
      : {})
  });
  return getSignedUrl(getR2Client(), cmd, { expiresIn: expiresInSec });
}

export async function getObjectRangeStream(
  key: string,
  start: number,
  endInclusive: number
): Promise<{ stream: Readable; contentLength: number }> {
  const res = await getR2Client().send(
    new GetObjectCommand({
      Bucket: config.r2.bucket,
      Key: key,
      Range: `bytes=${start}-${endInclusive}`
    })
  );
  if (!res.Body) {
    throw new Error(`R2 returned empty body for range ${start}-${endInclusive}`);
  }
  return {
    stream: res.Body as Readable,
    contentLength: Number(res.ContentLength ?? endInclusive - start + 1)
  };
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  const res = await getR2Client().send(
    new GetObjectCommand({
      Bucket: config.r2.bucket,
      Key: key
    })
  );
  if (!res.Body) {
    throw new Error(`R2 returned empty body for key ${key}`);
  }
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}

export async function getPresignedPutUrl(
  key: string,
  contentType: string,
  expiresInSec = 900
): Promise<string> {
  const cmd = new PutObjectCommand({
    Bucket: config.r2.bucket,
    Key: key,
    ContentType: contentType
  });
  return getSignedUrl(getR2Client(), cmd, { expiresIn: expiresInSec });
}

export async function deleteObject(key: string): Promise<void> {
  await getR2Client().send(
    new DeleteObjectCommand({
      Bucket: config.r2.bucket,
      Key: key
    })
  );
}
