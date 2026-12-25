// Daily job: keep `isMinor` consistent with `dateOfBirth` for student accounts.
//   - A student who has reached 18 stops being a minor (age-out, audit T11).
//   - A student whose date of birth says they are under 18 but who is flagged as an adult is
//     re-flagged as a minor (safeguarding fail-safe; guardian-consent gates then apply).
// Only students are touched. Each change is guarded by the previous isMinor value, so concurrent
// manual corrections win, re-running is a no-op, and every change is written to the audit log.
import User from "../models/User.model";
import logger from "../config/logger";
import { logAudit } from "../utils/logAudit";

const BATCH_SIZE = 500;
const MAX_BATCHES = 200; // 100k accounts per direction per run; the next run continues.

/** Midnight UTC, 18 years before `now`: anyone born on or before it is an adult today. */
export function adultCutoff(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate()));
}

type Direction = { name: "aged_out" | "relocked"; filter: Record<string, unknown>; to: boolean; action: string };

export async function refreshMinorStatus(now: Date = new Date()): Promise<{ updated: number; agedOut: number; relocked: number; scanned: number }> {
  const cutoff = adultCutoff(now);
  const directions: Direction[] = [
    { name: "aged_out", to: false, action: "student_minor_status_aged_out",
      filter: { role: "student", isMinor: true, dateOfBirth: { $ne: null, $lte: cutoff } } },
    { name: "relocked", to: true, action: "student_minor_status_relocked",
      filter: { role: "student", isMinor: { $ne: true }, dateOfBirth: { $gt: cutoff } } },
  ];

  const counts = { aged_out: 0, relocked: 0 };
  for (const dir of directions) {
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const users = await User.find(dir.filter).select("_id dateOfBirth").limit(BATCH_SIZE).lean();
      if (users.length === 0) break;
      let modified = 0;
      for (const u of users) {
        // Same predicate again so a concurrent change (e.g. a verified DOB correction) is never overwritten.
        const res = await User.updateOne({ _id: u._id, ...dir.filter }, { $set: { isMinor: dir.to } });
        if (res.modifiedCount !== 1) continue;
        modified++;
        await logAudit({
          action: dir.action, actor: "System", entity: "User", targetId: String(u._id),
          metadata: { isMinor: dir.to, dateOfBirth: u.dateOfBirth, job: "minor-status-refresh" },
        });
      }
      counts[dir.name] += modified;
      if (modified === 0) break; // nothing progressed (all raced): avoid spinning, next run retries
    }
  }

  const updated = counts.aged_out + counts.relocked;
  const scanned = updated; // only accounts needing a change are read
  logger.info({ agedOut: counts.aged_out, relocked: counts.relocked }, "[minor-status-refresh] completed");
  return { updated, agedOut: counts.aged_out, relocked: counts.relocked, scanned };
}
