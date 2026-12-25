// Admin RBAC permission map used for UI gating (nav items and route guard).
//
// SINGLE source of truth on the frontend: AdminGuard and the admin layout both
// import this. It MUST mirror tutorera-backend/src/config/rbac.ts ROLE_PERMISSIONS.
// The backend is authoritative (it enforces every request); this only decides what
// the UI shows. tutorera-backend/src/tests/frontendRbacParity.test.ts fails when the
// two drift apart, so edit both together.

export const ROLE_PERMISSIONS: Record<string, string[]> = {
  super_admin: ["*", "agent.manage"],

  marketplace_operations: [
    "request.read",
    "request.extend",
    "request.rematch",
    "request.close",
    "request.escalate",
    "request.moderate",
    "matching.read",
    "matching.configure",
    "matching.simulate",
    "bookings.read",
    "bookings.manage",
    "market.read",
    "market.configure",
    "analytics.read",
    "system.monitor",
  ],

  student_success: [
    "student.read",
    "request.read",
    "request.extend",
    "request.rematch",
    "request.close",
    "request.escalate",
    "bookings.read",
    "claims.read",
    "analytics.read",
  ],

  tutor_operations: [
    "tutor.read",
    "tutor.quality_manage",
    "tutor.verify",
    "tutor.reject",
    "tutor.suspend",
    "bookings.read",
    "analytics.read",
  ],

  verification_officer: [
    "tutor.read",
    "tutor.verify",
    "tutor.reject",
    "audit.read",
  ],

  trust_and_safety: [
    "safety.read",
    "safety.create",
    "safety.update",
    "safety.resolve",
    "claims.read",
    "claims.manage",
    "users.read",
    "tutor.suspend",
    "users.suspend",
    "users.ban",
    "users.reinstate",
    "request.moderate",
    "audit.read",
  ],

  finance: [
    "claims.read",
    "payment.read",
    "payment.manage",
    "payment.refund",
    "payout.read",
    "payout.approve",
    "payout.process",
    "finance.reconcile",
    "finance.fee_configure",
    "bookings.read",
    "analytics.read",
  ],

  support: [
    "student.read",
    "tutor.read",
    "request.read",
    "bookings.read",
    "claims.read",
    "safety.create",
    "payment.read",
  ],

  growth: [
    "growth.read",
    "growth.manage",
    "broadcast.send",
    "analytics.read",
    "users.read",
  ],

  content: [
    "growth.read",
    "analytics.read",
  ],

  analyst: [
    "analytics.read",
    "request.read",
    "tutor.read",
    "student.read",
    "bookings.read",
    "payment.read",
    "matching.read",
    "growth.read",
    "market.read",
    "audit.read",
    "system.monitor",
  ],
  country_admin: [
    "tutor.read", "tutor.verify", "tutor.reject", "student.read", "request.read",
    "request.extend", "request.rematch", "request.close", "request.moderate", "matching.read", "bookings.read",
    "bookings.manage", "payment.read", "payout.read", "safety.read", "claims.read",
    "analytics.read", "market.read", "audit.read", "system.monitor",
  ],
};

export function hasAdminPermission(
  adminRole?: string,
  adminPermissions?: string[],
  required?: string
): boolean {
  if (!required) return true;
  if (adminRole === "super_admin" || adminPermissions?.includes("*")) return true;
  if (adminPermissions?.includes(required)) return true;
  const perms = ROLE_PERMISSIONS[adminRole || ""] || [];
  return perms.includes("*") || perms.includes(required);
}
