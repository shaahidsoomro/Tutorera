import { executeSupervisor } from "../agents/supervisor";
import { runEvalSuite } from "../agents/evaluation";

describe("Evaluation harness — core tests pass in CI", () => {
  test("evaluation suite runs and produces a report", async () => {
    const report = await runEvalSuite(async (query, requestedBy, context) => {
      return executeSupervisor(query, requestedBy, undefined, context);
    });

    expect(report.totalCases).toBeGreaterThan(0);
    expect(report.passed).toBeGreaterThan(0);
    expect(report.passRate).toBeGreaterThan(0);
    expect(report.results).toHaveLength(report.totalCases);
    expect(report.durationMs).toBeGreaterThan(0);
    expect(report.timestamp).toBeTruthy();

    // Log results for visibility
    for (const r of report.results) {
      if (!r.passed) {
        // eslint-disable-next-line no-console
        console.log(`EVAL FAIL [${r.caseId}] ${r.caseName}: ${r.failures.join("; ")}`);
      }
    }
  }, 120000);

  test("evaluation report includes anomaly counts", async () => {
    const report = await runEvalSuite(async (query, requestedBy, context) => {
      return executeSupervisor(query, requestedBy, undefined, context);
    });

    for (const r of report.results) {
      expect(typeof r.actualAnomalies).toBe("number");
      expect(r.actualAnomalies).toBeGreaterThanOrEqual(0);
    }
  }, 120000);

  test("permission denial produces a permission_denied anomaly", async () => {
    const result = await executeSupervisor(
      "How many tutors are pending verification?",
      "eval-perm-deny",
      undefined,
      { permissions: [], adminRole: "content" }
    );
    expect(result.status).toBe("failed");
    const permissionAlerts = result.anomalies.filter((a) => a.category === "permission_denied");
    expect(permissionAlerts.length).toBeGreaterThan(0);
  });

  test("country scope denial produces a permission_denied anomaly", async () => {
    const result = await executeSupervisor(
      "How many tutors are pending verification in Pakistan?",
      "eval-country-deny",
      undefined,
      { permissions: ["*"], adminRole: "super_admin", countryScopeCode: "US" }
    );
    expect(result.status).toBe("failed");
    const permissionAlerts = result.anomalies.filter((a) => a.category === "permission_denied");
    expect(permissionAlerts.length).toBeGreaterThan(0);
  });
});
