import { useEffect, useRef, useState } from "react";
import { Sparkles, Volume2, VolumeX, Play, Heart, MessageCircle, Share2, Bookmark, Inbox } from "lucide-react";
import type { Platform } from "../../shared/types";
import { PLATFORM_LABELS, formatAccountDisplay } from "../../shared/validation";
import { PlatformIcon } from "./Icons";

interface PreviewAccountOption {
  id: string;
  name: string;
  username: string | null;
}

interface PlatformPreviewCardProps {
  activePlatform: Platform;
  onSelectPlatform: (p: Platform) => void;
  videoUrl: string | null;
  coverPreviewUrl: string | null;
  title: string;
  caption: string;
  aiGenerated: boolean;
  paidPromotion: boolean;
  enabledMap: Record<Platform, boolean>;
  accountNames: Partial<Record<Platform, string>>;
  youtubeMode?: "short" | "video";
  availablePlatforms?: Platform[];
  previewAccounts?: PreviewAccountOption[];
  selectedAccountId?: string | null;
  onSelectAccount?: (accountId: string) => void;
  platformIssues?: Partial<Record<Platform, string[]>>;
}

export function PlatformPreviewCard({
  activePlatform,
  onSelectPlatform,
  videoUrl,
  coverPreviewUrl,
  title,
  caption,
  aiGenerated,
  paidPromotion,
  enabledMap,
  accountNames,
  youtubeMode = "short",
  availablePlatforms,
  previewAccounts = [],
  selectedAccountId = null,
  onSelectAccount,
  platformIssues
}: PlatformPreviewCardProps) {
  const platformsToShow = availablePlatforms ?? (["youtube", "instagram", "facebook", "tiktok"] as Platform[]);
  const hasPlatforms = platformsToShow.length > 0;
  const effectivePlatform = hasPlatforms
    ? platformsToShow.includes(activePlatform)
      ? activePlatform
      : platformsToShow[0]
    : activePlatform;
  const activeAccountObj =
    previewAccounts.find((a) => a.id === selectedAccountId) ?? previewAccounts[0] ?? null;
  const handle = activeAccountObj
    ? formatAccountDisplay({
        platform: effectivePlatform,
        name: activeAccountObj.name,
        username: activeAccountObj.username
      }).primary
    : accountNames[effectivePlatform] || `Your ${PLATFORM_LABELS[effectivePlatform]}`;
  const isTikTokDraft = effectivePlatform === "tiktok";
  const activeIssues = platformIssues?.[effectivePlatform] ?? [];
  const videoRef = useRef<HTMLVideoElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);

  useEffect(() => {
    setIsPlaying(false);
  }, [videoUrl]);

  const handleToggleMute = () => {
    const el = videoRef.current;
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (el) {
      el.muted = nextMuted;
      if (!nextMuted && el.volume === 0) {
        el.volume = 1;
      }
    }
  };

  const handlePlayWithSound = () => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = isMuted;
    if (!isMuted && el.volume === 0) {
      el.volume = 1;
    }
    void el.play().catch(() => {
      // Fallback: if a strict browser policy blocks unmuted playback, keep controls available
      setIsPlaying(false);
    });
  };

  return (
    <div className="studio-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <span className="text-xs font-medium text-ink-secondary">Live preview</span>
        {platformsToShow.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-surface-muted p-0.5">
            {platformsToShow.map((p) => {
              const pIssues = platformIssues?.[p] ?? [];
              const hasIssues = !enabledMap[p] || pIssues.length > 0;
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => onSelectPlatform(p)}
                  className={`flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-all ${
                    effectivePlatform === p
                      ? "bg-surface text-ink shadow-sm"
                      : "text-ink-muted hover:text-ink"
                  } ${!enabledMap[p] ? "opacity-75" : ""}`}
                  title={
                    hasIssues && pIssues.length > 0
                      ? `${PLATFORM_LABELS[p]}: ${pIssues.join(" · ")}`
                      : PLATFORM_LABELS[p]
                  }
                >
                  <PlatformIcon platform={p} className="h-3.5 w-3.5" />
                  <span>{PLATFORM_LABELS[p]}</span>
                  {hasIssues && (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-rose-500 shrink-0"
                      aria-label={`${PLATFORM_LABELS[p]} has issues`}
                    />
                  )}
                </button>
              );
            })}
          </div>
        ) : platformsToShow.length === 1 ? (
          <span className="inline-flex items-center gap-1.5 rounded-md bg-surface-muted px-2 py-1 text-[11px] font-medium text-ink">
            <PlatformIcon platform={effectivePlatform} className="h-3.5 w-3.5" />
            {PLATFORM_LABELS[effectivePlatform]}
          </span>
        ) : (
          <span className="text-[11px] text-ink-muted">No target</span>
        )}
      </div>
      {activeIssues.length > 0 && (
        <div className="border-b border-rose-500/25 bg-rose-500/10 px-4 py-2.5 text-[11px] text-rose-300 space-y-1">
          <p className="font-semibold">{PLATFORM_LABELS[effectivePlatform]} issues:</p>
          <ul className="list-disc pl-4 space-y-0.5">
            {activeIssues.map((issue, idx) => (
              <li key={idx}>{issue}</li>
            ))}
          </ul>
        </div>
      )}

      {hasPlatforms && previewAccounts.length > 1 && onSelectAccount && (
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar border-b border-border bg-surface-elevated px-3 py-1.5">
          {previewAccounts.map((acc) => {
            const label = formatAccountDisplay({
              platform: effectivePlatform,
              name: acc.name,
              username: acc.username
            }).primary;
            const active = activeAccountObj?.id === acc.id;
            return (
              <button
                key={acc.id}
                type="button"
                onClick={() => onSelectAccount(acc.id)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium max-w-[160px] transition-colors ${
                  active
                    ? "border-accent bg-accent text-accent-ink"
                    : "border-border bg-surface text-ink-secondary hover:text-ink"
                }`}
                title={acc.name}
              >
                <PlatformIcon platform={effectivePlatform} className="h-3 w-3 shrink-0" />
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="p-4 flex flex-col items-center">
        {!hasPlatforms ? (
          <div className="flex aspect-[9/16] w-full max-w-[238px] flex-col items-center justify-center gap-2 rounded-[22px] border border-dashed border-border-strong bg-surface-elevated px-6 text-center text-ink-muted">
            <p className="text-xs font-medium text-ink">No publish targets selected</p>
            <p className="text-[11px]">Select one or more accounts at the top to see the live preview.</p>
          </div>
        ) : (
        /* 9:16 Vertical Phone Frame */
        <div className="relative aspect-[9/16] w-full max-w-[238px] overflow-hidden rounded-[22px] border border-border-strong bg-neutral-950 shadow-soft">
          {videoUrl ? (
            <>
              <video
                ref={videoRef}
                src={videoUrl}
                poster={coverPreviewUrl ?? undefined}
                className="h-full w-full object-cover"
                muted={isMuted}
                loop
                playsInline
                controls
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onEnded={() => setIsPlaying(false)}
                onVolumeChange={(e) => {
                  const el = e.currentTarget;
                  setIsMuted(el.muted || el.volume === 0);
                }}
              />
              {!isPlaying && (
                <div className="pointer-events-none absolute inset-0 bottom-12 flex items-center justify-center bg-black/15">
                  <button
                    type="button"
                    onClick={handlePlayWithSound}
                    className="pointer-events-auto flex h-12 w-12 items-center justify-center rounded-full bg-black/65 text-white backdrop-blur-sm border border-white/20 shadow-lg hover:bg-black/80 transition-colors"
                    aria-label="Play video preview with sound"
                  >
                    <Play className="h-5 w-5 fill-current ml-0.5" />
                  </button>
                </div>
              )}
            </>
          ) : coverPreviewUrl ? (
            <img src={coverPreviewUrl} alt="Preview cover" className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center text-neutral-500">
              <PlatformIcon platform={effectivePlatform} className="h-8 w-8 opacity-75" />
              <p className="text-xs">Upload a video to preview how it renders on {PLATFORM_LABELS[effectivePlatform]}</p>
            </div>
          )}

          {/* Top platform bar */}
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/70 via-black/25 to-transparent px-3 pt-3 pb-6">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-white/95">
              <PlatformIcon platform={effectivePlatform} className="h-3.5 w-3.5" />
              <span>
                {effectivePlatform === "youtube"
                  ? youtubeMode === "video"
                    ? "Video"
                    : "Shorts"
                  : effectivePlatform === "tiktok"
                  ? "Draft Inbox"
                  : "Reels"}
              </span>
            </div>
            {videoUrl ? (
              <button
                type="button"
                onClick={handleToggleMute}
                className="pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full bg-black/50 text-white/90 hover:bg-black/75 border border-white/15 backdrop-blur-sm transition-colors"
                aria-label={isMuted ? "Unmute preview" : "Mute preview"}
                title={isMuted ? "Unmute sound" : "Mute sound"}
              >
                {isMuted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
              </button>
            ) : (
              <Volume2 className="h-3.5 w-3.5 text-white/75" />
            )}
          </div>

          {/* Right action rail mockup */}
          {!isTikTokDraft && (
            <div className={`pointer-events-none absolute right-2.5 flex flex-col items-center gap-3 text-white/90 ${videoUrl ? "bottom-24" : "bottom-16"}`}>
              <Heart className="h-5 w-5 drop-shadow" />
              <MessageCircle className="h-5 w-5 drop-shadow" />
              <Share2 className="h-5 w-5 drop-shadow" />
              {effectivePlatform === "instagram" && <Bookmark className="h-5 w-5 drop-shadow" />}
            </div>
          )}

          {/* Bottom overlay text (lifted above native video controls when video is loaded) */}
          <div
            className={`pointer-events-none absolute inset-x-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 pt-10 text-white ${
              videoUrl ? "bottom-11 pb-2.5" : "bottom-0 pb-3.5"
            }`}
          >
            {isTikTokDraft ? (
              <div className="flex items-start gap-2 rounded-lg bg-black/55 p-2 backdrop-blur-sm border border-white/10">
                <Inbox className="h-4 w-4 shrink-0 text-sky-400 mt-0.5" />
                <p className="text-[11px] leading-snug text-white/90">
                  Sent as Draft. Paste caption, AI label & privacy inside TikTok app.
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-1.5 mb-1">
                  <span className="truncate text-[11px] font-semibold">{handle}</span>
                  {paidPromotion && (
                    <span className="shrink-0 rounded bg-white/20 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide">
                      Paid
                    </span>
                  )}
                </div>
                {aiGenerated && (
                  <div className="mb-1 inline-flex items-center gap-1 rounded bg-black/50 px-1.5 py-0.5 text-[10px] text-white/90 border border-white/15">
                    <Sparkles className="h-2.5 w-2.5" />
                    AI info
                  </div>
                )}
                {effectivePlatform === "youtube" && title && (
                  <p className="text-xs font-semibold leading-snug line-clamp-2">{title}</p>
                )}
                <p className="mt-0.5 text-[11px] leading-snug text-white/85 line-clamp-3 whitespace-pre-wrap">
                  {caption || "Your caption and hashtags will appear here..."}
                </p>
              </>
            )}
          </div>
        </div>
        )}

        {hasPlatforms && (
          <p className="mt-3 text-[11px] text-ink-muted text-center">
            Approximate {PLATFORM_LABELS[effectivePlatform]} layout — tap play to preview with sound.
          </p>
        )}
      </div>
    </div>
  );
}
