export type ReverificationStatus = "none" | "required" | "submitted" | "verified" | "overdue";

export interface TutorReverificationView {
  status: ReverificationStatus;
  requiredAt?: string | null;
  dueAt: string | null;
  daysRemaining: number | null;
  missing: Array<{ code: string; label: string }>;
  documentsSubmitted: boolean;
  submittedAt?: string | null;
  verifiedAt?: string | null;
}

export interface ReverificationSummary {
  byStatus: Record<ReverificationStatus, number>;
  byReason: Record<string, number>;
  overdue: number;
  dueWithin7Days: number;
  dueDaysDefault: number;
}

export interface ReverificationQueueItem {
  _id: string;
  tutorName?: string;
  tutorEmail?: string;
  city?: string;
  countryCode?: string;
  teachingMode?: string;
  risk: number;
  riskLabel: string;
  reverification: {
    status: ReverificationStatus;
    dueAt?: string;
    reasons: string[];
    remindersSent: number;
  };
}

export interface CampaignResult {
  dryRun: boolean;
  dueInDays: number;
  detected: number;
  alreadyInCampaign: number;
  eligible: number;
  selected: number;
  homeTuitionSelected: number;
  reasons: Record<string, number>;
  risk: Record<string, number>;
  marked?: number;
  raced?: number;
  failed?: number;
}

export const REVERIFICATION_REASON_LABELS: Record<string, string> = {
  missing_identity_document: "Identity document missing",
  missing_degree: "Educational certificate missing",
  missing_demo_video: "Demo video missing",
  missing_police_certificate: "Police / background certificate missing",
  legacy_unverified_documents: "Existing documents never approved",
};

export const REVERIFICATION_RISK_LABELS: Record<string, string> = {
  home_tuition_no_police_certificate: "Home tuition, no police certificate",
  home_tuition_other_gap: "Home tuition, other gap",
  no_police_certificate_online: "Online, no police certificate",
  standard: "Standard",
};
