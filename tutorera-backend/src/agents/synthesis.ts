import type {
  Confidence,
  EvidenceCitation,
  EvidenceRecord,
  EvidenceValidationResult,
  ToolExecutionResult,
  SupervisorPlan,
} from "./contracts";

export interface SynthesizedAnswer {
  answer: string | null;
  citations: EvidenceCitation[];
  citationIndex: Map<string, string>;
}

type CitationCategory = "evidence" | "policy" | "document";

function categoryOf(citation: EvidenceCitation): CitationCategory {
  if (citation.type === "policy" || citation.type === "regulation") return "policy";
  if (citation.type === "document") return "document";
  return "evidence";
}

function citationMarker(category: CitationCategory, index: number): string {
  const prefix = category === "policy" ? "P" : category === "document" ? "D" : "E";
  return `[${prefix}${index}]`;
}

function extractNumericMetrics(findings: unknown): Array<{ key: string; value: number }> {
  const metrics: Array<{ key: string; value: number }> = [];
  if (!findings || typeof findings !== "object") return metrics;
  const obj = findings as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      metrics.push({ key, value });
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const nested = extractNumericMetrics(value);
      for (const m of nested) {
        metrics.push({ key: `${key}.${m.key}`, value: m.value });
      }
    }
  }
  return metrics;
}

function formatMetric(key: string, value: number): string {
  const label = key
    .replace(/[._]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
  return `${label}=${value}`;
}

function toolFindingSentence(
  toolName: string,
  recordCount: number,
  findings: unknown,
  marker: string
): string {
  const metrics = extractNumericMetrics(findings);
  const metricPart =
    metrics.length > 0 ? `: ${metrics.map((m) => formatMetric(m.key, m.value)).join(", ")}` : "";
  return `The ${toolName} returned ${recordCount} record(s)${metricPart} ${marker}.`;
}

function policyFindingSentence(policyTitle: string, passage: string, marker: string): string {
  const trimmed = passage.trim().replace(/\s+/g, " ");
  const excerpt = trimmed.length > 220 ? trimmed.slice(0, 220).trim() + "…" : trimmed;
  return `Per ${policyTitle}: "${excerpt}" ${marker}.`;
}

function limitationSentence(limitation: string, marker: string): string {
  return `Limitation: ${limitation} ${marker}.`;
}

export function synthesizeAnswer(
  evidence: EvidenceRecord[],
  toolResults: ToolExecutionResult[],
  validation: EvidenceValidationResult,
  plan: SupervisorPlan
): SynthesizedAnswer {
  const sentenceParts: string[] = [];
  const citations: EvidenceCitation[] = [];
  const citationIndex = new Map<string, string>();

  let evidenceIndex = 0;
  let policyIndex = 0;
  let documentIndex = 0;

  // High-confidence gate: only synthesize definitive answers when validated and high confidence.
  const canSynthesize = validation.approved && validation.confidence === "high";

  if (!canSynthesize) {
    return { answer: null, citations: [], citationIndex };
  }

  // Only consider successful tool results with usable evidence.
  const usable = toolResults.filter(
    (result) =>
      (result.status === "success" || result.status === "partial") &&
      (result.recordCount ?? 0) > 0
  );

  if (usable.length === 0 && evidence.length === 0) {
    return { answer: null, citations: [], citationIndex };
  }

  // Build operational finding sentences.
  for (const result of usable) {
    evidenceIndex += 1;
    const marker = citationMarker("evidence", evidenceIndex);
    sentenceParts.push(toolFindingSentence(result.toolName, result.recordCount ?? 0, result.findings, marker));
  }

  // Collect unique citations from tool results and evidence, building [P]/[D] sentences for policy/docs.
  const processCitation = (citation: EvidenceCitation) => {
    const key = `${citation.id}|${citation.title ?? ""}`;
    if (citationIndex.has(key)) return;
    const cat = categoryOf(citation);
    if (cat === "policy") {
      policyIndex += 1;
      citationIndex.set(key, citationMarker("policy", policyIndex));
      citations.push(citation);
      sentenceParts.push(policyFindingSentence(citation.title ?? "", citation.passage ?? "", citationIndex.get(key)!));
    } else if (cat === "document") {
      documentIndex += 1;
      citationIndex.set(key, citationMarker("document", documentIndex));
      citations.push(citation);
    }
  };

  for (const result of usable) {
    for (const citation of result.citations ?? []) {
      processCitation(citation);
    }
  }
  for (const item of evidence) {
    for (const citation of item.citations ?? []) {
      processCitation(citation);
    }
  }

  // Build limitation sentences from tool results and evidence records.
  for (const result of usable) {
    for (const limitation of result.limitations ?? []) {
      evidenceIndex += 1;
      const marker = citationMarker("evidence", evidenceIndex);
      sentenceParts.push(limitationSentence(limitation, marker));
    }
  }
  for (const item of evidence) {
    for (const limitation of item.limitations ?? []) {
      evidenceIndex += 1;
      const marker = citationMarker("evidence", evidenceIndex);
      sentenceParts.push(limitationSentence(limitation, marker));
    }
  }

  // Add validation warnings as disclosure.
  for (const warning of validation.warnings ?? []) {
    if (warning.startsWith("Limitation:")) continue; // already covered above
    evidenceIndex += 1;
    const marker = citationMarker("evidence", evidenceIndex);
    sentenceParts.push(`Disclosure: ${warning ?? ""} ${marker}.`);
  }

  const answer = sentenceParts.length > 0 ? sentenceParts.join(" ") : null;
  return { answer, citations, citationIndex };
}

export { categoryOf, citationMarker };
