"use client";

import { useEffect, useState } from "react";
import api from "@/lib/axios";
import { showSuccess, showError } from "@/lib/toast";
import { UI_COLORS } from "@/lib/brand";

interface AgeReviewItem {
  _id: string;
  student: { _id: string; name: string; email: string };
  reason: string;
  status: "pending" | "in_review" | "approved" | "closed";
  priority?: "low" | "medium" | "high";
  assignedTo?: { _id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
}

export default function AgeReviewsPage() {
  const [reviews, setReviews] = useState<AgeReviewItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("all");
  const [claiming, setClaiming] = useState<string | null>(null);

  const fetchReviews = async () => {
    setLoading(true);
    try {
      const res = await api.get("/admin/safety/age-reviews");
      setReviews(res.data.reviews || []);
    } catch (err) {
      console.error("Failed to load age reviews:", err);
      showError("Failed to load age reviews.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchReviews();
  }, [statusFilter]);

  const filtered = reviews.filter(
    (r) => statusFilter === "all" || r.status === statusFilter
  );

  const claimReview = async (id: string) => {
    setClaiming(id);
    try {
      await api.post(`/admin/safety/age-reviews/${id}/claim`);
      showSuccess("Age review claimed.");
      await fetchReviews();
    } catch (err) {
      showError("Failed to claim age review.");
    } finally {
      setClaiming(null);
    }
  };

  const closeReview = async (id: string) => {
    try {
      await api.post(`/admin/safety/age-reviews/${id}/close`);
      showSuccess("Age review closed.");
      await fetchReviews();
    } catch (err) {
      showError("Failed to close age review.");
    }
  };

  return (
    <div style={{ padding: "1.5rem", maxWidth: 1200, margin: "0 auto" }}>
      <h1 style={{ color: UI_COLORS.gray600, marginBottom: "1rem" }}>
        Age Reviews &nbsp;<span style={{ fontSize: "0.85rem", color: UI_COLORS.gray500 }}>{filtered.length} active</span>
      </h1>

      <div style={{ display: "flex", gap: "0.75rem", marginBottom: "1rem", flexWrap: "wrap" }}>
        {["all", "pending", "in_review", "closed"].map((s) => (
          <button
            key={s}
            onClick={() => setStatusFilter(s)}
            style={{
              padding: "0.45rem 0.9rem",
              borderRadius: "0.4rem",
              border: `1px solid ${UI_COLORS.border}`,
              backgroundColor: statusFilter === s ? UI_COLORS.primary : "white",
              color: statusFilter === s ? "white" : UI_COLORS.gray600,
              fontSize: "0.82rem",
              cursor: "pointer",
            }}
          >
            {s.replace("_", " ").toUpperCase()}
          </button>
        ))}
      </div>

      {loading ? (
        <div style={{ color: UI_COLORS.gray500, padding: "2rem" }}>Loading age reviews…</div>
      ) : filtered.length === 0 ? (
        <div style={{ color: UI_COLORS.gray500, padding: "2rem" }}>
          No age reviews found.
        </div>
      ) : (
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ borderBottom: `2px solid ${UI_COLORS.border}`, textAlign: "left" }}>
              <th style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>Student</th>
              <th style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>Reason</th>
              <th style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>Status</th>
              <th style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>Priority</th>
              <th style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>Assigned</th>
              <th style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.8rem" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((r) => (
              <tr key={r._id} style={{ borderBottom: `1px solid ${UI_COLORS.border}` }}>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600 }}>
                  {r.student.name} <span style={{ color: UI_COLORS.gray500, fontSize: "0.8rem" }}>{r.student.email}</span>
                </td>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600 }}>{r.reason}</td>
                <td style={{ padding: "0.75rem" }}>
                  <span
                    style={{
                      padding: "0.2rem 0.5rem",
                      borderRadius: "0.3rem",
                      fontSize: "0.75rem",
                      textTransform: "uppercase",
                      backgroundColor:
                        r.status === "pending"
                          ? "#fef3c7"
                          : r.status === "in_review"
                            ? "#dbeafe"
                            : r.status === "approved"
                              ? "#d1fae5"
                              : "#f1f5f9",
                      color:
                        r.status === "pending"
                          ? "#92400e"
                          : r.status === "in_review"
                            ? "#1e40af"
                            : r.status === "approved"
                              ? "#065f46"
                              : "#334155",
                    }}
                  >
                    {r.status}
                  </span>
                </td>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.85rem" }}>
                  {r.priority ?? "medium"}
                </td>
                <td style={{ padding: "0.75rem", color: UI_COLORS.gray600, fontSize: "0.85rem" }}>
                  {r.assignedTo?.name ?? "Unassigned"}
                </td>
                <td style={{ padding: "0.75rem" }}>
                  {r.status === "pending" && !r.assignedTo ? (
                    <button
                      onClick={() => claimReview(r._id)}
                      disabled={claiming === r._id}
                      style={{
                        padding: "0.4rem 0.8rem",
                        borderRadius: "0.3rem",
                        border: `1px solid ${UI_COLORS.primary}`,
                        backgroundColor: "white",
                        color: UI_COLORS.primary,
                        fontSize: "0.8rem",
                        cursor: claiming === r._id ? "not-allowed" : "pointer",
                        opacity: claiming === r._id ? 0.6 : 1,
                      }}
                    >
                      {claiming === r._id ? "Claiming…" : "Claim"}
                    </button>
                  ) : r.status === "in_review" ? (
                    <button
                      onClick={() => closeReview(r._id)}
                      style={{
                        padding: "0.4rem 0.8rem",
                        borderRadius: "0.3rem",
                        border: `1px solid ${UI_COLORS.border}`,
                        backgroundColor: "white",
                        color: UI_COLORS.gray600,
                        fontSize: "0.8rem",
                        cursor: "pointer",
                      }}
                    >
                      Close
                    </button>
                  ) : (
                    <span style={{ color: UI_COLORS.gray600, fontSize: "0.8rem" }}>{r.status}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
