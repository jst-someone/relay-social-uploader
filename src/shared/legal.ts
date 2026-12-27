export const LEGAL_APP_NAME = "Relay Studio";
export const LEGAL_EFFECTIVE_DATE = "December 27, 2026";

export interface LegalSection {
  id: string;
  heading: string;
  paragraphs: string[];
  bullets?: string[];
}

export interface LegalDocument {
  kind: "privacy" | "terms";
  title: string;
  subtitle: string;
  effectiveDate: string;
  sections: LegalSection[];
}

export function buildPrivacyDocument(contactEmail?: string | null): LegalDocument {
  const contactLine = contactEmail
    ? `For privacy questions, data access, or deletion requests, contact the operator at ${contactEmail}.`
    : "For privacy questions, data access, or deletion requests, contact the operator who hosts this Relay Studio instance (or disconnect your accounts directly from Connections).";

  return {
    kind: "privacy",
    title: "Privacy Policy",
    subtitle:
      "How Relay Studio collects, stores, uses, and protects your account credentials, videos, and connected social platform data.",
    effectiveDate: LEGAL_EFFECTIVE_DATE,
    sections: [
      {
        id: "overview",
        heading: "1. Overview",
        paragraphs: [
          "Relay Studio is a self-hosted, single-owner video publishing tool designed to upload, schedule, and track your own videos across connected YouTube, Instagram, Facebook Page, and TikTok accounts.",
          "This Privacy Policy explains what information Relay Studio processes, why it is processed, how it is stored, and how you can revoke access or delete your data at any time."
        ]
      },
      {
        id: "data-collected",
        heading: "2. Information We Collect and Store",
        paragraphs: [
          "Relay Studio only stores data strictly required to operate video uploads, scheduling, analytics, and account authentication:"
        ],
        bullets: [
          "Administrator authentication data: configured admin email, Argon2 password hash, and hashed session identifiers stored in PostgreSQL.",
          "Connected social account metadata: platform name, platform account/channel/Page ID, display name, username/handle, avatar URL, granted OAuth scopes, token expiration timestamps, and connection status.",
          "Encrypted OAuth credentials: access tokens and refresh tokens are encrypted at rest using AES-256-GCM before being stored in PostgreSQL.",
          "Media and publishing metadata: video files and optional custom cover images uploaded directly to your configured Backblaze B2 bucket, along with filenames, file hashes (for duplicate warnings), FFprobe technical metadata (duration, resolution, FPS, codecs), titles, captions, hashtags, scheduling times, AI-generated/paid-promotion flags, and publishing status.",
          "Analytics snapshots (optional): basic account and post metrics retrieved from connected platforms (such as view, like, comment, share, and follower/subscriber counts) when analytics collection runs.",
          "Sanitized operational logs: status messages and error summaries with OAuth tokens, secrets, API keys, and signatures redacted."
        ]
      },
      {
        id: "how-used",
        heading: "3. How We Use Information",
        paragraphs: ["Information processed by Relay Studio is used exclusively to:"],
        bullets: [
          "Authenticate the authorized workspace owner.",
          "Upload, schedule, publish, or send videos as drafts to the social accounts you explicitly connect and select.",
          "Validate video compatibility against platform limits before publishing.",
          "Display upload progress, publishing status, post URLs, calendar schedules, and historical analytics.",
          "Generate optional draft captions, titles, hashtags, hooks, or ideas when you explicitly configure an LLM API key and invoke AI features."
        ]
      },
      {
        id: "google-youtube",
        heading: "4. Google / YouTube API Services & Limited Use",
        paragraphs: [
          "Relay Studio integrates with the YouTube Data API v3 using OAuth 2.0 scopes requested during account connection (such as uploading videos and reading channel/video status and statistics).",
          "Relay Studio's use and transfer to any other app of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements.",
          "We do not sell Google user data, do not use it for advertising, and do not share it with third-party data brokers or unauthorized parties."
        ]
      },
      {
        id: "meta-instagram-facebook",
        heading: "5. Meta (Instagram & Facebook) Data & Deletion",
        paragraphs: [
          "Relay Studio connects to Instagram via the Instagram API with Unified Login (Facebook Login for Business) and to Facebook Pages via the Meta Graph API solely to publish or schedule Reels, manage cover thumbnails, and read basic account/media insights for accounts you authorize.",
          "To delete your Meta platform data from Relay Studio: open Connections in Relay Studio and click Disconnect on the relevant Instagram account or Facebook Page. This deletes the stored encrypted token, removes references from automation rules, and deletes associated post history rows for that account.",
          "You may also revoke Relay Studio's access directly in your Facebook or Instagram settings under Apps and Websites / Business Integrations."
        ]
      },
      {
        id: "tiktok",
        heading: "6. TikTok Data",
        paragraphs: [
          "Relay Studio connects to the TikTok Content Posting API (inbox draft mode by default, or Direct Post only when explicitly enabled by the operator) and user info APIs to upload your videos and display your connected profile.",
          "When you disconnect a TikTok account in Relay Studio, the app attempts to revoke the token with TikTok and permanently deletes the stored encrypted credentials from PostgreSQL. You can also revoke access inside the TikTok app under Settings and privacy -> Security -> Manage app permissions."
        ]
      },
      {
        id: "storage-third-parties",
        heading: "7. Infrastructure & Third-Party Processors",
        paragraphs: [
          "Depending on how this instance is deployed, data is processed only by the infrastructure explicitly configured by the operator:"
        ],
        bullets: [
          "PostgreSQL database (e.g., Neon or Supabase) for application state, metadata, sessions, and encrypted tokens.",
          "Backblaze B2 (S3-compatible object storage) for video files and custom cover thumbnails, accessed via short-lived presigned URLs.",
          "Application hosting provider (e.g., Render) serving the web interface, API, and background job runner.",
          "Optional LLM API provider (e.g., OpenAI-compatible endpoint or Google Gemini) only if the operator configures LLM_API_KEY and uses AI drafting. Only prompt text (topic, notes, drafts) is sent — never OAuth tokens or video files."
        ]
      },
      {
        id: "retention-security",
        heading: "8. Data Retention & Security",
        paragraphs: [
          "Uploaded videos remain in Backblaze B2 until you delete them or enable optional auto-cleanup in Settings (which deletes files after your configured delay once all posts succeed and Keep is unchecked).",
          "Security measures include HTTP-only session cookies, CSRF-safe session-bound OAuth state verification, Argon2 password hashing, login rate limiting, AES-256-GCM encryption for stored OAuth tokens, and automated secret redaction in logs.",
          "No online service can guarantee 100% security. Operators should run Relay Studio over HTTPS, use strong unique credentials and encryption keys, and protect database and storage credentials."
        ]
      },
      {
        id: "no-selling-cookies",
        heading: "9. Cookies & Data Sharing",
        paragraphs: [
          "Relay Studio uses only essential HTTP-only session cookies required to keep you signed in and theme preferences stored locally in your browser (localStorage).",
          "We do not use third-party advertising trackers, do not sell personal data, and do not share data except as necessary to publish your selected content to the social platforms you connect or when required by law."
        ]
      },
      {
        id: "revocation-rights",
        heading: "10. Your Choices, Revocation & Deletion",
        paragraphs: [
          "You can disconnect any social platform account at any time in Relay Studio under Connections -> Disconnect (which revokes tokens where supported and deletes stored credentials).",
          "You can also revoke app permissions directly with Google (myaccount.google.com/permissions), Meta/Instagram (account settings -> Apps and Websites), and TikTok (Security -> Manage app permissions)."
        ]
      },
      {
        id: "changes-contact",
        heading: "11. Policy Updates & Contact",
        paragraphs: [
          "This Privacy Policy may be updated as Relay Studio evolves or as connected platform requirements change. The effective date at the top reflects the latest revision.",
          contactLine
        ]
      }
    ]
  };
}

export function buildTermsDocument(contactEmail?: string | null): LegalDocument {
  const contactLine = contactEmail
    ? `Questions about these Terms can be directed to ${contactEmail}.`
    : "Questions about these Terms can be directed to the operator who hosts this Relay Studio instance.";

  return {
    kind: "terms",
    title: "Terms of Service",
    subtitle:
      "Rules and responsibilities governing your access to and use of Relay Studio and its integrations with YouTube, Instagram, Facebook, and TikTok.",
    effectiveDate: LEGAL_EFFECTIVE_DATE,
    sections: [
      {
        id: "acceptance",
        heading: "1. Acceptance of Terms",
        paragraphs: [
          "By accessing or using Relay Studio, you agree to be bound by these Terms of Service and our Privacy Policy. If you do not agree, do not use the application.",
          "Relay Studio is designed as a single-owner, self-hosted publishing workspace. Only the authorized owner or designated administrator may access the workspace and connect social accounts."
        ]
      },
      {
        id: "platform-terms",
        heading: "2. Compliance with Connected Platform Terms",
        paragraphs: [
          "When connecting accounts and publishing content through Relay Studio, you also agree to comply with the applicable terms and policies of each third-party platform:"
        ],
        bullets: [
          "YouTube Terms of Service (https://www.youtube.com/t/terms) and Google Privacy Policy (https://policies.google.com/privacy).",
          "Meta Platform Terms, Facebook Terms of Service, and Instagram Terms of Use & Community Guidelines.",
          "TikTok Terms of Service and Community Guidelines."
        ]
      },
      {
        id: "content-ownership",
        heading: "3. Content Ownership & Responsibility",
        paragraphs: [
          "You retain all ownership rights to the videos, thumbnails, titles, captions, hashtags, and other content you upload through Relay Studio.",
          "You represent and warrant that you own or have all necessary licenses, permissions, music rights, and consents to upload, store, and publish your content on each selected platform.",
          "You are solely responsible for verifying titles, captions, privacy settings, scheduling times, AI-generated content labels, and paid-promotion disclosures before confirming publication."
        ]
      },
      {
        id: "ai-disclosures",
        heading: "4. AI Features & Disclosure Obligations",
        paragraphs: [
          "If you enable optional AI drafting features, outputs are generated by your configured third-party LLM provider and may contain inaccuracies or policy issues. You remain responsible for reviewing and editing all AI-generated text before publishing.",
          "You are responsible for accurately enabling synthetic/AI-generated media labels and sponsored/paid-promotion disclosures as required by YouTube, Meta, TikTok, and applicable law."
        ]
      },
      {
        id: "prohibited-use",
        heading: "5. Prohibited Use",
        paragraphs: ["You agree not to use Relay Studio to:"],
        bullets: [
          "Upload or distribute unlawful, infringing, harmful, deceptive, or spam content.",
          "Violate third-party platform rate limits, anti-automation rules, or community standards.",
          "Attempt to bypass authentication, access controls, encryption, or security safeguards.",
          "Misrepresent your identity, impersonate others, or connect accounts you are not authorized to manage."
        ]
      },
      {
        id: "availability-quotas",
        heading: "6. Service Availability & Third-Party APIs",
        paragraphs: [
          "Relay Studio relies on third-party services including YouTube, Instagram, Facebook, TikTok, Backblaze B2, PostgreSQL hosting, and optional LLM APIs. We do not control their uptime, API changes, review requirements, privacy restrictions, or quotas.",
          "Scheduled or queued posts may be delayed, rejected, kept private (for example, on unverified YouTube API projects), or fail due to expired tokens, platform outages, media validation limits, or hosting sleep schedules."
        ]
      },
      {
        id: "termination",
        heading: "7. Account Disconnection & Termination",
        paragraphs: [
          "You may stop using Relay Studio and disconnect your connected social accounts at any time through the Connections page or directly in each platform's security settings.",
          "The operator of a Relay Studio instance may suspend, reconfigure, or shut down the instance at any time."
        ]
      },
      {
        id: "warranties",
        heading: "8. Disclaimer of Warranties",
        paragraphs: [
          'Relay Studio is provided "as is" and "as available" without warranties of any kind, express or implied, including merchantability, fitness for a particular purpose, uninterrupted operation, or error-free publishing.'
        ]
      },
      {
        id: "liability",
        heading: "9. Limitation of Liability",
        paragraphs: [
          "To the maximum extent permitted by applicable law, the authors, contributors, and operator of Relay Studio shall not be liable for any indirect, incidental, consequential, special, or exemplary damages, including lost revenue, lost reach, duplicate or missed posts, account suspensions, or data loss arising from your use of the application or third-party APIs."
        ]
      },
      {
        id: "changes-contact",
        heading: "10. Changes to Terms & Contact",
        paragraphs: [
          "We may revise these Terms of Service from time to time by updating the effective date above. Continued use of Relay Studio after changes are posted constitutes acceptance of the updated Terms.",
          contactLine
        ]
      }
    ]
  };
}
