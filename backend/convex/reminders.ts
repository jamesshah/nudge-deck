import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  runDeferredSeasonReminder,
  runEndingSoonReminder,
  runIdleReminder,
  runNewSeasonReminder,
  runPlayReminder,
} from "./lib/reminders";

export const sendPlayReminder = internalMutation({
  args: {
    playId: v.id("plays"),
    expectedState: v.union(v.literal("pending"), v.literal("proofSubmitted")),
    deferCount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runPlayReminder(ctx, args);
    return null;
  },
});

export const sendIdleReminder = internalMutation({
  args: {
    userId: v.id("users"),
    coupleId: v.id("couples"),
    tier: v.number(),
    deferCount: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runIdleReminder(ctx, args);
    return null;
  },
});

export const sendEndingSoonReminder = internalMutation({
  args: { coupleId: v.id("couples") },
  returns: v.null(),
  handler: async (ctx, { coupleId }) => {
    await runEndingSoonReminder(ctx, coupleId);
    return null;
  },
});

export const sendNewSeasonReminder = internalMutation({
  args: { coupleId: v.id("couples") },
  returns: v.null(),
  handler: async (ctx, { coupleId }) => {
    await runNewSeasonReminder(ctx, coupleId);
    return null;
  },
});

export const sendDeferredSeasonReminder = internalMutation({
  args: {
    coupleId: v.id("couples"),
    userId: v.id("users"),
    kind: v.union(v.literal("endingSoon"), v.literal("newSeason")),
    deferCount: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await runDeferredSeasonReminder(ctx, args);
    return null;
  },
});
