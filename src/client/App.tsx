import { useCallback, useEffect, useState } from "react";
import { Upload, History, Link2, LogOut, Sun, Moon, Menu, X } from "lucide-react";
import type { ConfigStatusDTO, Platform, SocialAccountDTO } from "../shared/types";
import { api, ApiError } from "./api";
import { BrandMark, PlatformIcon } from "./components/Icons";
import { ToastProvider, useToast } from "./components/Toast";
import { ComposePage } from "./pages/ComposePage";
import { ConnectionsPage } from "./pages/ConnectionsPage";
import { HistoryPage } from "./pages/HistoryPage";
import { LoginPage } from "./pages/LoginPage";
import { VideoStatusPage } from "./pages/VideoStatusPage";

type Route =
  | { page: "compose" }
  | { page: "history" }
  | { page: "connections" }
  | { page: "video"; videoId: string };

function parseRoute(pathname: string): Route {
  if (pathname.startsWith("/history")) return { page: "history" };
  if (pathname.startsWith("/connections")) return { page: "connections" };
  const match = pathname.match(/^\/videos\/([0-9a-fA-F-]+)$/);
  if (match) return { page: "video", videoId: match[1] };
  return { page: "compose" };
}

function routePath(route: Route): string {
  switch (route.page) {
    case "compose":
      return "/";
    case "history":
      return "/history";
    case "connections":
      return "/connections";
    case "video":
      return `/videos/${route.videoId}`;
  }
}

function AppShell() {
  const { notify } = useToast();
  const [authChecked, setAuthChecked] = useState(false);
  const [configStatus, setConfigStatus] = useState<ConfigStatusDTO | null>(null);
  const [accounts, setAccounts] = useState<SocialAccountDTO[]>([]);
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
  const [dark, setDark] = useState(true);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const navigate = useCallback((next: Route) => {
    setRoute(next);
    setMobileNavOpen(false);
    const target = routePath(next);
    if (window.location.pathname !== target) {
      window.history.pushState({}, "", target);
    }
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.pathname));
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
      if (err instanceof ApiError && err.status === 401) {
        setConfigStatus(null);
      }
    }
  }, []);

  const checkSession = useCallback(async () => {
    try {
      const session = await api.getSession();
      setConfigStatus(session);
      await loadAccounts();
    } catch {
      setConfigStatus(null);
    } finally {
      setAuthChecked(true);
    }
  }, [loadAccounts]);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  const handleLogout = async () => {
    await api.logout().catch(() => undefined);
    setConfigStatus(null);
    setAccounts([]);
    notify("Signed out.", "info");
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas text-ink-muted text-sm">
        Loading studio...
      </div>
    );
  }

  if (!configStatus) {
    return <LoginPage onSuccess={() => void checkSession()} />;
  }

  const navItems: Array<{ id: "compose" | "history" | "connections"; label: string; icon: typeof Upload }> = [
    { id: "compose", label: "New upload", icon: Upload },
    { id: "history", label: "History", icon: History },
    { id: "connections", label: "Connections", icon: Link2 }
  ];

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between p-4">
      <div className="space-y-6">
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

        <nav className="space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active =
              route.page === item.id || (route.page === "video" && item.id === "history");
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate({ page: item.id })}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? "bg-surface-muted text-ink"
                    : "text-ink-secondary hover:bg-surface-muted hover:text-ink"
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </button>
            );
          })}
        </nav>

        {/* Quick account readiness indicator */}
        <div className="rounded-xl border border-border bg-surface-elevated p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-ink-muted">Channels</span>
            <span className="font-mono text-[10px] text-ink-muted">
              {accounts.filter((a) => a.status === "connected").length}/4
            </span>
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            {(["youtube", "instagram", "facebook", "tiktok"] as Platform[]).map((p) => {
              const acc = accounts.find((a) => a.platform === p);
              const ok = acc?.status === "connected";
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => navigate({ page: "connections" })}
                  title={`${p}: ${ok ? "Connected" : acc ? "Needs reconnect" : "Not connected"}`}
                  className={`relative flex h-8 items-center justify-center rounded-lg border transition-opacity ${
                    ok
                      ? "border-border bg-surface opacity-100"
                      : "border-border bg-canvas opacity-40 hover:opacity-80"
                  }`}
                >
                  <PlatformIcon platform={p} className="h-4 w-4" />
                  <span
                    className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border border-surface ${
                      ok ? "bg-emerald-500" : acc ? "bg-amber-500" : "bg-neutral-500"
                    }`}
                  />
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="space-y-2 border-t border-border pt-3">
        <div className="flex items-center justify-between px-1">
          <span className="truncate text-xs text-ink-muted" title={configStatus.email}>
            {configStatus.email}
          </span>
          <button
            type="button"
            onClick={() => setDark((d) => !d)}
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
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-canvas text-ink">
      {/* Desktop sidebar */}
      <aside className="hidden md:block w-[236px] shrink-0 border-r border-border bg-surface sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile header */}
      <div className="flex flex-1 flex-col min-w-0">
        <header className="flex md:hidden items-center justify-between border-b border-border bg-surface px-4 py-3 sticky top-0 z-30">
          <div className="flex items-center gap-2 text-ink">
            <BrandMark className="h-7 w-7" />
            <span className="text-sm font-semibold">Relay Studio</span>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen((o) => !o)}
            className="studio-btn-ghost p-1.5"
            aria-label="Toggle navigation"
          >
            {mobileNavOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </header>

        {mobileNavOpen && (
          <div className="fixed inset-0 z-40 md:hidden flex">
            <div className="w-64 bg-surface border-r border-border shadow-soft">
              {sidebarContent}
            </div>
            <div
              className="flex-1 bg-black/50"
              onClick={() => setMobileNavOpen(false)}
            />
          </div>
        )}

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8">
          {route.page === "compose" && (
            <ComposePage
              accounts={accounts}
              configStatus={configStatus}
              onPublished={(videoId) => navigate({ page: "video", videoId })}
              onGoConnections={() => navigate({ page: "connections" })}
            />
          )}
          {route.page === "history" && (
            <HistoryPage
              onOpenVideo={(videoId) => navigate({ page: "video", videoId })}
              onNewUpload={() => navigate({ page: "compose" })}
            />
          )}
          {route.page === "connections" && (
            <ConnectionsPage
              accounts={accounts}
              configStatus={configStatus}
              onAccountsChanged={() => void loadAccounts()}
            />
          )}
          {route.page === "video" && (
            <VideoStatusPage
              videoId={route.videoId}
              onBack={() => navigate({ page: "history" })}
            />
          )}
        </main>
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
