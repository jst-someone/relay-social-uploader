import { useRef, useState } from "react";
import { ImagePlus, Film, Trash2, Check } from "lucide-react";
import { formatDuration } from "../../shared/validation";

interface CoverPickerProps {
  videoUrl: string | null;
  durationSec: number | null;
  coverTimestampSec: number;
  coverPreviewUrl: string | null;
  onChangeTimestamp: (sec: number) => void;
  onCaptureFrame: (blob: Blob, dataUrl: string) => void;
  onUploadImage: (file: File) => void;
  onClearCover: () => void;
  uploading?: boolean;
}

export function CoverPicker({
  videoUrl,
  durationSec,
  coverTimestampSec,
  coverPreviewUrl,
  onChangeTimestamp,
  onCaptureFrame,
  onUploadImage,
  onClearCover,
  uploading = false
}: CoverPickerProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [capturing, setCapturing] = useState(false);

  const handleCapture = async () => {
    if (!videoUrl) return;
    setCapturing(true);
    try {
      const video = document.createElement("video");
      video.src = videoUrl;
      video.muted = true;
      video.playsInline = true;
      video.crossOrigin = "anonymous";

      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error("Could not read video frame."));
      });

      video.currentTime = Math.min(Math.max(0, coverTimestampSec), Math.max(0, video.duration - 0.1));
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
      });

      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth || 1080;
      canvas.height = video.videoHeight || 1920;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable.");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error("Failed to encode frame."))),
          "image/jpeg",
          0.9
        );
      });
      onCaptureFrame(blob, canvas.toDataURL("image/jpeg", 0.85));
    } finally {
      setCapturing(false);
    }
  };

  return (
    <div className="rounded-xl border border-border bg-surface-elevated p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div>
          <p className="text-xs font-medium text-ink">Cover image / frame</p>
          <p className="text-[11px] text-ink-muted">
            Used for YouTube thumbnail, Instagram cover, Facebook thumbnail, and TikTok frame timestamp.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onUploadImage(f);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={uploading}
            className="studio-btn-secondary py-1.5 px-2.5 text-xs"
          >
            <ImagePlus className="h-3.5 w-3.5" />
            Upload image
          </button>
          {coverPreviewUrl && (
            <button
              type="button"
              onClick={onClearCover}
              className="studio-btn-ghost py-1.5 px-2 text-xs text-rose-500 hover:text-rose-400"
              title="Remove custom cover"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col sm:flex-row gap-3.5 items-start sm:items-center">
        <div className="relative h-24 w-16 shrink-0 overflow-hidden rounded-lg border border-border bg-surface-muted flex items-center justify-center">
          {coverPreviewUrl ? (
            <img src={coverPreviewUrl} alt="Selected cover" className="h-full w-full object-cover" />
          ) : (
            <Film className="h-5 w-5 text-ink-muted" />
          )}
        </div>

        <div className="flex-1 w-full space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-ink-secondary">Frame timestamp</span>
            <span className="font-mono text-ink">
              {coverTimestampSec.toFixed(1)}s
              {durationSec ? ` / ${formatDuration(durationSec)}` : ""}
            </span>
          </div>
          <input
            type="range"
            className="studio-range w-full"
            min={0}
            max={Math.max(1, durationSec ?? 60)}
            step={0.1}
            value={Math.min(coverTimestampSec, Math.max(1, durationSec ?? 60))}
            disabled={!videoUrl}
            onChange={(e) => onChangeTimestamp(Number(e.target.value))}
          />
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={handleCapture}
              disabled={!videoUrl || capturing || uploading}
              className="studio-btn-ghost -ml-2 py-1 px-2 text-xs text-ink"
            >
              {coverPreviewUrl ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Film className="h-3.5 w-3.5" />}
              {capturing ? "Capturing..." : uploading ? "Uploading cover..." : "Use frame as cover image"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
