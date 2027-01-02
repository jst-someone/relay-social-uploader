export type Platform = "youtube" | "instagram" | "facebook" | "tiktok";
export type OAuthProvider = "google" | "facebook" | "instagram" | "tiktok";

export type PostStatus =
  | "queued"
  | "uploading"
  | "processing"
  | "published"
  | "draft_sent"
  | "scheduled"
  | "paused"
  | "failed"
  | "needs_check";

export type AccountStatus = "connected" | "needs_reconnect";

export type UploadStatus =
  | "uploading"
  | "uploaded"
  | "deleting"
  | "needs_probe"
  | "delete_failed"
  | "failed"
  | "deleted";

export interface SocialAccountDTO {
  id: string;
  platform: Platform;
  platformAccountId: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  status: AccountStatus;
  defaultAiGenerated: boolean;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  hasRefreshToken?: boolean;
  scopes: string | null;
  lastError: string | null;
  lastVerifiedAt?: string | null;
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
  uploadMode?: "short" | "video";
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
  caption: string;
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

export interface PublishTargetItem {
  platform: Platform;
  accountId: string;
  metadata: YouTubeMetadata | InstagramMetadata | FacebookMetadata | TikTokMetadata;
  scheduledFor?: string | null;
  isCaptionOverride?: boolean;
}

export interface PublishTargetResult {
  accountId: string;
  platform: Platform;
  accountName: string;
  accountUsername?: string | null;
  status:
    | "created"
    | "already_published"
    | "duplicate_published"
    | "previously_failed"
    | "draft_exists"
    | "needs_check_exists"
    | "active_exists"
    | "blocked";
  postId: string | null;
  postStatus: PostStatus | null;
  publishedUrl: string | null;
  publishedAt?: string | null;
  matchedBy?: "same_video" | "file_hash" | "title";
  error?: string | null;
}

export interface PublishPayload {
  scheduledFor?: string | null;
  allowRepublish?: boolean;
  confirmNeedsCheckRepublish?: boolean;
  targets?: PublishTargetItem[];
  // Backwards-compatible legacy shape
  platforms?: {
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
  accountName?: string | null;
  accountUsername?: string | null;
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
  defaultCaption: string | null;
  originalFilename: string;
  storageKey: string;
  coverKey: string | null;
  coverUrl: string | null;
  downloadUrl: string | null;
  mimeType: string;
  sizeBytes: number;
  uploadStatus: UploadStatus;
  folderId: string | null;
  tags: string[];
  fileHash: string | null;
  keep: boolean;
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

export interface FolderDTO {
  id: string;
  name: string;
  description: string | null;
  color: string;
  videoCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TemplateDTO {
  id: string;
  name: string;
  kind: "caption" | "ai_prompt";
  platform: Platform | null;
  body: string;
  hashtags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ScheduleSlotDTO {
  id: string;
  label: string | null;
  dayOfWeek: number | null; // null = every day, 0 = Sunday ... 6 = Saturday
  timeOfDay: string; // HH:MM
  timezone: string;
  platforms: Platform[];
  enabled: boolean;
  createdAt: string;
}

export interface AutomationRuleDTO {
  id: string;
  name: string;
  folderId: string;
  folderName?: string | null;
  accountIds: string[];
  templateId: string | null;
  useAi: boolean;
  allowUnreviewedAi: boolean;
  defaultAiGenerated: boolean;
  slotIds: string[];
  paused: boolean;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AnalyticsSnapshotDTO {
  id: string;
  socialAccountId: string;
  platformPostId: string | null;
  platform: Platform;
  snapshotDate: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  followerCount: number | null;
}

export interface AnalyticsSummaryDTO {
  period: "weekly" | "monthly";
  totals: {
    views: number | null;
    likes: number | null;
    comments: number | null;
    shares: number | null;
    followers: number | null;
  };
  byPlatform: Array<{
    platform: Platform;
    views: number | null;
    likes: number | null;
    comments: number | null;
    shares: number | null;
    followerCount: number | null;
    postCount: number;
  }>;
  topVideos: Array<{
    postId: string;
    videoId: string;
    title: string;
    platform: Platform;
    accountName?: string | null;
    accountUsername?: string | null;
    publishedUrl: string | null;
    views: number | null;
    likes: number | null;
    comments: number | null;
    shares: number | null;
    snapshotDate: string;
  }>;
  series: Array<{
    date: string;
    views: number | null;
    likes: number | null;
  }>;
  lastCollectedAt: string | null;
}

export interface NotificationDTO {
  id: string;
  kind: "success" | "failure" | "tiktok_draft" | "reconnect" | "needs_check" | "automation" | "info";
  title: string;
  message: string;
  videoId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface EmailNotificationFilters {
  failed: boolean;
  reconnect: boolean;
  automation: boolean;
  published: boolean;
  info: boolean;
}

export interface EmailStatusDTO {
  configured: boolean;
  mode?: "webhook" | "smtp" | null;
  missing: string[];
  recipientMasked: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface AppSettingsDTO {
  timezone: string;
  r2BudgetGb: number;
  autoCleanupEnabled: boolean;
  autoCleanupDays: number;
  automationGlobalPaused: boolean;
  browserNotificationsEnabled: boolean;
  emailNotifications?: EmailNotificationFilters;
}

export interface AppLogDTO {
  id: number;
  level: "info" | "warn" | "error";
  scope: string;
  message: string;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface ConfigStatusDTO {
  email: string;
  features: {
    tiktokDirectPost: boolean;
    llmConfigured: boolean;
    llmModel: string;
    analyticsScopesEnabled: boolean;
  };
  providersConfigured: Record<OAuthProvider, boolean>;
  redirectUris: Record<OAuthProvider, string>;
  r2CleanupDays: number;
  lastCronTickAt?: string | null;
  lastCronAttemptAt?: string | null;
  lastCronTickOk?: boolean | null;
  lastCronErrors?: string[];
}

export interface PendingFacebookPage {
  id: string;
  name: string;
  category?: string;
  pictureUrl?: string | null;
}

export interface CalendarPostDTO extends PlatformPostDTO {
  videoTitle: string;
  coverUrl: string | null;
}
