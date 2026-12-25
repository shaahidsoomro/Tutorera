import { v4 as uuidv4 } from "uuid";
import { SupervisorPlan } from "./contracts";

const AGENT_IDS = [
  "tutor-operations",
  "student-operations",
  "booking-learning",
  "platform-intelligence",
] as const;

type AgentId = (typeof AGENT_IDS)[number];

interface IntentRule {
  intent: string;
  patterns: RegExp[];
  agents: AgentId[];
  tools: string[];
  policyTopics?: string[];
  excludeIntents?: string[];
}

const OVERVIEW_TOOLS = [
  "platform_kpis",
  "tutor_counts",
  "student_counts",
  "booking_counts",
  "platform_verification_trends",
  "dataset_health",
];

const AGENT_SUMMARY_TOOLS: Record<AgentId, string[]> = {
  "tutor-operations": ["tutor_counts", "tutor_profile_completeness", "tutor_subject_coverage"],
  "student-operations": ["student_counts", "student_registration_trends", "student_subject_demand"],
  "booking-learning": ["booking_counts", "booking_conversion_rate", "booking_unmatched_requests"],
  "platform-intelligence": ["platform_kpis", "platform_data_quality", "platform_role_anomalies", "dataset_health"],
};

const INTENT_RULES: IntentRule[] = [
  {
    intent: "agent_summary",
    patterns: [/summary\s+for\s+(tutor-operations|student-operations|booking-learning|platform-intelligence)/i],
    agents: ["tutor-operations"],
    tools: ["tutor_counts"],
  },
  {
    intent: "verification_backlog",
    patterns: [
      /verification\s+backlog/i,
      /pending\s+verification/i,
      /awaiting\s+verification/i,
      /(?:tutors?|profiles?)[^.]{0,40}\bverification\b/i,
    ],
    agents: ["tutor-operations"],
    tools: ["tutor_verification_backlog"],
    excludeIntents: ["tutor_counts"],
  },
  {
    intent: "profile_completeness",
    patterns: [
      /profile\s+completeness/i,
      /incomplete\s+profiles?/i,
      /missing\s+(?:documents?|cnic|degree|video|intro)/i,
    ],
    agents: ["tutor-operations"],
    tools: ["tutor_profile_completeness"],
  },
  {
    intent: "subject_coverage",
    patterns: [
      /subject\s+coverage/i,
      /coverage\s+gaps?/i,
      /insufficient\s+coverage/i,
      /subjects?\s+(?:with\s+)?(?:insufficient|low|coverage)/i,
    ],
    agents: ["tutor-operations"],
    tools: ["tutor_subject_coverage"],
  },
  {
    intent: "onboarding_bottleneck",
    patterns: [
      /onboarding\s+(?:bottleneck|blockers?|health)/i,
      /onboarding\s+steps?/i,
      /onboarding\s+issues?/i,
    ],
    agents: ["tutor-operations"],
    tools: ["tutor_onboarding_bottlenecks"],
  },
  {
    intent: "registration_trends",
    patterns: [
      /registration\s+trends?/i,
      /new\s+students?/i,
      /student\s+registrations?/i,
    ],
    agents: ["student-operations"],
    tools: ["student_registration_trends"],
    excludeIntents: ["student_counts"],
  },
  {
    intent: "retention_indicators",
    patterns: [/retention/i, /churn/i, /repeat\s+students?/i],
    agents: ["student-operations"],
    tools: ["student_retention_indicators"],
  },
  {
    intent: "conversion_funnel",
    patterns: [
      /conversion\s+funnel/i,
      /conversion\s+rate/i,
      /request(?:'s)?\s+to\s+booking/i,
      /booking\s+conversion/i,
    ],
    agents: ["booking-learning"],
    tools: ["booking_conversion_rate"],
    excludeIntents: ["booking_counts", "booking_lifecycle"],
  },
  {
    intent: "booking_lifecycle",
    patterns: [
      /booking\s+lifecycle/i,
      /booking\s+status/i,
      /booking\s+counts?/i,
      /how\s+many\s+bookings?/i,
      /total\s+bookings?/i,
    ],
    agents: ["booking-learning"],
    tools: ["booking_counts"],
  },
  {
    intent: "tutor_response_time",
    patterns: [/response\s+times?/i, /tutor\s+response/i, /time\s+to\s+respond/i],
    agents: ["booking-learning"],
    tools: ["booking_response_times"],
  },
  {
    intent: "unmatched_demand",
    patterns: [
      /unmatched\s+requests?/i,
      /unmatched\s+demand/i,
      /no\s+tutor/i,
      /requests?\s+without\s+(?:an?\s+)?(?:offer|match)/i,
    ],
    agents: ["booking-learning"],
    tools: ["booking_unmatched_requests"],
  },
  {
    intent: "unmatched_students",
    patterns: [
      /unmatched\s+students?/i,
      /students?\s+.*unmatched/i,
      /awaiting\s+match/i,
    ],
    agents: ["student-operations"],
    tools: ["student_unmatched"],
  },
  {
    intent: "data_quality",
    patterns: [
      /data\s+quality/i,
      /data\s+completeness/i,
      /incomplete\s+data/i,
      /data\s+consistency/i,
    ],
    agents: ["platform-intelligence"],
    tools: ["platform_data_quality"],
  },
  {
    intent: "rbac_anomaly",
    patterns: [/rbac/i, /role\s+anomalies?/i, /permission\s+anomalies?/i],
    agents: ["platform-intelligence"],
    tools: ["platform_role_anomalies"],
  },
  {
    intent: "audit_summary",
    patterns: [/audit\s+summary/i, /audit\s+logs?/i, /\baudit\b/i],
    agents: ["platform-intelligence"],
    tools: ["platform_audit_summary"],
  },
  {
    intent: "operational_risk",
    patterns: [
      /operational\s+risk/i,
      /risk\s+indicators?/i,
      /platform\s+risk/i,
      /risk\s+signals?/i,
    ],
    agents: ["platform-intelligence"],
    tools: ["platform_risk_indicators"],
  },
  {
    intent: "compliance_indicators",
    patterns: [/compliance\s+indicators?/i, /public\s+profile\s+compliance/i],
    agents: ["platform-intelligence"],
    tools: ["platform_compliance_indicators"],
  },
  {
    intent: "platform_kpis",
    patterns: [
      /platform\s+kpis?/i,
      /platform\s+metrics?/i,
      /platform\s+overview/i,
      /dashboard\s+kpis?/i,
    ],
    agents: ["platform-intelligence"],
    tools: ["platform_kpis"],
  },
  {
    intent: "verification_trends",
    patterns: [/verification\s+trends?/i],
    agents: ["platform-intelligence"],
    tools: ["platform_verification_trends"],
  },
  {
    intent: "tutor_counts",
    patterns: [
      /how\s+many\s+tutors?/i,
      /tutor\s+counts?/i,
      /total\s+tutors?/i,
      /tutor\s+registrations?/i,
    ],
    agents: ["tutor-operations"],
    tools: ["tutor_counts"],
  },
  {
    intent: "student_counts",
    patterns: [
      /how\s+many\s+students?/i,
      /student\s+counts?/i,
      /total\s+students?/i,
      /student\s+registrations?/i,
    ],
    agents: ["student-operations"],
    tools: ["student_counts"],
  },
  {
    intent: "booking_counts",
    patterns: [
      /booking\s+counts?/i,
      /total\s+bookings?/i,
      /how\s+many\s+bookings?/i,
    ],
    agents: ["booking-learning"],
    tools: ["booking_counts"],
  },
  {
    intent: "student_onboarding_status",
    patterns: [/student\s+onboarding/i, /onboarding\s+completion/i],
    agents: ["student-operations"],
    tools: ["student_onboarding_status"],
  },
  {
    intent: "tutor_onboarding_status",
    patterns: [/tutor\s+onboarding/i, /onboarding\s+completion/i],
    agents: ["tutor-operations"],
    tools: ["tutor_profile_completeness"],
  },
  {
    intent: "geo_distribution",
    patterns: [/distribution/i, /by\s+country/i, /by\s+city/i],
    agents: ["tutor-operations", "student-operations"],
    tools: ["tutor_geo_distribution", "student_geo_distribution"],
  },
  {
    intent: "subject_demand",
    patterns: [/subject\s+demand/i, /demand\s+by\s+subject/i],
    agents: ["student-operations", "booking-learning"],
    tools: ["student_subject_demand", "booking_subject_demand"],
  },
  {
    intent: "demand_analysis",
    patterns: [/demand\s+analysis/i, /open\s+request\s+demand/i, /demand\s+overview/i],
    agents: ["student-operations", "booking-learning"],
    tools: ["student_subject_demand", "booking_subject_demand"],
  },
  {
    intent: "booking_trends",
    patterns: [/booking\s+trends?/i, /bookings?\s+over\s+time/i],
    agents: ["booking-learning"],
    tools: ["booking_trends"],
  },
  {
    intent: "platform_overview",
    patterns: [/overview/i, /summary\s+report/i, /dashboard/i, /operational\s+report/i],
    agents: ["tutor-operations", "student-operations", "booking-learning", "platform-intelligence"],
    tools: OVERVIEW_TOOLS,
  },
  {
    intent: "policy_question",
    patterns: [/policy\b/i, /\bsla\b/i, /\brules?\b/i, /compliance\s+requirements?/i],
    agents: ["platform-intelligence"],
    tools: ["policy_search"],
    policyTopics: ["policy"],
  },
];

const COUNTRIES: Record<string, string> = {
  pk: "PK",
  pakistan: "PK",
  us: "US",
  usa: "US",
  "united states": "US",
  uk: "GB",
  gb: "GB",
  "united kingdom": "GB",
  ca: "CA",
  canada: "CA",
  in: "IN",
  india: "IN",
  ae: "AE",
  "uae": "AE",
  "united arab emirates": "AE",
  sa: "SA",
  "saudi arabia": "SA",
  ng: "NG",
  nigeria: "NG",
  ke: "KE",
  kenya: "KE",
};

const AMBIGUOUS_COUNTRY_ALIASES = new Set(["in", "us"]);
const SAFE_SHORT_COUNTRY_CODES = new Set(["uk", "gb", "ca", "ae", "sa", "ng", "ke"]);

const PERIOD_SENSITIVE_INTENTS = new Set([
  "verification_backlog",
  "tutor_counts",
  "profile_completeness",
  "subject_coverage",
  "onboarding_bottleneck",
  "registration_trends",
  "student_counts",
  "student_onboarding_status",
  "conversion_funnel",
  "booking_lifecycle",
  "tutor_response_time",
  "unmatched_demand",
  "unmatched_students",
  "geo_distribution",
  "subject_demand",
  "booking_trends",
]);

const COUNTRY_SENSITIVE_INTENTS = new Set([
  "verification_backlog",
  "tutor_counts",
  "profile_completeness",
  "subject_coverage",
  "onboarding_bottleneck",
  "registration_trends",
  "student_counts",
  "student_onboarding_status",
  "conversion_funnel",
  "booking_lifecycle",
  "tutor_response_time",
  "unmatched_demand",
  "unmatched_students",
  "geo_distribution",
  "subject_demand",
  "booking_trends",
]);

const INTENT_LABELS: Record<string, string> = {
  verification_backlog: "verification backlog",
  profile_completeness: "profile completeness",
  subject_coverage: "subject coverage",
  onboarding_bottleneck: "onboarding bottlenecks",
  registration_trends: "registration trends",
  retention_indicators: "retention indicators",
  conversion_funnel: "booking conversion",
  booking_lifecycle: "booking lifecycle",
  tutor_response_time: "tutor response times",
  unmatched_demand: "unmatched demand",
  unmatched_students: "unmatched students",
  data_quality: "data quality",
  rbac_anomaly: "RBAC anomalies",
  audit_summary: "audit summary",
  operational_risk: "operational risks",
  compliance_indicators: "compliance indicators",
  platform_kpis: "platform KPIs",
  verification_trends: "verification trends",
  tutor_counts: "tutor counts",
  student_counts: "student counts",
  booking_counts: "booking counts",
  student_onboarding_status: "student onboarding status",
  tutor_onboarding_status: "tutor onboarding completeness",
  geo_distribution: "geographic distribution",
  subject_demand: "subject demand",
  demand_analysis: "demand analysis",
  booking_trends: "booking trends",
  platform_overview: "platform overview",
  policy_question: "policy question",
  agent_summary: "agent summary",
  unrecognized: "unrecognized request",
};

function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

function extractCountry(query: string): string | null {
  const lower = query.toLowerCase();
  const original = query;
  const codes = Object.entries(COUNTRIES).sort((a, b) => b[0].length - a[0].length);
  for (const [alias, code] of codes) {
    if (alias.length < 3 && AMBIGUOUS_COUNTRY_ALIASES.has(alias)) continue;
    if (alias.length < 3 && !SAFE_SHORT_COUNTRY_CODES.has(alias)) continue;
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?:^|[^a-z])${escaped}(?:[^a-z]|$)`, "i");
    if (pattern.test(lower)) return code;
  }
  const codeMatch = original.match(/\b([A-Za-z]{2})\b/g);
  if (codeMatch) {
    for (const token of codeMatch) {
      const code = token.toUpperCase();
      if (!Object.values(COUNTRIES).includes(code)) continue;
      if (token === code || SAFE_SHORT_COUNTRY_CODES.has(token.toLowerCase())) return code;
    }
  }
  return null;
}

function extractPeriodDays(query: string): number | null {
  const lower = query.toLowerCase();
  const relative = lower.match(/last\s+(\d+)\s+(day|days|week|weeks|month|months)/i);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    if (unit.startsWith("day")) return amount;
    if (unit.startsWith("week")) return amount * 7;
    if (unit.startsWith("month")) return amount * 30;
  }
  if (/\blast\s+week\b/i.test(lower)) return 7;
  if (/\blast\s+month\b/i.test(lower)) return 30;
  if (/\bthis\s+month\b/i.test(lower)) return 30;
  if (/\btoday\b/i.test(lower)) return 1;
  if (/\blast\s+7\s+days\b/i.test(lower)) return 7;
  if (/\blast\s+30\s+days\b/i.test(lower)) return 30;
  return null;
}

function extractYear(query: string): number | null {
  const match = query.match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : null;
}

function extractStatus(query: string): string | null {
  const lower = query.toLowerCase();
  const statuses = [
    "pending",
    "approved",
    "rejected",
    "open",
    "booked",
    "completed",
    "cancelled",
    "upcoming",
    "ongoing",
  ];
  for (const status of statuses) {
    const pattern = new RegExp(`\\b${status}\\b`, "i");
    if (pattern.test(lower)) return status;
  }
  return null;
}

function extractSubject(query: string): string | null {
  const match = query.match(/\b(?:subject|subjects)\s*(?:of|in|for|:)?\s+([a-z][a-z0-9 +\-]{2,80})/i);
  return match?.[1]?.trim() ?? null;
}

function extractCurriculum(query: string): string | null {
  const match = query.match(/\b(?:curriculum|curricula)\s*(?:of|in|for|:)?\s+([a-z][a-z0-9 +\-]{2,80})/i);
  return match?.[1]?.trim() ?? null;
}

function extractEntities(query: string): SupervisorPlan["entities"] {
  const entities: SupervisorPlan["entities"] = {};
  const country = extractCountry(query);
  const periodDays = extractPeriodDays(query);
  const status = extractStatus(query);
  const subject = extractSubject(query);
  const curriculum = extractCurriculum(query);

  if (country) entities.country = country;
  if (periodDays !== null) entities.periodDays = periodDays;
  if (status) entities.status = status;
  if (subject) entities.subject = subject;
  if (curriculum) entities.curriculum = curriculum;
  return entities;
}

function filtersFromEntities(entities: SupervisorPlan["entities"]): Record<string, unknown> {
  const filters: Record<string, unknown> = {};
  if (entities.country !== undefined) filters.country = entities.country;
  if (entities.periodDays !== undefined) filters.periodDays = entities.periodDays;
  if (entities.status !== undefined) filters.status = entities.status;
  if (entities.subject !== undefined) filters.subject = entities.subject;
  if (entities.curriculum !== undefined) filters.curriculum = entities.curriculum;
  return filters;
}

function isSummaryForAgent(query: string): AgentId | null {
  const match = query.match(/summary\s+for\s+(tutor-operations|student-operations|booking-learning|platform-intelligence)/i);
  return (match?.[1] as AgentId | undefined) ?? null;
}

function buildPlan(
  query: string,
  requestedBy: string,
  correlationId: string,
  startedMs: number,
  matches: IntentRule[],
  clarification?: SupervisorPlan["clarification"]
): SupervisorPlan {
  const agents = unique(matches.flatMap((rule) => rule.agents));
  const tools = unique(matches.flatMap((rule) => rule.tools));
  const entities = extractEntities(query);
  const filters = filtersFromEntities(entities);
  const policyTopics = unique(matches.flatMap((rule) => rule.policyTopics ?? []));
  const policyRequired = policyTopics.length > 0 || matches.some((rule) => rule.intent === "policy_question");
  const intent = matches[0]?.intent ?? "unrecognized";
  const intentConfidence = matches.length === 0 ? 0 : Math.min(1, 0.65 + matches.length * 0.1);
  const assumptions: string[] = [];

  if (matches.length === 0) {
    assumptions.push("The query did not match a supported operational intent.");
  }
  if (policyRequired) {
    assumptions.push("Policy claims are answered only from retrieved policy documents with citations, not from model memory.");
  }
  if (entities.periodDays !== undefined && !/last|this|today/i.test(query)) {
    assumptions.push("The period was inferred from the query wording.");
  }
  if (entities.country === undefined && matches.some((rule) => COUNTRY_SENSITIVE_INTENTS.has(rule.intent))) {
    assumptions.push("No country was specified; the query is evaluated globally.");
  }

  const fallbackAgents = agents.length > 0 ? agents : ["tutor-operations"];
  const fallbackTools = tools.length > 0 ? tools : ["tutor_counts"];

  return {
    correlationId,
    query,
    intent,
    intentConfidence,
    entities,
    agents,
    tools,
    filters,
    risk: "read-only",
    policy: {
      required: policyRequired,
      topics: policyTopics,
    },
    assumptions,
    clarification,
    fallback: {
      agents: fallbackAgents,
      tools: fallbackTools,
      filters,
    },
    planner: {
      mode: "deterministic",
      version: "1.0.0",
      latencyMs: Date.now() - startedMs,
    },
    selectedAgents: agents,
    reasoning:
      matches.length === 0
        ? "No supported intent matched; clarification is required before execution."
        : `Matched intents: ${matches.map((rule) => rule.intent).join(", ")}. Tools: ${tools.join(", ")}.`,
    readOnly: true,
  };
}

export function planQuery(
  query: string,
  requestedBy: string,
  correlationId: string = uuidv4()
): SupervisorPlan {
  const startedMs = Date.now();
  const trimmed = query.trim();
  const summaryAgent = isSummaryForAgent(trimmed);

  if (summaryAgent) {
    return buildPlan(
      trimmed,
      requestedBy,
      correlationId,
      startedMs,
      [
        {
          intent: "agent_summary",
          patterns: [/summary/i],
          agents: [summaryAgent],
          tools: AGENT_SUMMARY_TOOLS[summaryAgent],
        },
      ]
    );
  }

  const matches = INTENT_RULES.filter((rule) => rule.patterns.some((pattern) => pattern.test(trimmed)));
  const relevant = matches.filter(
    (rule) =>
      !matches.some(
        (other) => other.intent !== rule.intent && other.excludeIntents?.includes(rule.intent)
      )
  );
  const primaryMatches = relevant.filter(
    (rule) => rule.intent !== "platform_overview" || relevant.length === 1
  );
  const selected = primaryMatches.length > 0 ? primaryMatches : relevant;

  const year = extractYear(trimmed);
  const periodDays = extractPeriodDays(trimmed);
  if (
    selected.length > 0 &&
    year !== null &&
    selected.some((rule) => PERIOD_SENSITIVE_INTENTS.has(rule.intent))
  ) {
    const question =
      periodDays === null
        ? `Which period should be used for ${year}?`
        : `The query mentions ${year} and a relative period. Which period should be used?`;
    return buildPlan(trimmed, requestedBy, correlationId, startedMs, [], {
      field: "period",
      question,
      options: ["Last 30 days", "Last 90 days", "Year to date"],
    });
  }

  if (selected.length === 0) {
    return buildPlan(trimmed, requestedBy, correlationId, startedMs, [], {
      field: "intent",
      question: "What operational topic do you want to inspect?",
      options: [
        "Tutor verification backlog",
        "Student registration trends",
        "Booking conversion",
        "Platform data quality",
        "Operational overview",
      ],
    });
  }

  if (selected.some((rule) => rule.intent === "platform_overview")) {
    return buildPlan(trimmed, requestedBy, correlationId, startedMs, [
      ...selected.filter((rule) => rule.intent !== "platform_overview"),
      {
        intent: "platform_overview",
        patterns: [/overview/i],
        agents: ["tutor-operations", "student-operations", "booking-learning", "platform-intelligence"],
        tools: OVERVIEW_TOOLS,
      },
    ]);
  }

  return buildPlan(trimmed, requestedBy, correlationId, startedMs, selected);
}

export function planSupervisor(
  query: string,
  requestedBy: string,
  correlationId?: string
): SupervisorPlan {
  return planQuery(query, requestedBy, correlationId ?? uuidv4());
}

export function classifyIntent(query: string): {
  selectedAgents: string[];
  reasoning: string;
  intentId?: string;
  intentConfidence?: number;
  clarification?: SupervisorPlan["clarification"];
} {
  const plan = planQuery(query, "classification");
  return {
    selectedAgents: plan.selectedAgents,
    reasoning: plan.reasoning,
    intentId: plan.intent,
    intentConfidence: plan.intentConfidence,
    clarification: plan.clarification,
  };
}

export { AGENT_IDS, INTENT_LABELS };
