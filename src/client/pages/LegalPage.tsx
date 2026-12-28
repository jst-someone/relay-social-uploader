import { useEffect, useState } from "react";
import { ArrowLeft, Moon, Shield, Sun, FileText } from "lucide-react";
import { buildPrivacyDocument, buildTermsDocument, LEGAL_APP_NAME } from "../../shared/legal";
import { BrandMark } from "../components/Icons";

function renderLinkedText(text: string) {
  const parts = text.split(/(https?:\/\/[^\s")]+)/g);
  return parts.map((part, idx) => {
    if (/^https?:\/\//.test(part)) {
      const clean = part.replace(/[.,;:]$/, "");
      const tail = part.slice(clean.length);
      return (
        <span key={idx}>
          <a
            href={clean}
            target="_blank"
            rel="noreferrer noopener"
            className="text-ink underline underline-offset-2 hover:text-accent"
          >
            {clean}
          </a>
          {tail}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function LegalPage({
  kind,
  onNavigate,
  onBack,
  dark,
  onToggleTheme
}: {
  kind: "privacy" | "terms";
  onNavigate: (kind: "privacy" | "terms") => void;
  onBack: () => void;
  dark?: boolean;
  onToggleTheme?: () => void;
}) {
  const [contactEmail, setContactEmail] = useState<string | null>(null);
  const [contactLoaded, setContactLoaded] = useState(false);
  const [contactError, setContactError] = useState(false);
  const [contactRetryKey, setContactRetryKey] = useState(0);

  useEffect(() => {
    let active = true;
    setContactLoaded(false);
    setContactError(false);
    fetch("/api/legal/contact")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d: { contactEmail?: string | null } | null) => {
        if (active && d?.contactEmail) setContactEmail(d.contactEmail);
      })
      .catch(() => {
        if (active) setContactError(true);
      })
      .finally(() => {
        if (active) setContactLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [contactRetryKey]);

  const doc =
    kind === "privacy"
      ? buildPrivacyDocument(contactEmail)
      : buildTermsDocument(contactEmail);

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={onBack}
              className="studio-btn-ghost -ml-2 px-2 py-1.5 text-xs shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
              <span className="hidden sm:inline">Back</span>
            </button>
            <div className="flex items-center gap-2 min-w-0">
              <BrandMark className="h-7 w-7 shrink-0" />
              <span className="truncate text-sm font-semibold tracking-tight">{LEGAL_APP_NAME}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div className="flex rounded-lg border border-border bg-surface-elevated p-0.5 text-xs">
              <button
                type="button"
                onClick={() => onNavigate("privacy")}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                  kind === "privacy"
                    ? "bg-surface text-ink shadow-sm border border-border"
                    : "text-ink-secondary hover:text-ink"
                }`}
              >
                <Shield className="h-3.5 w-3.5" />
                Privacy
              </button>
              <button
                type="button"
                onClick={() => onNavigate("terms")}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors ${
                  kind === "terms"
                    ? "bg-surface text-ink shadow-sm border border-border"
                    : "text-ink-secondary hover:text-ink"
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                Terms
              </button>
            </div>

            {onToggleTheme && (
              <button
                type="button"
                onClick={onToggleTheme}
                className="studio-btn-ghost p-2"
                aria-label="Toggle color theme"
                title={dark ? "Switch to light theme" : "Switch to dark theme"}
              >
                {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-10">
        <article className="studio-card p-6 sm:p-8 space-y-7">
          <div className="border-b border-border pb-6 space-y-2">
            <p className="font-mono text-[11px] uppercase tracking-widest text-ink-muted">
              Effective {doc.effectiveDate}
            </p>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-ink">
              {doc.title}
            </h1>
            <p className="text-sm text-ink-secondary leading-relaxed">{doc.subtitle}</p>
          </div>

          <div className="space-y-6">
            {doc.sections.map((section) => (
              <section key={section.id} id={section.id} className="space-y-2.5">
                <h2 className="text-base font-semibold tracking-tight text-ink">
                  {section.heading}
                </h2>
                {section.paragraphs.map((p, idx) => (
                  <p key={idx} className="text-sm leading-relaxed text-ink-secondary">
                    {section.id === "changes-contact" && idx === section.paragraphs.length - 1 && !contactLoaded ? (
                      "Loading contact details…"
                    ) : section.id === "changes-contact" && idx === section.paragraphs.length - 1 && contactError ? (
                      <span>
                        Could not load contact details right now.{" "}
                        <button
                          type="button"
                          onClick={() => setContactRetryKey((k) => k + 1)}
                          className="text-ink underline underline-offset-2 hover:text-accent"
                        >
                          Retry
                        </button>
                      </span>
                    ) : (
                      renderLinkedText(p)
                    )}
                  </p>
                ))}
                {section.bullets && section.bullets.length > 0 && (
                  <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-ink-secondary">
                    {section.bullets.map((b, idx) => (
                      <li key={idx}>{renderLinkedText(b)}</li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        </article>

        <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-ink-muted">
          <span>{LEGAL_APP_NAME} · Effective {doc.effectiveDate}</span>
          <div className="flex items-center gap-3">
            <a
              href="/privacy"
              onClick={(e) => {
                e.preventDefault();
                onNavigate("privacy");
              }}
              className="hover:text-ink hover:underline"
            >
              Privacy Policy
            </a>
            <span aria-hidden="true">·</span>
            <a
              href="/terms"
              onClick={(e) => {
                e.preventDefault();
                onNavigate("terms");
              }}
              className="hover:text-ink hover:underline"
            >
              Terms of Service
            </a>
          </div>
        </footer>
      </main>
    </div>
  );
}
