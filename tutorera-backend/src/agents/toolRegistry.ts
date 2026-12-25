import {
  AgentContract,
  DataSensitivity,
  ToolContract,
  ToolHandler,
} from "./contracts";
import { z } from "zod";
import { toolHandlers, tutorVerificationBacklogHandler, policySearchHandler } from "./toolHandlers";
import { baseInput, statusInput, toolOutputSchema, policySearchInput } from "./toolSchemas";

type AgentId = "tutor-operations" | "student-operations" | "booking-learning" | "platform-intelligence";

const TOOL_IMPLEMENTATIONS = new Map<string, ToolHandler>();

interface ToolOptions {
  inputSchema?: z.ZodTypeAny;
  timeoutMs?: number;
  cacheTtlSeconds?: number;
  rateLimit?: string;
  rowLimit?: number;
  costClass?: "low" | "medium" | "high";
  auditVisible?: boolean;
}

function defineTool(params: {
  name: string;
  description: string;
  agentId: AgentId;
  permissions: string[];
  dataSensitivity: DataSensitivity;
  handler: ToolHandler;
  options?: ToolOptions;
}): ToolContract {
  const options = params.options ?? {};
  TOOL_IMPLEMENTATIONS.set(params.name, params.handler);
  return {
    name: params.name,
    description: params.description,
    inputSchema: options.inputSchema ?? baseInput,
    outputSchema: toolOutputSchema,
    permissions: params.permissions,
    dataSensitivity: params.dataSensitivity,
    mutability: "read-only",
    sideEffects: "none",
    idempotencySupported: false,
    timeoutMs: options.timeoutMs ?? 8000,
    cacheTtlSeconds: options.cacheTtlSeconds ?? 0,
    rateLimit: options.rateLimit,
    rowLimit: options.rowLimit ?? 1000,
    costClass: options.costClass ?? "low",
    auditVisible: options.auditVisible ?? true,
    agentId: params.agentId,
  };
}

export const TOOL_DEFINITIONS: ToolContract[] = [
  defineTool({
    name: "tutor_verification_backlog",
    description: "Returns current pending, approved, and rejected tutor verification counts plus pending profiles older than 30 days.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "operational",
    handler: tutorVerificationBacklogHandler,
  }),
  defineTool({
    name: "tutor_counts",
    description: "Returns total, active, and inactive tutor accounts plus verification status counts.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.tutorCountsHandler,
  }),
  defineTool({
    name: "tutor_profile_completeness",
    description: "Returns tutor onboarding completeness and missing document-submission counts.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.tutorProfileCompletenessHandler,
  }),
  defineTool({
    name: "tutor_subject_coverage",
    description: "Returns tutor subject, curriculum, and level coverage distributions.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.tutorSubjectCoverageHandler,
  }),
  defineTool({
    name: "tutor_geo_distribution",
    description: "Returns tutor distribution by country and city.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.tutorGeoDistributionHandler,
  }),
  defineTool({
    name: "tutor_onboarding_bottlenecks",
    description: "Returns incomplete tutor onboarding by onboarding step and identifies the largest bottleneck.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.tutorOnboardingBottlenecksHandler,
  }),
  defineTool({
    name: "tutor_public_eligibility",
    description: "Returns tutor profile eligibility indicators such as verification, onboarding, subjects, and active status.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.tutorPublicEligibilityHandler,
  }),
  defineTool({
    name: "tutor_anomalies",
    description: "Returns tutor data-quality and state anomalies without returning individual records.",
    agentId: "tutor-operations",
    permissions: ["tutor.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.tutorAnomaliesHandler,
  }),
  defineTool({
    name: "student_counts",
    description: "Returns total, active, and inactive student account counts.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.studentCountsHandler,
  }),
  defineTool({
    name: "student_onboarding_status",
    description: "Returns student onboarding completion and incomplete counts.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.studentOnboardingStatusHandler,
  }),
  defineTool({
    name: "student_geo_distribution",
    description: "Returns student distribution by country and city.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.studentGeoDistributionHandler,
  }),
  defineTool({
    name: "student_subject_demand",
    description: "Returns active student request demand by subject.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.studentSubjectDemandHandler,
  }),
  defineTool({
    name: "student_unmatched",
    description: "Returns distinct students with active unmatched requests and the underlying request count.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.studentUnmatchedHandler,
  }),
  defineTool({
    name: "student_registration_trends",
    description: "Returns student registration counts for the last 7 and 30 days plus a daily breakdown.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.studentRegistrationTrendsHandler,
  }),
  defineTool({
    name: "student_retention_indicators",
    description: "Returns booking-based student retention proxies and active-request counts.",
    agentId: "student-operations",
    permissions: ["student.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.student_retention_indicators,
  }),
  defineTool({
    name: "booking_counts",
    description: "Returns booking totals, status counts, and recent booking trends.",
    agentId: "booking-learning",
    permissions: ["bookings.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.bookingCountsHandler,
  }),
  defineTool({
    name: "booking_conversion_rate",
    description: "Returns request-to-booking conversion counts and rate.",
    agentId: "booking-learning",
    permissions: ["bookings.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.bookingConversionRateHandler,
  }),
  defineTool({
    name: "booking_response_times",
    description: "Returns tutor bid response-time statistics from bid creation to first view/acceptance event.",
    agentId: "booking-learning",
    permissions: ["bookings.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.bookingResponseTimesHandler,
  }),
  defineTool({
    name: "booking_unmatched_requests",
    description: "Returns active requests without an accepted offer and the total active request count.",
    agentId: "booking-learning",
    permissions: ["bookings.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.bookingUnmatchedRequestsHandler,
  }),
  defineTool({
    name: "booking_subject_demand",
    description: "Returns active and booked request demand by subject.",
    agentId: "booking-learning",
    permissions: ["bookings.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.bookingSubjectDemandHandler,
  }),
  defineTool({
    name: "booking_trends",
    description: "Returns booking counts for the last 7 and 30 days plus a daily breakdown.",
    agentId: "booking-learning",
    permissions: ["bookings.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.bookingTrendsHandler,
  }),
  defineTool({
    name: "platform_kpis",
    description: "Returns platform-wide user, tutor, student, verification, booking, and request KPIs.",
    agentId: "platform-intelligence",
    permissions: ["analytics.read"],
    dataSensitivity: "aggregate",
    handler: toolHandlers.platformKpisHandler,
    options: { timeoutMs: 12000, costClass: "medium" },
  }),
  defineTool({
    name: "platform_verification_trends",
    description: "Returns current tutor verification counts and recently created profile counts.",
    agentId: "platform-intelligence",
    permissions: ["analytics.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.platformVerificationTrendsHandler,
  }),
  defineTool({
    name: "platform_data_quality",
    description: "Returns counts of records missing country, subjects, or currency fields.",
    agentId: "platform-intelligence",
    permissions: ["analytics.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.platformDataQualityHandler,
  }),
  defineTool({
    name: "platform_role_anomalies",
    description: "Returns account role and country-scope anomaly counts without modifying accounts.",
    agentId: "platform-intelligence",
    permissions: ["analytics.read"],
    dataSensitivity: "regulated",
    handler: toolHandlers.platformRoleAnomaliesHandler,
  }),
  defineTool({
    name: "platform_compliance_indicators",
    description: "Returns operational compliance indicators for tutors, bookings, and requests.",
    agentId: "platform-intelligence",
    permissions: ["analytics.read"],
    dataSensitivity: "regulated",
    handler: toolHandlers.platformComplianceIndicatorsHandler,
  }),
  defineTool({
    name: "platform_risk_indicators",
    description: "Returns operational risk indicators with explicit thresholds.",
    agentId: "platform-intelligence",
    permissions: ["analytics.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.platformRiskIndicatorsHandler,
  }),
  defineTool({
    name: "platform_audit_summary",
    description: "Returns audit log totals, action counts, and recent action/entity summaries without actor details.",
    agentId: "platform-intelligence",
    permissions: ["audit.read"],
    dataSensitivity: "regulated",
    handler: toolHandlers.platformAuditSummaryHandler,
    options: { timeoutMs: 12000, costClass: "medium" },
  }),
  defineTool({
    name: "dataset_health",
    description: "Returns source freshness, document counts, and index status for key data collections.",
    agentId: "platform-intelligence",
    permissions: ["agent.platform.read"],
    dataSensitivity: "operational",
    handler: toolHandlers.datasetHealthHandler,
    options: { timeoutMs: 8000, costClass: "low" },
  }),
  defineTool({
    name: "policy_search",
    description:
      "Retrieves effective policy, SOP, compliance, or regulation sections matching a query, filtered by jurisdiction/country, audience, sensitivity, document type, and effective date. Returns citations for grounded answers.",
    agentId: "platform-intelligence",
    permissions: ["rag.search"],
    dataSensitivity: "regulated",
    handler: policySearchHandler,
    options: { inputSchema: policySearchInput, timeoutMs: 10000, costClass: "low" },
  }),
];
export const TOOL_REGISTRY: Map<string, ToolContract> = new Map(
  TOOL_DEFINITIONS.map((tool) => [tool.name, tool])
);

export { TOOL_IMPLEMENTATIONS };

const AGENT_TOOL_NAMES: Record<AgentId, string[]> = {
  "tutor-operations": [
    "tutor_verification_backlog",
    "tutor_counts",
    "tutor_profile_completeness",
    "tutor_subject_coverage",
    "tutor_geo_distribution",
    "tutor_onboarding_bottlenecks",
    "tutor_public_eligibility",
    "tutor_anomalies",
  ],
  "student-operations": [
    "student_counts",
    "student_onboarding_status",
    "student_geo_distribution",
    "student_subject_demand",
    "student_unmatched",
    "student_registration_trends",
    "student_retention_indicators",
  ],
  "booking-learning": [
    "booking_counts",
    "booking_conversion_rate",
    "booking_response_times",
    "booking_unmatched_requests",
    "booking_subject_demand",
    "booking_trends",
  ],
  "platform-intelligence": [
    "platform_kpis",
    "platform_verification_trends",
    "platform_data_quality",
    "platform_role_anomalies",
    "platform_compliance_indicators",
    "platform_risk_indicators",
    "platform_audit_summary",
    "policy_search",
  ],
};

const AGENT_METADATA: Record<AgentId, { name: string; description: string; dataSensitivity: DataSensitivity }> = {
  "tutor-operations": {
    name: "Tutor Operations Agent",
    description:
      "Analyses tutor registrations, verification status, profile completeness, subject coverage, onboarding health, and anomalies.",
    dataSensitivity: "operational",
  },
  "student-operations": {
    name: "Student Operations Agent",
    description:
      "Analyses student accounts, registration trends, onboarding, geographic and subject demand, unmatched students, and retention proxies.",
    dataSensitivity: "operational",
  },
  "booking-learning": {
    name: "Booking Learning Agent",
    description:
      "Analyses booking counts, conversion funnels, response times, unmatched requests, subject demand, and booking trends.",
    dataSensitivity: "operational",
  },
  "platform-intelligence": {
    name: "Platform Intelligence & Compliance Agent",
      description:
        "Monitors platform KPIs, verification trends, data quality, RBAC anomalies, compliance indicators, operational risks, and audit summaries; retrieves effective policy, SOP, compliance, and regulation documents with citations.",
    dataSensitivity: "regulated",
  },
};

export const AGENT_CONTRACTS: AgentContract[] = (Object.keys(AGENT_TOOL_NAMES) as AgentId[]).map((agentId) => {
  const tools = AGENT_TOOL_NAMES[agentId].map((name) => TOOL_REGISTRY.get(name)).filter((tool): tool is ToolContract => tool !== undefined);
  const metadata = AGENT_METADATA[agentId];
  return {
    id: agentId,
    name: metadata.name,
    description: metadata.description,
    version: "1.0.0",
    status: "active",
    permissions: Array.from(new Set(tools.flatMap((tool) => tool.permissions))),
    dataSensitivity: metadata.dataSensitivity,
    timeoutMs: 20000,
    maxParallelTools: 4,
    maxToolsPerTask: 6,
    tools,
  };
});

export function getTool(name: string): ToolContract | undefined {
  return TOOL_REGISTRY.get(name);
}

export function getToolsForAgent(agentId: string): ToolContract[] {
  return AGENT_CONTRACTS.find((agent) => agent.id === agentId)?.tools ?? [];
}

export function getAllToolNames(): string[] {
  return Array.from(TOOL_REGISTRY.keys());
}
