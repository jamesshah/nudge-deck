import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx } from "./_generated/server";
import { userFromSession, userMutation } from "./lib/auth";
import { notify } from "./lib/game";
import { recordUserActivity } from "./lib/reminders";
import { MINUTES_PER_DAY } from "./lib/rules";
import {
  cancelCoupleSeasonJobs,
  cancelJob,
  cancelPendingDeliverJobs,
  cancelPendingPlayReminders,
  cancelUserIdleReminder,
} from "./lib/seasonJobs";
import { nullable } from "./lib/validators";

/** Returns null for an unknown or expired session so the app can drop a stale token. */
export const me = query({
  args: { sessionToken: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("users"),
      name: v.string(),
      timeZone: v.string(),
      utcOffsetMinutes: v.number(),
      quietStartMinutes: v.optional(v.number()),
      quietEndMinutes: v.optional(v.number()),
      coupleId: v.optional(v.id("couples")),
      isDevAccount: v.boolean(),
      remindersEnabled: v.boolean(),
    }),
  ),
  handler: async (ctx, { sessionToken }) => {
    const user = await userFromSession(ctx, sessionToken);
    if (!user) return null;
    return {
      _id: user._id,
      name: user.name,
      timeZone: user.timeZone,
      utcOffsetMinutes: user.utcOffsetMinutes,
      quietStartMinutes: user.quietStartMinutes,
      quietEndMinutes: user.quietEndMinutes,
      coupleId: user.coupleId,
      isDevAccount: user.isDevAccount ?? false,
      remindersEnabled: user.remindersEnabled ?? true,
    };
  },
});

export const updateProfile = userMutation({
  args: { name: nullable(v.string()), timeZone: v.string(), utcOffsetMinutes: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const name = args.name?.trim();
    if (name !== undefined && (name.length === 0 || name.length > 40)) {
      throw new ConvexError("Names need to be between 1 and 40 characters.");
    }
    await ctx.db.patch("users", ctx.user._id, {
      timeZone: args.timeZone,
      utcOffsetMinutes: args.utcOffsetMinutes,
      ...(name ? { name } : {}),
    });
    const freshUser = await ctx.db.get("users", ctx.user._id);
    if (freshUser) {
      await recordUserActivity(ctx, freshUser, { now: Date.now() });
    }
    return null;
  },
});

export const setRemindersEnabled = userMutation({
  args: { enabled: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { enabled }) => {
    await ctx.db.patch("users", ctx.user._id, { remindersEnabled: enabled });
    if (!enabled) {
      await cancelUserIdleReminder(ctx, ctx.user._id);
    } else {
      const freshUser = await ctx.db.get("users", ctx.user._id);
      if (freshUser) {
        await recordUserActivity(ctx, freshUser, { now: Date.now(), force: true });
      }
    }
    return null;
  },
});

/** Pass null for both to turn quiet hours off. */
export const setQuietHours = userMutation({
  args: { startMinutes: v.union(v.number(), v.null()), endMinutes: v.union(v.number(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { startMinutes, endMinutes }) => {
    if (startMinutes === null || endMinutes === null) {
      await ctx.db.patch("users", ctx.user._id, {
        quietStartMinutes: undefined,
        quietEndMinutes: undefined,
      });
      return null;
    }
    const valid = (m: number) => Number.isInteger(m) && m >= 0 && m < MINUTES_PER_DAY;
    if (!valid(startMinutes) || !valid(endMinutes)) {
      throw new ConvexError("Quiet hours must be times within the day.");
    }
    await ctx.db.patch("users", ctx.user._id, {
      quietStartMinutes: startMinutes,
      quietEndMinutes: endMinutes,
    });
    return null;
  },
});

/**
 * Permanently deletes the signed-in user, their sessions, and devices.
 * Waiting invites are canceled; active/ended couples are unpaired (soft-deleted)
 * so the partner can invite someone new. Every season the user was part of
 * (including archived ones) has its plays, proof files, hands, and custom
 * Nudges deleted, and Sign in with Apple access is revoked when we hold a token.
 */
export const deleteAccount = userMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const userId = ctx.user._id;
    const coupleId = ctx.user.coupleId;
    const now = Date.now();

    if (coupleId) {
      const couple = await ctx.db.get("couples", coupleId);
      if (couple && couple.deletedAt === undefined) {
        if (couple.status === "waiting") {
          await deleteCoupleContent(ctx, coupleId);
          await ctx.db.delete("couples", couple._id);
        } else {
          const wasActive = couple.status === "active";
          await cancelCoupleSeasonJobs(ctx, couple);
          await ctx.db.patch("couples", coupleId, {
            ...(wasActive ? { status: "ended" as const, endsAt: now } : {}),
            deletedAt: now,
          });
          const partnerId = couple.playerA === userId ? couple.playerB : couple.playerA;
          for (const memberId of [couple.playerA, couple.playerB]) {
            if (!memberId || memberId === userId) continue;
            await ctx.db.patch("users", memberId, { coupleId: undefined });
          }
          if (partnerId) {
            await notify(
              ctx,
              partnerId,
              "Account deleted",
              `${ctx.user.name} deleted their account. You can invite someone new anytime.`,
              { screen: "deck" },
            );
          }
        }
      }
    }

    // Every season this user was ever part of, including archived prior seasons.
    const asPlayerA = await ctx.db
      .query("couples")
      .withIndex("by_playerA", (q) => q.eq("playerA", userId))
      .collect();
    const asPlayerB = await ctx.db
      .query("couples")
      .withIndex("by_playerB", (q) => q.eq("playerB", userId))
      .collect();
    const couples = new Map<Id<"couples">, Doc<"couples">>();
    for (const couple of [...asPlayerA, ...asPlayerB]) couples.set(couple._id, couple);

    for (const couple of couples.values()) {
      await cancelCoupleJobs(ctx, couple);
      await deleteCoupleContent(ctx, couple._id);
      if (couple.status === "waiting") {
        await ctx.db.delete("couples", couple._id);
        continue;
      }
      if (couple.deletedAt === undefined) {
        await ctx.db.patch("couples", couple._id, {
          ...(couple.status === "active" ? { status: "ended" as const, endsAt: now } : {}),
          deletedAt: now,
        });
      }
      for (const memberId of [couple.playerA, couple.playerB]) {
        if (!memberId || memberId === userId) continue;
        const member = await ctx.db.get("users", memberId);
        if (member?.coupleId === couple._id) {
          await ctx.db.patch("users", memberId, { coupleId: undefined });
        }
      }
    }

    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const session of sessions) await ctx.db.delete("sessions", session._id);

    const devices = await ctx.db
      .query("devices")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    for (const device of devices) await ctx.db.delete("devices", device._id);

    if (ctx.user.appleRefreshToken) {
      await ctx.scheduler.runAfter(0, internal.appleAuth.revokeToken, {
        refreshToken: ctx.user.appleRefreshToken,
      });
    }

    await cancelUserIdleReminder(ctx, userId);
    await ctx.db.delete("users", userId);
    return null;
  },
});

/**
 * Cancels a season's remaining timers and its plays' deliver/reminder jobs.
 * Unlike `cancelCoupleSeasonJobs`, this leaves members' idle reminders alone,
 * since an archived season's partner may be playing with someone else now.
 */
async function cancelCoupleJobs(ctx: MutationCtx, couple: Doc<"couples">): Promise<void> {
  await cancelJob(ctx, couple.endSeasonJobId);
  await cancelJob(ctx, couple.endingSoonJobId);
  await cancelJob(ctx, couple.newSeasonReminderJobId);
  if (couple.endSeasonJobId || couple.endingSoonJobId || couple.newSeasonReminderJobId) {
    await ctx.db.patch("couples", couple._id, {
      endSeasonJobId: undefined,
      endingSoonJobId: undefined,
      newSeasonReminderJobId: undefined,
    });
  }
  await cancelPendingDeliverJobs(ctx, couple._id);
  await cancelPendingPlayReminders(ctx, couple._id);
}

/** Deletes a season's plays (and proof files), hands, and custom Nudges. */
async function deleteCoupleContent(ctx: MutationCtx, coupleId: Id<"couples">): Promise<void> {
  const plays = await ctx.db
    .query("plays")
    .withIndex("by_couple", (q) => q.eq("coupleId", coupleId))
    .collect();
  for (const play of plays) {
    if (play.proofStorageId) {
      const file = await ctx.db.system.get("_storage", play.proofStorageId);
      if (file) await ctx.storage.delete(play.proofStorageId);
    }
    await ctx.db.delete("plays", play._id);
  }
  const hands = await ctx.db
    .query("hands")
    .withIndex("by_couple_and_owner", (q) => q.eq("coupleId", coupleId))
    .collect();
  for (const hand of hands) await ctx.db.delete("hands", hand._id);
  const customCards = await ctx.db
    .query("cards")
    .withIndex("by_couple_and_creator", (q) => q.eq("coupleId", coupleId))
    .collect();
  for (const card of customCards) await ctx.db.delete("cards", card._id);
}
