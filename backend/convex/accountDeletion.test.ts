/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const newTest = () => convexTest(schema, modules);
type T = ReturnType<typeof newTest>;

const device = { timeZone: "UTC", utcOffsetMinutes: 0 };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
  vi.stubEnv("ALLOW_DEV_SIGNIN", "true");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function signIn(t: T, name: string) {
  return await t.mutation(api.auth.signInDev, { name, ...device });
}

async function pair(t: T, a: string, b: string, timeframeDays = 30) {
  await t.mutation(api.couples.create, { sessionToken: a, timeframeDays });
  const invite = await t.query(api.couples.current, { sessionToken: a });
  await t.mutation(api.couples.join, { sessionToken: b, inviteCode: invite!.inviteCode });
  return invite!._id;
}

async function setup() {
  const t = newTest();
  await t.mutation(internal.seed.run, {});
  const alice = await signIn(t, "Alice");
  const bob = await signIn(t, "Bob");
  const coupleId = await pair(t, alice, bob);
  return { t, alice, bob, coupleId };
}

async function userId(t: T, token: string) {
  return (await t.query(api.users.me, { sessionToken: token }))!._id;
}

/** Sends `from`'s first action Nudge and has `to` complete it with a stored photo proof. */
async function playWithPhotoProof(t: T, from: string, to: string) {
  const hand = await t.query(api.cards.myHand, { sessionToken: from });
  const handId = hand.cards.find((c) => c.kind === "action")!.handId;
  await t.mutation(api.plays.playCard, { sessionToken: from, handId });
  const incoming = (await t.query(api.plays.inbox, { sessionToken: to })).incoming;
  const playId = incoming[0]!._id;
  const storageId = await t.run(async (ctx) => ctx.storage.store(new Blob(["jpeg-bytes"])));
  await t.mutation(api.plays.completeWithProof, {
    sessionToken: to,
    playId,
    proofType: "photo",
    proofStorageId: storageId,
  });
  return { playId, storageId };
}

async function coupleContent(t: T, coupleId: Id<"couples">) {
  return await t.run(async (ctx) => ({
    couple: await ctx.db.get("couples", coupleId),
    plays: await ctx.db
      .query("plays")
      .withIndex("by_couple", (q) => q.eq("coupleId", coupleId))
      .collect(),
    hands: await ctx.db
      .query("hands")
      .withIndex("by_couple_and_owner", (q) => q.eq("coupleId", coupleId))
      .collect(),
    customCards: await ctx.db
      .query("cards")
      .withIndex("by_couple_and_creator", (q) => q.eq("coupleId", coupleId))
      .collect(),
  }));
}

async function storageExists(t: T, storageId: Id<"_storage">) {
  return await t.run(async (ctx) => (await ctx.db.system.get("_storage", storageId)) !== null);
}

async function scheduledJobs(t: T) {
  return await t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
}

describe("deleteAccount data removal", () => {
  test("deletes proof files, plays, hands, and custom Nudges for the current season", async () => {
    const { t, alice, bob, coupleId } = await setup();
    await t.mutation(api.cards.createCustom, { sessionToken: alice, title: "Picnic", body: "Pack lunch." });
    const { storageId } = await playWithPhotoProof(t, alice, bob);

    const before = await coupleContent(t, coupleId);
    expect(before.plays.length).toBeGreaterThan(0);
    expect(before.hands.length).toBeGreaterThan(0);
    expect(before.customCards).toHaveLength(1);
    expect(await storageExists(t, storageId)).toBe(true);

    await t.mutation(api.users.deleteAccount, { sessionToken: alice });

    const after = await coupleContent(t, coupleId);
    expect(after.plays).toHaveLength(0);
    expect(after.hands).toHaveLength(0);
    expect(after.customCards).toHaveLength(0);
    expect(await storageExists(t, storageId)).toBe(false);
  });

  test("deletes content across current and archived prior seasons", async () => {
    const { t, alice, bob, coupleId: firstSeason } = await setup();
    await t.mutation(api.cards.createCustom, { sessionToken: bob, title: "Song", body: "Send a song." });
    const first = await playWithPhotoProof(t, alice, bob);

    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 7 });
    const secondSeason = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    expect(secondSeason).not.toBe(firstSeason);
    await t.mutation(api.cards.createCustom, { sessionToken: alice, title: "Walk", body: "Evening walk." });
    const second = await playWithPhotoProof(t, bob, alice);

    // Bob is playerB, so this also covers the by_playerB lookup.
    await t.mutation(api.users.deleteAccount, { sessionToken: bob });

    for (const coupleId of [firstSeason, secondSeason]) {
      const content = await coupleContent(t, coupleId);
      expect(content.plays).toHaveLength(0);
      expect(content.hands).toHaveLength(0);
      expect(content.customCards).toHaveLength(0);
      expect(content.couple?.deletedAt).toBeDefined();
      expect(content.couple?.status).toBe("ended");
    }
    expect(await storageExists(t, first.storageId)).toBe(false);
    expect(await storageExists(t, second.storageId)).toBe(false);

    // Seeded deck cards are shared and must survive.
    const seeded = await t.run(async (ctx) =>
      ctx.db
        .query("cards")
        .withIndex("by_couple_and_creator", (q) => q.eq("coupleId", undefined))
        .collect(),
    );
    expect(seeded.length).toBeGreaterThan(0);
  });

  test("cancels pending season timers on archived seasons", async () => {
    const { t, alice, bob } = await setup();
    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 7 });
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    const endJobId = (await t.run(async (ctx) => ctx.db.get("couples", coupleId)))!.endSeasonJobId!;

    await t.mutation(api.users.deleteAccount, { sessionToken: bob });

    const job = await t.run(async (ctx) => ctx.db.system.get("_scheduled_functions", endJobId));
    expect(job?.state.kind).toBe("canceled");
    const couple = await t.run(async (ctx) => ctx.db.get("couples", coupleId));
    expect(couple?.endSeasonJobId).toBeUndefined();
  });

  test("unpairs and notifies the partner, who keeps their account", async () => {
    const { t, alice, bob, coupleId } = await setup();
    const bobId = await userId(t, bob);

    await t.mutation(api.users.deleteAccount, { sessionToken: alice });

    expect(await t.query(api.users.me, { sessionToken: alice })).toBeNull();
    const bobMe = await t.query(api.users.me, { sessionToken: bob });
    expect(bobMe?._id).toBe(bobId);
    expect(bobMe?.coupleId).toBeUndefined();
    expect(await t.query(api.couples.current, { sessionToken: bob })).toBeNull();

    const couple = await t.run(async (ctx) => ctx.db.get("couples", coupleId));
    expect(couple?.deletedAt).toBeDefined();
    expect(couple?.status).toBe("ended");
    expect(couple?.endsAt).toBe(Date.now());

    const notification = (await scheduledJobs(t)).find((job) =>
      JSON.stringify(job.args).includes("Account deleted"),
    );
    expect(notification).toBeDefined();
    expect(JSON.stringify(notification!.args)).toContain(bobId);
    expect(JSON.stringify(notification!.args)).toContain("Alice deleted their account");

    // Bob can start fresh with someone new.
    const carol = await signIn(t, "Carol");
    await pair(t, bob, carol);
    expect((await t.query(api.couples.current, { sessionToken: bob }))?.status).toBe("active");
  });

  test("cancels a waiting invite and its custom Nudges", async () => {
    const t = newTest();
    await t.mutation(internal.seed.run, {});
    const alice = await signIn(t, "Alice");
    await t.mutation(api.couples.create, { sessionToken: alice, timeframeDays: 7 });
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    await t.mutation(api.cards.createCustom, { sessionToken: alice, title: "Note", body: "Leave a note." });
    expect((await coupleContent(t, coupleId)).customCards).toHaveLength(1);

    await t.mutation(api.users.deleteAccount, { sessionToken: alice });

    const after = await coupleContent(t, coupleId);
    expect(after.couple).toBeNull();
    expect(after.customCards).toHaveLength(0);
    expect(after.hands).toHaveLength(0);
  });

  test("leaves other couples' content untouched", async () => {
    const { t, alice } = await setup();
    const carol = await signIn(t, "Carol");
    const dave = await signIn(t, "Dave");
    const otherCouple = await pair(t, carol, dave);
    await t.mutation(api.cards.createCustom, { sessionToken: carol, title: "Tea", body: "Make tea." });
    const { storageId } = await playWithPhotoProof(t, carol, dave);

    await t.mutation(api.users.deleteAccount, { sessionToken: alice });

    const content = await coupleContent(t, otherCouple);
    expect(content.couple?.deletedAt).toBeUndefined();
    expect(content.couple?.status).toBe("active");
    expect(content.plays.length).toBeGreaterThan(0);
    expect(content.hands.length).toBeGreaterThan(0);
    expect(content.customCards).toHaveLength(1);
    expect(await storageExists(t, storageId)).toBe(true);
  });
});

describe("Sign in with Apple revocation", () => {
  test("upsertAppleUser stores and refreshes the Apple refresh token", async () => {
    const t = newTest();
    await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.sam",
      name: "Sam",
      appleRefreshToken: "refresh-1",
      ...device,
    });
    // A sign-in without a fresh token keeps the existing one.
    await t.mutation(internal.auth.upsertAppleUser, { appleSub: "apple.sam", ...device });
    const stored = async () =>
      t.run(async (ctx) =>
        ctx.db
          .query("users")
          .withIndex("by_appleSub", (q) => q.eq("appleSub", "apple.sam"))
          .unique(),
      );
    expect((await stored())?.appleRefreshToken).toBe("refresh-1");

    await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.sam",
      appleRefreshToken: "refresh-2",
      ...device,
    });
    expect((await stored())?.appleRefreshToken).toBe("refresh-2");
  });

  test("deleteAccount schedules an Apple token revoke when a refresh token is stored", async () => {
    const t = newTest();
    const token = await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.sam",
      name: "Sam",
      appleRefreshToken: "refresh-xyz",
      ...device,
    });

    await t.mutation(api.users.deleteAccount, { sessionToken: token });

    const revoke = (await scheduledJobs(t)).find((job) => job.name.includes("revokeToken"));
    expect(revoke).toBeDefined();
    expect(JSON.stringify(revoke!.args)).toContain("refresh-xyz");
    expect(await t.query(api.users.me, { sessionToken: token })).toBeNull();
  });

  test("deleteAccount skips revocation without a refresh token", async () => {
    const t = newTest();
    const token = await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.lee",
      name: "Lee",
      ...device,
    });

    await t.mutation(api.users.deleteAccount, { sessionToken: token });

    const revoke = (await scheduledJobs(t)).find((job) => job.name.includes("revokeToken"));
    expect(revoke).toBeUndefined();
  });
});
