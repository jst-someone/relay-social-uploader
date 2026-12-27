import type { PostStatus } from "../../shared/types.js";

export class ProviderError extends Error {
  code: string;
  retryable: boolean;
  needsCheck: boolean;
  needsReconnect: boolean;
  httpStatus?: number;

  constructor(options: {
    message: string;
    code?: string;
    retryable?: boolean;
    needsCheck?: boolean;
    needsReconnect?: boolean;
    httpStatus?: number;
  }) {
    super(options.message);
    this.name = "ProviderError";
    this.code = options.code ?? "PROVIDER_ERROR";
    this.retryable = Boolean(options.retryable);
    this.needsCheck = Boolean(options.needsCheck);
    this.needsReconnect = Boolean(options.needsReconnect);
    this.httpStatus = options.httpStatus;
  }
}

export function classifyHttpError(
  status: number,
  bodyText: string,
  fallbackCode?: string
): ProviderError {
  let code = fallbackCode ?? `HTTP_${status}`;
  let message = bodyText.slice(0, 600);

  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const errObj = parsed.error as Record<string, unknown> | undefined;
    if (errObj) {
      if (typeof errObj.code === "number" || typeof errObj.code === "string") {
        code = String(errObj.code);
      }
      if (typeof errObj.message === "string") {
        message = errObj.message;
      }
      if (typeof errObj.error_subcode === "number") {
        code = `${code}/${errObj.error_subcode}`;
      }
    } else if (typeof parsed.error === "string") {
      code = parsed.error;
      if (typeof parsed.error_description === "string") {
        message = parsed.error_description;
      }
    }
  } catch {
    // Keep raw text snippet
  }

  const normalizedCode = code.split("/")[0];
  const isAuth =
    status === 401 ||
    normalizedCode === "190" ||
    normalizedCode === "invalid_grant" ||
    normalizedCode === "access_token_invalid";
  const isRetryable = !isAuth && (status === 429 || status >= 500);
  return new ProviderError({
    message: message || `HTTP ${status}`,
    code,
    retryable: isRetryable,
    needsReconnect: isAuth,
    httpStatus: status
  });
}

export interface PostJobContext {
  postId: string;
  videoId: string;
  storageKey: string;
  coverKey: string | null;
  mimeType: string;
  sizeBytes: number;
  accessToken: string;
  platformAccountId: string;
  metadata: Record<string, unknown>;
  uploadSessionUrl: string | null;
  uploadOffset: number;
  containerId: string | null;
  remoteId: string | null;
  status: PostStatus;
  saveProgress: (patch: {
    status?: PostStatus;
    uploadSessionUrl?: string | null;
    uploadOffset?: number;
    containerId?: string | null;
    remoteId?: string | null;
    publishedUrl?: string | null;
    actualPrivacy?: string | null;
    actualProcessingStatus?: string | null;
    aiLabelVerified?: boolean | null;
    publishedAt?: Date | null;
  }) => Promise<void>;
  getRangeStream: (start: number, endInclusive: number) => Promise<NodeJS.ReadableStream>;
  getSignedVideoUrl: (expiresInSec?: number) => Promise<string>;
  getSignedCoverUrl: (expiresInSec?: number) => Promise<string | null>;
  getCoverBuffer: () => Promise<Buffer | null>;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export interface PublishOutcome {
  status: PostStatus;
  remoteId?: string | null;
  publishedUrl?: string | null;
  actualPrivacy?: string | null;
  actualProcessingStatus?: string | null;
  aiLabelVerified?: boolean | null;
  nextPollDelayMs?: number;
}
