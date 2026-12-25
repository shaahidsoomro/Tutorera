import type { EvidenceCitation } from "../contracts";
import type {
  PolicyCitation,
  PolicyDocument,
  PolicySearchFilters,
  PolicySearchResult,
  PolicyStore,
  PolicyType,
} from "./policyStore";
import { POLICY_DOCUMENTS } from "./policies";
import { createPolicyStore, toCitationType } from "./policyStore";

export const policyStore: PolicyStore = createPolicyStore(POLICY_DOCUMENTS);

export function searchPolicies(
  query: string,
  filters: PolicySearchFilters = {}
): PolicySearchResult {
  return policyStore.search(query, filters);
}

export function citePolicy(hit: PolicyDocument): PolicyCitation {
  return {
    type: toCitationType(hit.type),
    id: hit.id,
    title: hit.title,
    section: hit.tags[0] ?? undefined,
    revision: hit.version,
    effectiveFrom: hit.effectiveFrom,
    effectiveTo: hit.effectiveTo ?? undefined,
    passage: hit.content.slice(0, 300),
  };
}

export { POLICY_DOCUMENTS };
export type { PolicyDocument, PolicyCitation, PolicySearchFilters, PolicySearchResult, PolicyStore };
