"use client";

import { useEffect, useState } from "react";
import axiosInstance from "@/lib/axios";
import { STATUS_COLORS, TEXT_COLORS } from "@/lib/brand";
import { DashButton, DashCard, StatusBadge } from "@/components/Dashboard/ui";
import type { TutorReverificationView } from "@/types/reverification";

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-PK", { day: "numeric", month: "long", year: "numeric" });

/**
 * Re-verification notice for tutors the platform has asked to confirm their
 * documents (audit T1). Renders nothing for tutors outside the campaign, and
 * never blocks the dashboard.
 */
export default function ReverificationBanner() {
  const [view, setView] = useState<TutorReverificationView | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await axiosInstance.get("/tutors/me/reverification");
        if (!cancelled) setView(res.data?.reverification ?? null);
      } catch {
        // Informational card only: stay silent if the status cannot be loaded.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  if (!view || view.status === "none" || view.status === "verified") return null;

  const overdue = view.status === "overdue";
  const submitted = view.status === "submitted";
  const tone = overdue ? STATUS_COLORS.danger : submitted ? STATUS_COLORS.info : STATUS_COLORS.warning;
  const title = submitted
    ? "Re-verification submitted"
    : overdue
      ? "Profile re-verification is overdue"
      : "Please re-verify your tutor profile";

  return (
    <DashCard accent={tone.color} style={{ marginBottom: "1rem" }} role="region" aria-label="Profile re-verification">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "1rem", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 320px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap", marginBottom: "0.4rem" }}>
            <h2 style={{ fontSize: "1.05rem", fontWeight: 800, color: TEXT_COLORS.primary, margin: 0 }}>{title}</h2>
            <StatusBadge tone={overdue ? "danger" : submitted ? "info" : "warning"}>
              {submitted ? "Under review" : overdue ? "Overdue" : "Action required"}
            </StatusBadge>
          </div>
          <p style={{ color: TEXT_COLORS.secondary, fontSize: "0.9rem", margin: "0 0 0.5rem" }}>
            {submitted
              ? "Thank you. Our team is reviewing your documents."
              : "As part of our ongoing safety checks, we need to confirm the documents on your profile."}
          </p>
          {view.dueAt && !submitted && (
            <p style={{ color: tone.color, fontSize: "0.85rem", fontWeight: 700, margin: "0 0 0.5rem" }}>
              {overdue
                ? `Was due on ${formatDate(view.dueAt)}`
                : `Due by ${formatDate(view.dueAt)}${view.daysRemaining !== null ? ` (${Math.max(view.daysRemaining, 0)} day${view.daysRemaining === 1 ? "" : "s"} left)` : ""}`}
            </p>
          )}
          {view.missing.length > 0 && !submitted && (
            <>
              <p style={{ color: TEXT_COLORS.body, fontSize: "0.85rem", fontWeight: 700, margin: "0.25rem 0" }}>What we need from you:</p>
              <ul style={{ color: TEXT_COLORS.secondary, fontSize: "0.85rem", margin: 0, paddingLeft: "1.2rem" }}>
                {view.missing.map((item) => <li key={item.code}>{item.label}</li>)}
              </ul>
            </>
          )}
        </div>
        {!submitted && (
          <DashButton variant="primary" href="/tutor/resubmit-docs">
            Upload documents
          </DashButton>
        )}
      </div>
    </DashCard>
  );
}
