import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  UploadCloud,
  X,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Sparkles,
  Megaphone,
  Send,
  Loader2,
  Hash,
  FileVideo,
  Inbox,
  CalendarClock,
  Pin,
  CopyCheck,
  Save
} from "lucide-react";
import type {
  ConfigStatusDTO,
  FacebookMetadata,
  FolderDTO,
  InstagramMetadata,
  Platform,
  PublishTargetItem,
  PublishTargetResult,
  SocialAccountDTO,
  TikTokMetadata,
  ValidationMap,
  VideoProbeInfo,
  YouTubeMetadata
} from "../../shared/types";
import {
  checkTokenExpiryForSchedule,
  composeCaptionWithHashtags,
  composePlatformCaption,
  ensureYouTubeShortHashtag,
  extractHashtags,
  formatAccountCompactLabel,
  formatAccountDisplay,
  formatBytes,
  formatDuration,
  formatHashtagTrimNote,
  getAccountReadiness,
  normalizeHashtags,
  PLATFORM_LABELS,
  utf8ByteLength,
  validateFacebookMetadata,
  validateInstagramMetadata,
  validateTikTokMetadata,
  validateVideoForPlatforms,
  validateYouTubeMetadata,
  YOUTUBE_CATEGORIES,
  youtubeTagsCharCount
} from "../../shared/validation";
import { formatUtcToDatetimeLocalInTz, parseDatetimeLocalInTzToUtcMs } from "../../shared/timezone";
import {
  acquireUploadWakeLock,
  api,
  ApiError,
  computeFileSha256,
  uploadChunkWithProgress,
  waitForForegroundAndOnline
} from "../api";
import { RollingSpeedTracker, uploadPartsInParallel } from "../uploadPool";
import {
  deriveCleanVideoTitle,
  isNumericOnlyFilename,
  readLocalVideoMetadataAndThumb,
  uploadVideoThumbnailBlob
} from "../videoThumb";
import { AiAssistantModal } from "../components/AiAssistantDrawer";
import { CoverPicker } from "../components/CoverPicker";
import { PlatformIcon } from "../components/Icons";
import { PlatformPreviewCard } from "../components/PlatformPreviewCard";
import { SchedulerStatusNote } from "../components/SchedulerStatusNote";
import { useToast } from "../components/Toast";

type TabKey = "common" | Platform;

interface UploadState {
  phase: "idle" | "uploading" | "probing" | "ready" | "error";
  videoId: string | null;
  filename: string;
  sizeBytes: number;
  uploadedBytes: number;
  partCurrent: number;
  partTotal: number;
  speedBps: number;
  error: string | null;
}

const INITIAL_UPLOAD: UploadState = {
  phase: "idle",
  videoId: null,
  filename: "",
  sizeBytes: 0,
  uploadedBytes: 0,
  partCurrent: 0,
  partTotal: 0,
  speedBps: 0,
  error: null
};

export function ComposePage({
  accounts,
  configStatus,
  displayTimezone,
  initialVideoId,
  onClearInitialVideo,
  onPublished,
  onGoConnections
}: {
  accounts: SocialAccountDTO[];
  configStatus: ConfigStatusDTO | null;
  displayTimezone?: string;
  initialVideoId?: string | null;
  onClearInitialVideo?: () => void;
  onPublished: (videoId: string, warnings?: string[]) => void;
  onGoConnections: () => void;
}) {
  const { notify } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const localProbeRef = useRef<{ durationSec?: number | null; width?: number | null; height?: number | null } | null>(null);

  const [dragOver, setDragOver] = useState(false);
  const [upload, setUpload] = useState<UploadState>(INITIAL_UPLOAD);
  const [localVideoUrl, setLocalVideoUrl] = useState<string | null>(null);
  const [probe, setProbe] = useState<VideoProbeInfo | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [validation, setValidation] = useState<ValidationMap | null>(null);
  const [fileHash, setFileHash] = useState<string | null>(null);
  const [duplicateMatches, setDuplicateMatches] = useState<Array<{ id: string; title: string; postedAccountIds: string[] }>>([]);
  const [duplicateCheckError, setDuplicateCheckError] = useState<string | null>(null);
  const [publishWarnings, setPublishWarnings] = useState<string[]>([]);

  // Library fields
  const [folders, setFolders] = useState<FolderDTO[]>([]);
  const [foldersError, setFoldersError] = useState<string | null>(null);
  const [folderId, setFolderId] = useState<string>("");
  const [keepVideo, setKeepVideo] = useState(false);

  // Unified schedule (formatted/parsed in configured displayTimezone, stored as UTC ISO)
  const [scheduleMode, setScheduleMode] = useState<"now" | "schedule">("now");
  const [scheduleLocal, setScheduleLocal] = useState("");
  const localTz = displayTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  // Cover state
  const [coverTimestampSec, setCoverTimestampSec] = useState(1.0);
  const [coverPreviewUrl, setCoverPreviewUrl] = useState<string | null>(null);
  const [coverKey, setCoverKey] = useState<string | null>(null);
  const [uploadingCover, setUploadingCover] = useState(false);
  const pendingCoverRef = useRef<{ blob: Blob; previewUrl: string; contentType: string } | null>(null);

  // Common fields
  const [commonTitle, setCommonTitle] = useState("");
  const [commonCaption, setCommonCaption] = useState("");
  const [hashtagDraft, setHashtagDraft] = useState("");
  const [hashtags, setHashtags] = useState<string[]>([]);
  const [aiGenerated, setAiGenerated] = useState(false);
  const aiManuallyToggledRef = useRef(false);
  const [aiAccountOverrides, setAiAccountOverrides] = useState<Record<string, boolean>>({});
  const [paidPromotion, setPaidPromotion] = useState(false);
  const [showAiModal, setShowAiModal] = useState(false);
  const [confirmSkipBlocked, setConfirmSkipBlocked] = useState(false);
  const [tiktokCreatorInfo, setTiktokCreatorInfo] = useState<{
    privacyLevelOptions: string[];
    maxVideoPostDurationSec: number;
    commentDisabled: boolean;
    duetDisabled: boolean;
    stitchDisabled: boolean;
  } | null>(null);

  // Tabs & Preview
  const [activeTab, setActiveTab] = useState<TabKey>("common");
  const [previewPlatform, setPreviewPlatform] = useState<Platform>("instagram");
  const [previewAccountId, setPreviewAccountId] = useState<string | null>(null);

  // Multi-account selection (select specific connected account IDs!)
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const didAutoSelectRef = useRef(false);

  const isAccountSelectable = (a: SocialAccountDTO): boolean => getAccountReadiness(a).ready;

  const loadFolders = useCallback(() => {
    setFoldersError(null);
    api
      .listFolders()
      .then((r) => {
        setFolders(Array.isArray(r.folders) ? r.folders : []);
        setFoldersError(null);
      })
      .catch((err) => {
        setFoldersError(err instanceof Error ? err.message : "Could not load folders.");
      });
  }, []);

  useEffect(() => {
    loadFolders();
  }, [loadFolders]);

  const seenAccountIdsRef = useRef<Set<string>>(new Set());

  // Pre-select all connected, non-expired accounts by default; auto-select newly linked
  // accounts and deselect disconnected/expired ones without overriding manual toggles.
  useEffect(() => {
    const selectableSet = new Set(accounts.filter(isAccountSelectable).map((a) => a.id));
    if (!didAutoSelectRef.current && accounts.length > 0) {
      didAutoSelectRef.current = true;
      seenAccountIdsRef.current = new Set(accounts.map((a) => a.id));
      setSelectedAccountIds(Array.from(selectableSet));
      return;
    }
    if (accounts.length === 0) {
      setSelectedAccountIds([]);
      return;
    }
    const newlyAddedSelectable = accounts
      .filter((a) => !seenAccountIdsRef.current.has(a.id) && selectableSet.has(a.id))
      .map((a) => a.id);
    for (const a of accounts) seenAccountIdsRef.current.add(a.id);

    setSelectedAccountIds((prev) => {
      const kept = prev.filter((id) => selectableSet.has(id));
      const merged = Array.from(new Set([...kept, ...newlyAddedSelectable]));
      if (merged.length === prev.length && merged.every((id, i) => id === prev[i])) return prev;
      return merged;
    });
  }, [accounts]);

  const selectableAccountIds = useMemo(
    () => accounts.filter(isAccountSelectable).map((a) => a.id),
    [accounts]
  );

  // Track all SELECTED platforms (including invalid ones) so tab error dots actually show
  const selectedAccounts = useMemo(
    () => accounts.filter((a) => selectedAccountIds.includes(a.id)),
    [accounts, selectedAccountIds]
  );

  const selectedPlatforms = useMemo(() => {
    const order: Platform[] = ["youtube", "instagram", "facebook", "tiktok"];
    return order.filter((p) => selectedAccounts.some((a) => a.platform === p));
  }, [selectedAccounts]);

  // Keep description tab and live preview synced to selected platforms
  useEffect(() => {
    if (selectedPlatforms.length === 0) {
      if (activeTab !== "common") setActiveTab("common");
      return;
    }
    if (activeTab !== "common" && !selectedPlatforms.includes(activeTab)) {
      setActiveTab(selectedPlatforms.length === 1 ? selectedPlatforms[0] : "common");
    }
    if (!selectedPlatforms.includes(previewPlatform)) {
      setPreviewPlatform(selectedPlatforms[0]);
    }
  }, [selectedPlatforms, activeTab, previewPlatform]);

  // Reuse an unpublished video from Library
  useEffect(() => {
    if (!initialVideoId) return;
    let cancelled = false;
    // Clear any previously loaded ready video IMMEDIATELY so it cannot be published during fetch/error (#12)
    setUpload(INITIAL_UPLOAD);
    setProbe(null);
    setProbeError(null);
    setValidation(null);
    setLocalVideoUrl(null);
    setCoverPreviewUrl(null);
    setCoverKey(null);
    setFileHash(null);
    setDuplicateMatches([]);
    setDuplicateCheckError(null);
    setPublishResults(null);
    setAiAccountOverrides({});

    api
      .getVideo(initialVideoId)
      .then((res) => {
        if (cancelled) return;
        const v = res.video;
        if (v.uploadStatus !== "uploaded") {
          notify(`"${v.title || v.originalFilename}" is not ready to publish (${v.uploadStatus}).`, "error");
          return;
        }
        setUpload({
          phase: "ready",
          videoId: v.id,
          filename: v.originalFilename,
          sizeBytes: v.sizeBytes,
          uploadedBytes: v.sizeBytes,
          partCurrent: 1,
          partTotal: 1,
          speedBps: 0,
          error: null
        });
        setCommonTitle(v.title || v.originalFilename.replace(/\.[^.]+$/, ""));
        if (v.defaultCaption) setCommonCaption(v.defaultCaption);
        setFolderId(v.folderId ?? "");
        setKeepVideo(v.keep);
        setAiAccountOverrides({});
        setPublishResults(null);
        setLocalVideoUrl(v.downloadUrl ?? null);
        if (v.coverUrl) {
          setCoverPreviewUrl(v.coverUrl);
        } else {
          setCoverPreviewUrl(null);
        }
        setCoverKey(v.coverKey ?? null);
        setFileHash(v.fileHash ?? null);
        if (v.fileHash) {
          setDuplicateCheckError(null);
          api
            .checkDuplicates(v.fileHash)
            .then((r) => setDuplicateMatches(r.matches.filter((m) => m.id !== v.id)))
            .catch(() => setDuplicateCheckError("Duplicate check failed — verify manually before publishing."));
        } else {
          setDuplicateMatches([]);
          setDuplicateCheckError("No file hash stored for this video — verify duplicates manually.");
        }
        setProbe({
          durationSec: v.durationSec,
          width: v.width,
          height: v.height,
          fps: v.fps,
          videoCodec: v.videoCodec,
          audioCodec: v.audioCodec,
          sizeBytes: v.sizeBytes,
          mimeType: v.mimeType
        });
        if (v.validation && Object.keys(v.validation).length === 4) {
          setValidation(v.validation as ValidationMap);
        }
        notify(`Loaded "${v.title || v.originalFilename}" from Library.`, "info");
      })
      .catch((e) => {
        if (!cancelled) notify(e.message, "error");
      })
      .finally(() => {
        if (!cancelled) onClearInitialVideo?.();
      });
    return () => {
      cancelled = true;
    };
  }, [initialVideoId, notify, onClearInitialVideo]);

  // Per-platform overrides
  const [ytOverride, setYtOverride] = useState<Partial<YouTubeMetadata>>({
    categoryId: "22",
    defaultLanguage: "en",
    privacyStatus: "public",
    selfDeclaredMadeForKids: false,
    license: "youtube",
    embeddable: true,
    notifySubscribers: true,
    publishAt: null,
    tags: []
  });
  const [ytTagsInput, setYtTagsInput] = useState("");

  const [igOverride, setIgOverride] = useState<Partial<InstagramMetadata>>({
    shareToFeed: true,
    collaborators: [],
    userTags: [],
    locationId: null,
    audioName: null
  });
  const [igCollabInput, setIgCollabInput] = useState("");

  const [fbOverride, setFbOverride] = useState<Partial<FacebookMetadata>>({
    videoState: "PUBLISHED",
    scheduledPublishTime: null,
    place: null
  });

  const [ttOverride, setTtOverride] = useState<Partial<TikTokMetadata>>({
    mode: "draft",
    privacyLevel: "",
    allowComment: false,
    allowDuet: false,
    allowStitch: false,
    musicUsageConsent: false
  });

  const [showReview, setShowReview] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishResults, setPublishResults] = useState<PublishTargetResult[] | null>(null);
  const [confirmNeedsCheck, setConfirmNeedsCheck] = useState(false);
  const coverGenRef = useRef(0);

  useEffect(() => {
    if (!showReview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !publishing) setShowReview(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showReview, publishing]);

  const directPostAllowed = configStatus?.features.tiktokDirectPost ?? false;

  const composedCommonCaption = useMemo(
    () => composeCaptionWithHashtags(commonCaption, hashtags),
    [commonCaption, hashtags]
  );

  const captionResults = useMemo(
    () => ({
      youtube: composePlatformCaption(commonCaption, hashtags, "youtube"),
      instagram: composePlatformCaption(commonCaption, hashtags, "instagram"),
      facebook: composePlatformCaption(commonCaption, hashtags, "facebook"),
      tiktok: composePlatformCaption(commonCaption, hashtags, "tiktok")
    }),
    [commonCaption, hashtags]
  );

  const igCaptionCustomized = igOverride.caption !== undefined;
  const ytDescCustomized = ytOverride.description !== undefined;

  const hashtagTrimNotes = useMemo(() => {
    const notes: Array<{ platform: Platform; text: string }> = [];
    if (selectedPlatforms.includes("instagram") && !igCaptionCustomized) {
      const note = formatHashtagTrimNote("instagram", captionResults.instagram);
      if (note) notes.push({ platform: "instagram", text: note });
    }
    if (selectedPlatforms.includes("youtube") && !ytDescCustomized) {
      const note = formatHashtagTrimNote("youtube", captionResults.youtube);
      if (note) notes.push({ platform: "youtube", text: note });
    }
    if (selectedPlatforms.includes("tiktok") && ttOverride.caption === undefined) {
      const ttNote = formatHashtagTrimNote("tiktok", captionResults.tiktok);
      if (ttNote) notes.push({ platform: "tiktok", text: ttNote });
    }
    return notes;
  }, [selectedPlatforms, captionResults, igCaptionCustomized, ytDescCustomized, ttOverride.caption]);

  const isYouTubeOnlySelected = useMemo(() => {
    const picked = accounts.filter((a) => selectedAccountIds.includes(a.id));
    return picked.length > 0 && picked.every((a) => a.platform === "youtube");
  }, [accounts, selectedAccountIds]);

  const cannotBeShort = Boolean(
    (probe?.width && probe?.height && probe.width > probe.height) ||
      (probe?.durationSec != null && probe.durationSec > 180)
  );

  // Landscape or >3min videos must never send uploadMode='short' or #Shorts (#12)
  const effectiveYtMode: "short" | "video" =
    cannotBeShort || (isYouTubeOnlySelected && ytOverride.uploadMode === "video") ? "video" : "short";

  useEffect(() => {
    if (!isYouTubeOnlySelected && ytOverride.uploadMode === "video") {
      setYtOverride((prev) => ({ ...prev, uploadMode: "short" }));
    }
  }, [isYouTubeOnlySelected, ytOverride.uploadMode]);

  const ytMeta: YouTubeMetadata = useMemo(() => {
    const baseDesc = ytOverride.description ?? captionResults.youtube.caption;
    const description =
      effectiveYtMode === "short" ? ensureYouTubeShortHashtag(baseDesc) : baseDesc;
    return {
      title: (ytOverride.title ?? commonTitle).trimStart(),
      description,
      tags: ytOverride.tags ?? [],
      categoryId: ytOverride.categoryId ?? "22",
      defaultLanguage: ytOverride.defaultLanguage ?? "en",
      privacyStatus: ytOverride.privacyStatus ?? "public",
      selfDeclaredMadeForKids: Boolean(ytOverride.selfDeclaredMadeForKids),
      containsSyntheticMedia: ytOverride.containsSyntheticMedia ?? aiGenerated,
      hasPaidProductPlacement: ytOverride.hasPaidProductPlacement ?? paidPromotion,
      license: ytOverride.license ?? "youtube",
      embeddable: ytOverride.embeddable !== false,
      notifySubscribers: ytOverride.notifySubscribers !== false,
      publishAt: ytOverride.publishAt ? new Date(ytOverride.publishAt).toISOString() : null,
      uploadMode: effectiveYtMode
    };
  }, [ytOverride, commonTitle, captionResults.youtube.caption, aiGenerated, paidPromotion, effectiveYtMode]);

  const igMeta: InstagramMetadata = useMemo(
    () => ({
      caption: igOverride.caption ?? captionResults.instagram.caption,
      shareToFeed: igOverride.shareToFeed !== false,
      thumbOffsetMs: coverKey ? null : Math.round(coverTimestampSec * 1000),
      coverUrl: null,
      collaborators: igOverride.collaborators ?? [],
      userTags: igOverride.userTags ?? [],
      locationId: igOverride.locationId || null,
      audioName: igOverride.audioName || null,
      isAiGenerated: igOverride.isAiGenerated ?? aiGenerated,
      paidPromotionNote: igOverride.paidPromotionNote ?? paidPromotion
    }),
    [igOverride, captionResults.instagram.caption, coverKey, coverTimestampSec, aiGenerated, paidPromotion]
  );

  const fbMeta: FacebookMetadata = useMemo(
    () => ({
      title: fbOverride.title ?? commonTitle,
      description: fbOverride.description ?? captionResults.facebook.caption,
      videoState: fbOverride.videoState ?? "PUBLISHED",
      scheduledPublishTime: fbOverride.scheduledPublishTime
        ? new Date(fbOverride.scheduledPublishTime).toISOString()
        : null,
      place: fbOverride.place || null,
      isAiGenerated: fbOverride.isAiGenerated ?? aiGenerated,
      paidPromotionNote: fbOverride.paidPromotionNote ?? paidPromotion
    }),
    [fbOverride, commonTitle, captionResults.facebook.caption, aiGenerated, paidPromotion]
  );

  const ttMeta: TikTokMetadata = useMemo(
    () => ({
      mode: directPostAllowed && ttOverride.mode === "direct" ? "direct" : "draft",
      caption: ttOverride.caption ?? captionResults.tiktok.caption,
      privacyLevel: ttOverride.privacyLevel ?? "",
      allowComment: Boolean(ttOverride.allowComment),
      allowDuet: Boolean(ttOverride.allowDuet),
      allowStitch: Boolean(ttOverride.allowStitch),
      isAigc: ttOverride.isAigc ?? aiGenerated,
      brandContentToggle: ttOverride.brandContentToggle ?? paidPromotion,
      brandOrganicToggle: Boolean(ttOverride.brandOrganicToggle),
      musicUsageConsent: Boolean(ttOverride.musicUsageConsent),
      videoCoverTimestampMs: Math.round(coverTimestampSec * 1000)
    }),
    [ttOverride, directPostAllowed, captionResults.tiktok.caption, aiGenerated, paidPromotion, coverTimestampSec]
  );

  const metaChecks = useMemo(
    () => ({
      youtube: validateYouTubeMetadata(ytMeta),
      instagram: validateInstagramMetadata(igMeta),
      facebook: validateFacebookMetadata(fbMeta),
      tiktok: validateTikTokMetadata(ttMeta, directPostAllowed)
    }),
    [ytMeta, igMeta, fbMeta, ttMeta, directPostAllowed]
  );

  const selectedTikTokAccountId = useMemo(
    () =>
      accounts.find(
        (acc) =>
          acc.platform === "tiktok" &&
          acc.status === "connected" &&
          selectedAccountIds.includes(acc.id)
      )?.id ?? null,
    [accounts, selectedAccountIds]
  );

  useEffect(() => {
    if (!directPostAllowed || !selectedTikTokAccountId) {
      setTiktokCreatorInfo(null);
      return;
    }
    let active = true;
    api
      .getTikTokCreatorInfo(selectedTikTokAccountId)
      .then((info) => {
        if (!active) return;
        setTiktokCreatorInfo(info);
        setTtOverride((prev) => ({
          ...prev,
          privacyLevel:
            prev.privacyLevel && info.privacyLevelOptions.includes(prev.privacyLevel)
              ? prev.privacyLevel
              : "",
          allowComment: info.commentDisabled ? false : prev.allowComment,
          allowDuet: info.duetDisabled ? false : prev.allowDuet,
          allowStitch: info.stitchDisabled ? false : prev.allowStitch
        }));
      })
      .catch(() => {
        if (active) setTiktokCreatorInfo(null);
      });
    return () => {
      active = false;
    };
  }, [directPostAllowed, selectedTikTokAccountId]);

  const getTargetReasons = (acc: SocialAccountDTO): string[] => {
    const reasons: string[] = [];
    const readiness = getAccountReadiness(acc);
    if (!readiness.ready && readiness.reason) {
      reasons.push(readiness.reason);
    }
    if (validation && !validation[acc.platform].compatible) {
      reasons.push(...validation[acc.platform].blockers);
    }
    if (!metaChecks[acc.platform].valid) {
      reasons.push(...metaChecks[acc.platform].errors);
    }
    return Array.from(new Set(reasons));
  };

  const blockedSelectedTargets = useMemo(() => {
    return accounts
      .filter((acc) => selectedAccountIds.includes(acc.id))
      .map((acc) => ({ account: acc, reasons: getTargetReasons(acc) }))
      .filter((entry) => entry.reasons.length > 0);
  }, [accounts, selectedAccountIds, validation, metaChecks]);

  const platformIssues = useMemo(() => {
    const out: Partial<Record<Platform, string[]>> = {};
    for (const entry of blockedSelectedTargets) {
      const p = entry.account.platform;
      out[p] = Array.from(new Set([...(out[p] ?? []), ...entry.reasons]));
    }
    return out;
  }, [blockedSelectedTargets]);

  useEffect(() => {
    if (aiManuallyToggledRef.current) return;
    const selected = accounts.filter((acc) => selectedAccountIds.includes(acc.id));
    setAiGenerated(selected.some((acc) => acc.defaultAiGenerated));
  }, [accounts, selectedAccountIds]);

  const readyAccounts = useMemo(() => {
    return accounts.filter((acc) => {
      if (!selectedAccountIds.includes(acc.id)) return false;
      return getTargetReasons(acc).length === 0;
    });
  }, [accounts, selectedAccountIds, validation, metaChecks]);

  const igHashtagCount = extractHashtags(igMeta.caption).length;

  const toggleAccount = (id: string) => {
    setSelectedAccountIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const selectAllAccounts = () => {
    setSelectedAccountIds(selectableAccountIds);
  };

  const clearSelectedAccounts = () => {
    setSelectedAccountIds([]);
  };

  const inferVideoMimeType = (file: File): string | null => {
    if (file.type && file.type.startsWith("video/")) return file.type;
    const ext = file.name.toLowerCase().split(".").pop() ?? "";
    const map: Record<string, string> = {
      mp4: "video/mp4",
      m4v: "video/mp4",
      mov: "video/quicktime",
      webm: "video/webm",
      mpeg: "video/mpeg",
      mpg: "video/mpeg",
      "3gp": "video/3gpp",
      mkv: "video/x-matroska"
    };
    return map[ext] ?? null;
  };

  const probeGenRef = useRef(0);

  const inspectLocalVideo = (file: File, objectUrl: string, mimeType: string) => {
    const gen = ++probeGenRef.current;
    const vid = document.createElement("video");
    vid.preload = "metadata";
    vid.src = objectUrl;
    vid.onloadedmetadata = () => {
      if (probeGenRef.current !== gen) return;
      const localProbe: VideoProbeInfo = {
        durationSec: Number.isFinite(vid.duration) ? Number(vid.duration.toFixed(2)) : null,
        width: vid.videoWidth || null,
        height: vid.videoHeight || null,
        fps: null,
        videoCodec: null,
        audioCodec: null,
        sizeBytes: file.size,
        mimeType
      };
      localProbeRef.current = {
        durationSec: localProbe.durationSec,
        width: localProbe.width,
        height: localProbe.height
      };
      setProbe((prev) => prev ?? localProbe);
      setValidation((prev) => prev ?? validateVideoForPlatforms(localProbe));
    };
  };

  const handleFileSelected = async (file: File) => {
    const resolvedMime = inferVideoMimeType(file);
    if (!resolvedMime) {
      notify("Please select a valid video file (MP4 or MOV recommended).", "error");
      return;
    }

    if (upload.phase === "uploading") {
      const ok = confirm(
        "An upload is currently in progress. Cancel it and upload the new file instead? (Tip: use Media Library → Bulk upload to queue multiple videos at once.)"
      );
      if (!ok) return;
      abortRef.current?.abort();
    }

    if (localVideoUrl?.startsWith("blob:")) URL.revokeObjectURL(localVideoUrl);
    const objectUrl = URL.createObjectURL(file);
    setLocalVideoUrl(objectUrl);
    coverGenRef.current++;
    pendingCoverRef.current = null;
    localProbeRef.current = null;
    setUploadingCover(false);
    setAiAccountOverrides({});
    setPublishResults(null);
    setCoverPreviewUrl(null);
    setCoverKey(null);
    setProbe(null);
    setProbeError(null);
    setValidation(null);
    setDuplicateMatches([]);
    const inferredTitle = deriveCleanVideoTitle(file.name) || file.name.slice(0, 95);
    if (!commonTitle) setCommonTitle(inferredTitle);
    if (isNumericOnlyFilename(file.name)) {
      notify(
        "Tip: your phone sent a numeric file ID. Edit the video title before publishing (or pick from Files on Android).",
        "info"
      );
    }
    inspectLocalVideo(file, objectUrl, resolvedMime);

    const controller = new AbortController();
    abortRef.current = controller;

    setUpload({
      phase: "uploading",
      videoId: null,
      filename: file.name,
      sizeBytes: file.size,
      uploadedBytes: 0,
      partCurrent: 0,
      partTotal: 1,
      speedBps: 0,
      error: null
    });

    let initializedVideoId: string | null = null;
    const activeGen = probeGenRef.current;
    try {
      // Compute SHA-256 fingerprint (for duplicate warning before upload)
      const hash = await computeFileSha256(file);
      if (probeGenRef.current !== activeGen) return;
      // Capture a Library thumbnail frame best-effort
      const localMedia = await readLocalVideoMetadataAndThumb(file, {
        captureThumb: true,
        maxWidth: 720,
        timeoutMs: 6000
      });
      const autoThumbBlob = localMedia.thumbBlob;
      if (probeGenRef.current !== activeGen) return;
      setFileHash(hash);
      if (hash) {
        setDuplicateCheckError(null);
        api
          .checkDuplicates(hash)
          .then((r) => {
            if (probeGenRef.current !== activeGen) return;
            setDuplicateMatches(r.matches);
            setDuplicateCheckError(null);
          })
          .catch(() => {
            if (probeGenRef.current !== activeGen) return;
            setDuplicateCheckError("Duplicate check failed — verify manually before publishing.");
          });
      } else {
        setDuplicateMatches([]);
        setDuplicateCheckError("Could not compute file hash — verify duplicates manually before publishing.");
      }

      const init = await api.initUpload(file.name, file.size, resolvedMime, {
        folderId: folderId || null,
        fileHash: hash,
        keep: keepVideo,
        title: commonTitle || inferredTitle
      });
      initializedVideoId = init.videoId;
      const urlMap = new Map(init.parts.map((p) => [p.partNumber, p.url]));

      setUpload((prev) => ({
        ...prev,
        videoId: init.videoId,
        partTotal: init.partCount
      }));

      const speedTracker = new RollingSpeedTracker(3_000);
      let signingChain: Promise<void> = Promise.resolve();
      const ensurePartUrl = async (partNumber: number): Promise<string> => {
        const existing = urlMap.get(partNumber);
        if (existing) return existing;
        let resolvedUrl = "";
        const next = signingChain.then(async () => {
          const cached = urlMap.get(partNumber);
          if (cached) {
            resolvedUrl = cached;
            return;
          }
          const nextNums = Array.from(
            { length: Math.min(50, init.partCount - partNumber + 1) },
            (_, idx) => partNumber + idx
          ).filter((n) => !urlMap.has(n));
          const more = await api.signMoreParts(init.videoId, nextNums);
          for (const p of more.parts) urlMap.set(p.partNumber, p.url);
          resolvedUrl = urlMap.get(partNumber) ?? "";
        });
        signingChain = next.catch(() => {});
        await next;
        if (!resolvedUrl) throw new Error(`Could not sign upload URL for part ${partNumber}.`);
        return resolvedUrl;
      };

      const stallTimer = window.setInterval(() => {
        if (controller.signal.aborted || probeGenRef.current !== activeGen) return;
        const currentSpeed = speedTracker.getSpeedBps(Date.now());
        setUpload((prev) =>
          prev.phase === "uploading" && prev.speedBps !== currentSpeed
            ? { ...prev, speedBps: currentSpeed }
            : prev
        );
      }, 1000);

      let completedParts: Array<{ partNumber: number; etag: string }>;
      const releaseWakeLock = await acquireUploadWakeLock();
      try {
        completedParts = await uploadPartsInParallel({
          partCount: init.partCount,
          concurrency: 3,
          signal: controller.signal,
          speedTracker,
          getPartByteLength: (partNumber) => {
            const start = (partNumber - 1) * init.partSize;
            const end = Math.min(start + init.partSize, file.size);
            return Math.max(0, end - start);
          },
          uploadPart: async (partNumber, partSignal, onPartProgress) => {
            const partUrl = await ensurePartUrl(partNumber);
            const start = (partNumber - 1) * init.partSize;
            const end = Math.min(start + init.partSize, file.size);
            const chunk = file.slice(start, end);
            return uploadChunkWithProgress(
              partUrl,
              chunk,
              onPartProgress,
              partSignal,
              {
                refreshUrl: async () => {
                  const refreshed = await api.signMoreParts(init.videoId, [partNumber]);
                  const nextUrl = refreshed.parts[0]?.url;
                  if (!nextUrl) throw new Error("Could not refresh upload URL.");
                  urlMap.set(partNumber, nextUrl);
                  return nextUrl;
                },
                onRetry: (attempt, maxAttempts, reason) => {
                  if (reason.includes("background")) {
                    notify("Upload paused while Chrome is in background — it will resume automatically.", "info");
                  } else {
                    notify(`Part ${partNumber}: ${reason} Retrying (${attempt}/${maxAttempts})...`, "info");
                  }
                }
              }
            );
          },
          onProgress: ({ loadedBytes, completedCount, partCount, speedBps }) => {
            if (controller.signal.aborted || probeGenRef.current !== activeGen) return;
            setUpload((prev) => ({
              ...prev,
              uploadedBytes: loadedBytes,
              partCurrent: Math.min(partCount, completedCount + 1),
              speedBps
            }));
          }
        });
      } finally {
        releaseWakeLock();
        window.clearInterval(stallTimer);
      }

      if (controller.signal.aborted || probeGenRef.current !== activeGen) {
        throw new DOMException("Aborted", "AbortError");
      }

      setUpload((prev) => ({ ...prev, phase: "probing" }));
      // Mark complete sent BEFORE the request so a lost/timed-out response never auto-aborts a finished upload
      initializedVideoId = null;
      let complete: Awaited<ReturnType<typeof api.completeUpload>> | null = null;
      let lastCompleteErr: unknown = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await waitForForegroundAndOnline(controller.signal);
          complete = await api.completeUpload(
            init.videoId,
            completedParts,
            localProbeRef.current ?? undefined
          );
          break;
        } catch (compErr) {
          if (compErr instanceof DOMException && compErr.name === "AbortError") throw compErr;
          lastCompleteErr = compErr;
          const isClientError =
            compErr instanceof ApiError && compErr.status >= 400 && compErr.status < 500 && compErr.status !== 409 && compErr.status !== 429;
          if (isClientError || attempt >= 3) break;
          await waitForForegroundAndOnline(controller.signal);
          await new Promise<void>((resolve) => setTimeout(resolve, 1000 * attempt));
        }
      }
      if (!complete) {
        // Check whether the server already finalized it before reporting an error
        const check = await api.getVideo(init.videoId).catch(() => null);
        if (controller.signal.aborted || probeGenRef.current !== activeGen) return;
        if (check?.video.uploadStatus === "uploaded") {
          setProbe({
            durationSec: check.video.durationSec,
            width: check.video.width,
            height: check.video.height,
            fps: check.video.fps,
            videoCodec: check.video.videoCodec,
            audioCodec: check.video.audioCodec,
            sizeBytes: check.video.sizeBytes,
            mimeType: check.video.mimeType
          });
          setProbeError(check.video.probeError);
          if (check.video.validation && Object.keys(check.video.validation).length === 4) {
            setValidation(check.video.validation as ValidationMap);
          }
          setUpload((prev) => ({ ...prev, phase: "ready", videoId: init.videoId }));
          notify("Upload completed on the server.", "success");
          return;
        }
        throw lastCompleteErr instanceof Error ? lastCompleteErr : new Error("Upload completion failed.");
      }

      if (controller.signal.aborted || probeGenRef.current !== activeGen) return;
      setProbe(complete.probe);
      setProbeError(complete.probeError);
      setValidation(complete.validation);
      const completeStatus = (complete as { uploadStatus?: string }).uploadStatus;
      if (completeStatus === "needs_probe") {
        const msg =
          complete.probeError ||
          "Video inspection could not verify codec/duration/resolution. Quarantined as needs_probe and blocked from publishing.";
        setUpload((prev) => ({ ...prev, phase: "error", videoId: init.videoId, error: msg }));
        notify(msg, "error");
        return;
      }

      setUpload((prev) => ({ ...prev, phase: "ready", videoId: init.videoId }));
      const pending = pendingCoverRef.current as {
        blob: Blob;
        previewUrl: string;
        contentType: string;
      } | null;
      if (pending) {
        pendingCoverRef.current = null;
        void uploadCoverBlobForVideo(init.videoId, pending.blob, pending.previewUrl, pending.contentType);
      } else if (autoThumbBlob) {
        const expectedCoverGen = coverGenRef.current;
        void uploadVideoThumbnailBlob(init.videoId, autoThumbBlob, {
          requestCoverUpload: api.requestCoverUpload,
          confirmCoverUpload: api.confirmCoverUpload
        }).then((savedKey) => {
          if (!savedKey) return;
          if (probeGenRef.current !== activeGen || coverGenRef.current !== expectedCoverGen) return;
          setCoverKey((cur) => cur ?? savedKey);
        });
      }
      if (complete.probeError) {
        notify(`Upload complete with probe note: ${complete.probeError}`, "info");
      } else {
        notify("Upload complete & validated.", "success");
      }
    } catch (err) {
      if (initializedVideoId) {
        await api.abortUpload(initializedVideoId).catch(() => undefined);
      }
      // Do not overwrite UI state if the user already started uploading a newer file
      if (probeGenRef.current !== activeGen) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        setUpload(INITIAL_UPLOAD);
        notify("Upload canceled.", "info");
        return;
      }
      const message = err instanceof Error ? err.message : "Upload failed.";
      setUpload((prev) => ({ ...prev, phase: "error", error: message }));
      notify(message, "error");
    }
  };

  const handleAbort = async () => {
    const vid = upload.videoId;
    abortRef.current?.abort();
    if (vid) await api.abortUpload(vid).catch(() => undefined);
    setUpload(INITIAL_UPLOAD);
  };

  const uploadCoverBlobForVideo = async (
    targetVideoId: string,
    blob: Blob,
    previewUrl: string,
    contentType: string
  ) => {
    const gen = ++coverGenRef.current;
    setCoverPreviewUrl(previewUrl);
    setUploadingCover(true);
    try {
      const { coverKey: key, coverToken, uploadUrl } = await api.requestCoverUpload(targetVideoId, contentType);
      if (coverGenRef.current !== gen) return;
      const putRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: blob
      });
      if (!putRes.ok) throw new Error(`Cover upload failed (${putRes.status})`);
      if (coverGenRef.current !== gen) return;
      await api.confirmCoverUpload(targetVideoId, key, coverToken);
      if (coverGenRef.current !== gen) return;
      setCoverKey(key);
      notify("Custom cover uploaded and verified on Backblaze B2.", "success");
    } catch (err) {
      if (coverGenRef.current !== gen) return;
      const isRetryable = err instanceof ApiError && err.status >= 500;
      setCoverKey(null);
      if (!isRetryable) {
        setCoverPreviewUrl(null);
      }
      const baseMsg = err instanceof Error ? err.message : "Cover upload failed.";
      notify(
        isRetryable
          ? `${baseMsg} Cover was NOT saved on the server yet — please retry uploading it before publishing.`
          : baseMsg,
        "error"
      );
    } finally {
      if (coverGenRef.current === gen) setUploadingCover(false);
    }
  };

  const uploadCoverBlob = async (blob: Blob, previewUrl: string, contentType: string) => {
    setCoverPreviewUrl(previewUrl);
    if (!upload.videoId) {
      pendingCoverRef.current = { blob, previewUrl, contentType };
      notify("Cover saved locally — it will upload automatically when the video finishes.", "info");
      return;
    }
    pendingCoverRef.current = null;
    await uploadCoverBlobForVideo(upload.videoId, blob, previewUrl, contentType);
  };

  const addHashtagsFromInput = () => {
    if (!hashtagDraft.trim()) return;
    setHashtags(normalizeHashtags([...hashtags, hashtagDraft]));
    setHashtagDraft("");
  };

  const handleUseNextSlot = async () => {
    try {
      const res = await api.getNextFreeSlot();
      if (!res.nextSlotUtc) {
        notify("No recurring slots configured yet. Add slots on the Calendar page.", "info");
        return;
      }
      setScheduleLocal(formatUtcToDatetimeLocalInTz(res.nextSlotUtc, localTz));
      setScheduleMode("schedule");
      notify(`Picked next open slot: ${new Date(res.nextSlotUtc).toLocaleString(undefined, { timeZone: localTz })}`, "success");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not find slot.", "error");
    }
  };

  const scheduleExpiryBlockers = useMemo(() => {
    if (scheduleMode !== "schedule" || !scheduleLocal) return [];
    const parsedMs = parseDatetimeLocalInTzToUtcMs(scheduleLocal, localTz);
    if (Number.isNaN(parsedMs)) return [];
    const scheduledIso = new Date(parsedMs).toISOString();
    const blockers: string[] = [];
    for (const acc of readyAccounts) {
      const check = checkTokenExpiryForSchedule({
        platform: acc.platform,
        accountName: formatAccountCompactLabel(acc),
        expiresAt: acc.expiresAt,
        refreshExpiresAt: acc.refreshExpiresAt,
        scheduledFor: scheduledIso
      });
      if (!check.ok && check.blocker) blockers.push(check.blocker);
    }
    return blockers;
  }, [scheduleMode, scheduleLocal, localTz, readyAccounts]);

  const scheduleTooSoon = useMemo(() => {
    if (scheduleMode !== "schedule" || !scheduleLocal) return false;
    const parsedMs = parseDatetimeLocalInTzToUtcMs(scheduleLocal, localTz);
    return Number.isNaN(parsedMs) || parsedMs <= Date.now() + 60_000;
  }, [scheduleMode, scheduleLocal, localTz]);

  const buildPublishTargets = (
    activeTargets: SocialAccountDTO[],
    scheduledForUtc: string | null
  ): PublishTargetItem[] =>
    activeTargets.map((acc) => {
      const effectiveAi = Object.prototype.hasOwnProperty.call(aiAccountOverrides, acc.id)
        ? aiAccountOverrides[acc.id]
        : acc.defaultAiGenerated || aiGenerated;
      if (acc.platform === "youtube") {
        return {
          platform: "youtube",
          accountId: acc.id,
          scheduledFor: scheduledForUtc,
          isCaptionOverride: ytDescCustomized,
          metadata: { ...ytMeta, containsSyntheticMedia: effectiveAi }
        };
      }
      if (acc.platform === "instagram") {
        return {
          platform: "instagram",
          accountId: acc.id,
          scheduledFor: scheduledForUtc,
          isCaptionOverride: igCaptionCustomized,
          metadata: { ...igMeta, isAiGenerated: effectiveAi }
        };
      }
      if (acc.platform === "facebook") {
        return {
          platform: "facebook",
          accountId: acc.id,
          scheduledFor: scheduledForUtc,
          isCaptionOverride: fbOverride.description !== undefined,
          metadata: { ...fbMeta, isAiGenerated: effectiveAi }
        };
      }
      return {
        platform: "tiktok",
        accountId: acc.id,
        scheduledFor: scheduledForUtc,
        isCaptionOverride: ttOverride.caption !== undefined,
        metadata: { ...ttMeta, isAigc: effectiveAi }
      };
    });

  const handleSaveDraft = async () => {
    if (!upload.videoId || readyAccounts.length === 0) return;
    let scheduledForUtc: string | null = null;
    if (scheduleMode === "schedule" && scheduleLocal) {
      if (scheduleTooSoon) {
        notify("Selected schedule time is too soon — saving draft without a schedule time.", "info");
      } else {
        const parsedMs = parseDatetimeLocalInTzToUtcMs(scheduleLocal, localTz);
        if (!Number.isNaN(parsedMs) && parsedMs > Date.now() + 60_000) {
          scheduledForUtc = new Date(parsedMs).toISOString();
        } else {
          notify("Selected schedule time is invalid or in the past — saving draft without a schedule time.", "info");
        }
      }
    }
    setPublishing(true);
    try {
      const res = await api.publishVideo(upload.videoId, {
        title: commonTitle || upload.filename,
        defaultCaption: composedCommonCaption,
        folderId: folderId || null,
        keep: keepVideo,
        scheduledFor: scheduledForUtc,
        saveAsDraft: true,
        targets: buildPublishTargets(readyAccounts, scheduledForUtc)
      });
      if (res.warnings && res.warnings.length > 0) {
        setPublishWarnings(res.warnings);
      } else {
        setPublishWarnings([]);
      }
      const savedCount = res.createdCount;
      const skippedCount = Math.max(0, readyAccounts.length - savedCount);
      if (savedCount > 0 && skippedCount === 0) {
        notify(
          `Saved ${savedCount} draft${savedCount === 1 ? "" : "s"}. Edit, post now, or schedule from Calendar → Drafts.`,
          "success"
        );
      } else if (savedCount > 0 && skippedCount > 0) {
        notify(
          `Saved ${savedCount} draft(s); ${skippedCount} account(s) already have an active or published post.`,
          "info"
        );
      } else {
        notify("A draft, scheduled post, or published post already exists for the selected account(s).", "info");
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save draft.", "error");
    } finally {
      setPublishing(false);
    }
  };

  const handleConfirmPublish = async (
    allowRepublish = false,
    onlyAccountIds?: string[],
    confirmNeedsCheckRepublish = false
  ) => {
    if (!upload.videoId) return;
    let scheduledForUtc: string | null = null;
    if (scheduleMode === "schedule") {
      if (!scheduleLocal) {
        notify("Pick a future date/time or switch back to Publish now.", "error");
        return;
      }
      const parsedMs = parseDatetimeLocalInTzToUtcMs(scheduleLocal, localTz);
      if (Number.isNaN(parsedMs) || parsedMs <= Date.now() + 60_000) {
        notify("Scheduled time must be at least 1 minute in the future.", "error");
        return;
      }
      if (scheduleExpiryBlockers.length > 0) {
        notify(scheduleExpiryBlockers[0], "error");
        return;
      }
      scheduledForUtc = new Date(parsedMs).toISOString();
    }

    const activeTargets = onlyAccountIds
      ? readyAccounts.filter((acc) => onlyAccountIds.includes(acc.id))
      : readyAccounts;
    if (activeTargets.length === 0) return;

    setPublishing(true);
    try {
      const targets = buildPublishTargets(activeTargets, scheduledForUtc);

      const res = await api.publishVideo(upload.videoId, {
        title: commonTitle || upload.filename,
        defaultCaption: composedCommonCaption,
        folderId: folderId || null,
        keep: keepVideo,
        scheduledFor: scheduledForUtc,
        allowRepublish,
        confirmNeedsCheckRepublish,
        targets
      });

      if (res.warnings && res.warnings.length > 0) {
        setPublishWarnings(res.warnings);
      } else {
        setPublishWarnings([]);
      }

      const results = res.results ?? [];
      const priorNonActive = results.filter(
        (r) =>
          r.status === "already_published" ||
          r.status === "duplicate_published" ||
          r.status === "previously_failed" ||
          r.status === "draft_exists" ||
          r.status === "needs_check_exists"
      );
      const needsCheckHits = results.filter((r) => r.status === "needs_check_exists");
      const activeExists = results.filter((r) => r.status === "active_exists");
      const formatResultLabel = (r: PublishTargetResult) =>
        formatAccountCompactLabel({
          platform: r.platform,
          name: r.accountName,
          username: r.accountUsername
        });

      if ((!allowRepublish && priorNonActive.length > 0) || needsCheckHits.length > 0) {
        setConfirmNeedsCheck(false);
        setPublishResults(results);
        if (needsCheckHits.length > 0) {
          notify(
            `Caution: ${needsCheckHits.map(formatResultLabel).join(", ")} has a needs_check post that may already be live. Check and resolve before reposting.`,
            "info"
          );
        } else if (res.createdCount > 0) {
          notify(
            `Queued ${res.createdCount} account(s). Review ${priorNonActive.length} account(s) with prior posts below.`,
            "info"
          );
        } else {
          notify(
            `Prior post(s) found for ${priorNonActive.map(formatResultLabel).join(", ")}. Review below before continuing.`,
            "info"
          );
        }
        return;
      }

      setConfirmNeedsCheck(false);
      setPublishResults(null);
      setShowReview(false);
      if (res.createdCount === 0) {
        if (activeExists.length > 0) {
          notify(
            `Already saved/queued for ${activeExists.map(formatResultLabel).join(", ")}. Your edits were kept on screen — edit or publish the existing draft from Calendar.`,
            "info"
          );
          return;
        } else {
          notify("These accounts already have a post queued or published for this video.", "info");
          return;
        }
      } else if (res.createdCount < activeTargets.length) {
        const skipped = activeTargets.length - res.createdCount;
        notify(
          scheduledForUtc
            ? `Scheduled ${res.createdCount} account(s) (${skipped} skipped — already active/posted).`
            : `Queued ${res.createdCount} account(s) (${skipped} skipped — already active/posted).`,
          "info"
        );
      } else {
        notify(
          scheduledForUtc
            ? `Scheduled ${res.createdCount} account(s) for ${new Date(scheduledForUtc).toLocaleString(undefined, { timeZone: localTz })} (${localTz}).`
            : allowRepublish
            ? `Queued repeat post to ${res.createdCount} account(s).`
            : `Queued publishing to ${res.createdCount} account(s).`,
          "success"
        );
      }
      onPublished(upload.videoId, res.warnings);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Publish failed.", "error");
    } finally {
      setPublishing(false);
    }
  };

  const uploadPct =
    upload.sizeBytes > 0 ? Math.min(100, Math.round((upload.uploadedBytes / upload.sizeBytes) * 100)) : 0;
  const etaSec =
    upload.speedBps > 0 ? Math.max(0, Math.round((upload.sizeBytes - upload.uploadedBytes) / upload.speedBps)) : null;

  const accountNames: Partial<Record<Platform, string>> = {};
  for (const p of ["youtube", "instagram", "facebook", "tiktok"] as Platform[]) {
    const first = selectedAccounts.find((a) => a.platform === p) ?? accounts.find((a) => a.platform === p);
    if (first) accountNames[p] = formatAccountDisplay(first).primary;
  }

  const enabledMap: Record<Platform, boolean> = {
    youtube: selectedPlatforms.includes("youtube"),
    instagram: selectedPlatforms.includes("instagram"),
    facebook: selectedPlatforms.includes("facebook"),
    tiktok: selectedPlatforms.includes("tiktok")
  };
  const validEnabledMap: Record<Platform, boolean> = {
    youtube: readyAccounts.some((a) => a.platform === "youtube"),
    instagram: readyAccounts.some((a) => a.platform === "instagram"),
    facebook: readyAccounts.some((a) => a.platform === "facebook"),
    tiktok: readyAccounts.some((a) => a.platform === "tiktok")
  };

  const hasYouTube = enabledMap.youtube;
  const hasInstagram = enabledMap.instagram;
  const hasFacebook = enabledMap.facebook;
  const hasTikTok = enabledMap.tiktok;
  const showCommonTitle = hasYouTube || hasFacebook;
  const commonTitleLabel =
    hasYouTube && hasFacebook
      ? "Video title (YouTube & Facebook Page)"
      : hasYouTube
      ? "Video title (YouTube)"
      : "Video title (Facebook Page)";

  const captionLimitHints: string[] = [];
  if (hasInstagram) captionLimitHints.push("IG 2,200");
  if (hasTikTok) captionLimitHints.push("TT 2,200");
  if (hasFacebook && composedCommonCaption.length > 2200) captionLimitHints.push("FB 2,200 warn");
  const showCaptionCharWarn =
    composedCommonCaption.length > 2200 && (hasInstagram || hasTikTok || hasFacebook);

  const anySelectedHashtagsTrimmed = hashtagTrimNotes.length > 0;
  const paidPromotionHint = hasYouTube
    ? hasInstagram || hasFacebook || hasTikTok
      ? "Sets YouTube paid placement flag. Meta/TikTok APIs show a reminder to tag in-app."
      : "Sets the YouTube paid product placement disclosure flag."
    : "Shows a reminder to apply paid partnership disclosure in the selected app(s).";

  const effectivePreviewPlatform: Platform =
    selectedPlatforms.length > 0
      ? selectedPlatforms.includes(previewPlatform)
        ? previewPlatform
        : selectedPlatforms[0]
      : previewPlatform;

  const previewAccounts = useMemo(
    () =>
      selectedAccounts
        .filter((a) => a.platform === effectivePreviewPlatform)
        .map((a) => ({ id: a.id, name: a.name, username: a.username })),
    [selectedAccounts, effectivePreviewPlatform]
  );

  const selectedTikTokAccounts = useMemo(
    () => selectedAccounts.filter((a) => a.platform === "tiktok" && a.status === "connected"),
    [selectedAccounts]
  );

  const selectedPlatformSummary = useMemo(() => {
    const shortLabels: Record<Platform, string> = {
      youtube: "YT",
      instagram: "IG",
      facebook: "FB",
      tiktok: "TT"
    };
    return selectedPlatforms
      .map((p) => {
        const count = selectedAccounts.filter((a) => a.platform === p).length;
        return count > 1 ? `${count} ${shortLabels[p]}` : PLATFORM_LABELS[p];
      })
      .join(" · ");
  }, [selectedPlatforms, selectedAccounts]);

  const allSelectableChecked =
    selectableAccountIds.length > 0 &&
    selectableAccountIds.every((id) => selectedAccountIds.includes(id));

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">New Upload</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Pick your target pages, upload once to Backblaze B2, and edit captions & previews tailored to what you selected.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowAiModal(true)}
          className="studio-btn-secondary text-xs"
        >
          <Sparkles className="h-3.5 w-3.5" />
          AI Assistant & Templates
        </button>
      </div>

      {/* 0. Publish Targets (top, full-width, all connected non-expired accounts selected by default) */}
      <div className="studio-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs font-semibold text-ink">
              Publish targets ({readyAccounts.length}
              {selectedAccountIds.length !== readyAccounts.length
                ? `/${selectedAccountIds.length} ready`
                : ""})
            </p>
            {selectedPlatformSummary && (
              <span className="text-[11px] text-ink-muted">· {selectedPlatformSummary}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px]">
            {accounts.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={selectAllAccounts}
                  disabled={selectableAccountIds.length === 0 || allSelectableChecked}
                  className="font-medium text-ink-secondary hover:text-ink disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Select all
                </button>
                <button
                  type="button"
                  onClick={clearSelectedAccounts}
                  disabled={selectedAccountIds.length === 0}
                  className="font-medium text-ink-secondary hover:text-ink disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  Clear
                </button>
                <span className="text-border-strong">|</span>
              </>
            )}
            <button type="button" onClick={onGoConnections} className="text-ink-muted hover:text-ink">
              Manage accounts
            </button>
          </div>
        </div>

        {accounts.length === 0 ? (
          <p className="text-xs text-ink-muted">No connected accounts yet. Link channels on Connections.</p>
        ) : (
          <>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {accounts.map((acc) => {
              const checked = selectedAccountIds.includes(acc.id);
              const readiness = getAccountReadiness(acc);
              const acctReady = readiness.ready;
              const reasons = getTargetReasons(acc);
              const isOk = reasons.length === 0;
              const disp = formatAccountDisplay(acc);
              return (
                <label
                  key={acc.id}
                  title={
                    reasons.length > 0
                      ? `${PLATFORM_LABELS[acc.platform]} · ${formatAccountCompactLabel(acc)}: ${reasons.join(" · ")}`
                      : `${PLATFORM_LABELS[acc.platform]} · ${formatAccountCompactLabel(acc)}`
                  }
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors min-w-0 ${
                    checked
                      ? "border-accent/50 bg-accent/5"
                      : "border-border bg-surface-elevated hover:border-border-strong"
                  } ${!acctReady && !checked ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!acctReady && !checked}
                      onChange={() => toggleAccount(acc.id)}
                      className="accent-accent shrink-0"
                    />
                    <span className="relative shrink-0">
                      {acc.avatarUrl ? (
                        <img src={acc.avatarUrl} alt="" className="h-6 w-6 rounded-full object-cover border border-border" />
                      ) : (
                        <span className="flex h-6 w-6 items-center justify-center rounded-full border border-border bg-surface-muted">
                          <PlatformIcon platform={acc.platform} className="h-3.5 w-3.5" />
                        </span>
                      )}
                      {acc.avatarUrl && (
                        <span className="absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border border-border bg-surface">
                          <PlatformIcon platform={acc.platform} className="h-2.5 w-2.5" />
                        </span>
                      )}
                    </span>
                    <span className="min-w-0 flex flex-col leading-tight">
                      <span className="truncate font-semibold text-ink">{disp.primary}</span>
                      {!isOk && reasons[0] ? (
                        <span className="truncate text-[10px] text-rose-400">{reasons[0]}</span>
                      ) : disp.secondary ? (
                        <span className="truncate text-[10px] text-ink-muted">{disp.secondary}</span>
                      ) : null}
                    </span>
                  </span>
                  <span className={`text-[10px] shrink-0 ${!acctReady ? "text-amber-400" : isOk ? "text-emerald-500" : "text-rose-400"}`}>
                    {!acctReady ? "Reconnect" : isOk ? (acc.defaultAiGenerated ? "AI ON" : "Ready") : "Check"}
                  </span>
                </label>
              );
            })}
          </div>
          {blockedSelectedTargets.length > 0 && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300 space-y-1">
              <p className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {blockedSelectedTargets.length === 1
                  ? "1 selected target cannot publish yet:"
                  : `${blockedSelectedTargets.length} selected targets cannot publish yet:`}
              </p>
              <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                {blockedSelectedTargets.map(({ account: acc, reasons }) => (
                  <li key={acc.id}>
                    <strong>
                      {PLATFORM_LABELS[acc.platform]} ({formatAccountCompactLabel(acc)})
                    </strong>
                    : {reasons.join(" · ")}
                  </li>
                ))}
              </ul>
            </div>
          )}
          </>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-12 items-start">
        {/* LEFT WORKBENCH */}
        <div className="min-w-0 lg:col-span-7 xl:col-span-8 space-y-5">
          {/* 1. Backblaze B2 Multipart Dropzone */}
          <div className="studio-card p-5 space-y-4">
            <input
              ref={fileInputRef}
              type="file"
              accept="video/mp4,video/quicktime,video/webm,video/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFileSelected(file);
                e.target.value = "";
              }}
            />

            {upload.phase === "idle" ? (
              <div
                role="button"
                tabIndex={0}
                aria-label="Upload video file"
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleFileSelected(file);
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center cursor-pointer transition-colors focus:outline-none focus:ring-2 focus:ring-accent/40 ${
                  dragOver
                    ? "border-ink bg-surface-muted"
                    : "border-border-strong bg-surface-elevated hover:border-ink hover:bg-surface-muted"
                }`}
              >
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-surface text-ink">
                  <UploadCloud className="h-5 w-5" />
                </div>
                <p className="text-sm font-medium text-ink">Drop your video here, or click to browse</p>
                <p className="mt-1 text-xs text-ink-muted">
                  Direct multipart upload to private Backblaze B2 (200 MB+ supported, duplicate hash check included)
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-elevated text-ink">
                      <FileVideo className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-ink">{upload.filename}</p>
                      <p className="font-mono text-[11px] text-ink-muted">
                        {formatBytes(upload.sizeBytes)}
                        {upload.phase === "uploading" && ` · Part ${upload.partCurrent}/${upload.partTotal}`}
                        {upload.phase === "uploading" && ` · ${upload.speedBps > 0 ? `${formatBytes(upload.speedBps)}/s` : "—"}`}
                        {upload.phase === "uploading" && etaSec !== null && ` · ETA ${etaSec}s`}
                        {upload.phase === "probing" && " · Inspecting video metadata..."}
                        {upload.phase === "ready" && " · Stored privately in B2"}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {upload.phase === "uploading" && (
                      <button type="button" onClick={handleAbort} className="studio-btn-ghost py-1 px-2 text-xs text-rose-500">
                        <X className="h-3.5 w-3.5" />
                        Cancel
                      </button>
                    )}
                    {(upload.phase === "ready" || upload.phase === "error") && (
                      <button type="button" onClick={() => fileInputRef.current?.click()} className="studio-btn-secondary py-1 px-2.5 text-xs">
                        Replace
                      </button>
                    )}
                  </div>
                </div>

                {(upload.phase === "uploading" || upload.phase === "probing") && (
                  <div className="h-2 w-full overflow-hidden rounded-full bg-surface-muted">
                    <div
                      className={`h-full rounded-full bg-accent transition-all duration-200 ${upload.phase === "probing" ? "animate-pulse" : ""}`}
                      style={{ width: `${upload.phase === "probing" ? 100 : uploadPct}%` }}
                    />
                  </div>
                )}

                {duplicateMatches.length > 0 && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                    <CopyCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <strong>Duplicate detected:</strong> matches "{duplicateMatches[0].title}" in your library
                      {fileHash ? ` (hash ${fileHash.slice(0, 8)}…)` : ""}. Verify before reposting to the same account.
                    </span>
                  </div>
                )}

                {duplicateCheckError && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{duplicateCheckError}</span>
                  </div>
                )}

                {upload.error && (
                  <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
                    {upload.error}
                  </div>
                )}

                {probe && (
                  <div className="rounded-lg border border-border bg-surface-elevated p-3 space-y-2.5">
                    <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-ink-secondary">
                      <span>Duration: <strong className="text-ink">{formatDuration(probe.durationSec)}</strong></span>
                      <span>Res: <strong className="text-ink">{probe.width && probe.height ? `${probe.width}×${probe.height}` : "—"}</strong></span>
                      <span>FPS: <strong className="text-ink">{probe.fps ?? "—"}</strong></span>
                      <span>Video: <strong className="text-ink">{probe.videoCodec?.toUpperCase() ?? "—"}</strong></span>
                      <span>Audio: <strong className="text-ink">{probe.audioCodec?.toUpperCase() ?? "—"}</strong></span>
                    </div>
                    {probeError && <p className="text-[11px] text-amber-400">FFprobe note: {probeError}</p>}
                    {validation && (
                      <div className="flex flex-wrap gap-2">
                        {(["youtube", "instagram", "facebook", "tiktok"] as Platform[]).map((p) => {
                          const v = validation[p];
                          return (
                            <span
                              key={p}
                              title={[...v.blockers, ...v.warnings].join(" • ") || "Ready"}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                                !v.compatible
                                  ? "border-rose-500/25 bg-rose-500/10 text-rose-400"
                                  : v.warnings.length > 0
                                  ? "border-amber-500/25 bg-amber-500/10 text-amber-400"
                                  : "border-emerald-500/25 bg-emerald-500/10 text-emerald-500"
                              }`}
                            >
                              <PlatformIcon platform={p} className="h-3 w-3" />
                              {PLATFORM_LABELS[p]}
                              {!v.compatible ? <XCircle className="h-3 w-3" /> : v.warnings.length > 0 ? <AlertTriangle className="h-3 w-3" /> : <CheckCircle2 className="h-3 w-3" />}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Folder & Keep strip */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-2 border-t border-border text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-ink-muted shrink-0">Library folder:</span>
                <select
                  value={folderId}
                  onChange={(e) => setFolderId(e.target.value)}
                  className="studio-input py-1 px-2 text-xs flex-1 sm:w-44"
                >
                  <option value="">Unfiled</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
                {foldersError && (
                  <button
                    type="button"
                    onClick={loadFolders}
                    className="text-[11px] font-medium text-amber-400 hover:underline shrink-0"
                  >
                    Retry folders
                  </button>
                )}
              </div>
              {foldersError && (
                <p className="text-[11px] text-amber-400">Could not load folders: {foldersError}</p>
              )}
              <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer sm:ml-auto">
                <input type="checkbox" checked={keepVideo} onChange={(e) => setKeepVideo(e.target.checked)} className="accent-accent" />
                <Pin className="h-3 w-3 shrink-0" />
                <span>Keep in B2 (never auto-delete)</span>
              </label>
            </div>
          </div>

          {/* 2. Metadata Workbench Tabs */}
          <div className="studio-card overflow-hidden">
            {selectedPlatforms.length === 0 ? (
              <div className="p-6 text-center space-y-1.5">
                <p className="text-sm font-medium text-ink">No publish targets selected</p>
                <p className="text-xs text-ink-muted">
                  Select one or more target accounts above to configure captions, hashtags, and platform options.
                </p>
              </div>
            ) : (
            <>
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar border-b border-border bg-surface-elevated px-2.5 sm:px-3 py-2">
              <button
                type="button"
                onClick={() => setActiveTab("common")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  activeTab === "common" ? "bg-surface text-ink shadow-sm border border-border" : "text-ink-secondary hover:text-ink"
                }`}
              >
                {selectedPlatforms.length > 1 ? "All selected" : "Caption & details"}
              </button>
              {selectedPlatforms.map((p) => {
                const isErr = enabledMap[p] && (!metaChecks[p].valid || (validation ? !validation[p].compatible : false));
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => {
                      setActiveTab(p);
                      setPreviewPlatform(p);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                      activeTab === p ? "bg-surface text-ink shadow-sm border border-border" : "text-ink-secondary hover:text-ink"
                    }`}
                  >
                    <PlatformIcon platform={p} className="h-3.5 w-3.5" />
                    {PLATFORM_LABELS[p]}
                    {isErr && <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />}
                  </button>
                );
              })}
            </div>

            <div className="p-5 space-y-5">
              {activeTab === "common" && (
                <>
                  {showCommonTitle && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label htmlFor="common-title" className="studio-label">
                          {commonTitleLabel}
                        </label>
                        <span className={`font-mono text-[11px] ${commonTitle.length > 100 ? "text-rose-400" : "text-ink-muted"}`}>
                          {commonTitle.length}/100
                        </span>
                      </div>
                      <input
                        id="common-title"
                        type="text"
                        value={commonTitle}
                        onChange={(e) => setCommonTitle(e.target.value)}
                        placeholder="Short, clear title for your video"
                        className="studio-input"
                      />
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <label htmlFor="common-caption" className="studio-label">
                        {selectedPlatforms.length === 1
                          ? `${PLATFORM_LABELS[selectedPlatforms[0]]} caption / description`
                          : "Caption / description"}
                      </label>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <button
                          type="button"
                          onClick={() => setShowAiModal(true)}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-secondary hover:text-ink"
                        >
                          <Sparkles className="h-3 w-3" />
                          Draft with AI
                        </button>
                        <span className={`font-mono text-[11px] ${showCaptionCharWarn ? "text-amber-400" : "text-ink-muted"}`}>
                          {composedCommonCaption.length} chars
                          {captionLimitHints.length > 0 ? ` (${captionLimitHints.join(" · ")})` : ""}
                        </span>
                      </div>
                    </div>
                    <textarea
                      id="common-caption"
                      rows={4}
                      value={commonCaption}
                      onChange={(e) => setCommonCaption(e.target.value)}
                      placeholder={
                        selectedPlatforms.length === 1
                          ? `Write your caption for ${PLATFORM_LABELS[selectedPlatforms[0]]}. Fine-tune platform settings in the ${PLATFORM_LABELS[selectedPlatforms[0]]} tab.`
                          : "Write your main caption once. Override per platform inside each tab if needed."
                      }
                      className="studio-input resize-y"
                    />
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <label htmlFor="hashtag-input" className="studio-label flex items-center gap-1.5">
                        <Hash className="h-3 w-3" />
                        Hashtags
                      </label>
                      <span className={`font-mono text-[11px] ${anySelectedHashtagsTrimmed ? "text-amber-400" : "text-ink-muted"}`}>
                        {captionResults.facebook.totalHashtags} total
                        {anySelectedHashtagsTrimmed ? " · auto-trimmed per platform" : ""}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <input
                        id="hashtag-input"
                        type="text"
                        value={hashtagDraft}
                        onChange={(e) => setHashtagDraft(e.target.value)}
                        onPaste={(e) => {
                          const pasted = e.clipboardData.getData("text");
                          if (pasted && /[\r\n,]/.test(pasted)) {
                            e.preventDefault();
                            setHashtags((prev) => normalizeHashtags([...prev, hashtagDraft, pasted]));
                            setHashtagDraft("");
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === ",") {
                            e.preventDefault();
                            addHashtagsFromInput();
                          }
                        }}
                        placeholder="Paste space, comma, or newline-separated tags and press Enter"
                        className="studio-input min-w-0 flex-1"
                      />
                      <button type="button" onClick={addHashtagsFromInput} className="studio-btn-secondary shrink-0 text-xs">
                        Add
                      </button>
                    </div>
                    {hashtags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {hashtags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-elevated px-2.5 py-0.5 font-mono text-xs text-ink"
                          >
                            {tag}
                            <button
                              type="button"
                              onClick={() => setHashtags((prev) => prev.filter((t) => t !== tag))}
                              className="text-ink-muted hover:text-rose-400"
                              aria-label={`Remove ${tag}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    {hashtagTrimNotes.length > 0 && (
                      <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 space-y-0.5 text-[11px] text-amber-300">
                        {hashtagTrimNotes.map((n) => (
                          <p key={n.platform} className="font-medium">
                            {n.text}
                            {n.platform === "instagram"
                              ? " (first 5 kept; override in the Instagram tab up to 30)."
                              : n.platform === "youtube"
                              ? " (first 15 kept; YouTube ignores all if >60)."
                              : "."}
                          </p>
                        ))}
                      </div>
                    )}
                  </div>

                  <CoverPicker
                    videoUrl={localVideoUrl}
                    durationSec={probe?.durationSec ?? null}
                    coverTimestampSec={coverTimestampSec}
                    coverPreviewUrl={coverPreviewUrl}
                    onChangeTimestamp={setCoverTimestampSec}
                    onCaptureFrame={(blob, dataUrl) => void uploadCoverBlob(blob, dataUrl, "image/jpeg")}
                    onUploadImage={(file) => {
                      const readerGen = coverGenRef.current;
                      const reader = new FileReader();
                      reader.onload = () => {
                        if (coverGenRef.current !== readerGen) return;
                        void uploadCoverBlob(file, String(reader.result), file.type || "image/jpeg");
                      };
                      reader.readAsDataURL(file);
                    }}
                    onClearCover={async () => {
                      if (uploadingCover || publishing) return;
                      coverGenRef.current++;
                      pendingCoverRef.current = null;
                      if (upload.videoId) {
                        try {
                          await api.clearCover(upload.videoId);
                        } catch (err) {
                          notify(err instanceof Error ? err.message : "Failed to remove saved cover.", "error");
                          return;
                        }
                      }
                      setCoverPreviewUrl(null);
                      setCoverKey(null);
                    }}
                    uploading={uploadingCover || publishing}
                  />

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="flex items-start gap-3 rounded-xl border border-border bg-surface-elevated p-3.5 cursor-pointer hover:border-border-strong transition-colors">
                      <input
                        id="ai-generated-toggle"
                        type="checkbox"
                        checked={aiGenerated}
                        onChange={(e) => setAiGenerated(e.target.checked)}
                        className="mt-1 h-4 w-4 rounded border-border-strong accent-accent"
                      />
                      <div className="space-y-0.5">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                          <Sparkles className="h-3.5 w-3.5" />
                          AI-generated content
                        </span>
                        <p className="text-[11px] leading-relaxed text-ink-muted">
                          Sets AI disclosure per platform (YouTube synthetic media, Instagram &amp; Facebook AI-generated, TikTok AIGC). Auto-initialized from your selected account defaults.
                        </p>
                      </div>
                    </label>

                    <label className="flex items-start gap-3 rounded-xl border border-border bg-surface-elevated p-3.5 cursor-pointer hover:border-border-strong transition-colors">
                      <input
                        id="paid-promotion-toggle"
                        type="checkbox"
                        checked={paidPromotion}
                        onChange={(e) => setPaidPromotion(e.target.checked)}
                        className="mt-1 h-4 w-4 rounded border-border-strong accent-accent"
                      />
                      <div className="space-y-0.5">
                        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                          <Megaphone className="h-3.5 w-3.5" />
                          Paid promotion
                        </span>
                        <p className="text-[11px] leading-relaxed text-ink-muted">
                          {paidPromotionHint}
                        </p>
                      </div>
                    </label>
                  </div>
                </>
              )}

              {activeTab === "youtube" && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="studio-label">Upload format</label>
                    {(() => {
                      const isLandscape = Boolean(probe?.width && probe?.height && probe.width > probe.height);
                      const isOverThreeMin = Boolean(probe?.durationSec != null && probe.durationSec > 180);
                      const cannotBeShort = isLandscape || isOverThreeMin;
                      return (
                        <>
                          <div className="grid grid-cols-2 gap-1 rounded-lg bg-surface-muted p-0.5 text-xs">
                            <button
                              type="button"
                              onClick={() => setYtOverride((p) => ({ ...p, uploadMode: "short" }))}
                              className={`rounded-md py-1.5 font-medium transition-colors ${
                                effectiveYtMode === "short" && !cannotBeShort
                                  ? "bg-surface text-ink shadow-sm"
                                  : "text-ink-muted hover:text-ink"
                              }`}
                            >
                              {cannotBeShort ? "Video (auto)" : "Shorts (default)"}
                            </button>
                            <button
                              type="button"
                              disabled={!isYouTubeOnlySelected}
                              onClick={() => setYtOverride((p) => ({ ...p, uploadMode: "video" }))}
                              className={`rounded-md py-1.5 font-medium transition-colors ${
                                effectiveYtMode === "video" || cannotBeShort
                                  ? "bg-surface text-ink shadow-sm"
                                  : isYouTubeOnlySelected
                                  ? "text-ink-muted hover:text-ink"
                                  : "text-ink-muted/50 cursor-not-allowed"
                              }`}
                            >
                              Video
                            </button>
                          </div>
                          {cannotBeShort ? (
                            <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-300">
                              This {isLandscape ? "landscape" : "over 3-minute"} video will publish as a regular YouTube video, not a Short.
                            </p>
                          ) : (
                            <p className="text-[11px] text-ink-muted">
                              {isYouTubeOnlySelected
                                ? effectiveYtMode === "short"
                                  ? "Defaults to Shorts and adds #Shorts automatically if missing."
                                  : "Standard Video mode — #Shorts will not be added."
                                : "Defaults to Shorts. Select only YouTube as the publish target to unlock standard Video mode."}
                            </p>
                          )}
                        </>
                      );
                    })()}
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex justify-between">
                      <label className="studio-label">YouTube title (required, no &lt; or &gt;)</label>
                      <span className={`font-mono text-[11px] ${ytMeta.title.length > 100 ? "text-rose-400" : "text-ink-muted"}`}>
                        {ytMeta.title.length}/100
                      </span>
                    </div>
                    <input
                      type="text"
                      value={ytOverride.title ?? commonTitle}
                      onChange={(e) => setYtOverride((p) => ({ ...p, title: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="studio-label">Description</label>
                      <div className="flex items-center gap-2">
                        {ytDescCustomized && (
                          <button
                            type="button"
                            onClick={() => setYtOverride((p) => ({ ...p, description: undefined }))}
                            className="text-[11px] text-ink-muted hover:text-ink underline"
                          >
                            Reset to auto ({captionResults.youtube.usedHashtags} tags)
                          </button>
                        )}
                        <span className="font-mono text-[11px] text-ink-muted">{utf8ByteLength(ytMeta.description)}/5000 bytes</span>
                      </div>
                    </div>
                    <textarea
                      rows={4}
                      value={ytOverride.description ?? captionResults.youtube.caption}
                      onChange={(e) => setYtOverride((p) => ({ ...p, description: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="studio-label">Privacy</label>
                      <select
                        value={ytMeta.privacyStatus}
                        onChange={(e) => setYtOverride((p) => ({ ...p, privacyStatus: e.target.value as YouTubeMetadata["privacyStatus"] }))}
                        className="studio-input"
                      >
                        <option value="private">Private</option>
                        <option value="unlisted">Unlisted</option>
                        <option value="public">Public</option>
                      </select>
                    </div>
                    <div className="space-y-1.5">
                      <label className="studio-label">Category</label>
                      <select
                        value={ytMeta.categoryId}
                        onChange={(e) => setYtOverride((p) => ({ ...p, categoryId: e.target.value }))}
                        className="studio-input"
                      >
                        {YOUTUBE_CATEGORIES.map((c) => (
                          <option key={c.id} value={c.id}>{c.label}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex justify-between">
                      <label className="studio-label">Tags (comma-separated)</label>
                      <span className="font-mono text-[11px] text-ink-muted">{youtubeTagsCharCount(ytMeta.tags)}/500 chars</span>
                    </div>
                    <input
                      type="text"
                      value={ytTagsInput}
                      onChange={(e) => {
                        setYtTagsInput(e.target.value);
                        setYtOverride((p) => ({ ...p, tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) }));
                      }}
                      placeholder="shorts, camera, tutorial"
                      className="studio-input"
                    />
                  </div>
                  <div className="flex flex-wrap gap-4 pt-1 text-xs text-ink-secondary">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={ytMeta.selfDeclaredMadeForKids} onChange={(e) => setYtOverride((p) => ({ ...p, selfDeclaredMadeForKids: e.target.checked }))} className="accent-accent" />
                      Made for kids
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={ytMeta.embeddable} onChange={(e) => setYtOverride((p) => ({ ...p, embeddable: e.target.checked }))} className="accent-accent" />
                      Allow embedding
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={ytMeta.notifySubscribers} onChange={(e) => setYtOverride((p) => ({ ...p, notifySubscribers: e.target.checked }))} className="accent-accent" />
                      Notify subscribers
                    </label>
                  </div>
                  <ValidationMessages
                    result={metaChecks.youtube}
                    blockers={validation?.youtube.blockers}
                    videoWarnings={validation?.youtube.warnings}
                  />
                </div>
              )}

              {activeTab === "instagram" && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="studio-label">Reels caption</label>
                      <div className="flex items-center gap-2">
                        {igCaptionCustomized && (
                          <button
                            type="button"
                            onClick={() => setIgOverride((p) => ({ ...p, caption: undefined }))}
                            className="text-[11px] text-ink-muted hover:text-ink underline"
                          >
                            Reset to auto ({captionResults.instagram.usedHashtags} tags)
                          </button>
                        )}
                        <span className={`font-mono text-[11px] ${igMeta.caption.length > 2200 || igHashtagCount > 30 ? "text-rose-400" : "text-ink-muted"}`}>
                          {igMeta.caption.length}/2200 · {igHashtagCount}/{igCaptionCustomized ? 30 : 5} hashtags
                        </span>
                      </div>
                    </div>
                    <textarea
                      rows={4}
                      value={igOverride.caption ?? captionResults.instagram.caption}
                      onChange={(e) => setIgOverride((p) => ({ ...p, caption: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="studio-label">Collaborators (max 3 usernames)</label>
                      <input
                        type="text"
                        value={igCollabInput}
                        onChange={(e) => {
                          setIgCollabInput(e.target.value);
                          setIgOverride((p) => ({ ...p, collaborators: e.target.value.split(",").map((s) => s.trim().replace(/^@/, "")).filter(Boolean) }));
                        }}
                        placeholder="user1, user2"
                        className="studio-input"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="studio-label">Audio name (optional)</label>
                      <input
                        type="text"
                        value={igOverride.audioName ?? ""}
                        onChange={(e) => setIgOverride((p) => ({ ...p, audioName: e.target.value || null }))}
                        placeholder="Original Audio"
                        className="studio-input"
                      />
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                    <input type="checkbox" checked={igMeta.shareToFeed} onChange={(e) => setIgOverride((p) => ({ ...p, shareToFeed: e.target.checked }))} className="accent-accent" />
                    Also share Reel to profile grid feed
                  </label>
                  <ValidationMessages
                    result={metaChecks.instagram}
                    blockers={validation?.instagram.blockers}
                    videoWarnings={validation?.instagram.warnings}
                  />
                </div>
              )}

              {activeTab === "facebook" && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="studio-label">Reel title</label>
                    <input
                      type="text"
                      value={fbOverride.title ?? commonTitle}
                      onChange={(e) => setFbOverride((p) => ({ ...p, title: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="studio-label">Description</label>
                    <textarea
                      rows={4}
                      value={fbOverride.description ?? captionResults.facebook.caption}
                      onChange={(e) => setFbOverride((p) => ({ ...p, description: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="studio-label">Video state</label>
                      <select
                        value={fbMeta.videoState}
                        onChange={(e) => setFbOverride((p) => ({ ...p, videoState: e.target.value as FacebookMetadata["videoState"] }))}
                        className="studio-input"
                      >
                        <option value="PUBLISHED">Publish immediately</option>
                        <option value="DRAFT">Save as Page draft</option>
                      </select>
                    </div>
                    <div className="space-y-1.5">
                      <label className="studio-label">Place ID (optional)</label>
                      <input
                        type="text"
                        value={fbOverride.place ?? ""}
                        onChange={(e) => setFbOverride((p) => ({ ...p, place: e.target.value || null }))}
                        placeholder="Facebook Page ID of location"
                        className="studio-input"
                      />
                    </div>
                  </div>
                  <ValidationMessages
                    result={metaChecks.facebook}
                    blockers={validation?.facebook.blockers}
                    videoWarnings={validation?.facebook.warnings}
                  />
                </div>
              )}

              {activeTab === "tiktok" && (
                <div className="space-y-4">
                  {directPostAllowed ? (
                    <div className="space-y-3 rounded-xl border border-border bg-surface-elevated p-3.5 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-ink">Publish mode</span>
                        <select
                          value={ttMeta.mode}
                          onChange={(e) =>
                            setTtOverride((p) => ({
                              ...p,
                              mode: e.target.value as TikTokMetadata["mode"]
                            }))
                          }
                          className="studio-input py-1 px-2 text-xs w-44"
                        >
                          <option value="draft">Draft inbox (recommended)</option>
                          <option value="direct">Direct Post</option>
                        </select>
                      </div>
                      {ttMeta.mode === "direct" && (
                        <div className="space-y-2.5 pt-2 border-t border-border">
                          {tiktokCreatorInfo && (
                            <p className="text-[11px] text-ink-muted">
                              Creator settings loaded
                              {selectedTikTokAccounts.length > 1
                                ? ` from ${formatAccountCompactLabel(selectedTikTokAccounts[0])} (applies to all ${selectedTikTokAccounts.length} selected TikTok accounts)`
                                : ""}{" "}
                              · max video duration:{" "}
                              <span className="font-mono">{tiktokCreatorInfo.maxVideoPostDurationSec}s</span>
                            </p>
                          )}
                          <div className="space-y-1">
                            <label htmlFor="tiktok-privacy-select" className="studio-label">Privacy level</label>
                            <select
                              id="tiktok-privacy-select"
                              value={ttMeta.privacyLevel}
                              onChange={(e) =>
                                setTtOverride((p) => ({
                                  ...p,
                                  privacyLevel: e.target.value as TikTokMetadata["privacyLevel"]
                                }))
                              }
                              className="studio-input text-xs"
                            >
                              <option value="">Select privacy...</option>
                              {(
                                [
                                  ["PUBLIC_TO_EVERYONE", "Public to everyone"],
                                  ["MUTUAL_FOLLOW_FRIENDS", "Friends (mutual followers)"],
                                  ["FOLLOWER_OF_CREATOR", "Followers only"],
                                  ["SELF_ONLY", "Only me (private)"]
                                ] as const
                              )
                                .filter(
                                  ([val]) =>
                                    !tiktokCreatorInfo ||
                                    tiktokCreatorInfo.privacyLevelOptions.length === 0 ||
                                    tiktokCreatorInfo.privacyLevelOptions.includes(val)
                                )
                                .map(([val, label]) => (
                                  <option key={val} value={val}>
                                    {label}
                                  </option>
                                ))}
                            </select>
                          </div>
                          <div className="flex flex-wrap gap-4">
                            <label
                              className={`inline-flex items-center gap-1.5 ${
                                tiktokCreatorInfo?.commentDisabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
                              }`}
                            >
                              <input
                                type="checkbox"
                                disabled={Boolean(tiktokCreatorInfo?.commentDisabled)}
                                checked={Boolean(ttMeta.allowComment)}
                                onChange={(e) => setTtOverride((p) => ({ ...p, allowComment: e.target.checked }))}
                                className="accent-accent"
                              />
                              <span>Allow comments</span>
                            </label>
                            <label
                              className={`inline-flex items-center gap-1.5 ${
                                tiktokCreatorInfo?.duetDisabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
                              }`}
                            >
                              <input
                                type="checkbox"
                                disabled={Boolean(tiktokCreatorInfo?.duetDisabled)}
                                checked={Boolean(ttMeta.allowDuet)}
                                onChange={(e) => setTtOverride((p) => ({ ...p, allowDuet: e.target.checked }))}
                                className="accent-accent"
                              />
                              <span>Allow duet</span>
                            </label>
                            <label
                              className={`inline-flex items-center gap-1.5 ${
                                tiktokCreatorInfo?.stitchDisabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
                              }`}
                            >
                              <input
                                type="checkbox"
                                disabled={Boolean(tiktokCreatorInfo?.stitchDisabled)}
                                checked={Boolean(ttMeta.allowStitch)}
                                onChange={(e) => setTtOverride((p) => ({ ...p, allowStitch: e.target.checked }))}
                                className="accent-accent"
                              />
                              <span>Allow stitch</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={Boolean(ttMeta.musicUsageConsent)}
                                onChange={(e) => setTtOverride((p) => ({ ...p, musicUsageConsent: e.target.checked }))}
                                className="accent-accent"
                              />
                              <span>Music usage confirmation</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-start gap-2.5 rounded-xl border border-sky-500/20 bg-sky-500/5 p-3.5">
                      <Inbox className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                      <div className="text-xs text-ink-secondary leading-relaxed">
                        <strong className="text-ink">Draft Mode (default).</strong> Sends the video straight to your TikTok inbox using{" "}
                        <code className="font-mono">video.upload</code>. When scheduled, the draft arrives at the set time and notifies you.
                      </div>
                    </div>
                  )}
                  <div className="space-y-1.5">
                    <label className="studio-label">
                      {ttMeta.mode === "direct" ? "Post caption" : "Saved caption (for Copy Caption button)"}
                    </label>
                    <textarea
                      rows={3}
                      value={ttOverride.caption ?? captionResults.tiktok.caption}
                      onChange={(e) => setTtOverride((p) => ({ ...p, caption: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <ValidationMessages
                    result={metaChecks.tiktok}
                    blockers={validation?.tiktok.blockers}
                    videoWarnings={validation?.tiktok.warnings}
                  />
                </div>
              )}
            </div>
            </>
            )}
          </div>
        </div>

        {/* RIGHT STICKY COLUMN */}
        <div className="min-w-0 lg:col-span-5 xl:col-span-4 space-y-4 lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto lg:pr-0.5">
          <PlatformPreviewCard
            activePlatform={effectivePreviewPlatform}
            onSelectPlatform={setPreviewPlatform}
            videoUrl={localVideoUrl}
            coverPreviewUrl={coverPreviewUrl}
            title={ytMeta.title}
            caption={
              effectivePreviewPlatform === "youtube"
                ? ytMeta.description
                : effectivePreviewPlatform === "instagram"
                ? igMeta.caption
                : effectivePreviewPlatform === "facebook"
                ? fbMeta.description
                : ttMeta.caption
            }
            aiGenerated={aiGenerated}
            paidPromotion={paidPromotion}
            enabledMap={validEnabledMap}
            accountNames={accountNames}
            youtubeMode={effectiveYtMode}
            availablePlatforms={selectedPlatforms}
            previewAccounts={previewAccounts}
            selectedAccountId={previewAccountId}
            onSelectAccount={setPreviewAccountId}
            platformIssues={platformIssues}
          />

          {/* Persistent server publish warnings (D4) */}
          {publishWarnings.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-300 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>Publish warnings ({publishWarnings.length})</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPublishWarnings([])}
                  className="text-amber-300/80 hover:text-amber-200 p-0.5"
                  aria-label="Dismiss warnings"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <ul className="list-disc pl-4 space-y-1 text-[11px]">
                {publishWarnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Unified Schedule + Publish CTA */}
          <div className="studio-card p-4 space-y-3">
            <div className="space-y-2">
              <div className="flex gap-1 rounded-lg bg-surface-muted p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setScheduleMode("now")}
                  className={`flex-1 rounded-md py-1 font-medium ${scheduleMode === "now" ? "bg-surface text-ink shadow-sm" : "text-ink-muted"}`}
                >
                  Publish now
                </button>
                <button
                  type="button"
                  onClick={() => setScheduleMode("schedule")}
                  className={`flex-1 rounded-md py-1 font-medium inline-flex items-center justify-center gap-1 ${scheduleMode === "schedule" ? "bg-surface text-ink shadow-sm" : "text-ink-muted"}`}
                >
                  <CalendarClock className="h-3 w-3" />
                  Schedule
                </button>
              </div>

              {scheduleMode === "schedule" && (
                <div className="space-y-1.5">
                  <input
                    type="datetime-local"
                    value={scheduleLocal}
                    onChange={(e) => setScheduleLocal(e.target.value)}
                    className="studio-input py-1.5 font-mono text-xs"
                  />
                  <div className="flex items-center justify-between text-[10px] text-ink-muted">
                    <span>{localTz} → stored UTC</span>
                    <button type="button" onClick={handleUseNextSlot} className="text-ink hover:underline font-medium">
                      Use next free slot
                    </button>
                  </div>
                  {scheduleTooSoon && (
                    <p className="rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-1.5 text-[10px] text-amber-300">
                      Pick a time at least 1 minute in the future ({localTz}).
                    </p>
                  )}
                  <SchedulerStatusNote
                    lastCronTickAt={configStatus?.lastCronTickAt}
                    lastAttemptAt={configStatus?.lastCronAttemptAt}
                    lastTickOk={configStatus?.lastCronTickOk}
                    lastErrors={configStatus?.lastCronErrors}
                    compact
                  />
                  {scheduleExpiryBlockers.map((msg, i) => (
                    <p key={i} className="rounded-md border border-rose-500/25 bg-rose-500/10 px-2 py-1.5 text-[10px] text-rose-400">
                      {msg}
                    </p>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={
                upload.phase !== "ready" ||
                selectedAccountIds.length === 0 ||
                (scheduleMode === "schedule" && (scheduleTooSoon || scheduleExpiryBlockers.length > 0))
              }
              onClick={() => {
                setPublishResults(null);
                setConfirmSkipBlocked(false);
                setShowReview(true);
              }}
              className="studio-btn-primary w-full py-2.5"
            >
              {scheduleMode === "schedule" ? <CalendarClock className="h-4 w-4" /> : <Send className="h-4 w-4" />}
              Review & {scheduleMode === "schedule" ? "schedule" : "publish"} (
              {blockedSelectedTargets.length > 0
                ? `${readyAccounts.length}/${selectedAccountIds.length} ready`
                : readyAccounts.length}
              )
            </button>

            <button
              type="button"
              disabled={publishing || upload.phase !== "ready" || readyAccounts.length === 0}
              onClick={() => void handleSaveDraft()}
              className="studio-btn-secondary w-full py-2 text-xs"
            >
              {publishing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              Save as draft (
              {blockedSelectedTargets.length > 0
                ? `${readyAccounts.length}/${selectedAccountIds.length} ready`
                : readyAccounts.length}
              )
            </button>
          </div>
        </div>
      </div>

      {/* FINAL REVIEW MODAL (bottom sheet on phones) */}
      {showReview && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Review before publishing"
        >
          <div className="studio-card flex max-h-[92dvh] sm:max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl rounded-b-none sm:rounded-xl">
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 sm:px-5 py-3.5 sm:py-4">
              <div className="min-w-0">
                <h2 className="text-sm sm:text-base font-semibold text-ink">
                  {publishResults
                    ? publishResults.some((r) => r.status === "needs_check_exists")
                      ? "Check existing posts before reposting"
                      : "Existing posts found for some accounts"
                    : `Review exact text before ${scheduleMode === "schedule" ? "scheduling" : "publishing"}`}
                </h2>
                <p className="text-xs text-ink-secondary">
                  {publishResults
                    ? publishResults.some((r) => r.status === "needs_check_exists")
                      ? "One or more accounts have a needs_check post that may already be live. Check and resolve first."
                      : "Choose whether to keep existing posts, retry failed attempts, or explicitly post again."
                    : scheduleMode === "schedule" && scheduleLocal
                    ? (() => {
                        const utcMs = parseDatetimeLocalInTzToUtcMs(scheduleLocal, localTz);
                        const formatted = Number.isNaN(utcMs)
                          ? scheduleLocal
                          : new Date(utcMs).toLocaleString(undefined, { timeZone: localTz });
                        return `Scheduled for ${formatted} (${localTz}).`;
                      })()
                    : "Confirm titles, captions, AI labels, and privacy settings — API labels often can't be edited later."}
                </p>
              </div>
              <button
                type="button"
                disabled={publishing}
                onClick={() => {
                  setConfirmNeedsCheck(false);
                  setPublishResults(null);
                  setShowReview(false);
                }}
                className="studio-btn-ghost p-2 shrink-0"
                aria-label="Close review"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
              {publishResults && (
                <div className="space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs">
                  {publishResults.map((r) => {
                    const statusLabel =
                      r.status === "created"
                        ? `Queued (${r.postStatus})`
                        : r.status === "active_exists"
                        ? `Already active (${r.postStatus})`
                        : r.status === "previously_failed"
                        ? "Previous attempt failed"
                        : r.status === "draft_exists"
                        ? "Draft already sent"
                        : r.status === "needs_check_exists"
                        ? "May already be live (needs_check)"
                        : r.status === "duplicate_published"
                        ? `Duplicate ${r.matchedBy === "file_hash" ? "file" : "title"} already posted${r.publishedAt ? ` (${new Date(r.publishedAt).toLocaleString()})` : ""}`
                        : `Already published${r.publishedAt ? ` (${new Date(r.publishedAt).toLocaleString()})` : ""}`;
                    const tone =
                      r.status === "needs_check_exists" || r.status === "previously_failed" || r.status === "duplicate_published"
                        ? "text-rose-300 font-medium"
                        : "text-ink-muted";
                    return (
                      <div key={r.accountId} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-2 text-ink min-w-0">
                          <PlatformIcon platform={r.platform} className="h-3.5 w-3.5 shrink-0" />
                          <span className="font-medium truncate">
                            {formatAccountCompactLabel({
                              platform: r.platform,
                              name: r.accountName,
                              username: r.accountUsername
                            })}
                          </span>
                          <span className={`${tone} shrink-0`}>{statusLabel}</span>
                        </span>
                        {r.publishedUrl && (
                          <a
                            href={r.publishedUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-amber-300 underline hover:text-amber-200 shrink-0"
                          >
                            View existing
                          </a>
                        )}
                      </div>
                    );
                  })}
                  {publishResults.some((r) => r.status === "needs_check_exists") && (
                    <label className="mt-2 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-[11px] text-rose-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={confirmNeedsCheck}
                        onChange={(e) => setConfirmNeedsCheck(e.target.checked)}
                        className="mt-0.5 accent-rose-500"
                      />
                      <span>
                        I checked the target platform and confirmed this post is <strong>NOT already live</strong>. Allow posting again.
                      </span>
                    </label>
                  )}
                </div>
              )}

              {!publishResults && blockedSelectedTargets.length > 0 && (
                <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
                  <p className="font-semibold flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    {readyAccounts.length === 0
                      ? "No selected platforms are ready to publish:"
                      : `${blockedSelectedTargets.length} selected platform(s) will be skipped:`}
                  </p>
                  <ul className="list-disc pl-5 space-y-1 text-[11px]">
                    {blockedSelectedTargets.map(({ account: acc, reasons }) => (
                      <li key={acc.id}>
                        <strong>
                          {PLATFORM_LABELS[acc.platform]} ({formatAccountCompactLabel(acc)})
                        </strong>
                        : {reasons.join(" · ")}
                      </li>
                    ))}
                  </ul>
                  {readyAccounts.length > 0 && (
                    <label className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-black/20 p-2.5 text-[11px] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={confirmSkipBlocked}
                        onChange={(e) => setConfirmSkipBlocked(e.target.checked)}
                        className="mt-0.5 accent-amber-500"
                      />
                      <span>
                        Skip{" "}
                        {blockedSelectedTargets
                          .map((b) => PLATFORM_LABELS[b.account.platform])
                          .join(", ")}{" "}
                        and continue with {readyAccounts.length} ready platform{readyAccounts.length === 1 ? "" : "s"}.
                      </span>
                    </label>
                  )}
                </div>
              )}

              {readyAccounts.map((acc) => {
                const p = acc.platform;
                const disp = formatAccountDisplay(acc);
                const title = p === "youtube" ? ytMeta.title : p === "facebook" ? fbMeta.title : null;
                const body = p === "youtube" ? ytMeta.description : p === "instagram" ? igMeta.caption : p === "facebook" ? fbMeta.description : ttMeta.caption;
                const hasOverride = Object.prototype.hasOwnProperty.call(aiAccountOverrides, acc.id);
                const effectiveAi = hasOverride
                  ? aiAccountOverrides[acc.id]
                  : acc.defaultAiGenerated || aiGenerated;
                const trimNote =
                  p === "instagram" && !igCaptionCustomized
                    ? formatHashtagTrimNote("instagram", captionResults.instagram)
                    : p === "youtube" && !ytDescCustomized
                    ? formatHashtagTrimNote("youtube", captionResults.youtube)
                    : p === "tiktok" && ttOverride.caption === undefined
                    ? formatHashtagTrimNote("tiktok", captionResults.tiktok)
                    : null;

                return (
                  <div key={acc.id} className="rounded-xl border border-border bg-surface-elevated p-3.5 sm:p-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 text-sm font-semibold text-ink min-w-0">
                        <PlatformIcon platform={p} className="h-4 w-4 shrink-0" />
                        <span className="truncate">{disp.primary}</span>
                        <span className="font-normal text-xs text-ink-muted shrink-0">
                          · {PLATFORM_LABELS[p]}
                          {disp.secondary ? ` (${disp.secondary})` : ""}
                        </span>
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                        <button
                          type="button"
                          onClick={() =>
                            setAiAccountOverrides((prev) => ({
                              ...prev,
                              [acc.id]: !effectiveAi
                            }))
                          }
                          title="Click to override AI-generated label for this video"
                          className={`rounded px-1.5 py-0.5 border cursor-pointer transition-colors ${effectiveAi ? "border-amber-500/30 bg-amber-500/10 text-amber-400" : "border-border bg-canvas text-ink-muted hover:text-ink"}`}
                        >
                          AI: {effectiveAi ? (!hasOverride && acc.defaultAiGenerated ? "ON (default)" : "ON") : hasOverride ? "OFF (override)" : "OFF"}
                        </button>
                        {p === "youtube" && (
                          <>
                            <span className="rounded border border-rose-500/25 bg-rose-500/10 px-1.5 py-0.5 text-rose-400">
                              {effectiveYtMode === "video" ? "VIDEO" : "SHORTS"}
                            </span>
                            <span className="rounded border border-border bg-canvas px-1.5 py-0.5 text-ink-secondary">{ytMeta.privacyStatus}</span>
                          </>
                        )}
                        {p === "tiktok" && (
                          <span className="rounded border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-sky-400">
                            {ttMeta.mode === "direct" && directPostAllowed ? "DIRECT POST" : "DRAFT INBOX"}
                          </span>
                        )}
                      </div>
                    </div>
                    {trimNote && <p className="text-[11px] text-amber-300">{trimNote}</p>}
                    {title && <p className="text-xs font-semibold text-ink break-words">{title}</p>}
                    <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-2.5 text-xs text-ink-secondary font-sans">
                      {body || "(empty)"}
                    </pre>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2 border-t border-border px-4 sm:px-5 py-3.5 bg-surface-elevated safe-pb">
              {publishResults ? (() => {
                const failedIds = publishResults
                  .filter((r) => r.status === "previously_failed")
                  .map((r) => r.accountId);
                const draftIds = publishResults
                  .filter((r) => r.status === "draft_exists")
                  .map((r) => r.accountId);
                const publishedIds = publishResults
                  .filter((r) => r.status === "already_published" || r.status === "duplicate_published")
                  .map((r) => r.accountId);
                const needsCheckIds = publishResults
                  .filter((r) => r.status === "needs_check_exists")
                  .map((r) => r.accountId);
                const hasNeedsCheck = needsCheckIds.length > 0;
                const safeRepublishIds = [...failedIds, ...draftIds, ...publishedIds];
                return (
                  <>
                    <button
                      type="button"
                      disabled={publishing}
                      onClick={() => {
                        const vid = upload.videoId;
                        setConfirmNeedsCheck(false);
                        setPublishResults(null);
                        setShowReview(false);
                        if (vid && (hasNeedsCheck || publishResults.some((r) => r.status === "created"))) {
                          onPublished(vid);
                        }
                      }}
                      className={hasNeedsCheck ? "studio-btn-primary text-xs" : "studio-btn-secondary text-xs"}
                    >
                      {hasNeedsCheck
                        ? "Check & resolve first"
                        : publishResults.some((r) => r.status === "created")
                        ? "View queued posts"
                        : "Cancel"}
                    </button>
                    {safeRepublishIds.length > 0 && !hasNeedsCheck && (
                      <button
                        type="button"
                        disabled={publishing || uploadingCover}
                        onClick={() => void handleConfirmPublish(true, safeRepublishIds, false)}
                        className="studio-btn-primary text-xs"
                      >
                        {publishing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                        {publishedIds.length === 0 && draftIds.length === 0
                          ? `Retry failed (${failedIds.length})`
                          : failedIds.length === 0 && publishedIds.length === 0
                          ? `Send draft again (${draftIds.length})`
                          : `Post again (${safeRepublishIds.length})`}
                      </button>
                    )}
                    {hasNeedsCheck && (
                      <button
                        type="button"
                        disabled={publishing || uploadingCover || !confirmNeedsCheck}
                        onClick={() =>
                          void handleConfirmPublish(true, [...safeRepublishIds, ...needsCheckIds], true)
                        }
                        className="studio-btn-secondary text-xs border-rose-500/40 text-rose-300 disabled:opacity-40"
                      >
                        {publishing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                        Confirmed not live — post again ({safeRepublishIds.length + needsCheckIds.length})
                      </button>
                    )}
                  </>
                );
              })() : (
                <>
                  <button
                    type="button"
                    disabled={publishing}
                    onClick={() => setShowReview(false)}
                    className="studio-btn-secondary text-xs"
                  >
                    Back to edit
                  </button>
                  <button
                    type="button"
                    disabled={
                      publishing ||
                      uploadingCover ||
                      readyAccounts.length === 0 ||
                      (blockedSelectedTargets.length > 0 && !confirmSkipBlocked) ||
                      (scheduleMode === "schedule" && scheduleExpiryBlockers.length > 0)
                    }
                    onClick={() => void handleConfirmPublish(false)}
                    className="studio-btn-primary text-xs disabled:opacity-45"
                  >
                    {publishing || uploadingCover ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                    {uploadingCover
                      ? "Uploading cover..."
                      : readyAccounts.length === 0
                      ? "Fix issues before publishing"
                      : `Confirm & ${scheduleMode === "schedule" ? "schedule" : "publish"} (${readyAccounts.length})`}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <AiAssistantModal
        open={showAiModal}
        onClose={() => setShowAiModal(false)}
        llmConfigured={configStatus?.features.llmConfigured ?? false}
        llmModel={configStatus?.features.llmModel ?? "gpt-4o-mini"}
        defaultTopic={commonTitle}
        existingCaption={commonCaption}
        onApplyText={(text) => setCommonCaption(text)}
        onApplyTitle={(title) => setCommonTitle(title)}
        onApplyHashtags={(tags) => setHashtags((prev) => normalizeHashtags([...prev, ...tags]))}
      />
    </div>
  );
}

function ValidationMessages({
  result,
  blockers,
  videoWarnings
}: {
  result: { errors: string[]; warnings: string[] };
  blockers?: string[];
  videoWarnings?: string[];
}) {
  const allErrors = Array.from(new Set([...(blockers ?? []), ...result.errors]));
  const allWarnings = Array.from(new Set([...(videoWarnings ?? []), ...result.warnings]));
  if (allErrors.length === 0 && allWarnings.length === 0) return null;
  return (
    <div className="space-y-1.5">
      {allErrors.map((err, i) => (
        <div key={`e-${i}`} className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{err}</span>
        </div>
      ))}
      {allWarnings.map((w, i) => (
        <div key={`w-${i}`} className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{w}</span>
        </div>
      ))}
    </div>
  );
}
