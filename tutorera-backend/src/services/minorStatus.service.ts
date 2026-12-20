// Daily job: recompute `isMinor` for all users with a dateOfBirth.
// A user is a minor if they are under 18 years old.
import User from "../models/User.model";
import logger from "../config/logger";

export async function refreshMinorStatus(): Promise<{ updated: number; scanned: number }> {
  const now = new Date();
  const cutoff = new Date(now.getFullYear() - 18, now.getMonth(), now.getDate());

  const users = await User.find({
    dateOfBirth: { $exists: true, $ne: null },
  }).select("_id dateOfBirth isMinor");

  let updated = 0;
  const bulkOps: any[] = [];

  for (const user of users) {
    const dob = user.dateOfBirth;
    if (!dob) continue;
    const isMinor = dob > cutoff;
    if (user.isMinor !== isMinor) {
      bulkOps.push({
        updateOne: {
          filter: { _id: user._id },
          update: { $set: { isMinor } },
        },
      });
      updated++;
    }
  }

  if (bulkOps.length > 0) {
    await User.bulkWrite(bulkOps);
  }

  logger.info({ updated, scanned: users.length }, "[minor-status-refresh] completed");
  return { updated, scanned: users.length };
}
