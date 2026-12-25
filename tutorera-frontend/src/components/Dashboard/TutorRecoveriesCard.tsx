"use client";

import api from "@/lib/axios";
import { STATUS_COLORS, TEXT_COLORS, UI_COLORS } from "@/lib/brand";
import { type MyRecoveries, formatRecoveryDate, formatRecoveryMoney } from "@/lib/tutor-recoveries";
import { useEffect, useState } from "react";
import { DashCard } from "./ui";

const REASON_LABELS: Record<string, string> = {
  refund: "Refunded session",
  billing_dispute: "Billing dispute outcome",
  guarantee_claim: "Guarantee claim outcome",
  adjustment: "Account adjustment",
};

function joinMoney(map: Record<string, number>): string {
  const parts = Object.entries(map).filter(([, v]) => v > 0).map(([c, v]) => formatRecoveryMoney(v, c));
  return parts.length ? parts.join(" · ") : "—";
}

/** Tutor dashboard "Amounts owed" card (GET /tutors/me/recoveries). Hidden when the tutor has no recoveries. */
export default function TutorRecoveriesCard() {
  const [data, setData] = useState<MyRecoveries | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get("/tutors/me/recoveries")
      .then((res) => { if (!cancelled) setData({ items: res.data.items ?? [], outstandingByCurrency: res.data.outstandingByCurrency ?? {}, pendingConfirmationByCurrency: res.data.pendingConfirmationByCurrency ?? {} }); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, []);

  if (failed || !data || data.items.length === 0) return null;

  const applied = data.items.flatMap((i) => i.offsets.filter((o) => o.type === "applied").map((o) => ({ ...o, currency: i.currency, key: `${i.id}-${o.at}-${o.transferRef ?? ""}` })));
  const appliedTotals: Record<string, number> = {};
  for (const i of data.items) {
    const net = i.offsets.reduce((sum, o) => sum + (o.type === "applied" ? (o.amount ?? 0) : -(o.amount ?? 0)), 0);
    if (net > 0) appliedTotals[i.currency] = (appliedTotals[i.currency] ?? 0) + net;
  }
  const live = data.items.filter((i) => i.outstanding > 0 || i.status === "pending_confirmation");

  return (
    <DashCard accent={STATUS_COLORS.warning.color} style={{ marginBottom: "1.25rem" }} aria-label="Amounts owed">
      <h2 style={{ margin: "0 0 0.25rem", fontSize: "1.05rem", fontWeight: 800, color: UI_COLORS.primary }}>Amounts owed</h2>
      <p style={{ margin: "0 0 1rem", fontSize: "0.85rem", color: TEXT_COLORS.secondary, lineHeight: 1.5 }}>
        When a session is refunded after you have already been paid for it, the amount is recovered from your next payout(s). No separate payment is needed from you.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "0.75rem", marginBottom: "1rem" }}>
        <div><div style={{ fontSize: "0.75rem", fontWeight: 700, color: TEXT_COLORS.muted }}>Total owed</div><div style={{ fontSize: "1.2rem", fontWeight: 800, color: TEXT_COLORS.body }}>{joinMoney(data.outstandingByCurrency)}</div></div>
        <div><div style={{ fontSize: "0.75rem", fontWeight: 700, color: TEXT_COLORS.muted }}>Pending confirmation</div><div style={{ fontSize: "1.2rem", fontWeight: 800, color: TEXT_COLORS.body }}>{joinMoney(data.pendingConfirmationByCurrency)}</div></div>
        <div><div style={{ fontSize: "0.75rem", fontWeight: 700, color: TEXT_COLORS.muted }}>Applied to payouts so far</div><div style={{ fontSize: "1.2rem", fontWeight: 800, color: TEXT_COLORS.body }}>{joinMoney(appliedTotals)}</div></div>
      </div>
      <p style={{ margin: "0 0 0.75rem", fontSize: "0.8rem", color: TEXT_COLORS.muted, lineHeight: 1.5 }}>
        Pending confirmation means the related payout is not final yet. Nothing is deducted until it is confirmed; if it fails, no amount is owed.
        If a payout is smaller than the amount owed, the remainder carries over to your following payout.
      </p>
      {live.length > 0 && (
        <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 8 }}>
          {live.map((i) => (
            <li key={i.id} style={{ border: `1px solid ${UI_COLORS.border}`, borderRadius: 10, padding: "0.6rem 0.8rem", fontSize: "0.83rem" }}>
              <strong>{REASON_LABELS[i.reasonType] ?? "Adjustment"}</strong> · {formatRecoveryDate(i.createdAt)}
              <div style={{ color: TEXT_COLORS.secondary }}>
                {i.status === "pending_confirmation"
                  ? `${formatRecoveryMoney(i.amountPendingConfirmation ?? i.amountOwed, i.currency)} pending confirmation`
                  : `${formatRecoveryMoney(i.outstanding, i.currency)} still owed of ${formatRecoveryMoney(i.amountOwed, i.currency)}`}
              </div>
            </li>
          ))}
        </ul>
      )}
      {applied.length > 0 && (
        <details style={{ marginTop: "0.75rem" }}>
          <summary style={{ cursor: "pointer", fontSize: "0.83rem", fontWeight: 700, color: UI_COLORS.accent, minHeight: 24 }}>Offsets applied to payouts ({applied.length})</summary>
          <ul style={{ margin: "0.5rem 0 0", padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
            {applied.map((o) => (
              <li key={o.key} style={{ fontSize: "0.82rem", color: TEXT_COLORS.secondary }}>
                {formatRecoveryMoney(o.amount, o.currency)} · {formatRecoveryDate(o.at)}{o.transferRef ? ` · payout ${o.transferRef}` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}
    </DashCard>
  );
}
