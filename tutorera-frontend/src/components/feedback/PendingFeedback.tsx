"use client";

import RatingModal from "@/components/Dashboard/RatingModal";
import api from "@/lib/axios";
import { showError, showSuccess } from "@/lib/toast";
import { Star } from "lucide-react";
import { useEffect, useState } from "react";

interface PendingItem {
  bookingId: string;
  tutorId: string;
  tutorName: string;
  subject: string;
  completedAt?: string;
}

interface SubmittedItem { bookingId: string; tutorName: string }

/**
 * Sessions the signed-in student, learner or parent has not yet rated (GET /reviews/pending).
 * One student-side rating exists per booking: whichever of parent or learner submits first wins,
 * so a 409 is treated as "already rated" rather than a failure. New ratings are held for admin
 * review and shown here as "pending admin review" until approved.
 */
export default function PendingFeedback() {
  const [items, setItems] = useState<PendingItem[]>([]);
  const [submitted, setSubmitted] = useState<SubmittedItem[]>([]);
  const [active, setActive] = useState<PendingItem | null>(null);
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    let cancelled = false;
    api.get("/reviews/pending")
      .then((res) => { if (!cancelled) setItems(res.data?.pending ?? []); })
      .catch(() => { if (!cancelled) setVisible(false); }); // not a student/parent, or unavailable: stay out of the way
    return () => { cancelled = true; };
  }, []);

  if (!visible || (items.length === 0 && submitted.length === 0)) return null;

  const finish = (item: PendingItem) => {
    setItems((prev) => prev.filter((p) => p.bookingId !== item.bookingId));
    setActive(null);
  };

  const submit = async (item: PendingItem, rating: number, comment: string) => {
    try {
      await api.post(`/reviews/${item.tutorId}`, { rating, comment, bookingId: item.bookingId });
    } catch (err) {
      if ((err as { response?: { status?: number } })?.response?.status === 409) {
        showError(err, "A rating has already been submitted for this session.");
        finish(item);
        return;
      }
      throw err; // RatingModal shows the message inline
    }
    setSubmitted((prev) => [...prev, { bookingId: item.bookingId, tutorName: item.tutorName }]);
    finish(item);
    showSuccess("Thank you! Your rating is pending admin review and will appear once approved.");
  };

  return (
    <section aria-labelledby="pending-feedback-title" style={{ background: "white", border: "1px solid #dce5f4", borderRadius: 16, padding: "1.25rem", marginBottom: 16 }}>
      <h2 id="pending-feedback-title" style={{ margin: "0 0 4px", color: "#021550", fontSize: 18, display: "flex", alignItems: "center", gap: 8 }}><Star size={19} />Rate your sessions</h2>
      <p style={{ margin: "0 0 12px", color: "#64748b", fontSize: 13, lineHeight: 1.6 }}>Each completed session has one student-side rating, from the parent or the learner. Ratings are checked by our team before they appear publicly.</p>
      {submitted.map((s) => (
        <p key={s.bookingId} style={{ margin: "0 0 8px", fontSize: 13, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: "8px 10px" }}>Your rating for {s.tutorName} is pending admin review.</p>
      ))}
      <div style={{ display: "grid", gap: 8 }}>
        {items.map((item) => (
          <div key={item.bookingId} style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "0.75rem", border: "1px solid #e2e8f0", borderRadius: 10 }}>
            <div>
              <strong style={{ color: "#334155" }}>{item.tutorName}</strong>
              <p style={{ margin: "2px 0 0", color: "#64748b", fontSize: 12 }}>{item.subject}{item.completedAt ? ` · completed ${new Date(item.completedAt).toLocaleDateString()}` : ""}</p>
            </div>
            <button type="button" onClick={() => setActive(item)} style={{ border: 0, borderRadius: 8, padding: "0.6rem 0.9rem", fontWeight: 700, cursor: "pointer", minHeight: 44, background: "#fef3c7", color: "#92400e" }}>Rate session</button>
          </div>
        ))}
      </div>
      {active && (
        <RatingModal
          title={`How was your session with ${active.tutorName.split(" ")[0]}?`}
          subtitle={`${active.subject} · your rating will be reviewed before it is published.`}
          onSubmit={(rating, comment) => submit(active, rating, comment)}
          onClose={() => setActive(null)}
        />
      )}
    </section>
  );
}
