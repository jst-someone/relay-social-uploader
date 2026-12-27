export type Platform = "youtube" | "instagram" | "facebook" | "tiktok";
export type OAuthProvider = "google" | "facebook" | "instagram" | "tiktok";

export type PostStatus =
  | "queued"
  | "uploading"
  | "processing"
  | "published"
  | "draft_sent"
  | "scheduled"
  | "failed"
  | "needs_check";

export type AccountStatus = "connected" | "needs_reconnect";

export type UploadStatus = "uploading" | "uploaded" | "failed" | "deleted";

export interface SocialAccountDTO {
  id: string;
  platform: Platform;
  platformAccountId: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  status: AccountStatus;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  scopes: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface VideoProbeInfo {
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  sizeBytes: number;
  mimeType: string;
}

export interface PlatformCompatibility {
  compatible: boolean;
  blockers: string[];
  warnings: string[];
}

export type ValidationMap = Record<Platform, PlatformCompatibility>;

export interface CommonMetadata {
  caption: string;
  hashtags: string[];
  coverTimestampSec: number | null;
  coverKey: string | null;
  aiGenerated: boolean;
  paidPromotion: boolean;
}

export interface YouTubeMetadata {
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  defaultLanguage: string;
  privacyStatus: "public" | "unlisted" | "private";
  selfDeclaredMadeForKids: boolean;
  containsSyntheticMedia: boolean;
  hasPaidProductPlacement: boolean;
  license: "youtube" | "creativeCommon";
  embeddable: boolean;
  notifySubscribers: boolean;
  publishAt: string | null;
}

export interface InstagramMetadata {
  caption: string;
  shareToFeed: boolean;
  thumbOffsetMs: number | null;
  coverUrl: string | null;
  collaborators: string[];
  userTags: string[];
  locationId: string | null;
  audioName: string | null;
  isAiGenerated: boolean;
  paidPromotionNote: boolean;
}

export interface FacebookMetadata {
  title: string;
  description: string;
  videoState: "PUBLISHED" | "DRAFT" | "SCHEDULED";
  scheduledPublishTime: string | null;
  place: string | null;
  isAiGenerated: boolean;
  paidPromotionNote: boolean;
}

export interface TikTokMetadata {
  mode: "draft" | "direct";
  caption: string; // Stored locally for Copy Caption button in draft mode
  privacyLevel:
    | ""
    | "PUBLIC_TO_EVERYONE"
    | "MUTUAL_FOLLOW_FRIENDS"
    | "FOLLOWER_OF_CREATOR"
    | "SELF_ONLY";
  allowComment: boolean;
  allowDuet: boolean;
  allowStitch: boolean;
  isAigc: boolean;
  brandContentToggle: boolean;
  brandOrganicToggle: boolean;
  musicUsageConsent: boolean;
  videoCoverTimestampMs: number | null;
}

export interface PublishPayload {
  platforms: {
    youtube?: { enabled: boolean; accountId: string; metadata: YouTubeMetadata };
    instagram?: { enabled: boolean; accountId: string; metadata: InstagramMetadata };
    facebook?: { enabled: boolean; accountId: string; metadata: FacebookMetadata };
    tiktok?: { enabled: boolean; accountId: string; metadata: TikTokMetadata };
  };
}

export interface PlatformPostDTO {
  id: string;
  videoId: string;
  socialAccountId: string;
  platform: Platform;
  metadata: Record<string, unknown>;
  status: PostStatus;
  uploadOffset: number;
  hasUploadSession: boolean;
  containerId: string | null;
  remoteId: string | null;
  publishedUrl: string | null;
  actualPrivacy: string | null;
  actualProcessingStatus: string | null;
  aiLabelVerified: boolean | null;
  errorCode: string | null;
  errorMessage: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  scheduledFor: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VideoDTO {
  id: string;
  title: string | null;
  originalFilename: string;
  storageKey: string;
  coverKey: string | null;
  coverUrl: string | null;
  downloadUrl: string | null;
  mimeType: string;
  sizeBytes: number;
  uploadStatus: UploadStatus;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  probeError: string | null;
  validation: Partial<ValidationMap>;
  r2DeletedAt: string | null;
  cleanupEligibleAt: string | null;
  createdAt: string;
  updatedAt: string;
  posts: PlatformPostDTO[];
}

export interface ConfigStatusDTO {
  email: string;
  features: {
    tiktokDirectPost: boolean;
  };
  providersConfigured: Record<OAuthProvider, boolean>;
  redirectUris: Record<OAuthProvider, string>;
  r2CleanupDays: number;
}

export interface PendingFacebookPage {
  id: string;
  name: string;
  category?: string;
  pictureUrl?: string | null;
}
