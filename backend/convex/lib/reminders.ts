import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { attentionBadgeCount, hasUnansweredPlay, notify } from "./game";
import {
  DAY_MS,
  ENDING_SOON_MIN_REMAINING_MS,
  endingSoonLeadMs,
  FIRST_NUDGE_DELAY_MS,
  IDLE_RESCHEDULE_DEBOUNCE_MS,
  IDLE_TIER_1_DELAY_MS,
  IDLE_TIER_2_STEP_MS,
  NEW_SEASON_REMINDER_DELAY_MS,
  nextReminderTime,
  PLAY_REMINDER_DELAY_MS,
  REMINDER_COOLDOWN_MS,
} from "./rules";
import { cancelJob } from "./seasonJobs";

const MAX_DEFER_COUNT = 2;

export type PlayReminderState = "pending" | "proofSubmitted";
export type SeasonReminderKind = "endingSoon" | "newSeason";

async function countUnusedActionCards(
  ctx: QueryCtx,
  coupleId: Id<"couples">,
  userId: Id<"users">,
): Promise<{ hasPlayed: boolean; unusedActionCount: number }> {
  const hands = await ctx.db
    .query("hands")
    .withIndex("by_couple_and_owner", (q) => q.eq("coupleId", coupleId).eq("ownerId", userId))
    .collect();
  const hasPlayed = hands.some((h) => h.usedAt !== undefined);
  let unusedActionCount = 0;
  for (const hand of hands) {
    if (hand.usedAt !== undefined) continue;
    const card = await ctx.db.get("cards", hand.cardId);
    if (card?.kind === "action") unusedActionCount += 1;
  }
  return { hasPlayed, unusedActionCount };
}

export async function schedulePlayReminder(
  ctx: MutationCtx,
  opts: {
    playId: Id<"plays">;
    couple: Doc<"couples">;
    targetUser: Doc<"users">;
    expectedState: PlayReminderState;
    now: number;
  },
): Promise<void> {
  const play = await ctx.db.get("plays", opts.playId);
  if (!play) return;
  if (play.reminderJobId) {
    await cancelJob(ctx, play.reminderJobId);
  }
  if (opts.targetUser.remindersEnabled === false) {
    if (play.reminderJobId !== undefined) {
      await ctx.db.patch("plays", opts.playId, { reminderJobId: undefined });
    }
    return;
  }
  const fireAt = nextReminderTime(opts.now + PLAY_REMINDER_DELAY_MS, opts.targetUser);
  if (opts.couple.endsAt !== undefined && fireAt >= opts.couple.endsAt) {
    if (play.reminderJobId !== undefined) {
      await ctx.db.patch("plays", opts.playId, { reminderJobId: undefined });
    }
    return;
  }
  const jobId = await ctx.scheduler.runAt(fireAt, internal.reminders.sendPlayReminder, {
    playId: opts.playId,
    expectedState: opts.expectedState,
  });
  await ctx.db.patch("plays", opts.playId, { reminderJobId: jobId });
}

export async function runPlayReminder(
  ctx: MutationCtx,
  args: { playId: Id<"plays">; expectedState: PlayReminderState; deferCount?: number },
): Promise<void> {
  const play = await ctx.db.get("plays", args.playId);
  if (!play || play.state !== args.expectedState) return;
  if (args.expectedState === "pending" && !play.delivered) return;

  const couple = await ctx.db.get("couples", play.coupleId);
  const now = Date.now();
  if (
    !couple ||
    couple.deletedAt !== undefined ||
    couple.status !== "active" ||
    (couple.endsAt !== undefined && now >= couple.endsAt)
  ) {
    await ctx.db.patch("plays", args.playId, { reminderJobId: undefined });
    return;
  }

  const targetId = args.expectedState === "pending" ? play.toId : play.fromId;
  const otherId = args.expectedState === "pending" ? play.fromId : play.toId;
  const [target, other] = await Promise.all([
    ctx.db.get("users", targetId),
    ctx.db.get("users", otherId),
  ]);
  if (!target || target.remindersEnabled === false) {
    await ctx.db.patch("plays", args.playId, { reminderJobId: undefined });
    return;
  }

  const allowedAt = nextReminderTime(now, target);
  if (allowedAt > now) {
    const deferCount = args.deferCount ?? 0;
    if (deferCount < MAX_DEFER_COUNT && (couple.endsAt === undefined || allowedAt < couple.endsAt)) {
      const jobId = await ctx.scheduler.runAt(allowedAt, internal.reminders.sendPlayReminder, {
        playId: args.playId,
        expectedState: args.expectedState,
        deferCount: deferCount + 1,
      });
      await ctx.db.patch("plays", args.playId, { reminderJobId: jobId });
    } else {
      await ctx.db.patch("plays", args.playId, { reminderJobId: undefined });
    }
    return;
  }

  await ctx.db.patch("plays", args.playId, { reminderJobId: undefined });
  await ctx.db.patch("users", target._id, { lastReminderSentAt: now });

  const otherName = other?.name ?? "Your partner";
  if (args.expectedState === "pending") {
    await notify(
      ctx,
      target._id,
      "Still waiting on you 👀",
      play.proofRejectedNote
        ? `${otherName} is waiting on another try.`
        : `${otherName} sent you a Nudge yesterday.`,
      { screen: "inbox", playId: args.playId },
    );
  } else {
    await notify(
      ctx,
      target._id,
      `${otherName}'s proof is waiting`,
      "Take a look and wrap up their Nudge.",
      { screen: "inbox", playId: args.playId },
    );
  }
}

export async function scheduleIdleReminderForTier(
  ctx: MutationCtx,
  user: Doc<"users">,
  couple: Doc<"couples">,
  tier: number,
  now: number,
): Promise<void> {
  if (user.idleReminderJobId) {
    await cancelJob(ctx, user.idleReminderJobId);
  }
  const delay =
    tier === 0
      ? FIRST_NUDGE_DELAY_MS
      : tier === 1
        ? IDLE_TIER_1_DELAY_MS
        : IDLE_TIER_2_STEP_MS;
  const endingSoonAt =
    couple.endsAt !== undefined ? couple.endsAt - endingSoonLeadMs(couple.timeframeDays) : undefined;
  const fireAt = nextReminderTime(now + delay, user);
  if (
    (couple.endsAt !== undefined && fireAt >= couple.endsAt) ||
    (endingSoonAt !== undefined && fireAt >= endingSoonAt)
  ) {
    await ctx.db.patch("users", user._id, {
      idleReminderJobId: undefined,
      idleReminderTier: tier,
    });
    return;
  }
  const jobId = await ctx.scheduler.runAt(fireAt, internal.reminders.sendIdleReminder, {
    userId: user._id,
    coupleId: couple._id,
    tier,
  });
  await ctx.db.patch("users", user._id, {
    idleReminderJobId: jobId,
    idleReminderTier: tier,
  });
}

export async function recordUserActivity(
  ctx: MutationCtx,
  user: Doc<"users">,
  opts: { now: number; force?: boolean },
): Promise<void> {
  await ctx.db.patch("users", user._id, { lastActiveAt: opts.now });
  if (!user.coupleId) return;
  const couple = await ctx.db.get("couples", user.coupleId);
  if (
    !couple ||
    couple.deletedAt !== undefined ||
    couple.status !== "active" ||
    (couple.endsAt !== undefined && opts.now >= couple.endsAt) ||
    user.remindersEnabled === false
  ) {
    return;
  }
  const { hasPlayed } = await countUnusedActionCards(ctx, couple._id, user._id);
  const desiredTier = hasPlayed ? 1 : 0;
  const shouldReschedule =
    opts.force === true ||
    !user.idleReminderJobId ||
    user.idleReminderTier !== desiredTier ||
    user.lastActiveAt === undefined ||
    opts.now - user.lastActiveAt >= IDLE_RESCHEDULE_DEBOUNCE_MS;
  if (shouldReschedule) {
    await scheduleIdleReminderForTier(ctx, user, couple, desiredTier, opts.now);
  }
}

export async function ensureIdleReminderArmed(
  ctx: MutationCtx,
  userId: Id<"users">,
  couple: Doc<"couples">,
  now: number,
): Promise<void> {
  if (
    couple.deletedAt !== undefined ||
    couple.status !== "active" ||
    (couple.endsAt !== undefined && now >= couple.endsAt)
  ) {
    return;
  }
  const user = await ctx.db.get("users", userId);
  if (!user || user.coupleId !== couple._id || user.remindersEnabled === false || user.idleReminderJobId) {
    return;
  }
  const { hasPlayed } = await countUnusedActionCards(ctx, couple._id, user._id);
  await scheduleIdleReminderForTier(ctx, user, couple, hasPlayed ? 1 : 0, now);
}

export async function runIdleReminder(
  ctx: MutationCtx,
  args: { userId: Id<"users">; coupleId: Id<"couples">; tier: number; deferCount?: number },
): Promise<void> {
  const [user, couple] = await Promise.all([
    ctx.db.get("users", args.userId),
    ctx.db.get("couples", args.coupleId),
  ]);
  const now = Date.now();
  if (
    !user ||
    !couple ||
    user.coupleId !== couple._id ||
    couple.deletedAt !== undefined ||
    couple.status !== "active" ||
    user.remindersEnabled === false
  ) {
    if (user && user.idleReminderTier === args.tier && user.idleReminderJobId) {
      await ctx.db.patch("users", user._id, { idleReminderJobId: undefined });
    }
    return;
  }
  if (user.idleReminderTier !== args.tier) return;

  const endingSoonAt =
    couple.endsAt !== undefined ? couple.endsAt - endingSoonLeadMs(couple.timeframeDays) : undefined;
  if (
    (couple.endsAt !== undefined && now >= couple.endsAt) ||
    (endingSoonAt !== undefined && now >= endingSoonAt)
  ) {
    await ctx.db.patch("users", user._id, { idleReminderJobId: undefined });
    return;
  }

  const quietAllowed = nextReminderTime(now, user);
  const cooldownAllowed =
    user.lastReminderSentAt !== undefined && user.lastReminderSentAt + REMINDER_COOLDOWN_MS > now
      ? nextReminderTime(user.lastReminderSentAt + REMINDER_COOLDOWN_MS, user)
      : now;
  const earliest = Math.max(quietAllowed, cooldownAllowed);
  if (earliest > now) {
    const deferCount = args.deferCount ?? 0;
    if (deferCount < MAX_DEFER_COUNT && (endingSoonAt === undefined || earliest < endingSoonAt)) {
      const jobId = await ctx.scheduler.runAt(earliest, internal.reminders.sendIdleReminder, {
        userId: user._id,
        coupleId: couple._id,
        tier: args.tier,
        deferCount: deferCount + 1,
      });
      await ctx.db.patch("users", user._id, { idleReminderJobId: jobId });
    } else {
      await ctx.db.patch("users", user._id, { idleReminderJobId: undefined });
    }
    return;
  }

  const { hasPlayed, unusedActionCount } = await countUnusedActionCards(ctx, couple._id, user._id);
  if (args.tier === 0 && hasPlayed) {
    const anchor =
      user.lastActiveAt !== undefined && now - user.lastActiveAt < IDLE_TIER_1_DELAY_MS
        ? user.lastActiveAt
        : now;
    await scheduleIdleReminderForTier(ctx, user, couple, 1, anchor);
    return;
  }
  if (unusedActionCount === 0) {
    await ctx.db.patch("users", user._id, { idleReminderJobId: undefined });
    return;
  }
  if (await hasUnansweredPlay(ctx, couple._id, user._id)) {
    await ctx.db.patch("users", user._id, { idleReminderJobId: undefined });
    return;
  }
  if ((await attentionBadgeCount(ctx, user._id)) > 0) {
    await ctx.db.patch("users", user._id, { idleReminderJobId: undefined });
    return;
  }

  const partnerId = couple.playerA === user._id ? couple.playerB : couple.playerA;
  const partner = partnerId ? await ctx.db.get("users", partnerId) : null;
  const partnerName = partner?.name ?? "your partner";

  let title: string;
  let body: string;
  if (args.tier === 0) {
    title = "Your Deck is ready";
    body = `Send ${partnerName} your first Nudge.`;
  } else if (args.tier === 1) {
    title = `Thinking of ${partnerName}?`;
    body = `You've got ${unusedActionCount} ${unusedActionCount === 1 ? "Nudge" : "Nudges"} waiting in your Deck.`;
  } else {
    title = "Little things add up";
    body = `Drop a quick Nudge for ${partnerName} before the season slips by.`;
  }

  await notify(ctx, user._id, title, body, { screen: "deck" });
  await ctx.db.patch("users", user._id, {
    lastReminderSentAt: now,
    idleReminderJobId: undefined,
  });

  if (args.tier < 2) {
    const updatedUser: Doc<"users"> = {
      ...user,
      lastReminderSentAt: now,
      idleReminderJobId: undefined,
    };
    await scheduleIdleReminderForTier(ctx, updatedUser, couple, args.tier + 1, now);
  }
}

export async function scheduleEndingSoonReminder(
  ctx: MutationCtx,
  coupleId: Id<"couples">,
  timeframeDays: number,
  endsAt: number,
  now: number,
): Promise<void> {
  const fireAt = endsAt - endingSoonLeadMs(timeframeDays);
  if (fireAt <= now) return;
  const jobId = await ctx.scheduler.runAt(fireAt, internal.reminders.sendEndingSoonReminder, {
    coupleId,
  });
  await ctx.db.patch("couples", coupleId, { endingSoonJobId: jobId });
}

async function deliverEndingSoonToUser(
  ctx: MutationCtx,
  couple: Doc<"couples">,
  userId: Id<"users">,
  now: number,
  deferCount: number,
): Promise<void> {
  if (
    couple.deletedAt !== undefined ||
    couple.status !== "active" ||
    (couple.endsAt !== undefined && now >= couple.endsAt)
  ) {
    return;
  }
  const user = await ctx.db.get("users", userId);
  if (!user || user.coupleId !== couple._id || user.remindersEnabled === false) return;

  const { unusedActionCount } = await countUnusedActionCards(ctx, couple._id, user._id);
  if (unusedActionCount === 0) return;

  const allowedAt = nextReminderTime(now, user);
  if (allowedAt > now) {
    if (
      deferCount < MAX_DEFER_COUNT &&
      couple.endsAt !== undefined &&
      allowedAt <= couple.endsAt - ENDING_SOON_MIN_REMAINING_MS
    ) {
      await ctx.scheduler.runAt(allowedAt, internal.reminders.sendDeferredSeasonReminder, {
        coupleId: couple._id,
        userId: user._id,
        kind: "endingSoon",
        deferCount: deferCount + 1,
      });
    }
    return;
  }

  const partnerId = couple.playerA === user._id ? couple.playerB : couple.playerA;
  const partner = partnerId ? await ctx.db.get("users", partnerId) : null;
  const partnerName = partner?.name ?? "your partner";
  const daysLeft = couple.endsAt !== undefined ? Math.max(1, Math.round((couple.endsAt - now) / DAY_MS)) : 1;
  const title = daysLeft <= 1 ? "Last day of your season" : `${daysLeft} days left in your season`;
  const body = `You still have ${unusedActionCount} ${unusedActionCount === 1 ? "Nudge" : "Nudges"} left in your Deck for ${partnerName}.`;

  await notify(ctx, user._id, title, body, { screen: "deck" });
  await ctx.db.patch("users", user._id, { lastReminderSentAt: now });
}

export async function runEndingSoonReminder(
  ctx: MutationCtx,
  coupleId: Id<"couples">,
): Promise<void> {
  const couple = await ctx.db.get("couples", coupleId);
  if (!couple) return;
  if (couple.endingSoonJobId !== undefined) {
    await ctx.db.patch("couples", coupleId, { endingSoonJobId: undefined });
  }
  const now = Date.now();
  if (
    couple.deletedAt !== undefined ||
    couple.status !== "active" ||
    (couple.endsAt !== undefined &&
      (now >= couple.endsAt || now < couple.endsAt - endingSoonLeadMs(couple.timeframeDays)))
  ) {
    return;
  }
  for (const userId of [couple.playerA, couple.playerB]) {
    if (!userId) continue;
    await deliverEndingSoonToUser(ctx, couple, userId, now, 0);
  }
}

export async function scheduleNewSeasonReminder(
  ctx: MutationCtx,
  coupleId: Id<"couples">,
  now: number,
): Promise<void> {
  const jobId = await ctx.scheduler.runAt(
    now + NEW_SEASON_REMINDER_DELAY_MS,
    internal.reminders.sendNewSeasonReminder,
    { coupleId },
  );
  await ctx.db.patch("couples", coupleId, { newSeasonReminderJobId: jobId });
}

async function deliverNewSeasonToUser(
  ctx: MutationCtx,
  couple: Doc<"couples">,
  userId: Id<"users">,
  now: number,
  deferCount: number,
): Promise<void> {
  if (couple.deletedAt !== undefined || couple.status !== "ended") return;
  const user = await ctx.db.get("users", userId);
  if (!user || user.coupleId !== couple._id || user.remindersEnabled === false) return;

  const allowedAt = nextReminderTime(now, user);
  if (allowedAt > now) {
    if (deferCount < MAX_DEFER_COUNT) {
      await ctx.scheduler.runAt(allowedAt, internal.reminders.sendDeferredSeasonReminder, {
        coupleId: couple._id,
        userId: user._id,
        kind: "newSeason",
        deferCount: deferCount + 1,
      });
    }
    return;
  }

  const partnerId = couple.playerA === user._id ? couple.playerB : couple.playerA;
  const partner = partnerId ? await ctx.db.get("users", partnerId) : null;
  const partnerName = partner?.name ?? "your partner";
  await notify(
    ctx,
    user._id,
    "Ready for round two?",
    `Start a new season with ${partnerName} for a fresh Deck.`,
    { screen: "recap" },
  );
  await ctx.db.patch("users", user._id, { lastReminderSentAt: now });
}

export async function runNewSeasonReminder(
  ctx: MutationCtx,
  coupleId: Id<"couples">,
): Promise<void> {
  const couple = await ctx.db.get("couples", coupleId);
  if (!couple) return;
  if (couple.newSeasonReminderJobId !== undefined) {
    await ctx.db.patch("couples", coupleId, { newSeasonReminderJobId: undefined });
  }
  if (couple.deletedAt !== undefined || couple.status !== "ended") return;
  const now = Date.now();
  for (const userId of [couple.playerA, couple.playerB]) {
    if (!userId) continue;
    await deliverNewSeasonToUser(ctx, couple, userId, now, 0);
  }
}

export async function runDeferredSeasonReminder(
  ctx: MutationCtx,
  args: {
    coupleId: Id<"couples">;
    userId: Id<"users">;
    kind: SeasonReminderKind;
    deferCount: number;
  },
): Promise<void> {
  const couple = await ctx.db.get("couples", args.coupleId);
  if (!couple || couple.deletedAt !== undefined) return;
  const now = Date.now();
  if (args.kind === "endingSoon") {
    await deliverEndingSoonToUser(ctx, couple, args.userId, now, args.deferCount);
  } else {
    await deliverNewSeasonToUser(ctx, couple, args.userId, now, args.deferCount);
  }
}
