import { useId } from "react";
import type { Platform } from "../../shared/types";
import { formatAccountDisplay } from "../../shared/validation";

export function PlatformIcon({
  platform,
  className = "h-4 w-4"
}: {
  platform: Platform;
  className?: string;
}) {
  const igGradId = useId().replace(/:/g, "");
  switch (platform) {
    case "youtube":
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <rect x="2" y="5" width="20" height="14" rx="4" fill="#FF0033" />
          <path d="M10 9.2L15.2 12L10 14.8V9.2Z" fill="#FFFFFF" />
        </svg>
      );
    case "instagram":
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={igGradId} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#F58529" />
              <stop offset="0.5" stopColor="#DD2A7B" />
              <stop offset="1" stopColor="#8134AF" />
            </linearGradient>
          </defs>
          <rect x="2.5" y="2.5" width="19" height="19" rx="5.5" fill={`url(#${igGradId})`} />
          <circle cx="12" cy="12" r="4" stroke="#FFFFFF" strokeWidth="1.9" />
          <circle cx="17.2" cy="6.8" r="1.1" fill="#FFFFFF" />
        </svg>
      );
    case "facebook":
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="10" fill="#1877F2" />
          <path
            d="M13.3 19.8V12.8H15.6L16 10H13.3V8.3C13.3 7.5 13.5 6.9 14.7 6.9H16.1V4.4C15.8 4.4 14.9 4.3 13.9 4.3C11.7 4.3 10.3 5.6 10.3 8V10H7.9V12.8H10.3V19.8"
            fill="#FFFFFF"
          />
        </svg>
      );
    case "tiktok":
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#111214" />
          <path
            d="M14.4 6.2C14.7 7.7 15.8 8.7 17.3 8.9V11C16.2 11 15.2 10.7 14.4 10.1V14.1C14.4 16.2 12.7 17.9 10.6 17.9C8.5 17.9 6.8 16.2 6.8 14.1C6.8 12.1 8.4 10.4 10.4 10.3V12.5C9.5 12.6 8.9 13.3 8.9 14.1C8.9 15 9.7 15.8 10.6 15.8C11.6 15.8 12.3 15 12.3 14V6.2H14.4Z"
            fill="#FFFFFF"
          />
        </svg>
      );
  }
}

export function AccountBadge({
  platform,
  name,
  username,
  iconClassName = "h-3.5 w-3.5",
  showSecondary = false,
  className = ""
}: {
  platform: Platform;
  name?: string | null;
  username?: string | null;
  iconClassName?: string;
  showSecondary?: boolean;
  className?: string;
}) {
  const { primary, secondary } = formatAccountDisplay({ platform, name, username });
  return (
    <span className={`inline-flex items-center gap-1.5 min-w-0 ${className}`}>
      <PlatformIcon platform={platform} className={`${iconClassName} shrink-0`} />
      <span className="min-w-0 truncate">
        <span className="font-medium text-ink">{primary}</span>
        {showSecondary && secondary && (
          <span className="ml-1 text-ink-muted font-normal">({secondary})</span>
        )}
      </span>
    </span>
  );
}

export function BrandMark({ className = "h-7 w-7" }: { className?: string }) {
  return (
    <svg viewBox="0 0 28 28" className={className} fill="none" aria-hidden="true">
      <rect width="28" height="28" rx="8" fill="currentColor" />
      <path
        d="M9 9.5H15.2C17.2 9.5 18.8 11.1 18.8 13.1C18.8 15.1 17.2 16.7 15.2 16.7H12.5"
        stroke="var(--accent-ink)"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M19 18.5H12.8C10.8 18.5 9.2 16.9 9.2 14.9"
        stroke="var(--accent-ink)"
        strokeWidth="2.1"
        strokeLinecap="round"
        opacity="0.55"
      />
      <circle cx="19" cy="18.5" r="2" fill="#FF3B5C" />
    </svg>
  );
}
