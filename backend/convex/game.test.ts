/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  DAY_MS,
  deliveryTime,
  endingSoonLeadMs,
  HOUR_MS,
  isInQuietHours,
  nextReminderTime,
} from "./lib/rules";
import schema from "./schema";
import { apnsConfigured, normalizeApnsPrivateKey } from "./lib/apnsConfig";
import { SEED_CARDS } from "./seedData";

const modules = import.meta.glob("./**/*.ts");

type T = ReturnType<typeof convexTest>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
  vi.stubEnv("ALLOW_DEV_SIGNIN", "true");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function setupCouple(opts: { bobOffset?: number; bobTimeZone?: string; timeframeDays?: number } = {}) {
  const t = convexTest(schema, modules);
  await t.mutation(internal.seed.run, {});
  const alice = await t.mutation(api.auth.signInDev, {
    name: "Alice",
    timeZone: "Europe/London",
    utcOffsetMinutes: 0,
  });
  const bob = await t.mutation(api.auth.signInDev, {
    name: "Bob",
    timeZone: opts.bobTimeZone ?? "UTC",
    utcOffsetMinutes: opts.bobOffset ?? 0,
  });
  await t.mutation(api.couples.create, {
    sessionToken: alice,
    timeframeDays: opts.timeframeDays ?? 30,
  });
  const invite = await t.query(api.couples.current, { sessionToken: alice });
  await t.mutation(api.couples.join, {
    sessionToken: bob,
    inviteCode: ` ${invite!.inviteCode.toLowerCase()} `,
  });
  return { t, alice, bob };
}

async function hand(t: T, token: string) {
  return await t.query(api.cards.myHand, { sessionToken: token });
}

async function actionCard(t: T, token: string, index = 0) {
  const cards = (await hand(t, token)).cards.filter((c) => c.kind === "action");
  return cards[index]!.handId;
}

async function counterCard(t: T, token: string) {
  return (await hand(t, token)).cards.find((c) => c.kind === "counter")!.handId;
}

async function incoming(t: T, token: string) {
  return (await t.query(api.plays.inbox, { sessionToken: token })).incoming;
}

async function play(t: T, token: string, handId: Id<"hands">, stackedOnPlayId?: Id<"plays">) {
  await t.mutation(api.plays.playCard, { sessionToken: token, handId, stackedOnPlayId });
}

describe("deck and pairing", () => {
  test("seed has an original 60-card deck with counters and is idempotent", async () => {
    expect(SEED_CARDS).toHaveLength(60);
    expect(SEED_CARDS.filter((c) => c.kind === "counter")).toHaveLength(6);
    expect(new Set(SEED_CARDS.map((c) => c.slug)).size).toBe(60);

    const t = convexTest(schema, modules);
    expect(await t.mutation(internal.seed.run, {})).toEqual({ inserted: 60, updated: 0 });
    expect(await t.mutation(internal.seed.run, {})).toEqual({ inserted: 0, updated: 60 });
  });

  test("joining deals each player a unique half of the deck", async () => {
    const { t, alice, bob } = await setupCouple();
    const a = await hand(t, alice);
    const b = await hand(t, bob);
    expect(a.cards).toHaveLength(30);
    expect(b.cards).toHaveLength(30);
    expect(a.cards.filter((c) => c.kind === "counter")).toHaveLength(3);
    expect(b.cards.filter((c) => c.kind === "counter")).toHaveLength(3);
    const aIds = new Set(a.cards.map((c) => c.cardId));
    expect(b.cards.some((c) => aIds.has(c.cardId))).toBe(false);

    const couple = await t.query(api.couples.current, { sessionToken: bob });
    expect(couple?.status).toBe("active");
    expect(couple?.partner?.name).toBe("Alice");
    expect(couple?.endsAt).toBe(Date.now() + 30 * 24 * 60 * 60 * 1000);
  });

  test("invalid sessions are rejected and me() returns null", async () => {
    const t = convexTest(schema, modules);
    expect(await t.query(api.users.me, { sessionToken: "nope" })).toBeNull();
    await expect(t.query(api.cards.myHand, { sessionToken: "nope" })).rejects.toThrow(/session/);
  });
});

describe("dev sign-in", () => {
  const args = { name: "Casey", timeZone: "UTC", utcOffsetMinutes: 0 };

  test("works when ALLOW_DEV_SIGNIN=true", async () => {
    const t = convexTest(schema, modules);
    const token = await t.mutation(api.auth.signInDev, args);
    expect((await t.query(api.users.me, { sessionToken: token }))?.name).toBe("Casey");
  });

  test.each([undefined, "false", "1"])("is rejected when ALLOW_DEV_SIGNIN is %s", async (value) => {
    if (value === undefined) delete process.env.ALLOW_DEV_SIGNIN;
    else vi.stubEnv("ALLOW_DEV_SIGNIN", value);
    const t = convexTest(schema, modules);
    await expect(t.mutation(api.auth.signInDev, args)).rejects.toThrow(/turned off/);
  });
});

describe("apple sign-in names", () => {
  const device = { timeZone: "UTC", utcOffsetMinutes: 0 };

  test("stores the provided name on first sign-in", async () => {
    const t = convexTest(schema, modules);
    const token = await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.jamie",
      name: "Jamie",
      ...device,
    });
    expect((await t.query(api.users.me, { sessionToken: token }))?.name).toBe("Jamie");
  });

  test("upgrades the Player placeholder without overwriting a chosen name", async () => {
    const t = convexTest(schema, modules);
    const placeholder = await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.alex",
      ...device,
    });
    expect((await t.query(api.users.me, { sessionToken: placeholder }))?.name).toBe("Player");

    const upgraded = await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.alex",
      name: "Alex",
      ...device,
    });
    expect((await t.query(api.users.me, { sessionToken: upgraded }))?.name).toBe("Alex");

    const again = await t.mutation(internal.auth.upsertAppleUser, {
      appleSub: "apple.alex",
      name: "ShouldNotOverwrite",
      ...device,
    });
    expect((await t.query(api.users.me, { sessionToken: again }))?.name).toBe("Alex");
  });
});

describe("rules", () => {
  test("every card is single use", async () => {
    const { t, alice, bob } = await setupCouple();
    const handId = await actionCard(t, alice);
    await play(t, alice, handId);
    expect((await hand(t, alice)).cards.some((c) => c.handId === handId)).toBe(false);

    const [p] = await incoming(t, bob);
    await t.mutation(api.plays.completeWithProof, {
      sessionToken: bob,
      playId: p!._id,
      proofType: "text",
      proofText: "Done!",
    });
    await t.mutation(api.plays.acceptProof, { sessionToken: alice, playId: p!._id });

    await expect(play(t, alice, handId)).rejects.toThrow(/single use/);
  });

  test("you can't play a second card before your partner responds", async () => {
    const { t, alice, bob } = await setupCouple();
    await play(t, alice, await actionCard(t, alice, 0));
    await expect(play(t, alice, await actionCard(t, alice, 0))).rejects.toThrow(
      /chance to respond/,
    );

    const [p] = await incoming(t, bob);
    await t.mutation(api.plays.completeWithProof, {
      sessionToken: bob,
      playId: p!._id,
      proofType: "text",
      proofText: "On it",
    });
    await play(t, alice, await actionCard(t, alice, 0));
    const states = (await incoming(t, bob)).map((x) => x.state).sort();
    expect(states).toEqual(["pending", "proofSubmitted"]);
  });

  test("cards stack on each other without cancelling", async () => {
    const { t, alice, bob } = await setupCouple();
    await play(t, alice, await actionCard(t, alice));
    const [base] = await incoming(t, bob);

    await expect(play(t, alice, await actionCard(t, alice), base!._id)).rejects.toThrow(
      /only stack on a Nudge your person sent you/,
    );

    await play(t, bob, await actionCard(t, bob), base!._id);

    const bobIncoming = await incoming(t, bob);
    expect(bobIncoming).toHaveLength(1);
    expect(bobIncoming[0]!.state).toBe("pending");

    const [stack] = await incoming(t, alice);
    expect(stack!.stackedOnPlayId).toBe(base!._id);
    expect(stack!.stackedOnTitle).toBe(base!.title);
  });

  test("stacking requires the base card to still be in play", async () => {
    const { t, alice, bob } = await setupCouple();
    await play(t, alice, await actionCard(t, alice));
    const [base] = await incoming(t, bob);
    await t.mutation(api.plays.refuse, { sessionToken: bob, playId: base!._id });
    await expect(play(t, bob, await actionCard(t, bob), base!._id)).rejects.toThrow(
      /still in play/,
    );
  });

  test("counter cards knock a played card out of the game", async () => {
    const { t, alice, bob } = await setupCouple();
    await expect(play(t, alice, await counterCard(t, alice))).rejects.toThrow(
      /Counters can only be used/,
    );

    await play(t, alice, await actionCard(t, alice));
    const [target] = await incoming(t, bob);

    await expect(
      t.mutation(api.plays.counter, {
        sessionToken: bob,
        handId: await actionCard(t, bob),
        targetPlayId: target!._id,
      }),
    ).rejects.toThrow(/Only counter Nudges/);

    const counterHandId = await counterCard(t, bob);
    await t.mutation(api.plays.counter, {
      sessionToken: bob,
      handId: counterHandId,
      targetPlayId: target!._id,
    });

    expect(await incoming(t, bob)).toHaveLength(0);
    const timeline = await t.query(api.plays.timeline, { sessionToken: alice });
    expect(timeline.find((p) => p._id === target!._id)?.state).toBe("countered");
    const counterPlay = timeline.find((p) => p.kind === "counter");
    expect(counterPlay?.counteredTitle).toBe(target!.title);
    expect((await hand(t, bob)).cards.some((c) => c.handId === counterHandId)).toBe(false);

    await expect(
      t.mutation(api.plays.counter, {
        sessionToken: bob,
        handId: await counterCard(t, bob),
        targetPlayId: target!._id,
      }),
    ).rejects.toThrow(/already been answered/);

    // The sender's card is resolved, so they can play again.
    await play(t, alice, await actionCard(t, alice));
  });

  test("refusing a card lets the sender steal one from your hand", async () => {
    const { t, alice, bob } = await setupCouple();
    await play(t, alice, await actionCard(t, alice));
    const [p] = await incoming(t, bob);

    await t.mutation(api.plays.refuse, { sessionToken: bob, playId: p!._id });

    const a = await hand(t, alice);
    const b = await hand(t, bob);
    expect(a.cards).toHaveLength(30);
    expect(b.cards).toHaveLength(29);
    const stolen = a.cards.find((c) => c.stolenFromName === "Bob");
    expect(stolen).toBeDefined();

    const timeline = await t.query(api.plays.timeline, { sessionToken: bob });
    expect(timeline[0]!.state).toBe("refused");
    expect(timeline[0]!.stolenCardTitle).toBe(stolen!.title);

    if (stolen!.kind === "action") {
      await play(t, alice, stolen!.handId);
      expect((await incoming(t, bob))[0]!.title).toBe(stolen!.title);
    }

    const recap = await t.query(api.couples.recap, { sessionToken: alice });
    const aliceStats = recap!.players.find((s) => s.name === "Alice")!;
    const bobStats = recap!.players.find((s) => s.name === "Bob")!;
    expect(aliceStats.cardsStolen).toBe(1);
    expect(aliceStats.refusedByPartner).toBe(1);
    expect(bobStats.refused).toBe(1);
  });

  test("recap puts the partner left and signed-in player right for both players", async () => {
    const { t, alice, bob } = await setupCouple();
    const asAlice = await t.query(api.couples.recap, { sessionToken: alice });
    const asBob = await t.query(api.couples.recap, { sessionToken: bob });
    expect(asAlice!.players.map((p) => p.name)).toEqual(["Bob", "Alice"]);
    expect(asBob!.players.map((p) => p.name)).toEqual(["Alice", "Bob"]);
  });

  test("proof must be attached and accepted by the sender", async () => {
    const { t, alice, bob } = await setupCouple();
    await play(t, alice, await actionCard(t, alice));
    const [p] = await incoming(t, bob);

    await expect(
      t.mutation(api.plays.completeWithProof, {
        sessionToken: bob,
        playId: p!._id,
        proofType: "text",
        proofText: "   ",
      }),
    ).rejects.toThrow(/short note/);
    await expect(
      t.mutation(api.plays.completeWithProof, {
        sessionToken: bob,
        playId: p!._id,
        proofType: "photo",
        proofText: null,
        proofStorageId: null,
      }),
    ).rejects.toThrow(/Attach a photo/);

    const oversized = await t.run(async (ctx) =>
      ctx.storage.store(new Blob([new Uint8Array(3 * 1024 * 1024 + 1)])),
    );
    await expect(
      t.mutation(api.plays.completeWithProof, {
        sessionToken: bob,
        playId: p!._id,
        proofType: "photo",
        proofStorageId: oversized,
      }),
    ).rejects.toThrow(/under 3 MB/);

    const storageId = await t.run(async (ctx) => ctx.storage.store(new Blob(["jpeg-bytes"])));
    await t.mutation(api.plays.completeWithProof, {
      sessionToken: bob,
      playId: p!._id,
      proofType: "photo",
      proofStorageId: storageId,
    });

    const review = (await t.query(api.plays.inbox, { sessionToken: alice })).toReview;
    expect(review).toHaveLength(1);
    expect(review[0]!.proofType).toBe("photo");
    expect(review[0]!.proofUrl).toBeTruthy();

    await expect(
      t.mutation(api.plays.acceptProof, { sessionToken: bob, playId: p!._id }),
    ).rejects.toThrow(/Only the person who sent/);

    await t.mutation(api.plays.rejectProof, {
      sessionToken: alice,
      playId: p!._id,
      note: "Show the whole view!",
    });
    const retry = (await incoming(t, bob))[0]!;
    expect(retry.state).toBe("pending");
    expect(retry.proofRejectedNote).toBe("Show the whole view!");

    await t.mutation(api.plays.completeWithProof, {
      sessionToken: bob,
      playId: p!._id,
      proofType: "text",
      proofText: "Here's the whole view",
    });
    await t.mutation(api.plays.acceptProof, { sessionToken: alice, playId: p!._id });
    const timeline = await t.query(api.plays.timeline, { sessionToken: bob });
    expect(timeline[0]!.state).toBe("completed");
    expect(timeline[0]!.proofRejectedNote).toBeUndefined();
  });

  test("cards played during quiet hours are delivered when they end", async () => {
    // Bob is UTC-5 with quiet hours 22:00-07:00 local.
    const { t, alice, bob } = await setupCouple({
      bobOffset: -300,
      bobTimeZone: "America/New_York",
    });
    await t.mutation(api.users.setQuietHours, {
      sessionToken: bob,
      startMinutes: 22 * 60,
      endMinutes: 7 * 60,
    });

    // 04:30 UTC = 23:30 for Bob.
    vi.setSystemTime(new Date("2026-01-11T04:30:00Z"));
    await play(t, alice, await actionCard(t, alice));

    expect(await incoming(t, bob)).toHaveLength(0);
    expect(await t.query(api.plays.timeline, { sessionToken: bob })).toHaveLength(0);
    const [scheduled] = await t.query(api.plays.timeline, { sessionToken: alice });
    expect(scheduled!.delivered).toBe(false);
    // 07:00 for Bob = 12:00 UTC.
    expect(scheduled!.deliverAt).toBe(Date.parse("2026-01-11T12:00:00Z"));

    vi.advanceTimersByTime(7.5 * 60 * 60 * 1000 - 1000);
    await t.finishInProgressScheduledFunctions();
    expect(await incoming(t, bob)).toHaveLength(0);

    vi.advanceTimersByTime(1000);
    await t.finishInProgressScheduledFunctions();
    const delivered = await incoming(t, bob);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.delivered).toBe(true);
    expect(await t.query(api.plays.timeline, { sessionToken: bob })).toHaveLength(1);
  });

  test("the target can't respond to a card that hasn't been delivered", async () => {
    const { t, alice, bob } = await setupCouple();
    await t.mutation(api.users.setQuietHours, { sessionToken: bob, startMinutes: 0, endMinutes: 1439 });
    await play(t, alice, await actionCard(t, alice));
    const [scheduled] = await t.query(api.plays.timeline, { sessionToken: alice });
    await expect(
      t.mutation(api.plays.refuse, { sessionToken: bob, playId: scheduled!._id }),
    ).rejects.toThrow(/hasn't been delivered/);
  });

  test("unpair cancels endSeason and pending quiet-hours delivery jobs", async () => {
    const { t, alice, bob } = await setupCouple({
      bobOffset: -300,
      bobTimeZone: "America/New_York",
    });
    await t.mutation(api.users.setQuietHours, {
      sessionToken: bob,
      startMinutes: 22 * 60,
      endMinutes: 7 * 60,
    });
    vi.setSystemTime(new Date("2026-01-11T04:30:00Z"));
    await play(t, alice, await actionCard(t, alice));
    const [held] = await t.query(api.plays.timeline, { sessionToken: alice });
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    const before = await t.run(async (ctx) => {
      const couple = await ctx.db.get("couples", coupleId);
      const playRow = await ctx.db.get("plays", held!._id);
      return {
        endSeasonJobId: couple!.endSeasonJobId!,
        deliverJobId: playRow!.deliverJobId!,
      };
    });
    expect(before.endSeasonJobId).toBeDefined();
    expect(before.deliverJobId).toBeDefined();

    await t.mutation(api.couples.unpair, { sessionToken: alice });

    const after = await t.run(async (ctx) => {
      const couple = await ctx.db.get("couples", coupleId);
      const playRow = await ctx.db.get("plays", held!._id);
      const endJob = await ctx.db.system.get("_scheduled_functions", before.endSeasonJobId);
      const deliverJob = await ctx.db.system.get("_scheduled_functions", before.deliverJobId);
      return {
        coupleEndJobId: couple?.endSeasonJobId,
        playDeliverJobId: playRow?.deliverJobId,
        playDelivered: playRow?.delivered,
        endJobState: endJob?.state.kind,
        deliverJobState: deliverJob?.state.kind,
      };
    });
    expect(after.coupleEndJobId).toBeUndefined();
    expect(after.playDeliverJobId).toBeUndefined();
    expect(after.playDelivered).toBe(false);
    expect(after.endJobState).toBe("canceled");
    expect(after.deliverJobState).toBe("canceled");

    vi.advanceTimersByTime(8 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    const playRow = await t.run(async (ctx) => ctx.db.get("plays", held!._id));
    expect(playRow?.delivered).toBe(false);
  });

  test("startNewSeason cancels the previous endSeason timer", async () => {
    const { t, alice, bob } = await setupCouple();
    const oldId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    const oldJobId = await t.run(async (ctx) => (await ctx.db.get("couples", oldId))!.endSeasonJobId!);
    expect(oldJobId).toBeDefined();

    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 180 });
    const newId = (await t.query(api.couples.current, { sessionToken: bob }))!._id;
    expect(newId).not.toBe(oldId);

    const after = await t.run(async (ctx) => {
      const old = await ctx.db.get("couples", oldId);
      const neu = await ctx.db.get("couples", newId);
      const oldJob = await ctx.db.system.get("_scheduled_functions", oldJobId);
      return {
        oldStatus: old?.status,
        oldJobId: old?.endSeasonJobId,
        oldJobState: oldJob?.state.kind,
        newJobId: neu?.endSeasonJobId,
        newStatus: neu?.status,
      };
    });
    expect(after.oldStatus).toBe("ended");
    expect(after.oldJobId).toBeUndefined();
    expect(after.oldJobState).toBe("canceled");
    expect(after.newJobId).toBeDefined();
    expect(after.newStatus).toBe("active");
    expect(after.newJobId).not.toBe(oldJobId);
  });

  test("plays held for quiet hours stay undelivered after the season ends", async () => {
    const { t, alice, bob } = await setupCouple({
      bobOffset: -300,
      bobTimeZone: "America/New_York",
    });
    await t.mutation(api.users.setQuietHours, {
      sessionToken: bob,
      startMinutes: 22 * 60,
      endMinutes: 7 * 60,
    });
    // Hold a Nudge, then end early via startNewSeason so deliver would be after the old season.
    vi.setSystemTime(new Date("2026-01-11T04:30:00Z"));
    await play(t, alice, await actionCard(t, alice));
    const [held] = await t.query(api.plays.timeline, { sessionToken: alice });
    const oldId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;

    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 7 });
    expect((await t.query(api.couples.current, { sessionToken: alice }))?._id).not.toBe(oldId);

    vi.advanceTimersByTime(8 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    const playRow = await t.run(async (ctx) => ctx.db.get("plays", held!._id));
    expect(playRow?.delivered).toBe(false);
    expect(playRow?.coupleId).toBe(oldId);
  });

  test("no cards can be played after the season ends", async () => {
    const { t, alice } = await setupCouple();
    const handId = await actionCard(t, alice);
    vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    expect((await t.query(api.couples.current, { sessionToken: alice }))?.status).toBe("ended");
    await expect(play(t, alice, handId)).rejects.toThrow(/season has ended/);
  });

  test("either player can unpair during an active season", async () => {
    const { t, alice, bob } = await setupCouple();
    const before = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    await t.mutation(api.couples.unpair, { sessionToken: alice });
    expect(await t.query(api.couples.current, { sessionToken: alice })).toBeNull();
    expect(await t.query(api.couples.current, { sessionToken: bob })).toBeNull();
    expect((await t.query(api.users.me, { sessionToken: alice }))?.coupleId).toBeUndefined();
    expect((await t.query(api.users.me, { sessionToken: bob }))?.coupleId).toBeUndefined();
    const archived = await t.run(async (ctx) => ctx.db.get("couples", before));
    expect(archived?.status).toBe("ended");
    expect(archived?.deletedAt).toBeDefined();
  });

  test("players can unpair after a season has already ended", async () => {
    const { t, alice, bob } = await setupCouple();
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    expect((await t.query(api.couples.current, { sessionToken: alice }))?.status).toBe("ended");
    await t.mutation(api.couples.unpair, { sessionToken: bob });
    expect(await t.query(api.couples.current, { sessionToken: alice })).toBeNull();
    expect(await t.query(api.couples.current, { sessionToken: bob })).toBeNull();
    const archived = await t.run(async (ctx) => ctx.db.get("couples", coupleId));
    expect(archived?.status).toBe("ended");
    expect(archived?.deletedAt).toBeDefined();
  });

  test("unpair is rejected while waiting for a partner", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.seed.run, {});
    const alice = await t.mutation(api.auth.signInDev, {
      name: "Alice",
      timeZone: "UTC",
      utcOffsetMinutes: 0,
    });
    await t.mutation(api.couples.create, { sessionToken: alice, timeframeDays: 7 });
    await expect(t.mutation(api.couples.unpair, { sessionToken: alice })).rejects.toThrow(/Cancel the invite/);
  });

  test("deleteAccount removes the user and unpairs their partner", async () => {
    const { t, alice, bob } = await setupCouple();
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    const aliceId = (await t.query(api.users.me, { sessionToken: alice }))!._id;
    await t.mutation(api.users.deleteAccount, { sessionToken: alice });
    expect(await t.query(api.users.me, { sessionToken: alice })).toBeNull();
    expect(await t.query(api.couples.current, { sessionToken: bob })).toBeNull();
    expect((await t.query(api.users.me, { sessionToken: bob }))?.coupleId).toBeUndefined();
    const archived = await t.run(async (ctx) => ctx.db.get("couples", coupleId));
    expect(archived?.deletedAt).toBeDefined();
    expect(archived?.status).toBe("ended");
    const gone = await t.run(async (ctx) => ctx.db.get("users", aliceId));
    expect(gone).toBeNull();
  });

  test("deleteAccount cancels a waiting invite", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.seed.run, {});
    const alice = await t.mutation(api.auth.signInDev, {
      name: "Alice",
      timeZone: "UTC",
      utcOffsetMinutes: 0,
    });
    await t.mutation(api.couples.create, { sessionToken: alice, timeframeDays: 7 });
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    await t.mutation(api.users.deleteAccount, { sessionToken: alice });
    expect(await t.query(api.users.me, { sessionToken: alice })).toBeNull();
    const couple = await t.run(async (ctx) => ctx.db.get("couples", coupleId));
    expect(couple).toBeNull();
  });

  test("startNewSeason from an active season deals a fresh deck", async () => {
    const { t, alice, bob } = await setupCouple();
    const oldId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    const oldHand = (await hand(t, alice)).cards.map((c) => c.handId);
    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 7 });
    const current = await t.query(api.couples.current, { sessionToken: alice });
    expect(current?.status).toBe("active");
    expect(current?.timeframeDays).toBe(7);
    expect(current?._id).not.toBe(oldId);
    expect((await t.query(api.couples.current, { sessionToken: bob }))!._id).toBe(current!._id);
    const newHand = (await hand(t, alice)).cards.map((c) => c.handId);
    expect(newHand).not.toEqual(oldHand);
    await play(t, alice, await actionCard(t, alice));
    const old = await t.run(async (ctx) => ctx.db.get("couples", oldId));
    expect(old?.status).toBe("ended");
    expect(old?.deletedAt).toBeUndefined();
  });

  test("startNewSeason after natural end starts a new active season", async () => {
    const { t, alice, bob } = await setupCouple();
    vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
    await t.finishInProgressScheduledFunctions();
    expect((await t.query(api.couples.current, { sessionToken: alice }))?.status).toBe("ended");
    await t.mutation(api.couples.startNewSeason, { sessionToken: bob, timeframeDays: 90 });
    expect((await t.query(api.couples.current, { sessionToken: alice }))?.status).toBe("active");
    expect((await t.query(api.couples.current, { sessionToken: alice }))?.timeframeDays).toBe(90);
    await play(t, bob, await actionCard(t, bob));
  });

  test("join rejects a soft-deleted invite", async () => {
    const { t, alice, bob } = await setupCouple();
    const inviteCode = (await t.query(api.couples.current, { sessionToken: alice }))!.inviteCode;
    await t.mutation(api.couples.unpair, { sessionToken: alice });
    const carol = await t.mutation(api.auth.signInDev, {
      name: "Carol",
      timeZone: "UTC",
      utcOffsetMinutes: 0,
    });
    await expect(
      t.mutation(api.couples.join, { sessionToken: carol, inviteCode }),
    ).rejects.toThrow(/doesn't match an open invite/);
    expect(await t.query(api.couples.current, { sessionToken: bob })).toBeNull();
  });

  test("a new custom card is first without reshuffling the existing hand", async () => {
    const { t, alice } = await setupCouple();
    const before = (await hand(t, alice)).cards.map((card) => card.handId);
    await t.mutation(api.cards.createCustom, {
      sessionToken: alice,
      title: "Our newest card",
      body: "This should be first.",
    });
    const after = (await hand(t, alice)).cards;
    expect(after[0]!.title).toBe("Our newest card");
    expect(after[0]!.isCustom).toBe(true);
    expect(after.slice(1).map((card) => card.handId)).toEqual(before);
  });

  test("players can write up to five custom cards", async () => {
    const { t, alice } = await setupCouple();
    for (let i = 1; i <= 5; i++) {
      await t.mutation(api.cards.createCustom, {
        sessionToken: alice,
        title: `Custom card ${i}`,
        body: "Something only we would get.",
      });
    }
    await expect(
      t.mutation(api.cards.createCustom, { sessionToken: alice, title: "One more", body: "" }),
    ).rejects.toThrow(/up to 5/);
    const h = await hand(t, alice);
    expect(h.cards.filter((c) => c.isCustom)).toHaveLength(5);
    expect(h.customCardsLeftToWrite).toBe(0);
  });
});

describe("quiet hours math", () => {
  const q = { utcOffsetMinutes: 330, quietStartMinutes: 23 * 60, quietEndMinutes: 8 * 60 };

  test("wraps around midnight in the player's local time", () => {
    // 18:00 UTC = 23:30 IST.
    expect(isInQuietHours(Date.parse("2026-03-01T18:00:00Z"), q)).toBe(true);
    // 03:00 UTC = 08:30 IST.
    expect(isInQuietHours(Date.parse("2026-03-01T03:00:00Z"), q)).toBe(false);
    expect(deliveryTime(Date.parse("2026-03-01T18:00:00Z"), q)).toBe(
      Date.parse("2026-03-02T02:30:00Z"),
    );
  });

  test("delivers immediately outside quiet hours or when unset", () => {
    const now = Date.parse("2026-03-01T06:00:00Z");
    expect(deliveryTime(now, q)).toBe(now);
    expect(deliveryTime(now, { utcOffsetMinutes: 0 })).toBe(now);
  });

  test("uses the IANA timezone instead of a stale device offset", () => {
    const losAngeles = {
      timeZone: "America/Los_Angeles",
      utcOffsetMinutes: 0, // deliberately stale/wrong
      quietStartMinutes: 22 * 60,
      quietEndMinutes: 7 * 60,
    };
    // July 1 06:30 UTC = June 30 23:30 PDT.
    const now = Date.parse("2026-07-01T06:30:00Z");
    expect(isInQuietHours(now, losAngeles)).toBe(true);
    expect(deliveryTime(now, losAngeles)).toBe(Date.parse("2026-07-01T14:00:00Z"));
  });

  test("the end minute is released, not held for another day", () => {
    const overnight = { utcOffsetMinutes: -300, quietStartMinutes: 22 * 60, quietEndMinutes: 7 * 60 };
    const oneMinuteBefore = Date.parse("2026-01-11T11:59:00Z");
    const exactlyAtEnd = Date.parse("2026-01-11T12:00:00Z");
    expect(isInQuietHours(oneMinuteBefore, overnight)).toBe(true);
    expect(deliveryTime(oneMinuteBefore, overnight)).toBe(exactlyAtEnd);
    expect(isInQuietHours(exactlyAtEnd, overnight)).toBe(false);
    expect(deliveryTime(exactlyAtEnd, overnight)).toBe(exactlyAtEnd);
  });
});

describe("APNs configuration", () => {
  test("requires all four provider values", () => {
    vi.stubEnv("APNS_KEY_ID", "KEY123");
    vi.stubEnv("APNS_TEAM_ID", "TEAM123");
    vi.stubEnv("APNS_PRIVATE_KEY", "PRIVATE KEY");
    expect(apnsConfigured()).toBe(false);
    vi.stubEnv("APNS_TOPIC", "com.jamesshah.nudgedeck");
    expect(apnsConfigured()).toBe(true);
  });

  test("rebuilds a PEM when env newlines were mangled", () => {
    const body =
      "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQgAAAAAAAAAAAAAAAAAAAA" +
      "AAAAAAAAAAAAAAAAAAAAoFcGCSqGSIb3DQEJDzFBBBBB";
    const oneLine = `"-----BEGIN PRIVATE KEY-----${body}-----END PRIVATE KEY-----"`;
    const escaped = `-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n`;
    for (const raw of [oneLine, escaped]) {
      const pem = normalizeApnsPrivateKey(raw);
      expect(pem.startsWith("-----BEGIN PRIVATE KEY-----\n")).toBe(true);
      expect(pem.includes("\n-----END PRIVATE KEY-----\n")).toBe(true);
      expect(pem.replace(/-----[^-]+-----|\s/g, "")).toBe(body);
    }
  });
});

type ScheduledPush = {
  userId: Id<"users">;
  title: string;
  body: string;
  badge: number;
  screen?: string;
  playId?: Id<"plays">;
  scheduledTime: number;
};

async function scheduledPushes(t: T): Promise<ScheduledPush[]> {
  return await t.run(async (ctx) => {
    const jobs = await ctx.db.system.query("_scheduled_functions").collect();
    return jobs
      .filter((j) => j.name.includes("sendToUser") && j.state.kind !== "canceled")
      .map((j) => {
        const payload = j.args[0] as Omit<ScheduledPush, "scheduledTime">;
        return { ...payload, scheduledTime: j.scheduledTime };
      });
  });
}

describe("reminder timing rules", () => {
  test("nextReminderTime uses default 21:00-09:00 window when quiet hours are unset", () => {
    // 23:00 UTC in London -> held until 09:00 UTC next morning.
    const lateNight = Date.parse("2026-01-10T23:00:00Z");
    expect(nextReminderTime(lateNight, { timeZone: "Europe/London", utcOffsetMinutes: 0 })).toBe(
      Date.parse("2026-01-11T09:00:00Z"),
    );

    // 14:00 UTC in London -> fires immediately.
    const afternoon = Date.parse("2026-01-10T14:00:00Z");
    expect(nextReminderTime(afternoon, { timeZone: "Europe/London", utcOffsetMinutes: 0 })).toBe(
      afternoon,
    );

    // Equal start/end means quiet hours are off, so fallback default window applies.
    expect(
      nextReminderTime(lateNight, {
        timeZone: "Europe/London",
        utcOffsetMinutes: 0,
        quietStartMinutes: 60,
        quietEndMinutes: 60,
      }),
    ).toBe(Date.parse("2026-01-11T09:00:00Z"));
  });

  test("nextReminderTime respects custom quiet hours including IANA DST", () => {
    const laCustom = {
      timeZone: "America/Los_Angeles",
      utcOffsetMinutes: 0, // intentionally stale
      quietStartMinutes: 22 * 60,
      quietEndMinutes: 7 * 60,
    };
    // July 1 06:30 UTC = June 30 23:30 PDT -> held until 07:00 PDT = July 1 14:00 UTC.
    expect(nextReminderTime(Date.parse("2026-07-01T06:30:00Z"), laCustom)).toBe(
      Date.parse("2026-07-01T14:00:00Z"),
    );
    // July 1 14:30 UTC = 07:30 PDT -> fires immediately.
    const morning = Date.parse("2026-07-01T14:30:00Z");
    expect(nextReminderTime(morning, laCustom)).toBe(morning);
  });

  test("endingSoonLeadMs scales with season length", () => {
    expect(endingSoonLeadMs(7)).toBe(DAY_MS);
    expect(endingSoonLeadMs(30)).toBe(2 * DAY_MS);
    expect(endingSoonLeadMs(90)).toBe(2 * DAY_MS);
    expect(endingSoonLeadMs(180)).toBe(2 * DAY_MS);
  });
});

describe("remote retention reminders", () => {
  test("unanswered incoming Nudge reminder fires at +24h and keeps card title hidden", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;
    const cardId = await actionCard(t, alice);
    await play(t, alice, cardId);
    const [inc] = await incoming(t, bob);

    vi.advanceTimersByTime(24 * HOUR_MS - 1000);
    await t.finishInProgressScheduledFunctions();
    expect((await scheduledPushes(t)).filter((p) => p.title.includes("Still waiting"))).toHaveLength(0);

    vi.advanceTimersByTime(1000);
    await t.finishInProgressScheduledFunctions();
    const reminders = (await scheduledPushes(t)).filter(
      (p) => p.userId === bobId && p.title === "Still waiting on you 👀",
    );
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.body).toBe("Alice sent you a Nudge yesterday.");
    expect(reminders[0]!.body).not.toContain(inc!.title);
    expect(reminders[0]!.screen).toBe("inbox");
    expect(reminders[0]!.playId).toBe(inc!._id);
  });

  test("play reminder cancels on complete, counter, refuse, and unpair", async () => {
    for (const action of ["complete", "counter", "refuse", "unpair"] as const) {
      vi.setSystemTime(new Date("2026-01-10T12:00:00Z"));
      const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });
      await play(t, alice, await actionCard(t, alice));
      const [inc] = await incoming(t, bob);

      if (action === "complete") {
        await t.mutation(api.plays.completeWithProof, {
          sessionToken: bob,
          playId: inc!._id,
          proofType: "text",
          proofText: "Done!",
        });
      } else if (action === "counter") {
        await t.mutation(api.plays.counter, {
          sessionToken: bob,
          handId: await counterCard(t, bob),
          targetPlayId: inc!._id,
        });
      } else if (action === "refuse") {
        await t.mutation(api.plays.refuse, { sessionToken: bob, playId: inc!._id });
      } else {
        await t.mutation(api.couples.unpair, { sessionToken: alice });
      }

      vi.advanceTimersByTime(24 * HOUR_MS);
      await t.finishInProgressScheduledFunctions();
      const pushes = await scheduledPushes(t);
      expect(pushes.filter((p) => p.title === "Still waiting on you 👀")).toHaveLength(0);
      if (action === "complete") {
        expect(pushes.filter((p) => p.title === "Bob's proof is waiting")).toHaveLength(1);
      }
    }
  });

  test("proof review reminder cancels on accept and reject, and reject schedules a fresh pending reminder", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });
    const aliceId = (await t.query(api.users.me, { sessionToken: alice }))!._id;
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;
    await play(t, alice, await actionCard(t, alice));
    const [inc] = await incoming(t, bob);
    await t.mutation(api.plays.completeWithProof, {
      sessionToken: bob,
      playId: inc!._id,
      proofType: "text",
      proofText: "First try",
    });

    // Reject proof -> cancels proof reminder, schedules retry pending reminder for Bob.
    await t.mutation(api.plays.rejectProof, {
      sessionToken: alice,
      playId: inc!._id,
      note: "Show a photo!",
    });
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    const pushes = await scheduledPushes(t);
    expect(pushes.filter((p) => p.userId === aliceId && p.title === "Bob's proof is waiting")).toHaveLength(0);
    const retryReminders = pushes.filter((p) => p.userId === bobId && p.title === "Still waiting on you 👀");
    expect(retryReminders).toHaveLength(1);
    expect(retryReminders[0]!.body).toBe("Alice is waiting on another try.");

    // Submit proof again and accept -> proof review reminder is canceled.
    await t.mutation(api.plays.completeWithProof, {
      sessionToken: bob,
      playId: inc!._id,
      proofType: "text",
      proofText: "Second try",
    });
    await t.mutation(api.plays.acceptProof, { sessionToken: alice, playId: inc!._id });
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    const afterAccept = await scheduledPushes(t);
    expect(afterAccept.filter((p) => p.title === "Bob's proof is waiting")).toHaveLength(0);
  });

  test("play reminder defers if recipient enables quiet hours after delivery", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;
    await play(t, alice, await actionCard(t, alice));

    // Bob turns on quiet hours covering 12:00 UTC (11:00-15:00 UTC).
    await t.mutation(api.users.setQuietHours, {
      sessionToken: bob,
      startMinutes: 11 * 60,
      endMinutes: 15 * 60,
    });

    // At +24h (12:00 UTC), reminder should NOT fire yet because Bob is now in quiet hours.
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Still waiting on you 👀"),
    ).toHaveLength(0);

    // At 15:00 UTC (+3h), deferred reminder fires.
    vi.advanceTimersByTime(3 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Still waiting on you 👀"),
    ).toHaveLength(1);
  });

  test("idle reminder ladder runs Tier 0 -> Tier 1 -> Tier 2 and stops, then resets on return", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 30 });
    const aliceId = (await t.query(api.users.me, { sessionToken: alice }))!._id;
    const coupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;

    // Keep endSeason within Node's 32-bit setTimeout limit (24.85d) while exercising >8d of idle tiers + post-return +3d.
    await t.run(async (ctx) => {
      const couple = await ctx.db.get("couples", coupleId);
      if (couple?.endSeasonJobId) await ctx.scheduler.cancel(couple.endSeasonJobId);
      if (couple?.endingSoonJobId) await ctx.scheduler.cancel(couple.endingSoonJobId);
      const endsAt = Date.now() + 22 * DAY_MS;
      const endSeasonJobId = await ctx.scheduler.runAt(endsAt, internal.couples.endSeason, { coupleId });
      await ctx.db.patch("couples", coupleId, { endsAt, endSeasonJobId, endingSoonJobId: undefined });
    });

    // Tier 0 at +24h: first-nudge prompt.
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === aliceId && p.title === "Your Deck is ready"),
    ).toHaveLength(1);

    // Tier 1 at +3d (total +4d).
    vi.advanceTimersByTime(3 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === aliceId && p.title === "Thinking of Bob?"),
    ).toHaveLength(1);

    // Tier 2 at +4d (total +8d).
    vi.advanceTimersByTime(4 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === aliceId && p.title === "Little things add up"),
    ).toHaveLength(1);

    // No Tier 3 even after another week (day 15 < day 20 end).
    vi.advanceTimersByTime(7 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    const idleDeckTitles = new Set(["Your Deck is ready", "Thinking of Bob?", "Little things add up"]);
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === aliceId && idleDeckTitles.has(p.title)),
    ).toHaveLength(3);

    // Alice plays and Bob responds -> arms Tier 1 for +3d later.
    await play(t, alice, await actionCard(t, alice));
    const [inc] = await incoming(t, bob);
    await t.mutation(api.plays.refuse, { sessionToken: bob, playId: inc!._id });

    vi.advanceTimersByTime(3 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === aliceId && p.title === "Thinking of Bob?"),
    ).toHaveLength(2);
  });

  test("idle reminder skips when hasUnansweredPlay or inbox item exists, and re-arms on partner response", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });
    const aliceId = (await t.query(api.users.me, { sessionToken: alice }))!._id;
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;
    const idleDeckTitles = new Set([
      "Your Deck is ready",
      "Thinking of Bob?",
      "Thinking of Alice?",
      "Little things add up",
    ]);

    await play(t, alice, await actionCard(t, alice));

    // At +24h, Bob gets play reminder (and his Tier 0 idle reminder skips because attentionBadgeCount > 0).
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && idleDeckTitles.has(p.title)),
    ).toHaveLength(0);

    // At +3d total, Alice's Tier 1 skips because hasUnansweredPlay is true.
    vi.advanceTimersByTime(2 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === aliceId && idleDeckTitles.has(p.title)),
    ).toHaveLength(0);

    // Bob counters Alice's play -> re-arms Alice's idle reminder for +3d (total day 6, before day 7 end).
    const [inc] = await incoming(t, bob);
    await t.mutation(api.plays.counter, {
      sessionToken: bob,
      handId: await counterCard(t, bob),
      targetPlayId: inc!._id,
    });
    vi.advanceTimersByTime(3 * DAY_MS - 1000);
    await t.finishInProgressScheduledFunctions();
    // Wait until right at 3d (endingSoon is also at day 6 = 144h, so Alice has not reached Tier 1 before endingSoon if >= endingSoonAt).
    // Verify counter cleared hasUnansweredPlay and re-armed Alice's idleReminderTier = 1.
    const aliceState = await t.run(async (ctx) => {
      const u = await ctx.db.get("users", aliceId);
      return { tier: u?.idleReminderTier, hasJob: u?.idleReminderJobId !== undefined };
    });
    expect(aliceState.tier).toBe(1);
    expect(aliceState.hasJob).toBe(false); // 3d + 3d = 6d >= endingSoonAt (6d), so not scheduled past endingSoon!
  });

  test("idle reminder enforces 24h cooldown after another reminder and debounces updateProfile", async () => {
    const { t, bob } = await setupCouple({ timeframeDays: 7 });
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;

    // 1 hour in, Bob opens the app -> debounced (< 6h), so his Tier 0 jobId stays unchanged.
    vi.advanceTimersByTime(1 * HOUR_MS);
    const jobBefore = await t.run(async (ctx) => (await ctx.db.get("users", bobId))!.idleReminderJobId);
    await t.mutation(api.users.updateProfile, {
      sessionToken: bob,
      name: null,
      timeZone: "UTC",
      utcOffsetMinutes: 0,
    });
    const jobAfter = await t.run(async (ctx) => (await ctx.db.get("users", bobId))!.idleReminderJobId);
    expect(jobAfter).toBe(jobBefore);

    // 6 hours later (t = 7h), updateProfile pushes Tier 0 forward to +24h from now (t = 31h).
    vi.advanceTimersByTime(6 * HOUR_MS);
    await t.mutation(api.users.updateProfile, {
      sessionToken: bob,
      name: null,
      timeZone: "UTC",
      utcOffsetMinutes: 0,
    });
    const jobRescheduled = await t.run(async (ctx) => (await ctx.db.get("users", bobId))!.idleReminderJobId);
    expect(jobRescheduled).not.toBe(jobBefore);

    // At t = 31h (+24h), Bob gets Tier 0 -> schedules Tier 1 for +3d (t = 103h).
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Your Deck is ready"),
    ).toHaveLength(1);

    // Advance 70h to t = 101h (2h before Tier 1) and record a recent reminder (lastReminderSentAt = 101h).
    vi.advanceTimersByTime(70 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    await t.run(async (ctx) => {
      await ctx.db.patch("users", bobId, { lastReminderSentAt: Date.now() });
    });

    // At t = 103h (+2h), Tier 1 wakes up, sees 24h cooldown (since 101h), and defers until t = 125h!
    vi.advanceTimersByTime(2 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Thinking of Alice?"),
    ).toHaveLength(0);

    // At t = 125h (+22h), cooldown expires -> Tier 1 fires!
    vi.advanceTimersByTime(22 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Thinking of Alice?"),
    ).toHaveLength(1);
  });

  test("season ending soon reminder fires 24h before 7-day end, defers per timezone, and cancels on unpair", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.seed.run, {});
    // Alice in London (UTC), Bob in LA (UTC-8 in Jan -> 12:00 UTC = 04:00 LA, inside default 21:00-09:00 quiet window!).
    const alice = await t.mutation(api.auth.signInDev, {
      name: "Alice",
      timeZone: "Europe/London",
      utcOffsetMinutes: 0,
    });
    const bob = await t.mutation(api.auth.signInDev, {
      name: "Bob",
      timeZone: "America/Los_Angeles",
      utcOffsetMinutes: -480,
    });
    await t.mutation(api.couples.create, { sessionToken: alice, timeframeDays: 7 });
    const invite = await t.query(api.couples.current, { sessionToken: alice });
    await t.mutation(api.couples.join, { sessionToken: bob, inviteCode: invite!.inviteCode });

    const aliceId = (await t.query(api.users.me, { sessionToken: alice }))!._id;
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;

    // Advance 6 days (to Jan 16 12:00 UTC = 24h before endsAt).
    // Alice is 12:00 UTC (receives immediately); Bob is 04:00 PST (deferred 5h to 09:00 PST = 17:00 UTC).
    vi.advanceTimersByTime(6 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    const at6d = await scheduledPushes(t);
    expect(at6d.filter((p) => p.userId === aliceId && p.title === "Last day of your season")).toHaveLength(1);
    expect(at6d.filter((p) => p.userId === bobId && p.title === "Last day of your season")).toHaveLength(0);

    vi.advanceTimersByTime(5 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Last day of your season"),
    ).toHaveLength(1);

    // Start a fresh 7-day season and verify unpair cancels endingSoonJobId.
    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 7 });
    const newCoupleId = (await t.query(api.couples.current, { sessionToken: alice }))!._id;
    await t.mutation(api.couples.unpair, { sessionToken: alice });
    const endingJob = await t.run(async (ctx) => ({
      endingSoonJobId: (await ctx.db.get("couples", newCoupleId))?.endingSoonJobId,
    }));
    expect(endingJob.endingSoonJobId).toBeUndefined();
    vi.advanceTimersByTime(6 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.title === "Last day of your season"),
    ).toHaveLength(2); // only the 2 from the first season
  });

  test("post-season round two reminder fires 3 days after natural end and cancels on startNewSeason", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });

    // End the 7-day season naturally.
    vi.advanceTimersByTime(7 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect((await t.query(api.couples.current, { sessionToken: alice }))?.status).toBe("ended");

    // 3 days after season end, both players receive "Ready for round two?".
    vi.advanceTimersByTime(3 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    const roundTwo = (await scheduledPushes(t)).filter((p) => p.title === "Ready for round two?");
    expect(roundTwo).toHaveLength(2);
    expect(roundTwo.every((p) => p.screen === "recap")).toBe(true);

    // Next season: if a new season is started after natural end, old round-two job is canceled.
    await t.mutation(api.couples.startNewSeason, { sessionToken: alice, timeframeDays: 7 });
    vi.advanceTimersByTime(7 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    await t.mutation(api.couples.startNewSeason, { sessionToken: bob, timeframeDays: 7 });
    vi.advanceTimersByTime(3 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect((await scheduledPushes(t)).filter((p) => p.title === "Ready for round two?")).toHaveLength(2);
  });

  test("setRemindersEnabled(false) cancels idle reminder and suppresses all reminders until re-enabled", async () => {
    const { t, alice, bob } = await setupCouple({ timeframeDays: 7 });
    const bobId = (await t.query(api.users.me, { sessionToken: bob }))!._id;

    expect((await t.query(api.users.me, { sessionToken: bob }))?.remindersEnabled).toBe(true);
    await t.mutation(api.users.setRemindersEnabled, { sessionToken: bob, enabled: false });
    expect((await t.query(api.users.me, { sessionToken: bob }))?.remindersEnabled).toBe(false);
    expect(
      (await t.query(api.couples.current, { sessionToken: alice }))?.partner?.remindersEnabled,
    ).toBe(false);

    // Play a card to Bob; neither play reminder nor idle reminder should fire.
    await play(t, alice, await actionCard(t, alice));
    vi.advanceTimersByTime(4 * DAY_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title !== "👀 You've been nudged."),
    ).toHaveLength(0);

    // Bob passes and re-enables reminders -> Tier 0 idle reminder fires +24h later.
    const [inc] = await incoming(t, bob);
    await t.mutation(api.plays.refuse, { sessionToken: bob, playId: inc!._id });
    await t.mutation(api.users.setRemindersEnabled, { sessionToken: bob, enabled: true });
    vi.advanceTimersByTime(24 * HOUR_MS);
    await t.finishInProgressScheduledFunctions();
    expect(
      (await scheduledPushes(t)).filter((p) => p.userId === bobId && p.title === "Your Deck is ready"),
    ).toHaveLength(1);
  });
});
