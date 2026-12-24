// Types and rules for first-session guarantee claims and their evidence.
// Mirrors tutorera-backend guaranteeClaim.controller.ts; the API stays authoritative.

export const MIN_EVIDENCE_STATEMENT = 20;
export const MAX_EVIDENCE_ATTACHMENTS = 5;
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
export const EVIDENCE_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
export const EVIDENCE_ACCEPT = EVIDENCE_MIME_TYPES.join(",");

export interface ClaimAttachment {
  /** Present today. A later API version may omit it and require the signed-URL endpoint instead. */
  url?: string;
  key: string;
  fileName: string;
  mimeType?: string;
  sizeBytes?: number;
  uploadedAt?: string;
}

export interface ClaimEvidence {
  statement?: string;
  attachments?: ClaimAttachment[];
}

export interface GuaranteeClaimLike {
  reason?: string;
  details?: string;
  evidence?: ClaimEvidence | null;
}

export interface EvidenceChecklistItem {
  label: string;
  ok: boolean;
}

/** Same rule as isClaimEvidenceComplete() on the server. */
export function isEvidenceComplete(claim: GuaranteeClaimLike): boolean {
  return evidenceChecklist(claim).every((i) => i.ok);
}

export function evidenceChecklist(claim: GuaranteeClaimLike): EvidenceChecklistItem[] {
  const hasReason = !!claim.reason?.trim();
  if (!claim.evidence) {
    // Legacy claim: reason + details of at least 20 characters, no attachments needed.
    return [
      { label: "Reason given", ok: hasReason },
      { label: `Details of at least ${MIN_EVIDENCE_STATEMENT} characters`, ok: (claim.details?.trim().length ?? 0) >= MIN_EVIDENCE_STATEMENT },
    ];
  }
  return [
    { label: "Reason given", ok: hasReason },
    { label: `Statement of at least ${MIN_EVIDENCE_STATEMENT} characters`, ok: (claim.evidence.statement?.trim().length ?? 0) >= MIN_EVIDENCE_STATEMENT },
    { label: "At least one attachment", ok: (claim.evidence.attachments?.length ?? 0) >= 1 },
  ];
}

export function validateEvidenceFiles(existingCount: number, files: File[]): string | null {
  if (existingCount + files.length > MAX_EVIDENCE_ATTACHMENTS) {
    const room = Math.max(0, MAX_EVIDENCE_ATTACHMENTS - existingCount);
    return `A claim can have at most ${MAX_EVIDENCE_ATTACHMENTS} attachments${existingCount ? ` (you can add ${room} more)` : ""}.`;
  }
  for (const f of files) {
    if (!(EVIDENCE_MIME_TYPES as readonly string[]).includes(f.type)) return `"${f.name}" is not allowed. Use PDF, JPEG, PNG or WebP files.`;
    if (f.size > MAX_EVIDENCE_BYTES) return `"${f.name}" is larger than 8 MB.`;
    if (f.size === 0) return `"${f.name}" is empty.`;
  }
  return null;
}

export function formatBytes(n?: number): string {
  if (typeof n !== "number") return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
