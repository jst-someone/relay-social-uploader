import { useState, type FormEvent } from "react";
import { Eye, EyeOff, Lock, Loader2, ArrowRight } from "lucide-react";
import { api } from "../api";
import { BrandMark } from "../components/Icons";

export function LoginPage({
  onSuccess,
  onOpenLegal
}: {
  onSuccess: () => void;
  onOpenLegal?: (kind: "privacy" | "terms") => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await api.login(email.trim(), password);
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-canvas px-4 py-12">
      <div className="w-full max-w-[400px]">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="mb-4 text-ink">
            <BrandMark className="h-11 w-11" />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Relay Studio</h1>
          <p className="mt-1.5 text-sm text-ink-secondary">
            Personal video publishing workspace for YouTube, Instagram, Facebook & TikTok.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="studio-card p-6 space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-border text-xs text-ink-muted">
            <Lock className="h-3.5 w-3.5" />
            <span>Single-owner protected access</span>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
              {error}
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="login-email" className="studio-label">
              Admin email
            </label>
            <input
              id="login-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="studio-input"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="studio-label">
              Password
            </label>
            <div className="relative">
              <input
                id="login-password"
                type={showPw ? "text" : "password"}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="studio-input pr-10"
              />
              <button
                type="button"
                onClick={() => setShowPw((s) => !s)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                aria-label={showPw ? "Hide password" : "Show password"}
              >
                {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="studio-btn-primary w-full py-2.5 mt-2"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Signing in...
              </>
            ) : (
              <>
                Sign in
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </form>

        <p className="mt-5 text-center text-[11px] text-ink-muted">
          Sessions are encrypted, HTTP-only, and persisted in Postgres. Login is rate-limited.
        </p>

        <div className="mt-3 flex items-center justify-center gap-2.5 text-[11px] text-ink-muted">
          <a
            href="/privacy"
            onClick={(e) => {
              if (!onOpenLegal) return;
              e.preventDefault();
              onOpenLegal("privacy");
            }}
            className="hover:text-ink hover:underline"
          >
            Privacy Policy
          </a>
          <span aria-hidden="true">·</span>
          <a
            href="/terms"
            onClick={(e) => {
              if (!onOpenLegal) return;
              e.preventDefault();
              onOpenLegal("terms");
            }}
            className="hover:text-ink hover:underline"
          >
            Terms of Service
          </a>
        </div>
      </div>
    </div>
  );
}
