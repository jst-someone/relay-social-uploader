import crypto from "node:crypto";

const VERSION_V1 = "v1";
const VERSION_V2 = "v2"; // v2 supports optional AAD binding
const IV_BYTES = 12;
const KEY_BYTES = 32;

export function parseEncryptionKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === KEY_BYTES) {
    return b64;
  }
  throw new Error(
    "TOKEN_ENC_KEY must be a 32-byte key encoded as 64 hex characters or 44 base64 characters."
  );
}

export function encryptToken(plaintext: string, rawKey: string, aad?: string): string {
  const key = parseEncryptionKey(rawKey);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, "utf8"));
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ver = aad ? VERSION_V2 : VERSION_V1;
  return `${ver}:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptWithSingleKey(payload: string, rawKey: string, aad?: string): string {
  const key = parseEncryptionKey(rawKey);
  const parts = payload.split(":");
  if (parts.length !== 4 || (parts[0] !== VERSION_V1 && parts[0] !== VERSION_V2)) {
    throw new Error("Invalid encrypted token format.");
  }
  const [ver, ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const data = Buffer.from(dataHex, "hex");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  if (ver === VERSION_V2 && aad) {
    decipher.setAAD(Buffer.from(aad, "utf8"));
  }
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * Decrypts a v1 or v2 token payload, trying the active key first and then any
 * comma-separated fallback keys in TOKEN_ENC_KEYS_OLD for zero-downtime key rotation.
 */
export function decryptToken(payload: string, rawKey: string, aad?: string): string {
  const legacyKeys = (process.env.TOKEN_ENC_KEYS_OLD || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  const candidates = [rawKey, ...legacyKeys];

  let lastErr: unknown = new Error("Decryption failed.");
  for (const candidate of candidates) {
    try {
      return decryptWithSingleKey(payload, candidate, aad);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Invalid encrypted token.");
}

export function keyFingerprint(rawKey: string): string {
  return sha256Hex(rawKey.trim()).slice(0, 8);
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = sha256Hex(a);
  const hb = sha256Hex(b);
  return crypto.timingSafeEqual(Buffer.from(ha, "hex"), Buffer.from(hb, "hex"));
}
