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
  X,
  Plus,
  Sparkles
} from "lucide-react";
import type {
  ConfigStatusDTO,
  OAuthProvider,
  PendingFacebookPage,
  Platform,
  SocialAccountDTO
} from "../../shared/types";
import { formatAccountCompactLabel, formatAccountDisplay, getAccountReadiness } from "../../shared/validation";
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
    scopes: ["youtube.upload", "youtube.readonly", "yt-analytics.readonly (optional)"]
  },
  {
    platform: "instagram",
    provider: "instagram",
    title: "Instagram",
    subtitle: "Instagram API with Unified Login (Facebook Login for Business)",
    tokenNote: "System-user token (Expiration: Never) via Unified Login config_id. Business portfolio + IG Creator/Business account required.",
    envHint: "META_APP_ID / META_APP_SECRET / INSTAGRAM_CONFIG_ID",
    scopes: ["instagram_basic", "instagram_content_publish", "instagram_manage_insights (optional)"]
  },
  {
    platform: "facebook",
    provider: "facebook",
    title: "Facebook Page",
    subtitle: "3-phase Page Reels publishing via Meta Graph API",
    tokenNote: "Stores each selected Page token minted from a long-lived user token. Reconnect on auth errors.",
    envHint: "META_APP_ID / META_APP_SECRET",
    scopes: ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "business_management", "read_insights (optional)"]
  },
  {
    platform: "tiktok",
    provider: "tiktok",
    title: "TikTok",
    subtitle: "Uploads videos to your TikTok inbox as drafts (default)",
    tokenNote: "Access token rotates frequently; refresh token is updated atomically on every refresh.",
    envHint: "TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET",
    scopes: ["user.info.basic", "video.upload", "user.info.stats / video.list (optional)"]
  }
];

function formatExpiry(iso: string | null, autoRefreshable = false): string {
  if (!iso) return autoRefreshable ? "Auto-refreshes" : "No fixed expiry";
  const ms = Date.parse(iso) - Date.now();
  if (Number.isNaN(ms)) return "Unknown";
  if (ms <= 0) return autoRefreshable ? "Auto-refreshes" : "Expired";
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return autoRefreshable ? `Refreshes in ${Math.max(1, hours)}h` : `Expires in ${Math.max(1, hours)}h`;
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
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; message: string; quotaNote?: string | null }>
  >({});
  const [showSetup, setShowSetup] = useState(false);

  const [fbSelectionId, setFbSelectionId] = useState<string | null>(null);
  const [fbPages, setFbPages] = useState<PendingFacebookPage[]>([]);
  const [fbPickerError, setFbPickerError] = useState<string | null>(null);
  const [igSelectionId, setIgSelectionId] = useState<string | null>(null);
  const [igAccounts, setIgAccounts] = useState<
    Array<{ id: string; name: string; username: string | null; avatarUrl: string | null }>
  >([]);
  const [igPickerError, setIgPickerError] = useState<string | null>(null);
  const [selectingPage, setSelectingPage] = useState(false);

  const loadPendingFb = (selectionId: string) => {
    setFbPickerError(null);
    api
      .getPendingFacebookPages(selectionId)
      .then((res) => setFbPages(res.pages))
      .catch((e: Error) => {
        setFbPickerError(e.message);
        notify(e.message, "error");
      });
  };

  const loadPendingIg = (selectionId: string) => {
    setIgPickerError(null);
    api
      .getPendingInstagramAccounts(selectionId)
      .then((res) => setIgAccounts(res.accounts))
      .catch((e: Error) => {
        setIgPickerError(e.message);
        notify(e.message, "error");
      });
  };

  const closeFbPicker = () => {
    if (fbSelectionId) void api.cancelPendingSelection(fbSelectionId).catch(() => undefined);
    setFbSelectionId(null);
    setFbPages([]);
    setFbPickerError(null);
  };

  const closeIgPicker = () => {
    if (igSelectionId) void api.cancelPendingSelection(igSelectionId).catch(() => undefined);
    setIgSelectionId(null);
    setIgAccounts([]);
    setIgPickerError(null);
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get("connected");
    const err = params.get("error");
    const pickFb = params.get("pickFacebookPage");
    const pickIg = params.get("pickInstagramAccount");

    if (connected) {
      notify(`Connected ${connected} successfully.`, "success");
      window.history.replaceState({}, "", "/connections");
      onAccountsChanged();
    } else if (err) {
      notify(err, "error");
      window.history.replaceState({}, "", "/connections");
    } else if (pickFb) {
      setFbSelectionId(pickFb);
      loadPendingFb(pickFb);
      window.history.replaceState({}, "", "/connections");
    } else if (pickIg) {
      setIgSelectionId(pickIg);
      loadPendingIg(pickIg);
      window.history.replaceState({}, "", "/connections");
    }
  }, [notify, onAccountsChanged]);

  useEffect(() => {
    if (!fbSelectionId && !igSelectionId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !selectingPage) {
        if (fbSelectionId) closeFbPicker();
        if (igSelectionId) closeIgPicker();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fbSelectionId, igSelectionId, selectingPage]);

  const handleDisconnect = async (acc: SocialAccountDTO) => {
    const label = formatAccountCompactLabel(acc);
    if (
      !confirm(
        `Disconnect ${label} (${acc.platform})? Tokens will be revoked where supported and deleted along with associated post history rows.`
      )
    ) {
      return;
    }
    setDisconnectingId(acc.id);
    try {
      let res: { ok: boolean; warning?: string };
      try {
        res = await api.disconnectAccount(acc.id);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : "";
        if (msg.includes("post history record")) {
          if (!confirm(`${msg}\n\nClick OK to permanently delete that history and disconnect ${label}.`)) {
            return;
          }
          res = await api.disconnectAccount(acc.id, true);
        } else {
          throw firstErr;
        }
      }
      if (res?.warning) {
        notify(`Disconnected ${label}. ${res.warning}`, "info");
      } else {
        notify(`Disconnected ${label}.`, "info");
      }
      onAccountsChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to disconnect.", "error");
    } finally {
      setDisconnectingId(null);
    }
  };

  const handleToggleDefaultAi = async (acc: SocialAccountDTO) => {
    const label = formatAccountCompactLabel(acc);
    try {
      await api.updateAccountDefaultAi(acc.id, !acc.defaultAiGenerated);
      notify(
        !acc.defaultAiGenerated
          ? `Saved default "AI-generated" ON for ${label}.`
          : `Turned off default AI label for ${label}.`,
        "success"
      );
      onAccountsChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Update failed.", "error");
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

  const handlePickIgAccount = async (accountId: string) => {
    if (!igSelectionId) return;
    setSelectingPage(true);
    try {
      await api.selectInstagramAccount(igSelectionId, accountId);
      setIgSelectionId(null);
      setIgAccounts([]);
      notify("Instagram account connected.", "success");
      onAccountsChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to select Instagram account.", "error");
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
            Connect multiple accounts per platform via OAuth. Tokens are encrypted with AES-256-GCM and refreshed automatically.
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
            Full developer console walkthroughs live in <code className="font-mono text-ink-secondary">README.md</code>.
          </p>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {CARDS.map((card) => {
          const platformAccounts = accounts.filter((a) => a.platform === card.platform);
          const configured = configStatus?.providersConfigured[card.provider] ?? false;

          return (
            <div key={card.platform} className="studio-card min-w-0 flex flex-col justify-between p-4 sm:p-5 space-y-4">
              <div className="space-y-4">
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
                  <span className="rounded-full border border-border bg-surface-muted px-2 py-0.5 font-mono text-[10px] text-ink-secondary shrink-0">
                    {platformAccounts.length} linked
                  </span>
                </div>

                {platformAccounts.length === 0 ? (
                  <div className="rounded-lg border border-border bg-surface-elevated p-3 space-y-1">
                    <p className="text-xs text-ink-secondary">{card.tokenNote}</p>
                    {!configured && (
                      <p className="font-mono text-[11px] text-amber-500 pt-1">
                        Missing env: {card.envHint}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {platformAccounts.map((account) => {
                      const autoRefreshable =
                        (card.platform === "youtube" || card.platform === "tiktok") &&
                        account.hasRefreshToken !== false;
                      const readiness = getAccountReadiness(account);
                      const needsReconnect = !readiness.ready;
                      const disp = formatAccountDisplay(account);
                      const testRes = testResults[account.id];
                      return (
                        <div
                          key={account.id}
                          className="rounded-lg border border-border bg-surface-elevated p-3 space-y-2.5"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <div className="relative shrink-0">
                                {account.avatarUrl ? (
                                  <img
                                    src={account.avatarUrl}
                                    alt=""
                                    className="h-8 w-8 rounded-full object-cover border border-border"
                                  />
                                ) : (
                                  <div className="flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface-muted">
                                    <PlatformIcon platform={card.platform} className="h-4 w-4" />
                                  </div>
                                )}
                                {account.avatarUrl && (
                                  <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-surface">
                                    <PlatformIcon platform={card.platform} className="h-2.5 w-2.5" />
                                  </span>
                                )}
                              </div>
                              <div className="min-w-0">
                                <p className="truncate text-sm font-semibold text-ink">{disp.primary}</p>
                                {disp.secondary && (
                                  <p className="truncate text-[11px] text-ink-secondary">{disp.secondary}</p>
                                )}
                                <p className="truncate font-mono text-[10px] text-ink-muted">
                                  {readiness.refreshExpired
                                    ? "Refresh token expired"
                                    : formatExpiry(account.expiresAt, autoRefreshable)}
                                </p>
                                <p className="truncate font-mono text-[10px] text-ink-muted">
                                  Last verified:{" "}
                                  {account.lastVerifiedAt
                                    ? new Date(account.lastVerifiedAt).toLocaleString()
                                    : "Not verified yet"}
                                </p>
                              </div>
                            </div>
                            {needsReconnect ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-500 shrink-0">
                                <AlertTriangle className="h-3 w-3" />
                                {readiness.expired && account.status !== "needs_reconnect" ? "Expired" : "Reconnect"}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-500 shrink-0">
                                <CheckCircle2 className="h-3 w-3" />
                                Connected
                              </span>
                            )}
                          </div>

                          {needsReconnect && readiness.reason && (
                            <p className="rounded bg-amber-500/10 px-2 py-1 text-[11px] text-amber-400">
                              {readiness.reason}
                            </p>
                          )}

                          {testRes && (
                            <div
                              className={`rounded px-2.5 py-1.5 text-[11px] space-y-0.5 ${
                                testRes.ok
                                  ? "bg-emerald-500/10 text-emerald-300"
                                  : "bg-rose-500/10 text-rose-300"
                              }`}
                            >
                              <p className="font-medium">{testRes.message}</p>
                              {testRes.quotaNote && (
                                <p className="text-[10px] opacity-85">{testRes.quotaNote}</p>
                              )}
                            </div>
                          )}

                          <label className="flex items-center gap-2 text-[11px] text-ink-secondary cursor-pointer">
                            <input
                              type="checkbox"
                              checked={account.defaultAiGenerated}
                              onChange={() => void handleToggleDefaultAi(account)}
                              className="accent-accent"
                            />
                            <Sparkles className="h-3 w-3" />
                            <span>Default: my videos on this account are AI-generated</span>
                          </label>

                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-border">
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={testingId === account.id}
                                onClick={async () => {
                                  setTestingId(account.id);
                                  try {
                                    const res = await api.testAccount(account.id);
                                    if (res.ok) {
                                      setTestResults((prev) => ({
                                        ...prev,
                                        [account.id]: {
                                          ok: true,
                                          message: res.detail || "Connection verified.",
                                          quotaNote: res.quotaNote
                                        }
                                      }));
                                      notify(res.detail || "Connection verified.", "success");
                                    } else {
                                      setTestResults((prev) => ({
                                        ...prev,
                                        [account.id]: {
                                          ok: false,
                                          message: res.error || "Connection test failed."
                                        }
                                      }));
                                      notify(res.error || "Connection test failed.", "error");
                                    }
                                    onAccountsChanged();
                                  } catch (err) {
                                    const msg = err instanceof Error ? err.message : "Connection test failed.";
                                    setTestResults((prev) => ({
                                      ...prev,
                                      [account.id]: { ok: false, message: msg }
                                    }));
                                    notify(msg, "error");
                                  } finally {
                                    setTestingId(null);
                                  }
                                }}
                                className="studio-btn-secondary py-1 px-2.5 text-[11px]"
                              >
                                <ShieldCheck className="h-3 w-3" />
                                {testingId === account.id ? "Testing..." : "Test connection"}
                              </button>
                              <a
                                href={`/api/oauth/${card.provider}/start`}
                                className="studio-btn-secondary py-1 px-2.5 text-[11px]"
                              >
                                <RefreshCw className="h-3 w-3" />
                                Reconnect
                              </a>
                            </div>
                            <button
                              type="button"
                              disabled={disconnectingId === account.id}
                              onClick={() => handleDisconnect(account)}
                              className="studio-btn-ghost py-1 px-2 text-[11px] text-rose-500 hover:bg-rose-500/10"
                            >
                              <Unlink className="h-3 w-3" />
                              Disconnect
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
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

              <div className="pt-3 border-t border-border">
                {configured ? (
                  <a
                    href={`/api/oauth/${card.provider}/start`}
                    className={`${platformAccounts.length > 0 ? "studio-btn-secondary" : "studio-btn-primary"} w-full text-xs`}
                  >
                    {platformAccounts.length > 0 ? (
                      <>
                        <Plus className="h-3.5 w-3.5" />
                        Add another {card.title} account
                      </>
                    ) : (
                      <>
                        <Link2 className="h-3.5 w-3.5" />
                        Connect {card.title}
                      </>
                    )}
                  </a>
                ) : (
                  <p className="text-center font-mono text-[11px] text-ink-muted py-1">
                    Set {card.envHint} on the server to enable {card.title} OAuth.
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Facebook Page Picker Modal */}
      {fbSelectionId && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Select Facebook Page"
        >
          <div className="studio-card w-full max-w-md p-5 space-y-4 rounded-t-2xl rounded-b-none sm:rounded-xl safe-pb">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-ink">Select Facebook Page</h3>
                <p className="text-xs text-ink-secondary">
                  Choose which Page receives your Reels uploads.
                </p>
              </div>
              <button
                type="button"
                disabled={selectingPage}
                onClick={closeFbPicker}
                className="studio-btn-ghost p-2"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {fbPickerError ? (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 space-y-2">
                <p>{fbPickerError}</p>
                <button
                  type="button"
                  onClick={() => fbSelectionId && loadPendingFb(fbSelectionId)}
                  className="studio-btn-secondary text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </button>
              </div>
            ) : fbPages.length === 0 ? (
              <p className="py-4 text-center text-xs text-ink-muted">Loading available Pages…</p>
            ) : (
              <div className="space-y-2 max-h-72 overflow-y-auto">
                {fbPages.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={selectingPage}
                    onClick={() => handlePickPage(p.id)}
                    className="flex w-full items-center gap-3 rounded-lg border border-border bg-surface-elevated p-3 text-left transition-colors hover:border-border-strong hover:bg-surface-muted"
                  >
                    <div className="relative shrink-0">
                      {p.pictureUrl ? (
                        <img src={p.pictureUrl} alt="" className="h-9 w-9 rounded-lg object-cover border border-border" />
                      ) : (
                        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-surface-muted border border-border">
                          <PlatformIcon platform="facebook" className="h-5 w-5" />
                        </div>
                      )}
                      {p.pictureUrl && (
                        <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-surface">
                          <PlatformIcon platform="facebook" className="h-2.5 w-2.5" />
                        </span>
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-ink">{p.name}</p>
                      <p className="truncate text-xs text-ink-muted">
                        {p.category || "Page"} · ID {p.id}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Instagram Unified Login Account Picker Modal */}
      {igSelectionId && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Select Instagram account"
        >
          <div className="studio-card w-full max-w-md p-5 space-y-4 rounded-t-2xl rounded-b-none sm:rounded-xl safe-pb">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-ink">Select Instagram account</h3>
                <p className="text-xs text-ink-secondary">
                  Choose which shared Instagram professional account to connect.
                </p>
              </div>
              <button
                type="button"
                disabled={selectingPage}
                onClick={closeIgPicker}
                className="studio-btn-ghost p-2"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {igPickerError ? (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 space-y-2">
                <p>{igPickerError}</p>
                <button
                  type="button"
                  onClick={() => igSelectionId && loadPendingIg(igSelectionId)}
                  className="studio-btn-secondary text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </button>
              </div>
            ) : igAccounts.length === 0 ? (
              <p className="py-4 text-center text-xs text-ink-muted">Loading available Instagram accounts…</p>
            ) : (
              <div className="space-y-2 max-h-72 overflow-y-auto">
                {igAccounts.map((a) => {
                  const disp = formatAccountDisplay({
                    platform: "instagram",
                    name: a.name,
                    username: a.username
                  });
                  return (
                    <button
                      key={a.id}
                      type="button"
                      disabled={selectingPage}
                      onClick={() => handlePickIgAccount(a.id)}
                      className="flex w-full items-center gap-3 rounded-lg border border-border bg-surface-elevated p-3 text-left transition-colors hover:border-border-strong hover:bg-surface-muted"
                    >
                      <div className="relative shrink-0">
                        {a.avatarUrl ? (
                          <img src={a.avatarUrl} alt="" className="h-9 w-9 rounded-full object-cover border border-border" />
                        ) : (
                          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-surface-muted border border-border">
                            <PlatformIcon platform="instagram" className="h-5 w-5" />
                          </div>
                        )}
                        {a.avatarUrl && (
                          <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-surface">
                            <PlatformIcon platform="instagram" className="h-2.5 w-2.5" />
                          </span>
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-ink">{disp.primary}</p>
                        <p className="truncate text-xs text-ink-muted">
                          {disp.secondary ? `${disp.secondary} · ` : ""}ID {a.id}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
