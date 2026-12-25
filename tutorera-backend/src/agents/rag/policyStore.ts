import type { EvidenceCitation } from "../contracts";

export type PolicyStatus = "draft" | "current" | "superseded" | "archived";
export type PolicyType = "policy" | "sop" | "compliance" | "regulation";
export type PolicyAudience = "public" | "operations" | "finance" | "compliance" | "admin";

export interface PolicyDocument {
  id: string;
  type: PolicyType;
  title: string;
  jurisdiction: string;
  countryCodes: string[];
  audience: PolicyAudience;
  sensitivity: "public" | "internal" | "restricted";
  status: PolicyStatus;
  version: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  supersededBy: string | null;
  content: string;
  tags: string[];
  source?: string;
}

export interface PolicyStore {
  list(): PolicyDocument[];
  get(id: string): PolicyDocument | undefined;
  search(query: string, filters?: PolicySearchFilters): PolicySearchResult;
}

export interface PolicySearchFilters {
  countryCode?: string;
  audience?: PolicyAudience;
  sensitivity?: "public" | "internal" | "restricted";
  status?: PolicyStatus;
  type?: PolicyType;
  asOf?: string;
}

export interface PolicySearchHit {
  document: PolicyDocument;
  citation: PolicyCitation;
  score: number;
  matchedTerms: string[];
  passage: string;
}

export interface PolicySearchResult {
  query: string;
  total: number;
  hits: PolicySearchHit[];
}

export interface PolicyCitation {
  type: "policy" | "document" | "regulation";
  id: string;
  title: string;
  section?: string;
  revision?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  passage: string;
}

export function toCitationType(type: PolicyType): EvidenceCitation["type"] {
  switch (type) {
    case "policy":
      return "policy";
    case "regulation":
      return "regulation";
    default:
      return "document";
  }
}

const NOW = new Date().toISOString();

function isEffective(doc: PolicyDocument, asOf: string): boolean {
  if (doc.status !== "current") return false;
  if (doc.effectiveFrom > asOf) return false;
  if (doc.effectiveTo !== null && doc.effectiveTo < asOf) return false;
  return true;
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
}

function tokenize(value: string): string[] {
  return normalizeText(value).split(/\s+/).filter(Boolean);
}

function scoreDocument(doc: PolicyDocument, terms: string[]): { score: number; matched: string[]; passage: string } {
  const haystack = `${doc.title} ${doc.content}`;
  const normalized = normalizeText(haystack);
  const matched: string[] = [];
  let score = 0;

  for (const term of terms) {
    if (term.length === 0) continue;
    const titleMatches = (doc.title.toLowerCase().split(/\s+/).filter((t) => t === term).length || 0) * 3;
    const contentMatches = (normalized.match(new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\\\]/g, "\\$&")}\\b`, "g")) || []).length;
    const count = titleMatches + contentMatches;
    if (count > 0) {
      matched.push(term);
      score += count;
    }
  }

  const passage = extractPassage(haystack, matched.length > 0 ? matched[0] : terms[0] ?? "");

  return { score, matched, passage };
}

function extractPassage(haystack: string, term: string): string {
  const index = haystack.toLowerCase().indexOf(term.toLowerCase());
  if (index === -1) return haystack.slice(0, 220);
  const start = Math.max(0, index - 120);
  const end = Math.min(haystack.length, index + 220);
  return haystack.slice(start, end).trim();
}

export function createPolicyStore(documents: PolicyDocument[]): PolicyStore {
  const byId = new Map(documents.map((doc) => [doc.id, doc]));

  return {
    list: () => [...documents],
    get: (id) => byId.get(id),
    search: (query, filters = {}) => {
      const asOf = filters.asOf ?? NOW;
      const terms = tokenize(query).filter((t) => t.length > 2);
      const country = filters.countryCode?.toUpperCase();

      const candidates = documents.filter((doc) => {
        if (!isEffective(doc, asOf)) return false;
        if (filters.status && doc.status !== filters.status) return false;
        if (filters.type && doc.type !== filters.type) return false;
        if (filters.audience && doc.audience !== filters.audience) return false;
        if (filters.sensitivity && doc.sensitivity !== filters.sensitivity) return false;
        if (country && !doc.countryCodes.includes(country) && !doc.countryCodes.includes("GLOBAL")) return false;
        return true;
      });

      const scored = candidates.map((doc) => {
        const { score, matched, passage } = scoreDocument(doc, terms);
        return { doc, score, matched, passage };
      });

      const hits = scored
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title))
        .slice(0, 5)
        .map((item) => ({
          document: item.doc,
          citation: {
            type: toCitationType(item.doc.type),
            id: item.doc.id,
            title: item.doc.title,
            section: item.doc.tags[0] ?? undefined,
            revision: item.doc.version,
            effectiveFrom: item.doc.effectiveFrom,
            effectiveTo: item.doc.effectiveTo ?? undefined,
            passage: item.passage,
          },
          score: item.score,
          matchedTerms: item.matched,
          passage: item.passage,
        }));

      return {
        query,
        total: hits.length,
        hits,
      };
    },
  };
}
