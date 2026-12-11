"use node";

import { createPrivateKey, sign } from "node:crypto";
import http2 from "node:http2";
import { v } from "convex/values";
import {
  type ApnsCredentials,
  createApnsTokenCache,
  isInvalidApnsTokenResponse,
  normalizeApnsPrivateKey,
} from "./lib/apnsConfig";
import { internalAction } from "./_generated/server";

const HOSTS = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
} as const;

const APNS_REQUEST_TIMEOUT_MS = 15_000;

const tokenCache = createApnsTokenCache();

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function mintProviderToken(creds: ApnsCredentials, nowMs: number): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: creds.keyId }));
  const claims = base64url(JSON.stringify({ iss: creds.teamId, iat: Math.floor(nowMs / 1000) }));
  const signingInput = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: createPrivateKey(creds.normalizedPem),
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64url(signature)}`;
}

function providerToken(): string {
  const keyId = process.env.APNS_KEY_ID!;
  const teamId = process.env.APNS_TEAM_ID!;
  const normalizedPem = normalizeApnsPrivateKey(process.env.APNS_PRIVATE_KEY!);
  return tokenCache.getOrMint({ teamId, keyId, normalizedPem }, mintProviderToken);
}

function sendOne(
  session: http2.ClientHttp2Session,
  jwt: string,
  deviceToken: string,
  payload: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    if (session.destroyed || session.closed) {
      reject(new Error("APNs HTTP/2 session is closed"));
      return;
    }

    const req = session.request({
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": process.env.APNS_TOPIC!,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });

    let settled = false;
    let status = 0;
    let body = "";

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      req.setTimeout(0);
      fn();
    };

    req.setTimeout(APNS_REQUEST_TIMEOUT_MS, () => {
      finish(() => {
        req.close(http2.constants.NGHTTP2_CANCEL);
        reject(new Error(`APNs request timed out after ${APNS_REQUEST_TIMEOUT_MS}ms`));
      });
    });

    req.setEncoding("utf8");
    req.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
    });
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => finish(() => resolve({ status, body })));
    req.on("error", (error) => finish(() => reject(error)));
    req.on("close", () => {
      finish(() => reject(new Error(`APNs stream closed unexpectedly (rstCode=${req.rstCode})`)));
    });
    req.end(payload);
  });
}

/** Returns the device tokens APNs reported as no longer valid. */
export const send = internalAction({
  args: {
    devices: v.array(
      v.object({
        apnsToken: v.string(),
        environment: v.union(v.literal("sandbox"), v.literal("production")),
      }),
    ),
    title: v.string(),
    body: v.string(),
    badge: v.number(),
    screen: v.optional(
      v.union(v.literal("inbox"), v.literal("deck"), v.literal("recap"), v.literal("timeline")),
    ),
    playId: v.optional(v.id("plays")),
  },
  returns: v.array(v.string()),
  handler: async (_ctx, args) => {
    const jwt = providerToken();
    const payload = JSON.stringify({
      aps: {
        alert: { title: args.title, body: args.body },
        sound: "default",
        badge: args.badge,
      },
      ...(args.screen ? { screen: args.screen } : {}),
      ...(args.playId ? { playId: args.playId } : {}),
    });
    const invalid: string[] = [];

    for (const environment of ["sandbox", "production"] as const) {
      const devices = args.devices.filter((d) => d.environment === environment);
      if (devices.length === 0) continue;
      const session = http2.connect(HOSTS[environment]);
      let sessionError: Error | null = null;
      session.on("error", (error) => {
        sessionError = error;
        console.error(`APNs ${environment} HTTP/2 session error:`, error);
      });
      try {
        for (const device of devices) {
          if (sessionError || session.destroyed || session.closed) {
            console.error(
              `APNs ${environment} HTTP/2 session closed; skipping remaining devices`,
              sessionError ?? undefined,
            );
            break;
          }
          try {
            const { status, body } = await sendOne(session, jwt, device.apnsToken, payload);
            if (isInvalidApnsTokenResponse(status, body)) {
              invalid.push(device.apnsToken);
            } else if (status !== 200) {
              if (
                status === 403 &&
                (body.includes("ExpiredProviderToken") || body.includes("InvalidProviderToken"))
              ) {
                tokenCache.clear();
              }
              console.error(
                `APNs ${status} for ${environment} device: ${body || "(empty body)"}`,
              );
            }
          } catch (error) {
            console.error(`APNs ${environment} request failed:`, error);
          }
        }
      } finally {
        if (!session.closed && !session.destroyed) {
          session.close();
        }
      }
    }
    return invalid;
  },
});
