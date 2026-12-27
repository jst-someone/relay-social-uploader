import { useMemo, useRef, useState } from "react";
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
  Inbox
} from "lucide-react";
import type {
  ConfigStatusDTO,
  FacebookMetadata,
  InstagramMetadata,
  Platform,
  PublishPayload,
  SocialAccountDTO,
  TikTokMetadata,
  ValidationMap,
  VideoProbeInfo,
  YouTubeMetadata
} from "../../shared/types";
import {
  composeCaptionWithHashtags,
  extractHashtags,
  formatBytes,
  formatDuration,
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
import { api, uploadChunkWithProgress } from "../api";
import { CoverPicker } from "../components/CoverPicker";
import { PlatformIcon } from "../components/Icons";
import { PlatformPreviewCard } from "../components/PlatformPreviewCard";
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
  onPublished,
  onGoConnections
}: {
  accounts: SocialAccountDTO[];
  configStatus: ConfigStatusDTO | null;
  onPublished: (videoId: string) => void;
  onGoConnections: () => void;
}) {
  const { notify } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [dragOver, setDragOver] = useState(false);
  const [upload, setUpload] = useState<UploadState>(INITIAL_UPLOAD);
  const [localVideoUrl, setLocalVideoUrl] = useState<string | null>(null);
  const [probe, setProbe] = useState<VideoProbeInfo | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [validation, setValidation] = useState<ValidationMap | null>(null);

  // Cover state
  const [coverTimestampSec, setCoverTimestampSec] = useState(1.0);
  const [coverPreviewUrl, setCoverPreviewUrl] = useState<string | null>(null);
  const [coverKey, setCoverKey] = useState<string | null>(null);
  const [uploadingCover, setUploadingCover] = useState(false);

  // Common fields
  const [commonTitle, setCommonTitle] = useState("");
  const [commonCaption, setCommonCaption] = useState("");
  const [hashtagDraft, setHashtagDraft] = useState("");
  const [hashtags, setHashtags] = useState<string[]>([]);
  const [aiGenerated, setAiGenerated] = useState(false); // Always default OFF, never guessed
  const [paidPromotion, setPaidPromotion] = useState(false);

  // Tabs & Preview
  const [activeTab, setActiveTab] = useState<TabKey>("common");
  const [previewPlatform, setPreviewPlatform] = useState<Platform>("instagram");

  // Per-platform enabled switches
  const [enabled, setEnabled] = useState<Record<Platform, boolean>>({
    youtube: true,
    instagram: true,
    facebook: true,
    tiktok: true
  });

  // Per-platform overrides (null = inherit common text)
  const [ytOverride, setYtOverride] = useState<Partial<YouTubeMetadata>>({
    categoryId: "22",
    defaultLanguage: "en",
    privacyStatus: "private",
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

  const accountByPlatform = useMemo(() => {
    const map: Partial<Record<Platform, SocialAccountDTO>> = {};
    for (const acc of accounts) {
      if (!map[acc.platform]) map[acc.platform] = acc;
    }
    return map;
  }, [accounts]);

  const directPostAllowed = configStatus?.features.tiktokDirectPost ?? false;

  // Derived final platform metadata payloads
  const composedCommonCaption = useMemo(
    () => composeCaptionWithHashtags(commonCaption, hashtags),
    [commonCaption, hashtags]
  );

  const ytMeta: YouTubeMetadata = useMemo(
    () => ({
      title: (ytOverride.title ?? commonTitle).trimStart(),
      description: ytOverride.description ?? composedCommonCaption,
      tags: ytOverride.tags ?? [],
      categoryId: ytOverride.categoryId ?? "22",
      defaultLanguage: ytOverride.defaultLanguage ?? "en",
      privacyStatus: ytOverride.privacyStatus ?? "private",
      selfDeclaredMadeForKids: Boolean(ytOverride.selfDeclaredMadeForKids),
      containsSyntheticMedia: ytOverride.containsSyntheticMedia ?? aiGenerated,
      hasPaidProductPlacement: ytOverride.hasPaidProductPlacement ?? paidPromotion,
      license: ytOverride.license ?? "youtube",
      embeddable: ytOverride.embeddable !== false,
      notifySubscribers: ytOverride.notifySubscribers !== false,
      publishAt: ytOverride.publishAt ?? null
    }),
    [ytOverride, commonTitle, composedCommonCaption, aiGenerated, paidPromotion]
  );

  const igMeta: InstagramMetadata = useMemo(
    () => ({
      caption: igOverride.caption ?? composedCommonCaption,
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
    [igOverride, composedCommonCaption, coverKey, coverTimestampSec, aiGenerated, paidPromotion]
  );

  const fbMeta: FacebookMetadata = useMemo(
    () => ({
      title: fbOverride.title ?? commonTitle,
      description: fbOverride.description ?? composedCommonCaption,
      videoState: fbOverride.videoState ?? "PUBLISHED",
      scheduledPublishTime: fbOverride.scheduledPublishTime || null,
      place: fbOverride.place || null,
      isAiGenerated: fbOverride.isAiGenerated ?? aiGenerated,
      paidPromotionNote: fbOverride.paidPromotionNote ?? paidPromotion
    }),
    [fbOverride, commonTitle, composedCommonCaption, aiGenerated, paidPromotion]
  );

  const ttMeta: TikTokMetadata = useMemo(
    () => ({
      mode: directPostAllowed && ttOverride.mode === "direct" ? "direct" : "draft",
      caption: ttOverride.caption ?? composedCommonCaption,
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
    [ttOverride, directPostAllowed, composedCommonCaption, aiGenerated, paidPromotion, coverTimestampSec]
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

  const readyPlatforms = useMemo(() => {
    return (["youtube", "instagram", "facebook", "tiktok"] as Platform[]).filter((p) => {
      if (!enabled[p]) return false;
      const acc = accountByPlatform[p];
      if (!acc || acc.status !== "connected") return false;
      if (validation && !validation[p].compatible) return false;
      if (!metaChecks[p].valid) return false;
      return true;
    });
  }, [enabled, accountByPlatform, validation, metaChecks]);

  const igHashtagCount = extractHashtags(igMeta.caption).length;

  const inspectLocalVideo = (file: File, objectUrl: string) => {
    const vid = document.createElement("video");
    vid.preload = "metadata";
    vid.src = objectUrl;
    vid.onloadedmetadata = () => {
      const localProbe: VideoProbeInfo = {
        durationSec: Number.isFinite(vid.duration) ? Number(vid.duration.toFixed(2)) : null,
        width: vid.videoWidth || null,
        height: vid.videoHeight || null,
        fps: null,
        videoCodec: null,
        audioCodec: null,
        sizeBytes: file.size,
        mimeType: file.type || "video/mp4"
      };
      setProbe((prev) => prev ?? localProbe);
      setValidation((prev) => prev ?? validateVideoForPlatforms(localProbe));
    };
  };

  const handleFileSelected = async (file: File) => {
    if (!file.type.startsWith("video/")) {
      notify("Please select a valid video file (MP4 or MOV recommended).", "error");
      return;
    }

    if (localVideoUrl) URL.revokeObjectURL(localVideoUrl);
    const objectUrl = URL.createObjectURL(file);
    setLocalVideoUrl(objectUrl);
    setCoverPreviewUrl(null);
    setCoverKey(null);
    setProbe(null);
    setProbeError(null);
    setValidation(null);
    if (!commonTitle) {
      setCommonTitle(file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").slice(0, 95));
    }
    inspectLocalVideo(file, objectUrl);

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

    try {
      const init = await api.initUpload(file.name, file.size, file.type || "video/mp4");
      const urlMap = new Map(init.parts.map((p) => [p.partNumber, p.url]));
      const completedParts: Array<{ partNumber: number; etag: string }> = [];

      setUpload((prev) => ({
        ...prev,
        videoId: init.videoId,
        partTotal: init.partCount
      }));

      const startedAt = Date.now();
      let committedBytes = 0;

      for (let partNumber = 1; partNumber <= init.partCount; partNumber++) {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");

        // Fetch next batch of presigned URLs if file exceeds 500 MB
        if (!urlMap.has(partNumber)) {
          const nextNums = Array.from(
            { length: Math.min(50, init.partCount - partNumber + 1) },
            (_, idx) => partNumber + idx
          );
          const more = await api.signMoreParts(init.videoId, nextNums);
          for (const p of more.parts) urlMap.set(p.partNumber, p.url);
        }

        const start = (partNumber - 1) * init.partSize;
        const end = Math.min(start + init.partSize, file.size);
        const chunk = file.slice(start, end);
        const partUrl = urlMap.get(partNumber)!;

        const etag = await uploadChunkWithProgress(
          partUrl,
          chunk,
          (loaded) => {
            const totalLoaded = committedBytes + loaded;
            const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
            setUpload((prev) => ({
              ...prev,
              uploadedBytes: totalLoaded,
              partCurrent: partNumber,
              speedBps: totalLoaded / elapsedSec
            }));
          },
          controller.signal
        );

        committedBytes += end - start;
        completedParts.push({ partNumber, etag });
        setUpload((prev) => ({
          ...prev,
          uploadedBytes: committedBytes,
          partCurrent: partNumber
        }));
      }

      setUpload((prev) => ({ ...prev, phase: "probing" }));
      const complete = await api.completeUpload(init.videoId, completedParts);
      setProbe(complete.probe);
      setProbeError(complete.probeError);
      setValidation(complete.validation);
      setUpload((prev) => ({ ...prev, phase: "ready", videoId: init.videoId }));
      notify("Upload complete & validated with FFprobe.", "success");
    } catch (err) {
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

  const uploadCoverBlob = async (blob: Blob, previewUrl: string, contentType: string) => {
    setCoverPreviewUrl(previewUrl);
    if (!upload.videoId) {
      notify("Frame selected — it will upload once your video finishes uploading.", "info");
      return;
    }
    setUploadingCover(true);
    try {
      const { coverKey: key, uploadUrl } = await api.requestCoverUpload(upload.videoId, contentType);
      const putRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": contentType },
        body: blob
      });
      if (!putRes.ok) throw new Error(`Cover upload failed (${putRes.status})`);
      setCoverKey(key);
      notify("Custom cover uploaded to R2.", "success");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Cover upload failed.", "error");
    } finally {
      setUploadingCover(false);
    }
  };

  const addHashtagsFromInput = () => {
    if (!hashtagDraft.trim()) return;
    const merged = normalizeHashtags([...hashtags, hashtagDraft]);
    setHashtags(merged);
    setHashtagDraft("");
  };

  const handleConfirmPublish = async () => {
    if (!upload.videoId) return;
    setPublishing(true);
    try {
      const payload: PublishPayload = { platforms: {} };
      for (const p of readyPlatforms) {
        const acc = accountByPlatform[p]!;
        if (p === "youtube") payload.platforms.youtube = { enabled: true, accountId: acc.id, metadata: ytMeta };
        if (p === "instagram") payload.platforms.instagram = { enabled: true, accountId: acc.id, metadata: igMeta };
        if (p === "facebook") payload.platforms.facebook = { enabled: true, accountId: acc.id, metadata: fbMeta };
        if (p === "tiktok") payload.platforms.tiktok = { enabled: true, accountId: acc.id, metadata: ttMeta };
      }

      await api.publishVideo(upload.videoId, commonTitle || upload.filename, payload);
      setShowReview(false);
      notify(`Queued publishing to ${readyPlatforms.length} platform(s).`, "success");
      onPublished(upload.videoId);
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
    if (accountByPlatform[p]) accountNames[p] = accountByPlatform[p]!.username || accountByPlatform[p]!.name;
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">New Upload</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Upload one video to R2, fine-tune each platform, review exact final text, and publish.
          </p>
        </div>
        <div className="font-mono text-xs text-ink-muted">
          Target: MP4 · H.264 · AAC · 1080×1920 · 30 fps · 3–90s · &lt;300 MB
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-12 items-start">
        {/* LEFT WORKBENCH */}
        <div className="lg:col-span-7 xl:col-span-8 space-y-5">
          {/* 1. R2 Multipart Dropzone */}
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
                className={`flex flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center cursor-pointer transition-colors ${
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
                  Direct multipart upload straight to private Cloudflare R2 (supports 200 MB+ files)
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
                        {upload.phase === "uploading" && upload.speedBps > 0 && ` · ${formatBytes(upload.speedBps)}/s`}
                        {upload.phase === "uploading" && etaSec !== null && ` · ETA ${etaSec}s`}
                        {upload.phase === "probing" && " · Running server FFprobe inspection..."}
                        {upload.phase === "ready" && " · Stored privately in R2"}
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
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="studio-btn-secondary py-1 px-2.5 text-xs"
                      >
                        Replace
                      </button>
                    )}
                  </div>
                </div>

                {(upload.phase === "uploading" || upload.phase === "probing") && (
                  <div className="h-2 w-full overflow-hidden rounded-full bg-surface-muted">
                    <div
                      className={`h-full rounded-full bg-accent transition-all duration-200 ${
                        upload.phase === "probing" ? "animate-pulse" : ""
                      }`}
                      style={{ width: `${upload.phase === "probing" ? 100 : uploadPct}%` }}
                    />
                  </div>
                )}

                {upload.error && (
                  <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
                    {upload.error}
                  </div>
                )}

                {/* Probe readout & per-platform compatibility pills */}
                {probe && (
                  <div className="rounded-lg border border-border bg-surface-elevated p-3 space-y-2.5">
                    <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-ink-secondary">
                      <span>Duration: <strong className="text-ink">{formatDuration(probe.durationSec)}</strong></span>
                      <span>
                        Res: <strong className="text-ink">{probe.width && probe.height ? `${probe.width}×${probe.height}` : "—"}</strong>
                      </span>
                      <span>FPS: <strong className="text-ink">{probe.fps ?? "—"}</strong></span>
                      <span>Video: <strong className="text-ink">{probe.videoCodec?.toUpperCase() ?? "—"}</strong></span>
                      <span>Audio: <strong className="text-ink">{probe.audioCodec?.toUpperCase() ?? "—"}</strong></span>
                    </div>
                    {probeError && (
                      <p className="text-[11px] text-amber-400">FFprobe note: {probeError}</p>
                    )}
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
                              {!v.compatible ? (
                                <XCircle className="h-3 w-3" />
                              ) : v.warnings.length > 0 ? (
                                <AlertTriangle className="h-3 w-3" />
                              ) : (
                                <CheckCircle2 className="h-3 w-3" />
                              )}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. Metadata Workbench Tabs */}
          <div className="studio-card overflow-hidden">
            <div className="flex items-center gap-1 overflow-x-auto border-b border-border bg-surface-elevated px-3 py-2">
              <button
                type="button"
                onClick={() => setActiveTab("common")}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  activeTab === "common"
                    ? "bg-surface text-ink shadow-sm border border-border"
                    : "text-ink-secondary hover:text-ink"
                }`}
              >
                All platforms
              </button>
              {(["youtube", "instagram", "facebook", "tiktok"] as Platform[]).map((p) => {
                const isErr = enabled[p] && (!metaChecks[p].valid || (validation ? !validation[p].compatible : false));
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => {
                      setActiveTab(p);
                      setPreviewPlatform(p);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                      activeTab === p
                        ? "bg-surface text-ink shadow-sm border border-border"
                        : "text-ink-secondary hover:text-ink"
                    } ${!enabled[p] ? "opacity-50" : ""}`}
                  >
                    <PlatformIcon platform={p} className="h-3.5 w-3.5" />
                    {PLATFORM_LABELS[p]}
                    {isErr && <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />}
                  </button>
                );
              })}
            </div>

            <div className="p-5 space-y-5">
              {/* COMMON TAB */}
              {activeTab === "common" && (
                <>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label htmlFor="common-title" className="studio-label">
                        Video title (YouTube & Facebook)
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

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <label htmlFor="common-caption" className="studio-label">
                        Caption / description
                      </label>
                      <span className={`font-mono text-[11px] ${composedCommonCaption.length > 2200 ? "text-amber-400" : "text-ink-muted"}`}>
                        {composedCommonCaption.length} chars (IG limit 2,200)
                      </span>
                    </div>
                    <textarea
                      id="common-caption"
                      rows={4}
                      value={commonCaption}
                      onChange={(e) => setCommonCaption(e.target.value)}
                      placeholder="Write your main caption once. Override per platform inside each tab if needed."
                      className="studio-input resize-y"
                    />
                  </div>

                  {/* Hashtags */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label htmlFor="hashtag-input" className="studio-label flex items-center gap-1.5">
                        <Hash className="h-3 w-3" />
                        Hashtags
                      </label>
                      <span
                        className={`font-mono text-[11px] ${
                          igHashtagCount > 5 ? "text-amber-400" : "text-ink-muted"
                        }`}
                      >
                        {igHashtagCount} total {igHashtagCount > 5 ? "· IG warns >5" : ""}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <input
                        id="hashtag-input"
                        type="text"
                        value={hashtagDraft}
                        onChange={(e) => setHashtagDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === ",") {
                            e.preventDefault();
                            addHashtagsFromInput();
                          }
                        }}
                        placeholder="Type tags like filmmaking shorts and press Enter"
                        className="studio-input"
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
                    {igHashtagCount > 5 && (
                      <p className="text-[11px] text-amber-400">
                        Instagram's app now caps Reels at 5 hashtags. You can still post more via API, or trim in the Instagram tab.
                      </p>
                    )}
                  </div>

                  {/* Cover Picker */}
                  <CoverPicker
                    videoUrl={localVideoUrl}
                    durationSec={probe?.durationSec ?? null}
                    coverTimestampSec={coverTimestampSec}
                    coverPreviewUrl={coverPreviewUrl}
                    onChangeTimestamp={setCoverTimestampSec}
                    onCaptureFrame={(blob, dataUrl) => void uploadCoverBlob(blob, dataUrl, "image/jpeg")}
                    onUploadImage={(file) => {
                      const reader = new FileReader();
                      reader.onload = () => {
                        void uploadCoverBlob(file, String(reader.result), file.type || "image/jpeg");
                      };
                      reader.readAsDataURL(file);
                    }}
                    onClearCover={() => {
                      setCoverPreviewUrl(null);
                      setCoverKey(null);
                    }}
                    uploading={uploadingCover}
                  />

                  {/* Required Compliance Toggles */}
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
                          Turn on if the video has realistic AI-generated or altered content.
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
                          Sets YouTube paid placement flag. Meta APIs show a reminder to tag in-app.
                        </p>
                      </div>
                    </label>
                  </div>
                </>
              )}

              {/* YOUTUBE TAB */}
              {activeTab === "youtube" && (
                <div className="space-y-4">
                  <PlatformTabHeader
                    platform="youtube"
                    enabled={enabled.youtube}
                    onToggle={(v) => setEnabled((prev) => ({ ...prev, youtube: v }))}
                    account={accountByPlatform.youtube}
                    onGoConnections={onGoConnections}
                  />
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
                    <div className="flex justify-between">
                      <label className="studio-label">Description</label>
                      <span className="font-mono text-[11px] text-ink-muted">
                        {utf8ByteLength(ytMeta.description)}/5000 bytes
                      </span>
                    </div>
                    <textarea
                      rows={4}
                      value={ytOverride.description ?? composedCommonCaption}
                      onChange={(e) => setYtOverride((p) => ({ ...p, description: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="studio-label">Privacy</label>
                      <select
                        value={ytMeta.privacyStatus}
                        onChange={(e) =>
                          setYtOverride((p) => ({ ...p, privacyStatus: e.target.value as YouTubeMetadata["privacyStatus"] }))
                        }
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
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1.5">
                      <label className="studio-label">License</label>
                      <select
                        value={ytMeta.license}
                        onChange={(e) =>
                          setYtOverride((p) => ({ ...p, license: e.target.value as YouTubeMetadata["license"] }))
                        }
                        className="studio-input"
                      >
                        <option value="youtube">Standard YouTube License</option>
                        <option value="creativeCommon">Creative Commons - Attribution</option>
                      </select>
                    </div>
                    <div className="space-y-1.5">
                      <label className="studio-label">Schedule publishAt (optional, requires Private)</label>
                      <input
                        type="datetime-local"
                        value={ytOverride.publishAt ?? ""}
                        onChange={(e) => setYtOverride((p) => ({ ...p, publishAt: e.target.value || null }))}
                        className="studio-input"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex justify-between">
                      <label className="studio-label">Tags (comma-separated)</label>
                      <span className="font-mono text-[11px] text-ink-muted">
                        {youtubeTagsCharCount(ytMeta.tags)}/500 chars
                      </span>
                    </div>
                    <input
                      type="text"
                      value={ytTagsInput}
                      onChange={(e) => {
                        setYtTagsInput(e.target.value);
                        setYtOverride((p) => ({
                          ...p,
                          tags: e.target.value
                            .split(",")
                            .map((t) => t.trim())
                            .filter(Boolean)
                        }));
                      }}
                      placeholder="shorts, camera, tutorial"
                      className="studio-input"
                    />
                  </div>
                  <div className="flex flex-wrap gap-4 pt-1 text-xs text-ink-secondary">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={ytMeta.selfDeclaredMadeForKids}
                        onChange={(e) => setYtOverride((p) => ({ ...p, selfDeclaredMadeForKids: e.target.checked }))}
                        className="accent-accent"
                      />
                      Made for kids
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={ytMeta.embeddable}
                        onChange={(e) => setYtOverride((p) => ({ ...p, embeddable: e.target.checked }))}
                        className="accent-accent"
                      />
                      Allow embedding
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={ytMeta.notifySubscribers}
                        onChange={(e) => setYtOverride((p) => ({ ...p, notifySubscribers: e.target.checked }))}
                        className="accent-accent"
                      />
                      Notify subscribers
                    </label>
                  </div>
                  <ValidationMessages result={metaChecks.youtube} blockers={validation?.youtube.blockers} />
                </div>
              )}

              {/* INSTAGRAM TAB */}
              {activeTab === "instagram" && (
                <div className="space-y-4">
                  <PlatformTabHeader
                    platform="instagram"
                    enabled={enabled.instagram}
                    onToggle={(v) => setEnabled((prev) => ({ ...prev, instagram: v }))}
                    account={accountByPlatform.instagram}
                    onGoConnections={onGoConnections}
                  />
                  <div className="space-y-1.5">
                    <div className="flex justify-between">
                      <label className="studio-label">Reels caption</label>
                      <span className={`font-mono text-[11px] ${igMeta.caption.length > 2200 ? "text-rose-400" : "text-ink-muted"}`}>
                        {igMeta.caption.length}/2200 · {igHashtagCount} hashtags
                      </span>
                    </div>
                    <textarea
                      rows={4}
                      value={igOverride.caption ?? composedCommonCaption}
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
                          setIgOverride((p) => ({
                            ...p,
                            collaborators: e.target.value
                              .split(",")
                              .map((s) => s.trim().replace(/^@/, ""))
                              .filter(Boolean)
                          }));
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
                    <input
                      type="checkbox"
                      checked={igMeta.shareToFeed}
                      onChange={(e) => setIgOverride((p) => ({ ...p, shareToFeed: e.target.checked }))}
                      className="accent-accent"
                    />
                    Also share Reel to profile grid feed
                  </label>
                  <ValidationMessages result={metaChecks.instagram} blockers={validation?.instagram.blockers} />
                </div>
              )}

              {/* FACEBOOK TAB */}
              {activeTab === "facebook" && (
                <div className="space-y-4">
                  <PlatformTabHeader
                    platform="facebook"
                    enabled={enabled.facebook}
                    onToggle={(v) => setEnabled((prev) => ({ ...prev, facebook: v }))}
                    account={accountByPlatform.facebook}
                    onGoConnections={onGoConnections}
                  />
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
                      value={fbOverride.description ?? composedCommonCaption}
                      onChange={(e) => setFbOverride((p) => ({ ...p, description: e.target.value }))}
                      className="studio-input"
                    />
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <label className="studio-label">Video state</label>
                      <select
                        value={fbMeta.videoState}
                        onChange={(e) =>
                          setFbOverride((p) => ({ ...p, videoState: e.target.value as FacebookMetadata["videoState"] }))
                        }
                        className="studio-input"
                      >
                        <option value="PUBLISHED">Publish immediately</option>
                        <option value="DRAFT">Save as Page draft</option>
                        <option value="SCHEDULED">Schedule natively</option>
                      </select>
                    </div>
                    {fbMeta.videoState === "SCHEDULED" && (
                      <div className="space-y-1.5">
                        <label className="studio-label">Scheduled time (10m–29d ahead)</label>
                        <input
                          type="datetime-local"
                          value={fbOverride.scheduledPublishTime ?? ""}
                          onChange={(e) =>
                            setFbOverride((p) => ({ ...p, scheduledPublishTime: e.target.value || null }))
                          }
                          className="studio-input"
                        />
                      </div>
                    )}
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
                  <ValidationMessages result={metaChecks.facebook} blockers={validation?.facebook.blockers} />
                </div>
              )}

              {/* TIKTOK TAB */}
              {activeTab === "tiktok" && (
                <div className="space-y-4">
                  <PlatformTabHeader
                    platform="tiktok"
                    enabled={enabled.tiktok}
                    onToggle={(v) => setEnabled((prev) => ({ ...prev, tiktok: v }))}
                    account={accountByPlatform.tiktok}
                    onGoConnections={onGoConnections}
                  />

                  <div className="flex items-start gap-2.5 rounded-xl border border-sky-500/20 bg-sky-500/5 p-3.5">
                    <Inbox className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                    <div className="text-xs text-ink-secondary leading-relaxed">
                      <strong className="text-ink">Draft Mode (default).</strong> Sends the video straight to your
                      TikTok mobile inbox using <code className="font-mono">video.upload</code>. You'll get a{" "}
                      <strong>Copy caption</strong> button and checklist on the status screen to finish AI label,
                      disclosure, and privacy in TikTok. Max 5 pending drafts per 24h.
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="studio-label">Saved caption (for Copy Caption button)</label>
                    <textarea
                      rows={3}
                      value={ttOverride.caption ?? composedCommonCaption}
                      onChange={(e) => setTtOverride((p) => ({ ...p, caption: e.target.value }))}
                      className="studio-input"
                    />
                  </div>

                  {directPostAllowed && (
                    <div className="rounded-xl border border-border bg-surface-elevated p-3.5 space-y-3">
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-ink">
                        <input
                          type="checkbox"
                          checked={ttOverride.mode === "direct"}
                          onChange={(e) =>
                            setTtOverride((p) => ({ ...p, mode: e.target.checked ? "direct" : "draft" }))
                          }
                          className="accent-accent"
                        />
                        Use Direct Post (feature flag enabled)
                      </label>
                      {ttOverride.mode === "direct" && (
                        <div className="space-y-3 pt-1">
                          <div className="space-y-1">
                            <label className="studio-label">Privacy level (no default allowed)</label>
                            <select
                              value={ttMeta.privacyLevel}
                              onChange={(e) =>
                                setTtOverride((p) => ({
                                  ...p,
                                  privacyLevel: e.target.value as TikTokMetadata["privacyLevel"]
                                }))
                              }
                              className="studio-input"
                            >
                              <option value="">Choose privacy...</option>
                              <option value="SELF_ONLY">Only me (private)</option>
                              <option value="MUTUAL_FOLLOW_FRIENDS">Friends</option>
                              <option value="FOLLOWER_OF_CREATOR">Followers</option>
                              <option value="PUBLIC_TO_EVERYONE">Everyone</option>
                            </select>
                          </div>
                          <div className="flex flex-wrap gap-4 text-xs text-ink-secondary">
                            <label className="inline-flex items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={ttMeta.allowComment}
                                onChange={(e) => setTtOverride((p) => ({ ...p, allowComment: e.target.checked }))}
                              />
                              Allow comments
                            </label>
                            <label className="inline-flex items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={ttMeta.allowDuet}
                                onChange={(e) => setTtOverride((p) => ({ ...p, allowDuet: e.target.checked }))}
                              />
                              Allow duet
                            </label>
                            <label className="inline-flex items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={ttMeta.allowStitch}
                                onChange={(e) => setTtOverride((p) => ({ ...p, allowStitch: e.target.checked }))}
                              />
                              Allow stitch
                            </label>
                          </div>
                          <label className="inline-flex items-center gap-2 text-xs text-ink-secondary">
                            <input
                              type="checkbox"
                              checked={ttMeta.musicUsageConsent}
                              onChange={(e) => setTtOverride((p) => ({ ...p, musicUsageConsent: e.target.checked }))}
                            />
                            I confirm compliance with TikTok's Music Usage Confirmation.
                          </label>
                        </div>
                      )}
                    </div>
                  )}

                  <ValidationMessages result={metaChecks.tiktok} blockers={validation?.tiktok.blockers} />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* RIGHT STICKY COLUMN */}
        <div className="lg:col-span-5 xl:col-span-4 space-y-4 lg:sticky lg:top-6 lg:max-h-[calc(100vh-3rem)] lg:overflow-y-auto lg:pr-0.5">
          <PlatformPreviewCard
            activePlatform={previewPlatform}
            onSelectPlatform={setPreviewPlatform}
            videoUrl={localVideoUrl}
            coverPreviewUrl={coverPreviewUrl}
            title={ytMeta.title}
            caption={
              previewPlatform === "youtube"
                ? ytMeta.description
                : previewPlatform === "instagram"
                ? igMeta.caption
                : previewPlatform === "facebook"
                ? fbMeta.description
                : ttMeta.caption
            }
            aiGenerated={aiGenerated}
            paidPromotion={paidPromotion}
            enabledMap={enabled}
            accountNames={accountNames}
          />

          {/* Pre-publish target summary */}
          <div className="studio-card p-4 space-y-3">
            <p className="text-xs font-semibold text-ink">Publish targets</p>
            <div className="space-y-2">
              {(["youtube", "instagram", "facebook", "tiktok"] as Platform[]).map((p) => {
                const acc = accountByPlatform[p];
                const isReady = readyPlatforms.includes(p);
                let reason = "";
                if (!enabled[p]) reason = "Disabled";
                else if (!acc) reason = "Not connected";
                else if (acc.status !== "connected") reason = "Needs reconnect";
                else if (validation && !validation[p].compatible) reason = "Video incompatible";
                else if (!metaChecks[p].valid) reason = metaChecks[p].errors[0];

                return (
                  <div
                    key={p}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs"
                  >
                    <label className="flex items-center gap-2 cursor-pointer min-w-0">
                      <input
                        type="checkbox"
                        checked={enabled[p]}
                        onChange={(e) => setEnabled((prev) => ({ ...prev, [p]: e.target.checked }))}
                        className="accent-accent"
                      />
                      <PlatformIcon platform={p} className="h-3.5 w-3.5 shrink-0" />
                      <span className="font-medium text-ink truncate">{PLATFORM_LABELS[p]}</span>
                    </label>
                    {isReady ? (
                      <span className="text-emerald-500 font-medium shrink-0">Ready</span>
                    ) : (
                      <span className="text-ink-muted truncate max-w-[140px]" title={reason}>
                        {reason}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              disabled={upload.phase !== "ready" || readyPlatforms.length === 0}
              onClick={() => setShowReview(true)}
              className="studio-btn-primary w-full py-2.5"
            >
              <Send className="h-4 w-4" />
              Review & publish ({readyPlatforms.length})
            </button>
            {upload.phase !== "ready" && (
              <p className="text-center text-[11px] text-ink-muted">
                Upload a video to enable publishing.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* FINAL REVIEW MODAL (shows exact final text & flags per platform) */}
      {showReview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="studio-card flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-border px-5 py-4">
              <div>
                <h2 className="text-base font-semibold text-ink">Review exact text before publishing</h2>
                <p className="text-xs text-ink-secondary">
                  Confirm titles, captions, AI labels, and privacy settings — API labels often can't be edited later.
                </p>
              </div>
              <button type="button" onClick={() => setShowReview(false)} className="studio-btn-ghost p-1">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {readyPlatforms.map((p) => {
                const title =
                  p === "youtube" ? ytMeta.title : p === "facebook" ? fbMeta.title : null;
                const body =
                  p === "youtube"
                    ? ytMeta.description
                    : p === "instagram"
                    ? igMeta.caption
                    : p === "facebook"
                    ? fbMeta.description
                    : ttMeta.caption;
                const aiFlag =
                  p === "youtube"
                    ? ytMeta.containsSyntheticMedia
                    : p === "instagram"
                    ? igMeta.isAiGenerated
                    : p === "facebook"
                    ? fbMeta.isAiGenerated
                    : ttMeta.isAigc;

                return (
                  <div key={p} className="rounded-xl border border-border bg-surface-elevated p-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 text-sm font-semibold text-ink">
                        <PlatformIcon platform={p} className="h-4 w-4" />
                        {PLATFORM_LABELS[p]}
                      </span>
                      <div className="flex items-center gap-1.5 text-[11px] font-mono">
                        <span
                          className={`rounded px-1.5 py-0.5 border ${
                            aiFlag
                              ? "border-amber-500/30 bg-amber-500/10 text-amber-400"
                              : "border-border bg-canvas text-ink-muted"
                          }`}
                        >
                          AI: {aiFlag ? "ON" : "OFF"}
                        </span>
                        {p === "youtube" && (
                          <span className="rounded border border-border bg-canvas px-1.5 py-0.5 text-ink-secondary">
                            {ytMeta.privacyStatus}
                          </span>
                        )}
                        {p === "facebook" && (
                          <span className="rounded border border-border bg-canvas px-1.5 py-0.5 text-ink-secondary">
                            {fbMeta.videoState}
                          </span>
                        )}
                        {p === "tiktok" && (
                          <span className="rounded border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-sky-400">
                            {ttMeta.mode === "draft" ? "DRAFT INBOX" : ttMeta.privacyLevel}
                          </span>
                        )}
                      </div>
                    </div>
                    {title && <p className="text-xs font-semibold text-ink">{title}</p>}
                    <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-2.5 text-xs text-ink-secondary font-sans">
                      {body || "(empty)"}
                    </pre>
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3.5 bg-surface-elevated">
              <button type="button" onClick={() => setShowReview(false)} className="studio-btn-secondary text-xs">
                Back to edit
              </button>
              <button
                type="button"
                disabled={publishing}
                onClick={handleConfirmPublish}
                className="studio-btn-primary text-xs"
              >
                {publishing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Queueing jobs...
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" />
                    Confirm & publish to {readyPlatforms.length}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function PlatformTabHeader({
  platform,
  enabled,
  onToggle,
  account,
  onGoConnections
}: {
  platform: Platform;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  account?: SocialAccountDTO;
  onGoConnections: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-border">
      <div className="flex items-center gap-2.5">
        <PlatformIcon platform={platform} className="h-4 w-4" />
        <span className="text-sm font-semibold text-ink">{PLATFORM_LABELS[platform]}</span>
        {account ? (
          <span className="text-xs text-ink-muted">({account.username || account.name})</span>
        ) : (
          <button
            type="button"
            onClick={onGoConnections}
            className="text-xs text-amber-500 hover:underline"
          >
            Not connected — link account
          </button>
        )}
      </div>
      <label className="inline-flex items-center gap-2 text-xs font-medium text-ink-secondary cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onToggle(e.target.checked)}
          className="accent-accent"
        />
        Publish here
      </label>
    </div>
  );
}

function ValidationMessages({
  result,
  blockers
}: {
  result: { errors: string[]; warnings: string[] };
  blockers?: string[];
}) {
  const allErrors = [...(blockers ?? []), ...result.errors];
  if (allErrors.length === 0 && result.warnings.length === 0) return null;
  return (
    <div className="space-y-1.5">
      {allErrors.map((err, i) => (
        <div
          key={`e-${i}`}
          className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-400"
        >
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{err}</span>
        </div>
      ))}
      {result.warnings.map((w, i) => (
        <div
          key={`w-${i}`}
          className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{w}</span>
        </div>
      ))}
    </div>
  );
}
