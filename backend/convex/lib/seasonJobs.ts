import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

/** Cancel a scheduled job; ignore if it already ran or was canceled. */
export async function cancelJob(
  ctx: MutationCtx,
  jobId: Id<"_scheduled_functions"> | undefined,
): Promise<void> {
  if (!jobId) return;
  const job = await ctx.db.system.get("_scheduled_functions", jobId);
  if (!job || job.state.kind !== "pending") return;
  try {
    await ctx.scheduler.cancel(jobId);
  } catch {
    // Already completed or canceled.
  }
}

/** Cancel quiet-hours deliver timers still pending for this couple. */
export async function cancelPendingDeliverJobs(
  ctx: MutationCtx,
  coupleId: Id<"couples">,
): Promise<void> {
  const plays = await ctx.db
    .query("plays")
    .withIndex("by_couple", (q) => q.eq("coupleId", coupleId))
    .collect();
  for (const play of plays) {
    if (play.delivered || !play.deliverJobId) continue;
    await cancelJob(ctx, play.deliverJobId);
    await ctx.db.patch("plays", play._id, { deliverJobId: undefined });
  }
}

/** Cancel the pending reminder job for a single play, if any. */
export async function cancelPlayReminderJob(
  ctx: MutationCtx,
  play: Doc<"plays">,
): Promise<void> {
  if (!play.reminderJobId) return;
  await cancelJob(ctx, play.reminderJobId);
  await ctx.db.patch("plays", play._id, { reminderJobId: undefined });
}

/** Cancel all pending play reminder jobs for a couple. */
export async function cancelPendingPlayReminders(
  ctx: MutationCtx,
  coupleId: Id<"couples">,
): Promise<void> {
  const plays = await ctx.db
    .query("plays")
    .withIndex("by_couple", (q) => q.eq("coupleId", coupleId))
    .collect();
  for (const play of plays) {
    if (!play.reminderJobId) continue;
    await cancelJob(ctx, play.reminderJobId);
    await ctx.db.patch("plays", play._id, { reminderJobId: undefined });
  }
}

/** Cancel a user's scheduled idle reminder job and clear its tier. */
export async function cancelUserIdleReminder(
  ctx: MutationCtx,
  userId: Id<"users">,
): Promise<void> {
  const user = await ctx.db.get("users", userId);
  if (!user) return;
  if (user.idleReminderJobId) {
    await cancelJob(ctx, user.idleReminderJobId);
  }
  if (user.idleReminderJobId !== undefined || user.idleReminderTier !== undefined) {
    await ctx.db.patch("users", userId, {
      idleReminderJobId: undefined,
      idleReminderTier: undefined,
    });
  }
}

/**
 * Cancel the couple's season timers, quiet-hours deliver jobs, play reminders, and idle reminders.
 * Call from user-driven exits (unpair, start new season) — not from endSeason itself.
 */
export async function cancelCoupleSeasonJobs(
  ctx: MutationCtx,
  couple: Doc<"couples">,
): Promise<void> {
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
  for (const userId of [couple.playerA, couple.playerB]) {
    if (userId) await cancelUserIdleReminder(ctx, userId);
  }
}
