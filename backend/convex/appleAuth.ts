"use node";

import { createPrivateKey, sign } from "node:crypto";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";

const APPLE_ISSUER = "https://appleid.apple.com";
const TOKEN_URL = `${APPLE_ISSUER}/auth/token`;
const REVOKE_URL = `${APPLE_ISSUER}/auth/revoke`;
/** Apple allows up to ~6 months; a short-lived secret per request is plenty. */
const CLIENT_SECRET_TTL_SECONDS = 10 * 60;

let warnedMissingConfig = false;

type AppleClientConfig = {
  teamId: string;
  keyId: string;
  privateKey: string;
  clientId: string;
};

function appleClientConfig(): AppleClientConfig | null {
  const teamId = process.env.APPLE_TEAM_ID;
  const keyId = process.env.APPLE_KEY_ID;
  const privateKey = process.env.APPLE_PRIVATE_KEY;
  if (!teamId || !keyId || !privateKey) return null;
  return {
    teamId,
    keyId,
    privateKey,
    clientId: process.env.APPLE_BUNDLE_ID ?? "com.jamesshah.nudgedeck",
  };
}

function warnMissingConfigOnce(context: string): void {
  if (warnedMissingConfig) return;
  warnedMissingConfig = true;
  console.warn(
    `Sign in with Apple ${context} skipped: set APPLE_TEAM_ID, APPLE_KEY_ID, and APPLE_PRIVATE_KEY to enable token exchange and revocation.`,
  );
}

/**
 * Convex env values often arrive with literal `\n`, lost newlines, or wrapping
 * quotes from a dashboard paste. Rebuild a PKCS#8 PEM OpenSSL can decode.
 */
function normalizeApplePrivateKey(raw: string): string {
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
      "APPLE_PRIVATE_KEY must be the full .p8 PEM, including BEGIN/END PRIVATE KEY lines.",
    );
  }
  const body = key
    .slice(beginAt + begin.length, endAt)
    .replace(/[^A-Za-z0-9+/=]/g, "");
  if (!body) {
    throw new Error("APPLE_PRIVATE_KEY is missing the base64 key body.");
  }
  const lines = body.match(/.{1,64}/g) ?? [body];
  return `${begin}\n${lines.join("\n")}\n${end}\n`;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** ES256 client secret JWT for Apple's token and revoke endpoints. */
function clientSecret(config: AppleClientConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "ES256", kid: config.keyId }));
  const claims = base64url(
    JSON.stringify({
      iss: config.teamId,
      iat: now,
      exp: now + CLIENT_SECRET_TTL_SECONDS,
      aud: APPLE_ISSUER,
      sub: config.clientId,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: createPrivateKey(normalizeApplePrivateKey(config.privateKey)),
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64url(signature)}`;
}

async function postForm(url: string, fields: Record<string, string>): Promise<Response> {
  return await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

/**
 * Trades the one-time authorization code from the iOS credential for a refresh
 * token we can later revoke. Never throws: sign-in must not depend on it.
 */
export const exchangeAuthorizationCode = internalAction({
  args: { authorizationCode: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: async (_ctx, { authorizationCode }) => {
    const config = appleClientConfig();
    if (!config) {
      warnMissingConfigOnce("token exchange");
      return null;
    }
    try {
      const response = await postForm(TOKEN_URL, {
        client_id: config.clientId,
        client_secret: clientSecret(config),
        code: authorizationCode,
        grant_type: "authorization_code",
      });
      if (!response.ok) {
        console.error(`Apple token exchange failed (${response.status}): ${await response.text()}`);
        return null;
      }
      const body = (await response.json()) as { refresh_token?: unknown };
      return typeof body.refresh_token === "string" ? body.refresh_token : null;
    } catch (error) {
      console.error("Apple token exchange errored", error);
      return null;
    }
  },
});

/** Revokes a Sign in with Apple refresh token (App Store Guideline 5.1.1(v)). */
export const revokeToken = internalAction({
  args: { refreshToken: v.string() },
  returns: v.null(),
  handler: async (_ctx, { refreshToken }) => {
    const config = appleClientConfig();
    if (!config) {
      warnMissingConfigOnce("token revocation");
      return null;
    }
    try {
      const response = await postForm(REVOKE_URL, {
        client_id: config.clientId,
        client_secret: clientSecret(config),
        token: refreshToken,
        token_type_hint: "refresh_token",
      });
      if (!response.ok) {
        console.error(`Apple token revoke failed (${response.status}): ${await response.text()}`);
      }
    } catch (error) {
      console.error("Apple token revoke errored", error);
    }
    return null;
  },
});
