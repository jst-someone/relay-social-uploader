import { Sparkles, Volume2, Heart, MessageCircle, Share2, Bookmark, Inbox } from "lucide-react";
import type { Platform } from "../../shared/types";
import { PLATFORM_LABELS } from "../../shared/validation";
import { PlatformIcon } from "./Icons";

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
  accountNames
}: PlatformPreviewCardProps) {
  const handle = accountNames[activePlatform] || `Your ${PLATFORM_LABELS[activePlatform]}`;
  const isTikTokDraft = activePlatform === "tiktok";

  return (
    <div className="studio-card overflow-hidden">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <span className="text-xs font-medium text-ink-secondary">Live preview</span>
        <div className="flex items-center gap-1 rounded-lg bg-surface-muted p-0.5">
          {(["youtube", "instagram", "facebook", "tiktok"] as Platform[]).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => onSelectPlatform(p)}
              className={`flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-all ${
                activePlatform === p
                  ? "bg-surface text-ink shadow-sm"
                  : "text-ink-muted hover:text-ink"
              } ${!enabledMap[p] ? "opacity-45" : ""}`}
              title={`${PLATFORM_LABELS[p]}${enabledMap[p] ? "" : " (disabled)"}`}
            >
              <PlatformIcon platform={p} className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>
      </div>

      <div className="p-4 flex flex-col items-center">
        {/* 9:16 Vertical Phone Frame */}
        <div className="relative aspect-[9/16] w-full max-w-[218px] overflow-hidden rounded-[22px] border border-border-strong bg-neutral-950 shadow-soft">
          {videoUrl ? (
            <video
              src={videoUrl}
              poster={coverPreviewUrl ?? undefined}
              className="h-full w-full object-cover"
              muted
              loop
              playsInline
              controls
            />
          ) : coverPreviewUrl ? (
            <img src={coverPreviewUrl} alt="Preview cover" className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center text-neutral-500">
              <PlatformIcon platform={activePlatform} className="h-8 w-8 opacity-75" />
              <p className="text-xs">Upload a video to preview how it renders on {PLATFORM_LABELS[activePlatform]}</p>
            </div>
          )}

          {/* Top platform bar */}
          <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/70 via-black/25 to-transparent px-3 pt-3 pb-6">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-white/95">
              <PlatformIcon platform={activePlatform} className="h-3.5 w-3.5" />
              <span>{activePlatform === "youtube" ? "Shorts" : activePlatform === "tiktok" ? "Draft Inbox" : "Reels"}</span>
            </div>
            <Volume2 className="h-3.5 w-3.5 text-white/75" />
          </div>

          {/* Right action rail mockup */}
          {!isTikTokDraft && (
            <div className="pointer-events-none absolute bottom-16 right-2.5 flex flex-col items-center gap-3 text-white/90">
              <Heart className="h-5 w-5 drop-shadow" />
              <MessageCircle className="h-5 w-5 drop-shadow" />
              <Share2 className="h-5 w-5 drop-shadow" />
              {activePlatform === "instagram" && <Bookmark className="h-5 w-5 drop-shadow" />}
            </div>
          )}

          {/* Bottom overlay text */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 pb-3.5 pt-10 text-white">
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
                {activePlatform === "youtube" && title && (
                  <p className="text-xs font-semibold leading-snug line-clamp-2">{title}</p>
                )}
                <p className="mt-0.5 text-[11px] leading-snug text-white/85 line-clamp-3 whitespace-pre-wrap">
                  {caption || "Your caption and hashtags will appear here..."}
                </p>
              </>
            )}
          </div>
        </div>

        <p className="mt-3 text-[11px] text-ink-muted text-center">
          Approximate {PLATFORM_LABELS[activePlatform]} layout — review exact API payload before publishing.
        </p>
      </div>
    </div>
  );
}
