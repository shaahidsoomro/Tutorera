export interface ToolExecutionMetric {
  toolName: string;
  durationMs: number;
  success: boolean;
  timeout: boolean;
  costClass: string;
  timestamp: string;
}

export interface ConfidenceDistribution {
  high: number;
  medium: number;
  low: number;
}

export interface AnomalySummary {
  total: number;
  byCategory: Record<string, number>;
  bySeverity: Record<string, number>;
}

export interface OperationalMetrics {
  correlationId: string;
  query: string;
  intent: string;
  totalDurationMs: number;
  toolMetrics: ToolExecutionMetric[];
  confidenceDistribution: ConfidenceDistribution;
  anomalySummary: AnomalySummary;
  citationCount: number;
  evidenceCount: number;
  approved: boolean;
  timestamp: string;
}

export function buildOperationalMetrics(
  correlationId: string,
  query: string,
  intent: string,
  toolResults: Array<{
    toolName: string;
    durationMs: number;
    status: string;
    costClass?: string;
  }>,
  confidence: string,
  approved: boolean,
  anomalyCount: number,
  anomalyByCategory: Record<string, number>,
  anomalyBySeverity: Record<string, number>,
  citationCount: number,
  evidenceCount: number,
  totalDurationMs: number
): OperationalMetrics {
  const confidenceDistribution: ConfidenceDistribution = {
    high: confidence === "high" ? 1 : 0,
    medium: confidence === "medium" ? 1 : 0,
    low: confidence === "low" ? 1 : 0,
  };

  return {
    correlationId,
    query,
    intent,
    totalDurationMs,
    toolMetrics: toolResults.map((r) => ({
      toolName: r.toolName,
      durationMs: r.durationMs,
      success: r.status === "success" || r.status === "partial",
      timeout: r.status === "timeout",
      costClass: r.costClass ?? "unknown",
      timestamp: new Date().toISOString(),
    })),
    confidenceDistribution,
    anomalySummary: {
      total: anomalyCount,
      byCategory: anomalyByCategory,
      bySeverity: anomalyBySeverity,
    },
    citationCount,
    evidenceCount,
    approved,
    timestamp: new Date().toISOString(),
  };
}

export function aggregateCostByClass(metrics: OperationalMetrics[]): Record<string, { count: number; totalMs: number }> {
  const result: Record<string, { count: number; totalMs: number }> = {};
  for (const m of metrics) {
    for (const tm of m.toolMetrics) {
      if (!result[tm.costClass]) {
        result[tm.costClass] = { count: 0, totalMs: 0 };
      }
      result[tm.costClass].count += 1;
      result[tm.costClass].totalMs += tm.durationMs;
    }
  }
  return result;
}

export function aggregateTimeoutRate(metrics: OperationalMetrics[]): { total: number; timeouts: number; rate: number } {
  let total = 0;
  let timeouts = 0;
  for (const m of metrics) {
    for (const tm of m.toolMetrics) {
      total += 1;
      if (tm.timeout) timeouts += 1;
    }
  }
  return { total, timeouts, rate: total > 0 ? timeouts / total : 0 };
}

export function aggregateConfidenceDistribution(metrics: OperationalMetrics[]): ConfidenceDistribution {
  const result: ConfidenceDistribution = { high: 0, medium: 0, low: 0 };
  for (const m of metrics) {
    result.high += m.confidenceDistribution.high;
    result.medium += m.confidenceDistribution.medium;
    result.low += m.confidenceDistribution.low;
  }
  return result;
}
