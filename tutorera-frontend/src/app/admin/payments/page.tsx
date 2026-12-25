"use client";
import { UI_COLORS, STATUS_COLORS, TEXT_COLORS } from "@/lib/brand";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { CheckCircle, Clock, AlertCircle, XCircle, ArrowLeft } from "lucide-react";
import api from "@/lib/axios";
import { showSuccess, showError } from "@/lib/toast";
import { useAuth } from "@/context/AuthContext";
import { displayAmount } from "@/lib/currency";

const C = UI_COLORS;
const PAYMENT_TRANSITIONS: Record<string, string[]> = {
  pending: ["received", "failed", "disputed"], received: ["confirmed", "failed", "disputed"],
  confirmed: ["partially_refunded", "refunded", "chargeback", "disputed"], failed: ["pending"],
  partially_refunded: ["refunded", "chargeback", "disputed"], disputed: ["confirmed", "refunded", "chargeback"],
  refunded: [], chargeback: [],
};

// Aggregated server-side over every booking in scope (not just the loaded page).
interface PaymentSummary {
  totalBookings: number;
  byStatus: Record<string, { count: number; totals: Record<string, { amount: number; platformFee: number }> }>;
}

const PAGE_SIZE = 50;

interface Booking {
  _id: string;
  paymentConfirmationRequest?: { requestedBy: string; requestedAt: string; evidenceReference: string; note: string } | null;
  student: { name: string; email: string; phone: string; };
  tutor: { name: string; email: string; phone: string; };
  amount: number;
  currency?: string;
  schedule: string;
  status: string;
  paymentStatus: string;
  payoutStatus: string;
  paymentNote: string;
  payoutNote: string;
  platformFee: number;
  tutorPayout: number;
  createdAt: string;
}

function PaymentsContent() {
  const { user } = useAuth();
  const searchParams = useSearchParams();
  const initialStatus = searchParams.get("status") || "all";

  const [bookings, setBookings] = useState<Booking[]>([]);
  const [summary, setSummary] = useState<PaymentSummary | null>(null);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [listError, setListError] = useState("");
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<"payments" | "payouts">("payments");
  const [statusFilter, setStatusFilter] = useState<string>(initialStatus);
  const [updating, setUpdating] = useState<string | null>(null);
  const [note, setNote] = useState<Record<string, string>>({});
  const [evidence, setEvidence] = useState<Record<string, string>>({});
  const [selectedStatus, setSelectedStatus] = useState<Record<string, string>>({});
  const canManagePayments = user?.adminRole === "super_admin" || user?.adminPermissions?.includes("*") || user?.adminPermissions?.includes("payment.manage");

  useEffect(() => {
    const s = searchParams.get("status");
    if (s) setStatusFilter(s);
  }, [searchParams]);

  const loadSummary = () =>
    api.get("/admin/bookings/payment-summary")
      .then(res => setSummary({ totalBookings: res.data.totalBookings ?? 0, byStatus: res.data.byStatus ?? {} }))
      .catch(console.error);

  useEffect(() => { void loadSummary(); }, []);

  // A new filter starts from the first page.
  useEffect(() => { setPage(1); }, [statusFilter, activeTab]);

  useEffect(() => {
    const paymentFilter = activeTab === "payments" && statusFilter !== "all" ? `&paymentStatus=${encodeURIComponent(statusFilter)}` : "";
    setLoading(true);
    setListError("");
    api.get(`/admin/bookings?limit=${PAGE_SIZE}&page=${page}${paymentFilter}`)
      .then(res => {
        setBookings(res.data.bookings || []);
        setTotalPages(Math.max(1, Math.ceil((res.data.total || 0) / PAGE_SIZE)));
      })
      .catch(() => setListError("Failed to load bookings."))
      .finally(() => setLoading(false));
  }, [page, statusFilter, activeTab]);

  const updatePayment = async (id: string, paymentStatus: string) => {
    setUpdating(id);
    try {
      const res = await api.patch(`/admin/bookings/${id}/payment`, {
        paymentStatus,
        paymentNote: note[id] || "",
        // Confirmation is only accepted against a settlement the payment
        // provider already recorded for this booking.
        ...(paymentStatus === "confirmed" ? { paymentEvidenceReference: (evidence[id] || "").trim() } : {}),
      });
      if (res.status === 202) {
        // Confirmation is recorded but not applied: a second finance user must approve it.
        setBookings(prev => prev.map(b => b._id === id ? { ...b, paymentConfirmationRequest: res.data.booking?.paymentConfirmationRequest ?? null } : b));
        setSelectedStatus(prev => { const next = { ...prev }; delete next[id]; return next; });
        showSuccess("Sent to a second finance user for review. It is not confirmed until they approve it.");
        return;
      }
      setBookings(prev => prev.map(b => b._id === id ? { ...b, paymentStatus } : b));
      setSelectedStatus(prev => { const next = { ...prev }; delete next[id]; return next; });
      void loadSummary();
      showSuccess("Payment status updated.");
    } catch {
      showError("Update failed.");
    } finally {
      setUpdating(null);
    }
  };

  const reviewConfirmation = async (id: string, decision: "approve" | "reject") => {
    setUpdating(id);
    try {
      const res = await api.post(`/admin/bookings/${id}/payment/confirmation/review`, {
        decision,
        note: note[id] || "",
      });
      const updated = res.data.booking;
      setBookings(prev => prev.map(b => b._id === id ? { ...b, paymentStatus: updated?.paymentStatus ?? b.paymentStatus, paymentConfirmationRequest: null } : b));
      void loadSummary();
      showSuccess(decision === "approve" ? "Payment confirmed by second reviewer." : "Confirmation rejected.");
    } catch {
      showError("Review failed. Another finance user may need to review, or the confirmation changed.");
    } finally {
      setUpdating(null);
    }
  };

  // Summary stats come from the server aggregate, so they cover every booking.
  const statusTotals = (statuses: string[], field: "amount" | "platformFee") => {
    const totals: Record<string, number> = {};
    for (const s of statuses) {
      for (const [currency, t] of Object.entries(summary?.byStatus[s]?.totals ?? {})) {
        totals[currency] = (totals[currency] || 0) + t[field];
      }
    }
    return Object.entries(totals).map(([currency, value]) => displayAmount(value, currency)).join(" · ") || "—";
  };
  const statusCount = (status: string) => status === "all" ? (summary?.totalBookings ?? 0) : (summary?.byStatus[status]?.count ?? 0);

  return (
    <div style={{ padding: '1.75rem 2rem', maxWidth: '100%', overflowX: 'hidden' }}>
      {/* Breadcrumb */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.4rem' }}>
        <Link href="/admin" style={{ color: TEXT_COLORS.muted, textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.82rem', fontWeight: 700 }}>
          <ArrowLeft size={14} /> Control Tower
        </Link>
        <span style={{ color: UI_COLORS.border }}>/</span>
        <span style={{ fontSize: '0.82rem', fontWeight: 700, color: STATUS_COLORS.purple.color }}>Finance</span>
      </div>
      <div style={{ marginBottom: '1.5rem' }}>
        <h1 style={{ fontSize: '1.5rem', fontWeight: 800, color: TEXT_COLORS.body, margin: 0 }}>Payment Management</h1>
        <p style={{ color: TEXT_COLORS.muted, fontSize: '0.85rem', margin: '0.2rem 0 0' }}>
          Review recorded student payments. RapidPay checkout is available only for enabled market-and-currency combinations; payout settlement is managed separately.
        </p>
      </div>

      {/* Summary Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginBottom: '2rem' }}>
        {[
          { label: "Total Confirmed",  value: statusTotals(["confirmed"], "amount"), icon: <CheckCircle size={20} color={STATUS_COLORS.success.color} />, bg: STATUS_COLORS.success.bg },
          { label: "Pending Payments", value: statusTotals(["pending"], "amount"), icon: <Clock size={20} color={STATUS_COLORS.warning.color} />, bg: STATUS_COLORS.warning.bg },
          { label: "Platform Revenue", value: statusTotals(["confirmed"], "platformFee"), icon: <AlertCircle size={20} color={C.accent} />, bg: UI_COLORS.accentLight },
        ].map(card => (
          <div key={card.label} style={{ backgroundColor: UI_COLORS.surface, borderRadius: '0.75rem', padding: '1.25rem', border: `1px solid ${UI_COLORS.border}`, display: 'flex', gap: '1rem', alignItems: 'center' }}>
            <div style={{ width: '40px', height: '40px', backgroundColor: card.bg, borderRadius: '0.625rem', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              {card.icon}
            </div>
            <div>
              <p style={{ fontSize: '1.1rem', fontWeight: '800', color: C.primary }}>{card.value}</p>
              <p style={{ fontSize: '0.75rem', color: C.gray500 }}>{card.label}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Fee info banner */}
      <div style={{ backgroundColor: STATUS_COLORS.success.bg, border: `1px solid ${STATUS_COLORS.success.border}`, borderRadius: '0.75rem', padding: '0.875rem 1.25rem', marginBottom: '1.5rem', fontSize: '0.82rem', color: STATUS_COLORS.success.color }}>
        💡 <strong>Tutor fee: 20% plus 15% tax on that fee (23% effective tutor deduction).</strong> Students currently pay the agreed amount without a marketplace fee.
        Example: agreed PKR 1,000 → student pays PKR 1,000 → estimated tutor net PKR 770.
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.5rem' }}>
        <div style={{ display: 'flex', gap: '0', backgroundColor: UI_COLORS.surface, borderRadius: '0.75rem', padding: '0.3rem', border: `1px solid ${UI_COLORS.border}`, width: 'fit-content' }}>
          {(["payments", "payouts"] as const).map(tab => (
            <button key={tab} onClick={() => setActiveTab(tab)}
              style={{ padding: '0.6rem 1.5rem', borderRadius: '0.5rem', border: 'none', cursor: 'pointer', fontSize: '0.875rem', fontWeight: '600', textTransform: 'capitalize', backgroundColor: activeTab === tab ? C.accent : 'transparent', color: activeTab === tab ? 'white' : C.gray500 }}>
              {tab === "payments" ? "💳 Student Payments" : "💸 Tutor Payouts"}
            </button>
          ))}
        </div>

        {activeTab === "payments" && (
          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
            {["all", "pending", "failed", "confirmed", "disputed", "refunded"].map(status => {
              const active = statusFilter === status;
              const count = statusCount(status);
              return (
                <button
                  key={status}
                  onClick={() => setStatusFilter(status)}
                  style={{
                    padding: '0.4rem 0.8rem',
                    borderRadius: '999px',
                    fontSize: '0.75rem',
                    fontWeight: active ? 800 : 600,
                    border: active ? `1px solid ${UI_COLORS.accent}` : `1px solid ${UI_COLORS.border}`,
                    background: active ? UI_COLORS.accent : UI_COLORS.surface,
                    color: active ? UI_COLORS.surface : TEXT_COLORS.muted,
                    cursor: 'pointer',
                    textTransform: 'capitalize',
                  }}
                >
                  {status} ({count})
                </button>
              );
            })}
          </div>
        )}
      </div>

      {loading ? (
        <div style={{ textAlign: 'center', padding: '3rem' }}>
          <div style={{ width: '36px', height: '36px', border: `3px solid ${C.accent}`, borderTopColor: 'transparent', borderRadius: '50%', animation: 'spin 0.8s linear infinite', margin: '0 auto' }} />
          <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
        </div>
      ) : listError ? (
        <div style={{ textAlign: 'center', padding: '3rem', color: STATUS_COLORS.danger.color }}>{listError}</div>
      ) : bookings.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '3rem', color: C.gray500 }}>
          <p style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>💳</p>
          <p style={{ fontWeight: '600', color: C.primary }}>No bookings yet</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {bookings.map(booking => {
            const platformFee = booking.platformFee || 0;
            const tutorPayout = booking.tutorPayout || 0;
            const curr = booking.currency || "USD";
            return (
              <div key={booking._id} style={{ backgroundColor: UI_COLORS.surface, borderRadius: '0.75rem', padding: '1.5rem', border: `1px solid ${UI_COLORS.border}` }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1.5rem', alignItems: 'start' }}>

                  {/* Person Info */}
                  <div>
                    {activeTab === "payments" ? (
                      <>
                        <p style={{ fontSize: '0.75rem', color: TEXT_COLORS.muted, marginBottom: '0.3rem' }}>Student</p>
                        <p style={{ fontWeight: '700', color: C.primary, fontSize: '0.95rem' }}>{booking.student?.name}</p>
                        <p style={{ color: C.gray500, fontSize: '0.8rem' }}>{booking.student?.email}</p>
                        <p style={{ color: C.gray500, fontSize: '0.8rem' }}>{booking.student?.phone}</p>
                      </>
                    ) : (
                      <>
                        <p style={{ fontSize: '0.75rem', color: TEXT_COLORS.muted, marginBottom: '0.3rem' }}>Tutor</p>
                        <p style={{ fontWeight: '700', color: C.primary, fontSize: '0.95rem' }}>{booking.tutor?.name}</p>
                        <p style={{ color: C.gray500, fontSize: '0.8rem' }}>{booking.tutor?.email}</p>
                        <p style={{ color: C.gray500, fontSize: '0.8rem' }}>{booking.tutor?.phone}</p>
                      </>
                    )}
                    <p style={{ color: TEXT_COLORS.muted, fontSize: '0.75rem', marginTop: '0.5rem' }}>
                      Booked: {new Date(booking.createdAt).toLocaleDateString()}
                    </p>
                  </div>

                  {/* Amount Breakdown */}
                  <div style={{ backgroundColor: C.gray50, borderRadius: '0.625rem', padding: '1rem' }}>
                    <p style={{ fontSize: '0.75rem', color: TEXT_COLORS.muted, marginBottom: '0.5rem' }}>
                      {activeTab === "payments" ? "Amount to Receive from Student" : "Amount to Pay Tutor"}
                    </p>
                    <p style={{ fontSize: '1.3rem', fontWeight: '800', color: C.primary }}>
                      {curr} {activeTab === "payments"
                        ? booking.amount?.toLocaleString()
                        : tutorPayout.toLocaleString()}
                    </p>
                    {activeTab === "payments" ? (
                      <p style={{ fontSize: '0.75rem', color: C.gray500, marginTop: '0.25rem' }}>
                        Stored fee snapshot: {curr} {platformFee.toLocaleString()}
                      </p>
                    ) : (
                      <p style={{ fontSize: '0.75rem', color: C.gray500, marginTop: '0.25rem' }}>
                        Total booking: {curr} {booking.amount?.toLocaleString()} · Fee: {curr} {platformFee.toLocaleString()}
                      </p>
                    )}
                  </div>

                  {/* Status + Actions */}
                  <div>
                    <p style={{ fontSize: '0.75rem', color: TEXT_COLORS.muted, marginBottom: '0.5rem' }}>
                      {activeTab === "payments" ? "Payment Status" : "Payout Status"}
                    </p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                      {activeTab === "payments" ? (
                        <>
                          {booking.paymentConfirmationRequest && (
                            booking.paymentConfirmationRequest.requestedBy === user?._id ? (
                              <span style={{ fontSize: '0.8rem', color: C.accent }}>Awaiting a second finance user's review</span>
                            ) : (
                              <>
                                <span style={{ fontSize: '0.8rem', color: C.accent }}>Confirmation requested. Review it (note required):</span>
                                <button
                                  type="button"
                                  onClick={() => reviewConfirmation(booking._id, "approve")}
                                  disabled={updating === booking._id || !canManagePayments || (note[booking._id] || "").trim().length < 8}
                                  style={{ padding: '0.5rem', backgroundColor: C.accent, color: UI_COLORS.surface, border: 'none', borderRadius: '0.4rem', cursor: 'pointer', fontSize: '0.8rem', fontWeight: '600' }}>
                                  Approve
                                </button>
                                <button
                                  type="button"
                                  onClick={() => reviewConfirmation(booking._id, "reject")}
                                  disabled={updating === booking._id || !canManagePayments || (note[booking._id] || "").trim().length < 8}
                                  style={{ padding: '0.5rem', border: `1px solid ${UI_COLORS.border}`, borderRadius: '0.4rem', cursor: 'pointer', fontSize: '0.8rem', backgroundColor: UI_COLORS.surface }}>
                                  Reject
                                </button>
                              </>
                            )
                          )}
                          <select
                            title="Payment status"
                            value={selectedStatus[booking._id] || booking.paymentStatus}
                            disabled={!canManagePayments || !!booking.paymentConfirmationRequest}
                            onChange={e => {
                              const nextStatus = e.target.value;
                              const allowed = PAYMENT_TRANSITIONS[booking.paymentStatus] || [];
                              if (nextStatus !== booking.paymentStatus && !allowed.includes(nextStatus)) return;
                              setSelectedStatus(prev => ({ ...prev, [booking._id]: nextStatus }));
                            }}
                            style={{ padding: '0.5rem', border: `1px solid ${UI_COLORS.border}`, borderRadius: '0.4rem', fontSize: '0.8rem', outline: 'none', backgroundColor: UI_COLORS.surface }}>
                            <option value="pending" disabled={booking.paymentStatus !== "pending" && !(PAYMENT_TRANSITIONS[booking.paymentStatus] || []).includes("pending")}>Pending</option>
                            <option value="received" disabled={booking.paymentStatus !== "received" && !(PAYMENT_TRANSITIONS[booking.paymentStatus] || []).includes("received")}>Received (Unconfirmed)</option>
                            <option value="confirmed" disabled={booking.paymentStatus !== "confirmed" && !(PAYMENT_TRANSITIONS[booking.paymentStatus] || []).includes("confirmed")}>Confirmed ✅</option>
                            <option value="refunded" disabled={booking.paymentStatus !== "refunded" && !(PAYMENT_TRANSITIONS[booking.paymentStatus] || []).includes("refunded")}>Refunded</option>
                            {(PAYMENT_TRANSITIONS[booking.paymentStatus] || [])
                              .filter(status => !["pending", "received", "confirmed", "refunded"].includes(status))
                              .map(status => <option key={status} value={status}>{status.replaceAll("_", " ")}</option>)}
                          </select>
                          {selectedStatus[booking._id] === "confirmed" && (
                            <input
                              value={evidence[booking._id] || ""}
                              disabled={!canManagePayments}
                              onChange={e => setEvidence(prev => ({ ...prev, [booking._id]: e.target.value }))}
                              placeholder="Gateway transaction ID (8+ characters)"
                              style={{ padding: '0.5rem', border: `1px solid ${UI_COLORS.border}`, borderRadius: '0.4rem', fontSize: '0.8rem', outline: 'none' }} />
                          )}
                          <input
                            value={note[booking._id] || ""}
                            disabled={!canManagePayments}
                            onChange={e => setNote(prev => ({ ...prev, [booking._id]: e.target.value }))}
                            placeholder="Required change reason (8+ characters)"
                            style={{ padding: '0.5rem', border: `1px solid ${UI_COLORS.border}`, borderRadius: '0.4rem', fontSize: '0.8rem', outline: 'none' }} />
                          <button
                            type="button"
                            onClick={() => updatePayment(booking._id, selectedStatus[booking._id] || booking.paymentStatus)}
                            disabled={updating === booking._id || !canManagePayments || !!booking.paymentConfirmationRequest || !selectedStatus[booking._id] || (note[booking._id] || "").trim().length < 8 || (selectedStatus[booking._id] === "confirmed" && (evidence[booking._id] || "").trim().length < 8)}
                            style={{ padding: '0.5rem', backgroundColor: updating === booking._id ? UI_COLORS.accentBright : C.accent, color: UI_COLORS.surface, border: 'none', borderRadius: '0.4rem', cursor: 'pointer', fontSize: '0.8rem', fontWeight: '600' }}>
                            {updating === booking._id ? "Saving..." : "Update Payment"}
                          </button>
                        </>
                      ) : (
                        <>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', padding: '0.3rem 0.75rem', borderRadius: '999px', fontSize: '0.75rem', fontWeight: '600', backgroundColor: booking.payoutStatus === 'paid' ? STATUS_COLORS.success.bg : STATUS_COLORS.warning.bg, color: booking.payoutStatus === 'paid' ? STATUS_COLORS.success.color : STATUS_COLORS.warning.color, width: 'fit-content' }}>
                            {booking.payoutStatus === 'paid' ? <CheckCircle size={13} /> : <Clock size={13} />}
                            {booking.payoutStatus === 'paid' ? 'Paid Out' : 'Payout Pending'}
                          </div>
                          {booking.payoutStatus !== 'paid' && booking.paymentStatus === 'confirmed' && (
                            <Link
                              href="/admin/payouts"
                              style={{ padding: '0.5rem', backgroundColor: STATUS_COLORS.success.color, color: UI_COLORS.surface, borderRadius: '0.4rem', fontSize: '0.8rem', fontWeight: '600', textAlign: 'center', textDecoration: 'none' }}>
                              Open payout operations
                            </Link>
                          )}
                          {booking.paymentStatus !== 'confirmed' && (
                            <p style={{ fontSize: '0.75rem', color: TEXT_COLORS.muted }}>⚠️ Confirm student payment first</p>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                </div>
              </div>
            );
          })}
        </div>
      )}

      {!loading && !listError && totalPages > 1 && (
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '1rem', marginTop: '1.5rem' }}>
          <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}
            style={{ padding: '0.4rem 1rem', borderRadius: '0.5rem', border: `1px solid ${UI_COLORS.border}`, background: UI_COLORS.surface, cursor: page <= 1 ? 'not-allowed' : 'pointer', opacity: page <= 1 ? 0.5 : 1 }}>
            Previous
          </button>
          <span style={{ fontSize: '0.85rem', color: TEXT_COLORS.muted }}>Page {page} of {totalPages}</span>
          <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages}
            style={{ padding: '0.4rem 1rem', borderRadius: '0.5rem', border: `1px solid ${UI_COLORS.border}`, background: UI_COLORS.surface, cursor: page >= totalPages ? 'not-allowed' : 'pointer', opacity: page >= totalPages ? 0.5 : 1 }}>
            Next
          </button>
        </div>
      )}
    </div>
  );
}

export default function PaymentsPage() {
  return (
    <Suspense fallback={<div style={{ padding: "2rem", textAlign: "center" }}>Loading Payments...</div>}>
      <PaymentsContent />
    </Suspense>
  );
}
