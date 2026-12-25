"use client";

import { DocumentResubmitPanel } from "@/components/Tracking/DocumentResubmitPanel";
import s from "@/components/Tracking/tracking.module.css";
import { useAuth } from "@/context/AuthContext";
import api from "@/lib/axios";
import { STATUS_COLORS, TEXT_COLORS } from "@/lib/brand";
import { AuthenticatedTrackingPayload, VerificationComponents } from "@/types/tracking";
import type { TutorReverificationView } from "@/types/reverification";
import { ArrowLeft,Mail } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback,useEffect,useState } from "react";

export default function TutorResubmitDocsPage() {
  const { user, loading } = useAuth();
  const router = useRouter();
  const [payload, setPayload] = useState<AuthenticatedTrackingPayload | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [documentNeeded, setDocumentNeeded] = useState<Array<keyof VerificationComponents>>([]);

  const fetchPayload = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await api.get("/tracking/application-status");
      setPayload(res.data.payload);
      setFetchError(null);
      // Re-verification: components that read "approved" but have no document on file.
      try {
        const rv = (await api.get("/tutors/me/reverification")).data?.reverification as TutorReverificationView | undefined;
        const byCode: Record<string, keyof VerificationComponents> = {
          missing_identity_document: "cnic", missing_degree: "degree", missing_police_certificate: "police",
        };
        setDocumentNeeded((rv?.missing ?? []).map((m) => byCode[m.code]).filter(Boolean));
      } catch { setDocumentNeeded([]); }
    } catch (err: any) {
      setFetchError(err?.response?.data?.message || "Unable to load your application status.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (loading) return;
    if (!user) { router.replace("/login"); return; }
    if (user.role !== "tutor") { router.replace("/dashboard"); return; }
    fetchPayload();
  }, [user, loading, router, fetchPayload]);

  if (loading || (!payload && !fetchError)) {
    return (
      <div className={s.trackingPage}>
        <div className={s.trackingContainer} role="status">
          <div className={s.spinner} aria-hidden="true" />
          <p className={s.empty}>Loading your document status…</p>
        </div>
      </div>
    );
  }

  if (fetchError) {
    return (
      <div className={s.trackingPage}>
        <div className={s.trackingContainer}>
          <div className={s.card}>
            <p role="alert" style={{ color: STATUS_COLORS.danger.color, marginBottom: 16 }}>{fetchError}</p>
            <Link href="/tutor/application-status" className={s.ctaButton}>Back to application status</Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={s.trackingPage}>
      <div className={s.trackingContainer}>
        {/* Breadcrumb */}
        <div style={{ marginBottom: 24 }}>
          <Link href="/tutor/application-status" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: TEXT_COLORS.muted, textDecoration: "none" }}>
            <ArrowLeft aria-hidden="true" size={15} /> Back to application status
          </Link>
        </div>

        {/* Page header */}
        <div className={s.trackingHeader}>
          <p className={s.trackingEyebrow}>Tutor account</p>
          <h1 className={s.trackingTitle}>Document Resubmission</h1>
          <p className={s.trackingSubtitle}>
            Upload corrected verification documents below. Once submitted, our team will review within 24–48 hours
            and your application status will update automatically.
          </p>
        </div>

        {/* Status overview */}
        {payload && (
          <div className={s.grid} style={{ marginBottom: 16 }}>
            <div className={s.card}>
              <div className={s.cardHeader}>
                <p className={s.cardTitle}>Current status</p>
                {refreshing && <span role="status" style={{ fontSize: 12, color: TEXT_COLORS.muted }}>Refreshing…</span>}
              </div>
              <div className={s.metaRow}>
                <span className={s.metaLabel}>Application ID</span>
                <span className={s.metaValue}>{payload.applicationId}</span>
              </div>
              <div className={s.metaRow}>
                <span className={s.metaLabel}>Overall status</span>
                <span className={s.metaValue}>{payload.canonicalStatusLabel}</span>
              </div>
              <div className={s.metaRow}>
                <span className={s.metaLabel}>Re-verification required</span>
                <span className={s.metaValue} style={{ color: payload.reVerificationRequired ? STATUS_COLORS.danger.color : STATUS_COLORS.success.color }}>
                  {payload.reVerificationRequired ? "Yes — action required" : "No"}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Resubmit panel */}
        {payload?.verificationComponents && (
          <DocumentResubmitPanel
            components={payload.verificationComponents}
            policeRequired={payload.homeTuitionRequired || documentNeeded.includes("police")}
            documentNeeded={documentNeeded}
            onResubmitted={() => {
              // Re-fetch status after successful resubmission
              setTimeout(() => fetchPayload(), 1000);
            }}
          />
        )}

        {/* Help section */}
        <div className={s.card} style={{ marginTop: 16 }}>
          <div className={s.cardHeader}>
            <p className={s.cardTitle}>Need help?</p>
          </div>
          <p style={{ fontSize: 13, color: TEXT_COLORS.muted, margin: "0 0 12px" }}>
            If you&apos;re unsure what to upload or have questions about the verification process, our support team is ready to assist.
          </p>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <a
              href="mailto:support@tutorera.ac.pk"
              style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: TEXT_COLORS.link, textDecoration: "none", fontWeight: 600 }}
            >
              <Mail aria-hidden="true" size={15} /> Email support
            </a>
            <Link
              href="/tutor/application-status"
              style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: TEXT_COLORS.muted, textDecoration: "none" }}
            >
              <ArrowLeft aria-hidden="true" size={15} /> View full application status
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
