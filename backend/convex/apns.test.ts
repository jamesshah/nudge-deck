import { describe, expect, test, vi } from "vitest";
import {
  APNS_TOKEN_TTL_MS,
  type ApnsCredentials,
  createApnsTokenCache,
  isInvalidApnsTokenResponse,
} from "./lib/apnsConfig";

const BASE_CREDS: ApnsCredentials = {
  teamId: "TEAM123456",
  keyId: "KEY1234567",
  normalizedPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
};

describe("APNs provider token cache", () => {
  test("reuses the cached JWT within the 45-minute TTL", () => {
    const cache = createApnsTokenCache();
    let counter = 0;
    const mint = vi.fn((_creds: ApnsCredentials, nowMs: number) => `jwt-${++counter}-${nowMs}`);
    const t0 = Date.parse("2026-06-01T12:00:00Z");

    const first = cache.getOrMint(BASE_CREDS, mint, t0);
    const mid = cache.getOrMint(BASE_CREDS, mint, t0 + 20 * 60 * 1000);
    const justBeforeExpiry = cache.getOrMint(BASE_CREDS, mint, t0 + APNS_TOKEN_TTL_MS - 1);

    expect(first).toBe(mid);
    expect(first).toBe(justBeforeExpiry);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  test("regenerates the JWT once the TTL expires and reuses the refreshed token", () => {
    const cache = createApnsTokenCache();
    let counter = 0;
    const mint = vi.fn((_creds: ApnsCredentials, nowMs: number) => `jwt-${++counter}-${nowMs}`);
    const t0 = Date.parse("2026-06-01T12:00:00Z");

    const first = cache.getOrMint(BASE_CREDS, mint, t0);
    const atExpiry = cache.getOrMint(BASE_CREDS, mint, t0 + APNS_TOKEN_TTL_MS);
    const afterRefresh = cache.getOrMint(BASE_CREDS, mint, t0 + APNS_TOKEN_TTL_MS + 10_000);

    expect(atExpiry).not.toBe(first);
    expect(afterRefresh).toBe(atExpiry);
    expect(mint).toHaveBeenCalledTimes(2);
  });

  test("invalidates the cached JWT when teamId, keyId, or PEM changes", () => {
    const cache = createApnsTokenCache();
    let counter = 0;
    const mint = vi.fn((creds: ApnsCredentials) => `jwt-${++counter}-${creds.teamId}-${creds.keyId}`);
    const t0 = Date.parse("2026-06-01T12:00:00Z");

    const t1 = cache.getOrMint(BASE_CREDS, mint, t0);
    const t2 = cache.getOrMint({ ...BASE_CREDS, teamId: "TEAM999999" }, mint, t0 + 1000);
    const t3 = cache.getOrMint(
      { ...BASE_CREDS, teamId: "TEAM999999", keyId: "KEY9999999" },
      mint,
      t0 + 2000,
    );
    const t4 = cache.getOrMint(
      {
        ...BASE_CREDS,
        teamId: "TEAM999999",
        keyId: "KEY9999999",
        normalizedPem: "-----BEGIN PRIVATE KEY-----\nBBBB\n-----END PRIVATE KEY-----\n",
      },
      mint,
      t0 + 3000,
    );

    expect(new Set([t1, t2, t3, t4]).size).toBe(4);
    expect(mint).toHaveBeenCalledTimes(4);
  });

  test("clear() forces a fresh token on the next call", () => {
    const cache = createApnsTokenCache();
    let counter = 0;
    const mint = vi.fn(() => `jwt-${++counter}`);
    const t0 = Date.parse("2026-06-01T12:00:00Z");

    const first = cache.getOrMint(BASE_CREDS, mint, t0);
    cache.clear();
    const second = cache.getOrMint(BASE_CREDS, mint, t0 + 1000);

    expect(second).not.toBe(first);
    expect(mint).toHaveBeenCalledTimes(2);
  });
});

describe("APNs invalid-token classification", () => {
  test("treats 410 and 400 invalid-token reasons as invalid device tokens", () => {
    expect(isInvalidApnsTokenResponse(410, '{"reason":"Unregistered"}')).toBe(true);
    expect(isInvalidApnsTokenResponse(410, "")).toBe(true);
    expect(isInvalidApnsTokenResponse(400, '{"reason":"BadDeviceToken"}')).toBe(true);
    expect(isInvalidApnsTokenResponse(400, '{"reason":"DeviceTokenNotForTopic"}')).toBe(true);
    expect(isInvalidApnsTokenResponse(400, '{"reason":"Unregistered"}')).toBe(true);
    expect(isInvalidApnsTokenResponse(400, "BadDeviceToken")).toBe(true);
  });

  test("does not classify success or transient/unrelated APNs errors as invalid device tokens", () => {
    expect(isInvalidApnsTokenResponse(200, "")).toBe(false);
    expect(isInvalidApnsTokenResponse(400, '{"reason":"PayloadTooLarge"}')).toBe(false);
    expect(isInvalidApnsTokenResponse(403, '{"reason":"ExpiredProviderToken"}')).toBe(false);
    expect(isInvalidApnsTokenResponse(429, '{"reason":"TooManyProviderTokenUpdates"}')).toBe(false);
    expect(isInvalidApnsTokenResponse(500, '{"reason":"InternalServerError"}')).toBe(false);
  });
});
