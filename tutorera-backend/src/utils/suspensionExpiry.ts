import User from "../models/User.model";
import AccountEnforcement from "../models/AccountEnforcement.model";
import { logAudit } from "./logAudit";

/**
 * Honour `suspendedUntil` (audit A7). No scheduled job lifts timed suspensions,
 * so an expired suspension is lifted lazily the next time the account
 * authenticates. The lift is atomic (only one caller wins) and is recorded in
 * the AccountEnforcement ledger like any other reinstatement.
 *
 * Mutates `user` in place and returns true when a suspension was lifted.
 * Existing sessions stay revoked: `sessionInvalidBefore` set at suspension time
 * is deliberately left untouched.
 */
export async function liftExpiredSuspension(user: {
  _id: any; isActive?: boolean; moderationStatus?: string; suspendedUntil?: Date; moderatedBy?: any; name?: string;
  suspendedAt?: Date; moderationReason?: string;
}): Promise<boolean> {
  if (user.isActive || user.moderationStatus !== "suspended" || !user.suspendedUntil) return false;
  const now = new Date();
  if (user.suspendedUntil.getTime() > now.getTime()) return false;

  const updated = await User.findOneAndUpdate(
    { _id: user._id, moderationStatus: "suspended", suspendedUntil: { $lte: now } },
    { $set: { isActive: true, moderationStatus: "active" }, $unset: { suspendedAt: 1, suspendedUntil: 1 } },
  );
  if (!updated) return false; // another request already lifted it

  const reason = "Timed suspension expired";
  const event = await AccountEnforcement.create({
    user: user._id, action: "reinstated", reason, actor: user.moderatedBy ?? user._id,
    previousStatus: "suspended", resultingStatus: "active",
  });
  await logAudit({
    action: "account_reinstated", actor: "System", entity: "User", targetId: user._id.toString(), targetName: user.name,
    metadata: { reason, enforcementId: event._id.toString(), previousStatus: "suspended", resultingStatus: "active", expired: true },
  });

  user.isActive = true;
  user.moderationStatus = "active";
  user.suspendedUntil = undefined;
  user.suspendedAt = undefined;
  return true;
}
