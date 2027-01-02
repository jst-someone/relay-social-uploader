import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_EMAIL_NOTIFICATION_FILTERS,
  EMAIL_DEDUPE_WINDOW_MS,
  forwardNotificationEmail,
  getEmailStatus,
  mapKindToEmailCategory,
  maskEmailAddress,
  resetEmailDedupeForTests,
  sanitizeSmtpError,
  sendTestEmail,
  type EmailMessage,
  type MailTransport
} from "../src/server/email.js";
import {
  getMissingSmtpEnvVars,
  parseSmtpPort,
  parseSmtpSecure,
  type AppConfig
} from "../src/server/config.js";

const SAMPLE_SMTP: AppConfig["smtp"] = {
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  user: "sender.relay@gmail.com",
  pass: "abcd efgh ijkl mnop",
  to: "owner.alerts@gmail.com",
  from: ""
};

const EMPTY_SMTP: AppConfig["smtp"] = {
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  user: "",
  pass: "",
  to: "",
  from: ""
};

function makeMockTransport(impl?: (msg: EmailMessage) => Promise<void>) {
  const sent: EmailMessage[] = [];
  const transport: MailTransport = {
    async sendMail(msg: EmailMessage) {
      if (impl) await impl(msg);
      sent.push(msg);
    }
  };
  return { sent, transport };
}

test("SMTP config helpers: defaults, STARTTLS 587, missing vars, and email masking", () => {
  assert.equal(parseSmtpPort(undefined, 465), 465);
  assert.equal(parseSmtpPort("587", 465), 587);
  assert.equal(parseSmtpPort("invalid", 465), 465);
  assert.equal(parseSmtpSecure(undefined, 465), true);
  assert.equal(parseSmtpSecure(undefined, 587), false);
  assert.equal(parseSmtpSecure("true", 587), true);
  assert.equal(parseSmtpSecure("false", 465), false);

  assert.deepEqual(getMissingSmtpEnvVars(EMPTY_SMTP), [
    "SMTP_USER",
    "SMTP_PASS",
    "NOTIFY_EMAIL_TO"
  ]);
  assert.deepEqual(getMissingSmtpEnvVars({ ...SAMPLE_SMTP, pass: "" }), ["SMTP_PASS"]);
  assert.deepEqual(getMissingSmtpEnvVars(SAMPLE_SMTP), []);

  assert.equal(maskEmailAddress("owner.alerts@gmail.com"), "o***s@gmail.com");
  assert.equal(maskEmailAddress("ab@gmail.com"), "a***@gmail.com");
  assert.equal(maskEmailAddress("not-an-email"), null);

  assert.deepEqual(DEFAULT_EMAIL_NOTIFICATION_FILTERS, {
    failed: true,
    reconnect: true,
    automation: true,
    published: true,
    info: false
  });
  assert.equal(mapKindToEmailCategory("failure"), "failed");
  assert.equal(mapKindToEmailCategory("needs_check"), "failed");
  assert.equal(mapKindToEmailCategory("reconnect"), "reconnect");
  assert.equal(mapKindToEmailCategory("automation"), "automation");
  assert.equal(mapKindToEmailCategory("success"), "published");
  assert.equal(mapKindToEmailCategory("tiktok_draft"), "published");
  assert.equal(mapKindToEmailCategory("info"), "info");
});

test("configured send formats success and failure subjects, IST timestamp, History link, and strips secrets", async () => {
  resetEmailDedupeForTests();
  const { sent, transport } = makeMockTransport();
  const fixedNow = Date.UTC(2027, 0, 1, 8, 30, 0);

  const okRes = await forwardNotificationEmail(
    {
      kind: "success",
      title: "Published to youtube (@curious-112)",
      message: '"Demo Video" is now live on @curious-112.',
      videoId: "vid-123"
    },
    {
      smtp: SAMPLE_SMTP,
      appUrl: "https://relay-social-uploader.onrender.com/",
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      nowMs: fixedNow,
      persistStatus: false
    }
  );
  assert.equal(okRes.sent, true);
  assert.equal(okRes.attempts, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "[Relay Studio] Published to youtube (@curious-112)");
  assert.equal(sent[0].from, "Relay Studio <sender.relay@gmail.com>");
  assert.equal(sent[0].to, "owner.alerts@gmail.com");
  assert.match(sent[0].text, /IST/);
  assert.match(sent[0].text, /https:\/\/relay-social-uploader\.onrender\.com\/history/);
  assert.match(sent[0].text, /vid-123/);
  assert.match(sent[0].html, /Open Relay Studio History/);

  const failRes = await forwardNotificationEmail(
    {
      kind: "failure",
      title: "youtube (@curious-112) upload failed",
      message:
        "Upload failed with pass abcd efgh ijkl mnop and signed URL https://s3.us-west-004.backblazeb2.com/bucket/v.mp4?X-Amz-Signature=secret123&X-Amz-Credential=abc"
    },
    {
      smtp: SAMPLE_SMTP,
      appUrl: "https://relay-social-uploader.onrender.com",
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      nowMs: fixedNow,
      persistStatus: false
    }
  );
  assert.equal(failRes.sent, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].subject, "[Relay Studio] FAILED: youtube (@curious-112) upload failed");
  assert.ok(!sent[1].text.includes(SAMPLE_SMTP.pass), "SMTP_PASS must never appear in email body");
  assert.ok(!sent[1].text.includes("X-Amz-Signature"), "Signed media URLs must be stripped");
  assert.ok(!sent[1].html.includes("secret123"), "Signed URL secret must be stripped from HTML");
});

test("missing config is a silent no-op and test email reports missing var names only", async () => {
  resetEmailDedupeForTests();
  const { sent, transport } = makeMockTransport();

  const res = await forwardNotificationEmail(
    {
      kind: "failure",
      title: "Upload failed",
      message: "Something broke."
    },
    {
      smtp: EMPTY_SMTP,
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      persistStatus: false
    }
  );
  assert.equal(res.sent, false);
  assert.equal(res.skippedReason, "not_configured");
  assert.equal(res.attempts, 0);
  assert.equal(sent.length, 0);

  const testRes = await sendTestEmail({
    smtp: { ...SAMPLE_SMTP, pass: "" },
    transport,
    persistStatus: false
  });
  assert.equal(testRes.ok, false);
  assert.equal(testRes.status.configured, false);
  assert.deepEqual(testRes.status.missing, ["SMTP_PASS"]);
  assert.match(testRes.error ?? "", /SMTP_PASS/);
  assert.ok(!(testRes.error ?? "").includes(SAMPLE_SMTP.user), "Missing-config error must not expose email value");

  const status = await getEmailStatus(SAMPLE_SMTP);
  assert.equal(status.configured, true);
  assert.equal(status.recipientMasked, "o***s@gmail.com");
});

test("auth failure (535) does not retry, does not throw, and logs sanitized message", async () => {
  resetEmailDedupeForTests();
  let calls = 0;
  const logged: string[] = [];
  const { transport } = makeMockTransport(async () => {
    calls += 1;
    const err = new Error(
      `Invalid login: 535-5.7.8 Username and Password not accepted (${SAMPLE_SMTP.user} / ${SAMPLE_SMTP.pass})`
    ) as Error & { responseCode?: number; code?: string };
    err.responseCode = 535;
    err.code = "EAUTH";
    throw err;
  });

  const res = await forwardNotificationEmail(
    { kind: "failure", title: "Auth check test", message: "Should not throw" },
    {
      smtp: SAMPLE_SMTP,
      appUrl: "https://relay-social-uploader.onrender.com",
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      retryDelayMs: 0,
      persistStatus: false,
      logError: (msg) => logged.push(msg)
    }
  );

  assert.equal(res.sent, false);
  assert.equal(res.attempts, 1, "Auth failure (535) must not retry");
  assert.equal(calls, 1);
  assert.match(res.error ?? "", /check SMTP_USER\/SMTP_PASS \(App Password\)/);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes(SAMPLE_SMTP.pass));
  assert.ok(!logged[0].includes(SAMPLE_SMTP.user));

  const clean = sanitizeSmtpError(
    new Error(`Socket closed for ${SAMPLE_SMTP.user} with ${SAMPLE_SMTP.pass}`),
    SAMPLE_SMTP
  );
  assert.ok(!clean.includes(SAMPLE_SMTP.pass));
  assert.ok(!clean.includes(SAMPLE_SMTP.user));
});

test("transient SMTP error retries at most once", async () => {
  resetEmailDedupeForTests();
  let calls = 0;
  const { sent, transport } = makeMockTransport(async () => {
    calls += 1;
    if (calls === 1) throw new Error("421 Temporary service unavailable");
  });

  const res = await forwardNotificationEmail(
    { kind: "success", title: "Retry test", message: "First fails, second succeeds." },
    {
      smtp: SAMPLE_SMTP,
      appUrl: "https://relay-social-uploader.onrender.com",
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      retryDelayMs: 0,
      persistStatus: false
    }
  );

  assert.equal(res.sent, true);
  assert.equal(res.attempts, 2);
  assert.equal(sent.length, 1);
});

test("type filters stop published emails when OFF while failure emails still send", async () => {
  resetEmailDedupeForTests();
  const { sent, transport } = makeMockTransport();
  const filters = {
    ...DEFAULT_EMAIL_NOTIFICATION_FILTERS,
    published: false,
    failed: true
  };

  const pubRes = await forwardNotificationEmail(
    { kind: "success", title: "Published to instagram", message: "Live now." },
    { smtp: SAMPLE_SMTP, transport, filters, persistStatus: false }
  );
  assert.equal(pubRes.sent, false);
  assert.equal(pubRes.skippedReason, "filtered_out");

  const failRes = await forwardNotificationEmail(
    { kind: "failure", title: "instagram upload failed", message: "Container failed." },
    { smtp: SAMPLE_SMTP, transport, filters, persistStatus: false }
  );
  assert.equal(failRes.sent, true);
  assert.equal(sent.length, 1);
});

test("dedupe collapses identical alerts inside 5-minute window and reports count on next send", async () => {
  resetEmailDedupeForTests();
  const { sent, transport } = makeMockTransport();
  const t0 = Date.UTC(2027, 0, 1, 10, 0, 0);

  const r1 = await forwardNotificationEmail(
    { kind: "failure", title: "Cleanup lock unavailable", message: "Lock busy" },
    { smtp: SAMPLE_SMTP, transport, filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS, nowMs: t0, persistStatus: false }
  );
  const r2 = await forwardNotificationEmail(
    { kind: "failure", title: "Cleanup lock unavailable", message: "Lock busy" },
    {
      smtp: SAMPLE_SMTP,
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      nowMs: t0 + 30_000,
      persistStatus: false
    }
  );
  const r3 = await forwardNotificationEmail(
    { kind: "failure", title: "Cleanup lock unavailable", message: "Lock busy" },
    {
      smtp: SAMPLE_SMTP,
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      nowMs: t0 + 120_000,
      persistStatus: false
    }
  );
  const r4 = await forwardNotificationEmail(
    { kind: "failure", title: "Cleanup lock unavailable", message: "Lock busy again" },
    {
      smtp: SAMPLE_SMTP,
      transport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      nowMs: t0 + EMAIL_DEDUPE_WINDOW_MS + 1_000,
      persistStatus: false
    }
  );

  assert.equal(r1.sent, true);
  assert.equal(r2.sent, false);
  assert.equal(r2.skippedReason, "deduped");
  assert.equal(r3.sent, false);
  assert.equal(r3.skippedReason, "deduped");
  assert.equal(r4.sent, true);
  assert.equal(r4.collapsedCount, 2);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /2 repeated alerts were collapsed/);
});

test("hung SMTP transport times out cleanly without blocking", async () => {
  resetEmailDedupeForTests();
  const logged: string[] = [];
  const hungTransport: MailTransport = {
    sendMail: () => new Promise<void>(() => undefined)
  };

  const res = await forwardNotificationEmail(
    { kind: "failure", title: "Timeout test", message: "Simulated hang." },
    {
      smtp: SAMPLE_SMTP,
      transport: hungTransport,
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      timeoutMs: 25,
      retryDelayMs: 0,
      persistStatus: false,
      logError: (msg) => logged.push(msg)
    }
  );

  assert.equal(res.sent, false);
  assert.equal(res.attempts, 2);
  assert.match(res.error ?? "", /timed out/i);
  assert.equal(logged.length, 1);
});

test("createNotification forwards email fire-and-forget without awaiting delivery", () => {
  const src = fs.readFileSync(path.join(process.cwd(), "src/server/notifications.ts"), "utf8");
  assert.match(src, /void forwardNotificationEmail\(input\)\.catch\(\(\) => undefined\);/);
  assert.doesNotMatch(src, /await forwardNotificationEmail/);
});

test("formatFromHeader handles angle-bracketed NOTIFY_EMAIL_FROM and email.ts avoids passLen/wipe bugs", async () => {
  const { formatFromHeader } = await import("../src/server/email.js");
  assert.equal(
    formatFromHeader({ ...SAMPLE_SMTP, from: "Custom Name <alerts@example.org>" }),
    "Relay Studio <alerts@example.org>"
  );
  assert.equal(
    formatFromHeader({ ...SAMPLE_SMTP, from: "alerts@example.org" }),
    "Relay Studio <alerts@example.org>"
  );

  const emailSrc = fs.readFileSync(path.join(process.cwd(), "src/server/email.ts"), "utf8");
  assert.match(emailSrc, /createHash\("sha256"\)\.update\(smtp\.pass\)\.digest\("hex"\)/);
  assert.match(emailSrc, /COALESCE\(app_settings\.value_json, '\{\}'::jsonb\) \|\| EXCLUDED\.value_json/);

  const notifRouteSrc = fs.readFileSync(path.join(process.cwd(), "src/server/routes/notifications.ts"), "utf8");
  assert.match(notifRouteSrc, /UUID_RE\.test\(id\)/);
});

test("Google Apps Script webhook: state detection, successful HTTPS POST, secret stripping", async () => {
  resetEmailDedupeForTests();
  const { getEmailDeliveryState } = await import("../src/server/config.js");

  const SAMPLE_WEBHOOK: AppConfig["gmailWebhook"] = {
    url: "https://script.google.com/macros/s/AKfycbx-test/exec",
    secret: "whsec-super-secret-value-123456"
  };

  assert.deepEqual(getEmailDeliveryState(EMPTY_SMTP, SAMPLE_WEBHOOK), {
    mode: "webhook",
    missing: []
  });
  assert.deepEqual(
    getEmailDeliveryState(EMPTY_SMTP, { ...SAMPLE_WEBHOOK, secret: "" }),
    { mode: "webhook", missing: ["GMAIL_WEBHOOK_SECRET"] }
  );
  assert.deepEqual(getEmailDeliveryState(SAMPLE_SMTP, { url: "", secret: "" }), {
    mode: "smtp",
    missing: []
  });
  assert.deepEqual(getEmailDeliveryState(EMPTY_SMTP, { url: "", secret: "" }), {
    mode: null,
    missing: ["GMAIL_WEBHOOK_URL", "GMAIL_WEBHOOK_SECRET"]
  });

  const calls: Array<{ url: string; init: RequestInit }> = [];
  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;

  const res = await forwardNotificationEmail(
    {
      kind: "failure",
      title: "youtube upload failed",
      message: `Oops secret ${SAMPLE_WEBHOOK.secret} leaked in message`
    },
    {
      smtp: EMPTY_SMTP,
      webhook: SAMPLE_WEBHOOK,
      fetchImpl: mockFetch,
      appUrl: "https://relay-social-uploader.onrender.com",
      filters: DEFAULT_EMAIL_NOTIFICATION_FILTERS,
      persistStatus: false
    }
  );

  assert.equal(res.sent, true);
  assert.equal(res.attempts, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SAMPLE_WEBHOOK.url);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "follow");

  const payload = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
  assert.equal(payload.secret, SAMPLE_WEBHOOK.secret);
  assert.equal(payload.subject, "[Relay Studio] FAILED: youtube upload failed");
  assert.ok(!String(payload.text).includes(SAMPLE_WEBHOOK.secret));
  assert.ok(!String(payload.html).includes(SAMPLE_WEBHOOK.secret));

  const status = await getEmailStatus(EMPTY_SMTP, SAMPLE_WEBHOOK);
  assert.equal(status.configured, true);
  assert.equal(status.mode, "webhook");
  assert.equal(status.recipientMasked, "Apps Script Gmail account");
});

test("Google Apps Script webhook: handles HTTP 200 unauthorized JSON, HTML response, and non-HTTPS URL without retrying", async () => {
  const SAMPLE_WEBHOOK: AppConfig["gmailWebhook"] = {
    url: "https://script.google.com/macros/s/AKfycbx-test/exec",
    secret: "whsec-wrong-secret-123456"
  };

  // 1) Apps Script returns HTTP 200 with { ok: false, error: "Unauthorized" }
  resetEmailDedupeForTests();
  let authCalls = 0;
  const authLogged: string[] = [];
  const authFetch = (async () => {
    authCalls += 1;
    return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;

  const authRes = await sendTestEmail({
    smtp: EMPTY_SMTP,
    webhook: SAMPLE_WEBHOOK,
    fetchImpl: authFetch,
    retryDelayMs: 0,
    persistStatus: false,
    logError: (m) => authLogged.push(m)
  });
  assert.equal(authRes.ok, false);
  assert.equal(authCalls, 1, "Webhook auth error must not retry");
  assert.match(authRes.error ?? "", /check GMAIL_WEBHOOK_SECRET/);
  assert.ok(!authLogged[0].includes(SAMPLE_WEBHOOK.secret));

  // 2) Deployed as "Only myself" -> returns HTML sign-in page
  resetEmailDedupeForTests();
  let htmlCalls = 0;
  const htmlFetch = (async () => {
    htmlCalls += 1;
    return new Response("<!doctype html><html><body>Sign in</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" }
    });
  }) as typeof fetch;

  const htmlRes = await sendTestEmail({
    smtp: EMPTY_SMTP,
    webhook: SAMPLE_WEBHOOK,
    fetchImpl: htmlFetch,
    retryDelayMs: 0,
    persistStatus: false,
    logError: () => undefined
  });
  assert.equal(htmlRes.ok, false);
  assert.equal(htmlCalls, 1, "HTML login page error must not retry");
  assert.match(htmlRes.error ?? "", /access to 'Anyone'/);

  // 3) Reject non-HTTPS URL without calling fetch
  resetEmailDedupeForTests();
  let httpCalls = 0;
  const httpFetch = (async () => {
    httpCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const httpRes = await sendTestEmail({
    smtp: EMPTY_SMTP,
    webhook: { ...SAMPLE_WEBHOOK, url: "http://script.google.com/macros/s/test/exec" },
    fetchImpl: httpFetch,
    retryDelayMs: 0,
    persistStatus: false,
    logError: () => undefined
  });
  assert.equal(httpRes.ok, false);
  assert.equal(httpCalls, 0);
  assert.match(httpRes.error ?? "", /must use https:\/\//);
});
