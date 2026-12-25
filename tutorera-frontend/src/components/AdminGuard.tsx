"use client";
import { useAuth } from "@/context/AuthContext";
import { hasAdminPermission } from "@/lib/adminPermissions";
import { usePathname,useRouter } from "next/navigation";
import { useEffect } from "react";

const PATH_PERMISSIONS: Record<string, string> = {
  "/admin": "system.monitor",
  "/admin/payments": "payment.read",
  "/admin/payouts": "payout.read",
  "/admin/refunds": "claims.read",
  "/admin/reconciliation": "finance.reconcile",
  "/admin/fee-config": "finance.fee_configure",
  "/admin/safety-cases": "safety.read",
  "/admin/guarantee-claims": "claims.read",
  "/admin/roles": "roles.manage",
  "/admin/audit-logs": "audit.read",
  "/admin/system-health": "system.monitor",
  "/admin/users": "users.read",
  "/admin/markets": "market.read",
  "/admin/control-tower": "system.monitor",
  "/admin/marketplace": "request.read",
  "/admin/approvals": "system.monitor",
  "/admin/parents": "student.read",
  "/admin/at-risk-requests": "request.extend",
  "/admin/onboarding": "users.read",
  "/admin/payout-batches": "payout.read",
  "/admin/payment-providers": "finance.fee_configure",
  "/admin/reports": "analytics.read",
  "/admin/disputes": "claims.read",
  "/admin/billing-disputes": "claims.read",
  "/admin/agreements": "safety.read",
  "/admin/promotions": "growth.manage",
  "/admin/feature-flags": "market.configure",
  "/admin/geography": "market.read",
  "/admin/global-analytics": "analytics.read",
  "/admin/tax-config": "finance.fee_configure",
  "/admin/exchange-rates": "market.read",
  "/admin/email-templates": "broadcast.send",
  "/admin/email-logs": "growth.read",
  "/admin/blogs": "growth.read",
  "/admin/data-integrity": "audit.read",
  "/admin/supervisor-agent": "agent.manage",
  "/admin/age-reviews": "safety.read",
};

const ROUTE_PREFIX_PERMISSIONS: Record<string, string> = {
  "/admin/bookings": "bookings.read",
  "/admin/bookings/": "bookings.read",
  "/admin/requests": "request.read",
  "/admin/supply-gaps": "analytics.read",
  "/admin/liquidity": "analytics.read",
  "/admin/students": "student.read",
  "/admin/tutors": "tutor.read",
  "/admin/applications": "tutor.read",
  "/admin/verifications": "tutor.verify",
  "/admin/tutor-reverification": "tutor.read",
  "/admin/matching": "matching.read",
  "/admin/analytics": "analytics.read",
  "/admin/contacts": "student.read",
  "/admin/broadcasts": "broadcast.send",
  "/admin/student-ratings": "student.read",
  "/admin/tutor-ratings": "tutor.read",
  "/admin/billing-disputes": "claims.read",
  "/admin/tutor-recoveries": "payout.read",
  "/admin/referrals": "growth.read",
  "/admin/academic-framework": "market.configure",
  "/admin/academic-framework/": "market.configure",
  "/admin/notifications": "system.monitor",
};

function getRequiredPermission(pathname: string): string | undefined {
  if (PATH_PERMISSIONS[pathname]) {
    return PATH_PERMISSIONS[pathname];
  }
  for (const [prefix, permission] of Object.entries(ROUTE_PREFIX_PERMISSIONS)) {
    if (pathname.startsWith(prefix + "/") || pathname === prefix) {
      return permission;
    }
  }
  return undefined;
}

export default function AdminGuard({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (loading) return;

    if (!user) {
      router.replace("/login");
      return;
    }

    if (user.role === "pending") {
      router.replace("/select-role");
      return;
    }

    if (user.role !== "admin") {
      router.replace("/dashboard");
      return;
    }

    const requiredPermission = getRequiredPermission(pathname);
    if (requiredPermission && !hasAdminPermission(user.adminRole, user.adminPermissions, requiredPermission)) {
      router.replace("/admin");
    }
  }, [user, loading, router, pathname]);

  if (loading) return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ width: '40px', height: '40px', border: '3px solid #0329B2', borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
      <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );

  if (!user || user.role !== "admin") return null;

  return <>{children}</>;
}
