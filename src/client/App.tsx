import { useCallback, useEffect, useRef, useState } from "react";
import {
  Upload,
  CalendarDays,
  FolderOpen,
  Zap,
  BarChart3,
  History,
  Link2,
  Settings,
  LogOut,
  Sun,
  Moon,
  Menu,
  X,
  Bell,
  CheckCheck
} from "lucide-react";
import type { ConfigStatusDTO, NotificationDTO, Platform, SocialAccountDTO } from "../shared/types";
import { api, ApiError } from "./api";
import { BrandMark, PlatformIcon } from "./components/Icons";
import { ToastProvider, useToast } from "./components/Toast";
import { AnalyticsPage } from "./pages/AnalyticsPage";
import { AutomationPage } from "./pages/AutomationPage";
import { CalendarPage } from "./pages/CalendarPage";
import { ComposePage } from "./pages/ComposePage";
import { ConnectionsPage } from "./pages/ConnectionsPage";
import { HistoryPage } from "./pages/HistoryPage";
import { LibraryPage } from "./pages/LibraryPage";
import { LegalPage } from "./pages/LegalPage";
import { LoginPage } from "./pages/LoginPage";
import { SettingsPage } from "./pages/SettingsPage";
import { VideoStatusPage } from "./pages/VideoStatusPage";

type Route =
  | { page: "compose"; reuseVideoId?: string | null }
  | { page: "calendar" }
  | { page: "library" }
  | { page: "automation" }
  | { page: "analytics" }
  | { page: "history" }
  | { page: "connections" }
  | { page: "settings" }
  | { page: "video"; videoId: string }
  | { page: "privacy" }
  | { page: "terms" }
  | { page: "notfound" };

function parseRoute(pathname: string): Route {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/") return { page: "compose" };
  if (clean === "/calendar") return { page: "calendar" };
  if (clean === "/library") return { page: "library" };
  if (clean === "/automation") return { page: "automation" };
  if (clean === "/analytics") return { page: "analytics" };
  if (clean === "/history") return { page: "history" };
  if (clean === "/connections") return { page: "connections" };
  if (clean === "/settings") return { page: "settings" };
  if (clean === "/privacy" || clean === "/privacy-policy") return { page: "privacy" };
  if (clean === "/terms" || clean === "/terms-of-service") return { page: "terms" };
  const match = clean.match(/^\/videos\/([0-9a-fA-F-]+)$/);
  if (match) return { page: "video", videoId: match[1] };
  return { page: "notfound" };
}

function routePath(route: Route): string {
  switch (route.page) {
    case "compose":
      return "/";
    case "calendar":
      return "/calendar";
    case "library":
      return "/library";
    case "automation":
      return "/automation";
    case "analytics":
      return "/analytics";
    case "history":
      return "/history";
    case "connections":
      return "/connections";
    case "settings":
      return "/settings";
    case "video":
      return `/videos/${route.videoId}`;
    case "privacy":
      return "/privacy";
    case "terms":
      return "/terms";
    case "notfound":
      return window.location.pathname || "/404";
  }
}

function AppShell() {
  const { notify } = useToast();
  const [authChecked, setAuthChecked] = useState(false);
  const [configStatus, setConfigStatus] = useState<ConfigStatusDTO | null>(null);
  const [accounts, setAccounts] = useState<SocialAccountDTO[]>([]);
  const [displayTimezone, setDisplayTimezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata"
  );
  const [notifications, setNotifications] = useState<NotificationDTO[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifOpen, setNotifOpen] = useState(false);
  const seenNotifIdsRef = useRef<Set<string>>(new Set());
  const initialNotifsLoadedRef = useRef(false);
  const browserNotifsEnabledRef = useRef(false);
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
  const [dark, setDark] = useState(() => {
    try {
      const saved = window.localStorage.getItem("relay_theme");
      if (saved === "light") return false;
      if (saved === "dark") return true;
      return window.matchMedia?.("(prefers-color-scheme: light)").matches ? false : true;
    } catch {
      return true;
    }
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const toggleTheme = useCallback(() => {
    setDark((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("relay_theme", next ? "dark" : "light");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const lastNonLegalRouteRef = useRef<Route>({ page: "compose" });

  const navigate = useCallback((next: Route) => {
    setRoute((prev) => {
      if (prev.page !== "privacy" && prev.page !== "terms") {
        lastNonLegalRouteRef.current = prev;
      }
      return next;
    });
    setMobileNavOpen(false);
    setNotifOpen(false);
    const target = routePath(next);
    if (window.location.pathname !== target) {
      window.history.pushState({}, "", target);
    }
  }, []);

  useEffect(() => {
    const onPop = () => {
      const parsed = parseRoute(window.location.pathname);
      setRoute((prev) => {
        if (prev.page !== "privacy" && prev.page !== "terms") {
          lastNonLegalRouteRef.current = prev;
        }
        return parsed;
      });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  const loadAccounts = useCallback(async () => {
    try {
      const res = await api.getAccounts();
      setAccounts(res.accounts);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setConfigStatus(null);
    }
  }, []);

  const handleBrowserNotifsChanged = useCallback((enabled: boolean) => {
    browserNotifsEnabledRef.current = enabled;
  }, []);

  const [pendingPublishWarnings, setPendingPublishWarnings] = useState<{
    videoId: string;
    warnings: string[];
  } | null>(null);
  const notifErrorShownRef = useRef(false);

  const loadNotifications = useCallback(async () => {
    try {
      const res = await api.listNotifications();
      notifErrorShownRef.current = false;
      const list = Array.isArray(res.notifications) ? res.notifications : [];
      if (initialNotifsLoadedRef.current && browserNotifsEnabledRef.current) {
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          const fresh = list.filter((n) => !n.readAt && !seenNotifIdsRef.current.has(n.id));
          let notifiedOk = true;
          if (fresh.length === 1) {
            try {
              new Notification(fresh[0].title, { body: fresh[0].message, tag: fresh[0].id });
            } catch (err) {
              console.warn("[notify] Browser notification failed:", err instanceof Error ? err.message : err);
              notifiedOk = false;
            }
          } else if (fresh.length > 1) {
            try {
              new Notification(`${fresh.length} new Relay alerts`, {
                body: `${fresh[0].title} and ${fresh.length - 1} more.`,
                tag: "relay-batch-alert"
              });
            } catch (err) {
              console.warn("[notify] Batch browser notification failed:", err instanceof Error ? err.message : err);
              notifiedOk = false;
            }
          }
          // Mark seen even after a constructor throw so broken Notification environments don't retry every poll
          if (notifiedOk || fresh.length > 0) {
            for (const n of list) seenNotifIdsRef.current.add(n.id);
          }
        }
      } else {
        // Keep seen set synced while initial loading or browser alerts are disabled so enabling later doesn't flood old items (C23)
        for (const n of list) seenNotifIdsRef.current.add(n.id);
        initialNotifsLoadedRef.current = true;
      }
      setNotifications(list);
      setUnreadCount(typeof res.unreadCount === "number" ? res.unreadCount : 0);
    } catch (err) {
      if (!notifErrorShownRef.current) {
        notifErrorShownRef.current = true;
        console.warn("[notify] Failed to load notifications:", err instanceof Error ? err.message : err);
        notify("Could not load notifications — alerts may be out of date.", "info");
      }
    }
  }, [notify]);

  const checkSession = useCallback(async () => {
    try {
      const session = await api.getSession();
      setConfigStatus(session);
      const settingsPromise = api
        .getSettings()
        .then((r) => {
          browserNotifsEnabledRef.current = Boolean(r.settings.browserNotificationsEnabled);
          if (r.settings.timezone) setDisplayTimezone(r.settings.timezone);
        })
        .catch((err) => {
          console.warn("[settings] Initial settings load failed; using defaults:", err instanceof Error ? err.message : err);
          notify("Could not load saved settings — using temporary defaults until refreshed.", "error");
        });
      await Promise.all([loadAccounts(), loadNotifications(), settingsPromise]);
    } catch {
      setConfigStatus(null);
    } finally {
      setAuthChecked(true);
    }
  }, [loadAccounts, loadNotifications, notify]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  // Light periodic refresh for notifications and scheduler status while app is open
  const isAuthenticated = Boolean(configStatus);
  useEffect(() => {
    if (!isAuthenticated) return;
    const refreshConfig = () => {
      void api
        .getConfig()
        .then((next) => setConfigStatus(next))
        .catch(() => undefined);
    };
    const notifTimer = setInterval(() => void loadNotifications(), 30_000);
    const configTimer = setInterval(refreshConfig, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refreshConfig();
        void loadNotifications();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(notifTimer);
      clearInterval(configTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isAuthenticated, loadNotifications]);

  const handleLogout = async () => {
    await api.logout().catch(() => undefined);
    seenNotifIdsRef.current.clear();
    initialNotifsLoadedRef.current = false;
    browserNotifsEnabledRef.current = false;
    setNotifications([]);
    setUnreadCount(0);
    setConfigStatus(null);
    setAccounts([]);
    notify("Signed out.", "info");
  };

  if (route.page === "privacy" || route.page === "terms") {
    return (
      <LegalPage
        kind={route.page}
        dark={dark}
        onToggleTheme={toggleTheme}
        onNavigate={(kind) => navigate({ page: kind })}
        onBack={() => navigate(lastNonLegalRouteRef.current)}
      />
    );
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas text-ink-muted text-sm">
        Loading Relay Studio...
      </div>
    );
  }

  if (!configStatus) {
    return (
      <LoginPage
        onSuccess={() => void checkSession()}
        onOpenLegal={(kind) => navigate({ page: kind })}
      />
    );
  }

  const navItems: Array<{
    id: Exclude<Route["page"], "video" | "privacy" | "terms" | "notfound">;
    label: string;
    icon: typeof Upload;
  }> = [
    { id: "compose", label: "New upload", icon: Upload },
    { id: "calendar", label: "Calendar", icon: CalendarDays },
    { id: "library", label: "Library", icon: FolderOpen },
    { id: "automation", label: "Automation", icon: Zap },
    { id: "analytics", label: "Analytics", icon: BarChart3 },
    { id: "history", label: "History", icon: History },
    { id: "connections", label: "Connections", icon: Link2 },
    { id: "settings", label: "Settings", icon: Settings }
  ];

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between p-4">
      <div className="space-y-5 overflow-y-auto pr-0.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => navigate({ page: "compose" })}
            className="flex items-center gap-2.5 text-left"
          >
            <div className="text-ink">
              <BrandMark className="h-8 w-8" />
            </div>
            <div>
              <p className="text-sm font-semibold tracking-tight text-ink leading-none">Relay Studio</p>
              <p className="mt-0.5 text-[11px] text-ink-muted leading-none">Video Publisher</p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setNotifOpen((o) => !o);
              void loadNotifications();
            }}
            className="relative studio-btn-ghost p-1.5"
            aria-label="Notifications"
          >
            <Bell className="h-4 w-4" />
            {unreadCount > 0 && (
              <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
                {unreadCount > 9 ? "9+" : unreadCount}
              </span>
            )}
          </button>
        </div>

        <nav className="space-y-0.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = route.page === item.id || (route.page === "video" && item.id === "history");
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate({ page: item.id })}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                  active ? "bg-surface-muted text-ink" : "text-ink-secondary hover:bg-surface-muted hover:text-ink"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Quick account readiness indicator */}
        <div className="rounded-xl border border-border bg-surface-elevated p-3 space-y-2">
          {(() => {
            const isAccExpired = (a: SocialAccountDTO) =>
              ((a.platform === "facebook" || a.platform === "instagram") &&
                a.expiresAt !== null &&
                Date.parse(a.expiresAt) <= Date.now()) ||
              ((a.platform === "youtube" || a.platform === "tiktok") &&
                a.refreshExpiresAt !== null &&
                Date.parse(a.refreshExpiresAt) <= Date.now());
            return (
              <>
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-ink-muted">Channels</span>
                  <span className="font-mono text-[10px] text-ink-muted">
                    {accounts.filter((a) => a.status === "connected" && !isAccExpired(a)).length} ready
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5">
                  {(["youtube", "instagram", "facebook", "tiktok"] as Platform[]).map((p) => {
                    const pAccs = accounts.filter((a) => a.platform === p);
                    const anyOk = pAccs.some((a) => a.status === "connected" && !isAccExpired(a));
                    const anyWarn = pAccs.some((a) => a.status === "needs_reconnect" || isAccExpired(a));
                    return (
                      <button
                        key={p}
                        type="button"
                        onClick={() => navigate({ page: "connections" })}
                        title={`${p}: ${pAccs.length} account(s)`}
                        className={`relative flex h-8 items-center justify-center rounded-lg border transition-opacity ${
                          anyOk ? "border-border bg-surface opacity-100" : "border-border bg-canvas opacity-45 hover:opacity-80"
                        }`}
                      >
                        <PlatformIcon platform={p} className="h-4 w-4" />
                        <span
                          className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border border-surface ${
                            anyWarn ? "bg-amber-500" : anyOk ? "bg-emerald-500" : "bg-neutral-500"
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
              </>
            );
          })()}
        </div>
      </div>

      <div className="space-y-2 border-t border-border pt-3 mt-3">
        <div className="flex items-center justify-between px-1">
          <span className="truncate text-xs text-ink-muted" title={configStatus.email}>
            {configStatus.email}
          </span>
          <button
            type="button"
            onClick={toggleTheme}
            className="studio-btn-ghost p-1.5"
            aria-label="Toggle color theme"
            title={dark ? "Switch to light theme" : "Switch to dark theme"}
          >
            {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
        </div>
        <button
          type="button"
          onClick={handleLogout}
          className="studio-btn-ghost w-full justify-start text-xs text-ink-secondary"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign out
        </button>
        <div className="flex items-center justify-center gap-2 pt-0.5 text-[10px] text-ink-muted">
          <a
            href="/privacy"
            onClick={(e) => {
              e.preventDefault();
              navigate({ page: "privacy" });
            }}
            className="hover:text-ink hover:underline"
          >
            Privacy
          </a>
          <span aria-hidden="true">·</span>
          <a
            href="/terms"
            onClick={(e) => {
              e.preventDefault();
              navigate({ page: "terms" });
            }}
            className="hover:text-ink hover:underline"
          >
            Terms
          </a>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-canvas text-ink">
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/50 backdrop-blur-[1px] md:hidden"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-[min(280px,82vw)] shrink-0 border-r border-border bg-surface shadow-soft transition-transform duration-200 safe-pt safe-pb md:sticky md:top-0 md:h-screen md:w-[204px] lg:w-[236px] md:translate-x-0 md:visible md:shadow-none md:pt-0 md:pb-0 ${
          mobileNavOpen ? "translate-x-0 visible" : "-translate-x-full invisible"
        }`}
      >
        {sidebarContent}
      </aside>

      <div className="flex flex-1 flex-col min-w-0">
        <header className="flex md:hidden items-center justify-between border-b border-border bg-surface/95 backdrop-blur-md px-4 pb-3 safe-pt sticky top-0 z-20">
          <button
            type="button"
            onClick={() => navigate({ page: "compose" })}
            className="flex items-center gap-2 text-ink"
          >
            <BrandMark className="h-7 w-7" />
            <span className="text-sm font-semibold tracking-tight">Relay Studio</span>
          </button>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={toggleTheme}
              className="studio-btn-ghost p-2"
              aria-label="Toggle color theme"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setNotifOpen((o) => !o);
                void loadNotifications();
              }}
              className="relative studio-btn-ghost p-2"
              aria-label="Notifications"
            >
              <Bell className="h-4 w-4" />
              {unreadCount > 0 && (
                <span className="absolute right-1 top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
                  {unreadCount > 9 ? "9+" : unreadCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setMobileNavOpen((o) => !o)}
              className="studio-btn-ghost p-2"
              aria-label="Toggle navigation"
            >
              {mobileNavOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>
          </div>
        </header>

        {/* Notifications Slideover */}
        {notifOpen && (
          <div className="fixed inset-0 z-50 flex justify-end bg-black/45" onClick={() => setNotifOpen(false)}>
            <div className="w-full sm:max-w-sm bg-surface border-l border-border h-full flex flex-col shadow-soft safe-pt safe-pb" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between border-b border-border px-4 py-3.5">
                <span className="text-sm font-semibold text-ink">Notifications</span>
                <div className="flex items-center gap-2">
                  {unreadCount > 0 && (
                    <button
                      type="button"
                      onClick={async () => {
                        await api.markAllNotificationsRead();
                        await loadNotifications();
                      }}
                      className="studio-btn-ghost py-1 px-2 text-[11px]"
                    >
                      <CheckCheck className="h-3.5 w-3.5" />
                      Mark all read
                    </button>
                  )}
                  <button type="button" onClick={() => setNotifOpen(false)} className="studio-btn-ghost p-2" aria-label="Close notifications">
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto divide-y divide-border">
                {notifications.length === 0 ? (
                  <p className="p-8 text-center text-xs text-ink-muted">You're all caught up.</p>
                ) : (
                  notifications.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={async () => {
                        if (!n.readAt) await api.markNotificationRead(n.id);
                        await loadNotifications();
                        if (n.videoId) navigate({ page: "video", videoId: n.videoId });
                      }}
                      className={`w-full text-left px-4 py-3.5 space-y-1 hover:bg-surface-elevated transition-colors ${!n.readAt ? "bg-surface-elevated/60" : ""}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-ink">{n.title}</span>
                        {!n.readAt && <span className="h-1.5 w-1.5 rounded-full bg-rose-500 shrink-0" />}
                      </div>
                      <p className="text-[11px] text-ink-secondary">{n.message}</p>
                      <p className="font-mono text-[10px] text-ink-muted">{new Date(n.createdAt).toLocaleString()}</p>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        <main className="flex-1 px-3.5 py-5 pb-24 sm:px-6 md:py-6 md:pb-8 lg:px-8 min-w-0">
          {route.page === "compose" && (
            <ComposePage
              accounts={accounts}
              configStatus={configStatus}
              displayTimezone={displayTimezone}
              initialVideoId={route.reuseVideoId}
              onClearInitialVideo={() => setRoute({ page: "compose", reuseVideoId: null })}
              onPublished={(videoId, warnings) => {
                setPendingPublishWarnings(warnings && warnings.length > 0 ? { videoId, warnings } : null);
                navigate({ page: "video", videoId });
              }}
              onGoConnections={() => navigate({ page: "connections" })}
            />
          )}
          {route.page === "calendar" && (
            <CalendarPage
              displayTimezone={displayTimezone}
              lastCronTickAt={configStatus.lastCronTickAt}
              lastCronAttemptAt={configStatus.lastCronAttemptAt}
              lastCronTickOk={configStatus.lastCronTickOk}
              lastCronErrors={configStatus.lastCronErrors}
              onOpenVideo={(videoId) => navigate({ page: "video", videoId })}
            />
          )}
          {route.page === "library" && (
            <LibraryPage
              onOpenVideo={(videoId) => navigate({ page: "video", videoId })}
              onReuseVideo={(videoId) => navigate({ page: "compose", reuseVideoId: videoId })}
            />
          )}
          {route.page === "automation" && <AutomationPage accounts={accounts} />}
          {route.page === "analytics" && <AnalyticsPage onOpenVideo={(videoId) => navigate({ page: "video", videoId })} />}
          {route.page === "history" && (
            <HistoryPage
              onOpenVideo={(videoId) => navigate({ page: "video", videoId })}
              onNewUpload={() => navigate({ page: "compose" })}
            />
          )}
          {route.page === "connections" && (
            <ConnectionsPage accounts={accounts} configStatus={configStatus} onAccountsChanged={() => void loadAccounts()} />
          )}
          {route.page === "settings" && (
            <SettingsPage
              lastCronTickAt={configStatus.lastCronTickAt}
              lastCronAttemptAt={configStatus.lastCronAttemptAt}
              lastCronTickOk={configStatus.lastCronTickOk}
              lastCronErrors={configStatus.lastCronErrors}
              onBrowserNotifsChanged={handleBrowserNotifsChanged}
              onTimezoneChanged={setDisplayTimezone}
            />
          )}
          {route.page === "video" && (
            <VideoStatusPage
              videoId={route.videoId}
              displayTimezone={displayTimezone}
              initialWarnings={
                pendingPublishWarnings?.videoId === route.videoId
                  ? pendingPublishWarnings.warnings
                  : undefined
              }
              onDismissWarnings={() => setPendingPublishWarnings(null)}
              onReuseVideo={(id) => navigate({ page: "compose", reuseVideoId: id })}
              onBack={() => navigate({ page: "history" })}
            />
          )}
          {route.page === "notfound" && (
            <div className="mx-auto max-w-md py-20 text-center space-y-4">
              <p className="font-mono text-xs uppercase tracking-widest text-ink-muted">404</p>
              <h1 className="text-xl font-semibold text-ink">Page not found</h1>
              <p className="text-sm text-ink-secondary">
                No studio view matches <code className="font-mono text-xs">{window.location.pathname}</code>.
              </p>
              <button
                type="button"
                onClick={() => navigate({ page: "compose" })}
                className="studio-btn-primary text-xs"
              >
                Go to New upload
              </button>
            </div>
          )}
        </main>

        {/* Fixed Bottom Navigation Bar for phones */}
        <nav
          aria-label="Mobile navigation"
          className="md:hidden fixed inset-x-0 bottom-0 z-30 border-t border-border bg-surface/95 backdrop-blur-md safe-pb"
        >
          <div className="grid grid-cols-5 px-1 pt-1.5">
            {(
              [
                { id: "compose", label: "Upload", icon: Upload },
                { id: "calendar", label: "Calendar", icon: CalendarDays },
                { id: "library", label: "Library", icon: FolderOpen },
                { id: "history", label: "History", icon: History }
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const active =
                route.page === item.id || (route.page === "video" && item.id === "history");
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigate({ page: item.id })}
                  className={`flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium touch-manipulation ${
                    active ? "text-ink" : "text-ink-muted"
                  }`}
                >
                  <Icon className={`h-5 w-5 ${active ? "stroke-[2.2]" : ""}`} />
                  <span>{item.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className={`flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium touch-manipulation ${
                route.page === "automation" ||
                route.page === "analytics" ||
                route.page === "connections" ||
                route.page === "settings"
                  ? "text-ink"
                  : "text-ink-muted"
              }`}
            >
              <Menu className="h-5 w-5" />
              <span>More</span>
            </button>
          </div>
        </nav>
      </div>
    </div>
  );
}

export function App() {
  return (
    <ToastProvider>
      <AppShell />
    </ToastProvider>
  );
}
