import { Router } from "express";
import { buildPrivacyDocument, buildTermsDocument, LEGAL_APP_NAME, type LegalDocument } from "../../shared/legal.js";

export const legalRouter = Router();

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getPublicContactEmail(): string | null {
  const raw = process.env.PUBLIC_CONTACT_EMAIL?.trim();
  if (!raw || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) return null;
  return raw;
}

function linkifyHtml(value: string): string {
  const escaped = escapeHtml(value);
  return escaped.replace(/https?:\/\/[^\s<>")]+/g, (url) => {
    const clean = url.replace(/[.,;:]$/, "");
    const tail = url.slice(clean.length);
    return `<a href="${clean}" target="_blank" rel="noreferrer noopener">${clean}</a>${tail}`;
  });
}

export function renderLegalHtml(doc: LegalDocument): string {
  const otherHref = doc.kind === "privacy" ? "/terms" : "/privacy";
  const otherLabel = doc.kind === "privacy" ? "Terms of Service" : "Privacy Policy";

  const sectionsHtml = doc.sections
    .map((section) => {
      const paragraphs = section.paragraphs.map((p) => `<p>${linkifyHtml(p)}</p>`).join("\n");
      const bullets =
        section.bullets && section.bullets.length > 0
          ? `<ul>${section.bullets.map((b) => `<li>${linkifyHtml(b)}</li>`).join("")}</ul>`
          : "";
      return `<section id="${escapeHtml(section.id)}">
        <h2>${escapeHtml(section.heading)}</h2>
        ${paragraphs}
        ${bullets}
      </section>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(doc.title)} — ${escapeHtml(LEGAL_APP_NAME)}</title>
  <meta name="description" content="${escapeHtml(doc.subtitle)}" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f6f7;
      --card: #ffffff;
      --border: #e4e4e7;
      --text: #111214;
      --muted: #52525b;
      --subtle: #71717a;
      --accent: #111214;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0c0c0e;
        --card: #141417;
        --border: #27272a;
        --text: #f4f4f5;
        --muted: #b4b4bd;
        --subtle: #8e8e98;
        --accent: #ffffff;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.65;
    }
    .wrap {
      max-width: 820px;
      margin: 0 auto;
      padding: 28px 18px 64px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 24px;
    }
    .brand {
      font-weight: 600;
      font-size: 15px;
      color: var(--text);
      text-decoration: none;
    }
    nav {
      display: flex;
      gap: 14px;
      font-size: 13px;
    }
    nav a {
      color: var(--muted);
      text-decoration: none;
    }
    nav a:hover { color: var(--text); text-decoration: underline; }
    article {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 32px 28px;
    }
    @media (max-width: 600px) {
      article { padding: 22px 18px; }
    }
    .meta {
      font-size: 12px;
      color: var(--subtle);
      text-transform: uppercase;
      letter-spacing: 0.06em;
      margin: 0 0 8px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: 28px;
      line-height: 1.2;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 0 0 28px;
      color: var(--muted);
      font-size: 15px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--border);
    }
    section { margin-top: 24px; }
    h2 {
      font-size: 17px;
      margin: 0 0 8px;
      letter-spacing: -0.01em;
    }
    p {
      margin: 0 0 10px;
      color: var(--muted);
      font-size: 14.5px;
    }
    p a, li a { color: var(--text); text-decoration: underline; }
    ul {
      margin: 6px 0 12px;
      padding-left: 20px;
      color: var(--muted);
      font-size: 14.5px;
    }
    li { margin-bottom: 6px; }
    footer {
      margin-top: 24px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
      color: var(--subtle);
    }
    footer a { color: var(--muted); text-decoration: none; }
    footer a:hover { color: var(--text); text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <a class="brand" href="/">${escapeHtml(LEGAL_APP_NAME)}</a>
      <nav aria-label="Legal navigation">
        <a href="/">Open app</a>
        <a href="${otherHref}">${escapeHtml(otherLabel)}</a>
      </nav>
    </header>
    <article>
      <p class="meta">Effective ${escapeHtml(doc.effectiveDate)}</p>
      <h1>${escapeHtml(doc.title)}</h1>
      <p class="subtitle">${escapeHtml(doc.subtitle)}</p>
      ${sectionsHtml}
    </article>
    <footer>
      <span>${escapeHtml(LEGAL_APP_NAME)} · Effective ${escapeHtml(doc.effectiveDate)}</span>
      <span><a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a></span>
    </footer>
  </div>
</body>
</html>`;
}

legalRouter.get("/api/legal/contact", (_req, res) => {
  res.json({ contactEmail: getPublicContactEmail() });
});

legalRouter.get(["/privacy", "/privacy-policy"], (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderLegalHtml(buildPrivacyDocument(getPublicContactEmail())));
});

legalRouter.get(["/terms", "/terms-of-service"], (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderLegalHtml(buildTermsDocument(getPublicContactEmail())));
});
