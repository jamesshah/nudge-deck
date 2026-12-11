export function apnsConfigured(): boolean {
  return Boolean(
    process.env.APNS_KEY_ID &&
      process.env.APNS_TEAM_ID &&
      process.env.APNS_PRIVATE_KEY &&
      process.env.APNS_TOPIC,
  );
}

/**
 * Convex env values often arrive with literal `\n`, lost newlines, or wrapping
 * quotes from a dashboard paste. Rebuild a PKCS#8 PEM OpenSSL can decode.
 */
export function normalizeApnsPrivateKey(raw: string): string {
  let key = raw.trim();
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1).trim();
  }
  key = key.replace(/\\n/g, "\n").replace(/\r\n?/g, "\n");

  const begin = "-----BEGIN PRIVATE KEY-----";
  const end = "-----END PRIVATE KEY-----";
  const beginAt = key.indexOf(begin);
  const endAt = key.indexOf(end);
  if (beginAt === -1 || endAt === -1 || endAt <= beginAt) {
    throw new Error(
      "APNS_PRIVATE_KEY must be the full .p8 PEM, including BEGIN/END PRIVATE KEY lines.",
    );
  }
  const body = key
    .slice(beginAt + begin.length, endAt)
    .replace(/[^A-Za-z0-9+/=]/g, "");
  if (!body) {
    throw new Error("APNS_PRIVATE_KEY is missing the base64 key body.");
  }
  const lines = body.match(/.{1,64}/g) ?? [body];
  return `${begin}\n${lines.join("\n")}\n${end}\n`;
}

/** Apple accepts provider tokens for up to 60 minutes; refresh every 45 minutes. */
export const APNS_TOKEN_TTL_MS = 45 * 60 * 1000;

export type ApnsCredentials = {
  teamId: string;
  keyId: string;
  normalizedPem: string;
};

type CachedApnsToken = {
  cacheKey: string;
  token: string;
  issuedAtMs: number;
};

export type ApnsTokenCache = {
  getOrMint(
    creds: ApnsCredentials,
    mint: (creds: ApnsCredentials, nowMs: number) => string,
    nowMs?: number,
  ): string;
  clear(): void;
};

export function createApnsTokenCache(ttlMs: number = APNS_TOKEN_TTL_MS): ApnsTokenCache {
  let cached: CachedApnsToken | null = null;

  return {
    getOrMint(
      creds: ApnsCredentials,
      mint: (creds: ApnsCredentials, nowMs: number) => string,
      nowMs: number = Date.now(),
    ): string {
      const cacheKey = `${creds.teamId}\0${creds.keyId}\0${creds.normalizedPem}`;
      if (
        cached &&
        cached.cacheKey === cacheKey &&
        nowMs >= cached.issuedAtMs &&
        nowMs - cached.issuedAtMs < ttlMs
      ) {
        return cached.token;
      }
      const token = mint(creds, nowMs);
      cached = { cacheKey, token, issuedAtMs: nowMs };
      return token;
    },
    clear(): void {
      cached = null;
    },
  };
}

const INVALID_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);

export function isInvalidApnsTokenResponse(status: number, body: string): boolean {
  if (status === 410) return true;
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    if (typeof parsed.reason === "string" && INVALID_TOKEN_REASONS.has(parsed.reason)) {
      return true;
    }
  } catch {
    // Fall back to substring matching if APNs returned a non-JSON body.
  }
  return (
    body.includes("BadDeviceToken") ||
    body.includes("DeviceTokenNotForTopic") ||
    body.includes("Unregistered")
  );
}
