import { useEffect, useState } from "react";
import {
  CheckCircle2,
  AlertTriangle,
  Copy,
  Link2,
  Unlink,
  RefreshCw,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
  X
} from "lucide-react";
import type {
  ConfigStatusDTO,
  OAuthProvider,
  PendingFacebookPage,
  Platform,
  SocialAccountDTO
} from "../../shared/types";
import { api } from "../api";
import { PlatformIcon } from "../components/Icons";
import { useToast } from "../components/Toast";

interface CardSpec {
  platform: Platform;
  provider: OAuthProvider;
  title: string;
  subtitle: string;
  tokenNote: string;
  envHint: string;
  scopes: string[];
}

const CARDS: CardSpec[] = [
  {
    platform: "youtube",
    provider: "google",
    title: "YouTube",
    subtitle: "Resumable uploads & Shorts via YouTube Data API v3",
    tokenNote: "Auto-refreshed via offline Google refresh token. Keep consent screen In production.",
    envHint: "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET",
    scopes: ["youtube.upload", "youtube.readonly"]
  },
  {
    platform: "instagram",
    provider: "instagram",
    title: "Instagram",
    subtitle: "Instagram API with Instagram Login (no linked Page needed)",
    tokenNote: "Long-lived token (~60 days), refreshed automatically before expiry. Business or Creator account required.",
    envHint: "INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET",
    scopes: ["instagram_business_basic", "instagram_business_content_publish"]
  },
  {
    platform: "facebook",
    provider: "facebook",
    title: "Facebook Page",
    subtitle: "3-phase Page Reels publishing via Meta Graph API",
    tokenNote: "Stores the selected Page token minted from a long-lived user token. Reconnect on auth errors.",
    envHint: "META_APP_ID / META_APP_SECRET",
    scopes: ["pages_show_list", "pages_read_engagement", "pages_manage_posts"]
  },
  {
    platform: "tiktok",
    provider: "tiktok",
    title: "TikTok",
    subtitle: "Uploads videos to your TikTok inbox as drafts (default)",
    tokenNote: "Access token rotates frequently; refresh token is updated atomically on every refresh.",
    envHint: "TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET",
    scopes: ["user.info.basic", "video.upload"]
  }
];

function formatExpiry(iso: string | null): string {
  if (!iso) return "No fixed expiry";
  const ms = Date.parse(iso) - Date.now();
  if (Number.isNaN(ms)) return "Unknown";
  if (ms <= 0) return "Expired";
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return `Refreshes in ${Math.max(1, hours)}h`;
  return `${Math.round(hours / 24)}d remaining`;
}

export function ConnectionsPage({
  accounts,
  configStatus,
  onAccountsChanged
}: {
  accounts: SocialAccountDTO[];
  configStatus: ConfigStatusDTO | null;
  onAccountsChanged: () => void;
}) {
  const { notify } = useToast();
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState(false);

  // Facebook multi-page picker state
  const [fbSelectionId, setFbSelectionId] = useState<string | null>(null);
  const [fbPages, setFbPages] = useState<PendingFacebookPage[]>([]);
  const [selectingPage, setSelectingPage] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get("connected");
    const err = params.get("error");
    const pickFb = params.get("pickFacebookPage");

    if (connected) {
      notify(`Connected ${connected} successfully.`, "success");
      window.history.replaceState({}, "", "/connections");
      onAccountsChanged();
    } else if (err) {
      notify(err, "error");
      window.history.replaceState({}, "", "/connections");
    } else if (pickFb) {
      setFbSelectionId(pickFb);
      api
        .getPendingFacebookPages(pickFb)
        .then((res) => setFbPages(res.pages))
        .catch((e) => notify(e.message, "error"));
      window.history.replaceState({}, "", "/connections");
    }
  }, [notify, onAccountsChanged]);

  const handleDisconnect = async (acc: SocialAccountDTO) => {
    if (!confirm(`Disconnect ${acc.name} (${acc.platform})? Tokens will be revoked where supported and deleted.`)) {
      return;
    }
    setDisconnectingId(acc.id);
    try {
      await api.disconnectAccount(acc.id);
      notify(`Disconnected ${acc.platform}.`, "info");
      onAccountsChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to disconnect.", "error");
    } finally {
      setDisconnectingId(null);
    }
  };

  const handlePickPage = async (pageId: string) => {
    if (!fbSelectionId) return;
    setSelectingPage(true);
    try {
      await api.selectFacebookPage(fbSelectionId, pageId);
      setFbSelectionId(null);
      setFbPages([]);
      notify("Facebook Page connected.", "success");
      onAccountsChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to select Facebook Page.", "error");
    } finally {
      setSelectingPage(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(`Copied ${label}.`, "success");
    } catch {
      notify("Clipboard copy blocked by browser.", "error");
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Connections</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Link each platform through OAuth. Tokens are encrypted with AES-256-GCM and refreshed automatically.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowSetup((s) => !s)}
          className="studio-btn-secondary text-xs"
        >
          <ShieldCheck className="h-3.5 w-3.5" />
          Redirect URIs & setup
          {showSetup ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>
      </div>

      {showSetup && configStatus && (
        <div className="studio-card p-5 space-y-3">
          <p className="text-sm font-medium text-ink">OAuth redirect URIs to register in each developer console</p>
          <div className="grid gap-2">
            {(Object.keys(configStatus.redirectUris) as OAuthProvider[]).map((prov) => (
              <div
                key={prov}
                className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-elevated px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-muted">{prov}</p>
                  <p className="mt-0.5 break-all select-all font-mono text-xs text-ink">
                    {configStatus.redirectUris[prov]}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => copyText(configStatus.redirectUris[prov], `${prov} redirect URI`)}
                  className="studio-btn-ghost p-1.5 shrink-0"
                  title="Copy redirect URI"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
          <p className="text-xs text-ink-muted">
            Tip: Add your own accounts as testers or role holders in each developer console while apps remain private.
            Full step-by-step console guides are in <code className="font-mono text-ink-secondary">README.md</code>.
          </p>
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        {CARDS.map((card) => {
          const account = accounts.find((a) => a.platform === card.platform);
          const configured = configStatus?.providersConfigured[card.provider] ?? false;
          const needsReconnect = account?.status === "needs_reconnect";

          return (
            <div key={card.platform} className="studio-card flex flex-col justify-between p-5">
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-surface-elevated">
                      <PlatformIcon platform={card.platform} className="h-5 w-5" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-ink">{card.title}</h2>
                      <p className="text-xs text-ink-secondary">{card.subtitle}</p>
                    </div>
                  </div>
                  {account ? (
                    needsReconnect ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-500">
                        <AlertTriangle className="h-3 w-3" />
                        Reconnect
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-500">
                        <CheckCircle2 className="h-3 w-3" />
                        Connected
                      </span>
                    )
                  ) : (
                    <span className="inline-flex items-center rounded-full border border-border bg-surface-muted px-2.5 py-0.5 text-[11px] font-medium text-ink-muted">
                      Not connected
                    </span>
                  )}
                </div>

                <div className="mt-4 rounded-lg border border-border bg-surface-elevated p-3">
                  {account ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2.5">
                        {account.avatarUrl && (
                          <img
                            src={account.avatarUrl}
                            alt=""
                            className="h-7 w-7 rounded-full object-cover border border-border"
                          />
                        )}
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-ink">{account.name}</p>
                          <p className="truncate font-mono text-[11px] text-ink-muted">
                            {account.username ? `${account.username} · ` : ""}ID {account.platformAccountId}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-border text-[11px] text-ink-muted">
                        <span>{formatExpiry(account.expiresAt)}</span>
                        <span className="font-mono">AES-256-GCM</span>
                      </div>
                      {needsReconnect && account.lastError && (
                        <p className="mt-1 rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-400">
                          {account.lastError}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <p className="text-xs text-ink-secondary">{card.tokenNote}</p>
                      {!configured && (
                        <p className="font-mono text-[11px] text-amber-500/90 pt-1">
                          Missing env: {card.envHint}
                        </p>
                      )}
                    </div>
                  )}
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                  {card.scopes.map((s) => (
                    <span
                      key={s}
                      className="rounded border border-border bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-ink-muted"
                    >
                      {s}
                    </span>
                  ))}
                </div>
              </div>

              <div className="mt-5 flex items-center gap-2 pt-3 border-t border-border">
                {account ? (
                  <>
                    <a
                      href={`/api/oauth/${card.provider}/start`}
                      className="studio-btn-secondary flex-1 text-xs"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Reconnect
                    </a>
                    <button
                      type="button"
                      disabled={disconnectingId === account.id}
                      onClick={() => handleDisconnect(account)}
                      className="studio-btn-ghost text-xs text-rose-500 hover:bg-rose-500/10 hover:text-rose-400"
                    >
                      <Unlink className="h-3.5 w-3.5" />
                      Disconnect
                    </button>
                  </>
                ) : (
                  <a
                    href={configured ? `/api/oauth/${card.provider}/start` : "#"}
                    onClick={(e) => {
                      if (!configured) {
                        e.preventDefault();
                        notify(`Configure ${card.envHint} in your environment first.`, "error");
                      }
                    }}
                    className={`studio-btn-primary flex-1 text-xs ${!configured ? "opacity-55" : ""}`}
                  >
                    <Link2 className="h-3.5 w-3.5" />
                    Connect {card.title}
                  </a>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Facebook Page Picker Modal */}
      {fbSelectionId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs">
          <div className="studio-card w-full max-w-md p-5 space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-ink">Select Facebook Page</h3>
                <p className="text-xs text-ink-secondary">
                  Choose which Page receives your Reels uploads.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setFbSelectionId(null)}
                className="studio-btn-ghost p-1"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-2 max-h-72 overflow-y-auto">
              {fbPages.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  disabled={selectingPage}
                  onClick={() => handlePickPage(p.id)}
                  className="flex w-full items-center gap-3 rounded-lg border border-border bg-surface-elevated p-3 text-left transition-colors hover:border-border-strong hover:bg-surface-muted"
                >
                  {p.pictureUrl ? (
                    <img src={p.pictureUrl} alt="" className="h-9 w-9 rounded-lg object-cover" />
                  ) : (
                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-surface-muted">
                      <PlatformIcon platform="facebook" className="h-5 w-5" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">{p.name}</p>
                    <p className="truncate text-xs text-ink-muted">
                      {p.category || "Page"} · ID {p.id}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
