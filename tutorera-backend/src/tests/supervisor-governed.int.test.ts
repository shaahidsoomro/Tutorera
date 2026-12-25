import { Types } from "mongoose";
import TutorProfile from "../models/TutorProfile.model";
import Request from "../models/Request.model";
import SupervisorExecution from "../models/SupervisorExecution.model";
import { executeSupervisor } from "../agents/supervisor";
import { policySearchHandler } from "../agents/toolHandlers";

const daysAgo = (days: number): Date => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

async function seedTutors(): Promise<void> {
  await TutorProfile.collection.insertMany([
    {
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      countryCode: "PK",
      city: "Lahore",
      subjects: ["Maths"],
      levels: ["Matric"],
      curricula: ["FBISE"],
      onboardingComplete: true,
      verificationStatus: "pending",
      createdAt: daysAgo(10),
      updatedAt: daysAgo(10),
    },
    {
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      countryCode: "PK",
      city: "Karachi",
      subjects: ["Physics"],
      levels: ["O-Level"],
      curricula: ["CB"], 
      onboardingComplete: false,
      verificationStatus: "pending",
      createdAt: daysAgo(60),
      updatedAt: daysAgo(60),
    },
    {
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(),
      countryCode: "PK",
      city: "Islamabad",
      subjects: ["Maths"],
      levels: ["A-Level"],
      curricula: ["CAIE"],
      onboardingComplete: true,
      verificationStatus: "approved",
      createdAt: daysAgo(5),
      updatedAt: daysAgo(5),
    },
  ]);
}

async function seedRequests(): Promise<void> {
  await Request.collection.insertMany([
    {
      _id: new Types.ObjectId(),
      subject: "Maths",
      status: "booked",
      currency: "PKR",
      createdAt: daysAgo(20),
    },
    {
      _id: new Types.ObjectId(),
      subject: "Physics",
      status: "open",
      currency: "PKR",
      createdAt: daysAgo(10),
    },
    {
      _id: new Types.ObjectId(),
      subject: "Chemistry",
      status: "open",
      currency: "PKR",
      createdAt: daysAgo(9),
    },
    {
      _id: new Types.ObjectId(),
      subject: "Biology",
      status: "draft",
      currency: "PKR",
      createdAt: daysAgo(8),
    },
  ]);
}

describe("Supervisor governed execution", () => {
  test("verification backlog executes a typed tool and returns complete evidence", async () => {
    await seedTutors();

    const result = await executeSupervisor(
      "How many tutors are pending verification in Pakistan in the last 30 days?",
      "admin-1",
      undefined,
      { permissions: ["*"], adminRole: "super_admin" }
    );

    expect(result.intent).toBe("verification_backlog");
    expect(result.tools).toContain("tutor_verification_backlog");
    expect(result.status).toBe("success");
    expect(result.confidence).toBe("high");
    expect(result.toolResults).toHaveLength(1);

    const toolResult = result.toolResults[0];
    expect(toolResult?.recordCount).toBe(1);
    expect(toolResult?.findings).toMatchObject({
      verification: { pending: 1, approved: 1, rejected: 0 },
    });

    expect(result.evidence).toHaveLength(1);
    const evidence = result.evidence[0];
    expect(evidence?.queryOrTool).toBe("tutor_verification_backlog");
    expect(evidence?.parameters).toMatchObject({ country: "PK", periodDays: 30 });
    expect(evidence?.timestamp).toBeTruthy();
    expect(evidence?.recordCount).toBe(1);
    expect(evidence?.dataFreshness.status).toBe("realtime");
    expect(evidence?.citations).toEqual([]);
    expect(evidence?.limitations.length).toBeGreaterThan(0);
    expect(evidence?.validator?.confidence).toBe("high");
    expect(evidence?.validator?.approved).toBe(true);
  });

  test("booking conversion uses request counts and validator evidence", async () => {
    await seedRequests();

    const result = await executeSupervisor("What is the booking conversion rate?", "admin-2", undefined, {
      permissions: ["*"],
      adminRole: "super_admin",
    });

    expect(result.intent).toBe("conversion_funnel");
    expect(result.tools).toContain("booking_conversion_rate");
    expect(result.status).toBe("success");

    const toolResult = result.toolResults.find((item) => item.toolName === "booking_conversion_rate");
    expect(toolResult?.findings).toMatchObject({
      requests: {
        eligibleRequests: 3,
        bookedRequests: 1,
        conversionRatePercent: 33.33,
      },
    });
    expect(result.evidence[0]?.recordCount).toBe(3);
    expect(result.evidence[0]?.validator?.confidence).toBe("high");
  });

  test("empty data is explicit and does not fabricate a number", async () => {
    const result = await executeSupervisor("How many tutors are pending verification in Pakistan?", "admin-3", undefined, {
      permissions: ["*"],
      adminRole: "super_admin",
    });

    expect(result.status).toBe("success");
    expect(result.confidence).not.toBe("low");
    expect(result.toolResults[0]?.recordCount).toBe(0);
    expect(result.toolResults[0]?.findings).toMatchObject({
      verification: { pending: 0, approved: 0, rejected: 0 },
    });
    expect(result.evidence[0]?.status).toBe("empty");
  });

  test("missing tool permissions deny execution without calling the handler", async () => {
    await seedTutors();

    const result = await executeSupervisor("How many tutors are pending verification?", "admin-4", undefined, {
      permissions: [],
      adminRole: "content",
    });

    expect(result.status).toBe("failed");
    expect(result.confidence).toBe("low");
    expect(result.toolResults).toHaveLength(0);
    expect(result.validator.approved).toBe(false);
    expect(result.validator.issues.join(" ")).toContain("Missing permission");
  });

  test("country scope denies a request for another country", async () => {
    await seedTutors();

    const result = await executeSupervisor(
      "How many tutors are pending verification in the United States?",
      "admin-5",
      undefined,
      {
        permissions: ["*"],
        adminRole: "super_admin",
        countryScopeCode: "PK",
      }
    );

    expect(result.status).toBe("failed");
    expect(result.confidence).toBe("low");
    expect(result.toolResults).toHaveLength(0);
    expect(result.validator.issues.join(" ")).toContain("COUNTRY_SCOPE_DENIED");
  });

  test("executions persist plans, tool calls, evidence, and feedback", async () => {
    await seedTutors();

    const result = await executeSupervisor(
      "How many tutors are pending verification in Pakistan?",
      "admin-6",
      undefined,
      { permissions: ["*"], adminRole: "super_admin" }
    );

    const evidenceByTool = new Map(result.evidence.map((item) => [item.queryOrTool, item]));
    const toolCalls = result.toolResults.map((item) => ({
      toolName: item.toolName,
      agentId: item.agentId,
      status: item.status,
      parameters: evidenceByTool.get(item.toolName)?.parameters,
      recordCount: item.recordCount,
      durationMs: item.durationMs,
      error: item.error,
      evidenceId: item.evidenceId,
    }));

    const saved = await SupervisorExecution.create({
      correlationId: result.correlationId,
      requestedBy: "admin-6",
      query: result.query,
      intent: result.query,
      intentId: result.intent,
      status: result.status,
      selectedAgents: result.agents,
      agentStatuses: result.agentResults.map((item) => ({
        agentId: item.agentId,
        status: item.status,
        confidence: item.confidence,
      })),
      durationMs: result.executionDurationMs,
      warnings: result.warnings,
      result: result.aggregatedFindings,
      plan: result.plan,
      toolCalls,
      evidence: result.evidence.map((item) => ({ ...item, toolName: item.queryOrTool })),
      confidence: result.confidence,
      validator: result.validator,
      citations: result.citations,
    } as any);

    const found = await SupervisorExecution.findById(saved._id).lean();
    expect(found?.correlationId).toBe(result.correlationId);
    expect(found?.intentId).toBe("verification_backlog");
    expect(found?.toolCalls?.length).toBe(result.toolResults.length);
    expect(found?.evidence?.length).toBe(result.evidence.length);
    expect(found?.plan?.intent).toBe("verification_backlog");

    await SupervisorExecution.updateOne(
      { correlationId: result.correlationId },
      {
        $set: {
          feedback: {
            decision: "accepted",
            feedbackBy: "admin-6",
            createdAt: new Date(),
          },
        },
      }
    );

    const withFeedback = await SupervisorExecution.findOne({ correlationId: result.correlationId }).lean();
    expect(withFeedback?.feedback?.decision).toBe("accepted");
  });

  describe("RAG policy retrieval through the supervisor", () => {
    test("a policy question executes policy_search and attaches citations to evidence", async () => {
      const result = await executeSupervisor(
        "What is the refund dispute policy?",
        "admin-rag-int",
        undefined,
        { permissions: ["rag.search"], adminRole: "super_admin" }
      );

      expect(result.status).toBe("success");
      expect(result.intent).toBe("policy_question");
      expect(result.tools).toContain("policy_search");
      expect(result.toolResults).toHaveLength(1);
      expect(result.toolResults[0].citations.length).toBeGreaterThan(0);
      expect(result.evidence).toHaveLength(1);
      expect(result.evidence[0].citations.length).toBeGreaterThan(0);
      for (const citation of result.evidence[0].citations) {
        expect(citation.id).toBeTruthy();
        expect(citation.title).toBeTruthy();
        expect(citation.passage).toBeTruthy();
        expect(citation.effectiveFrom).toBeTruthy();
      }
      expect(result.validator.approved).toBe(true);
      expect(result.confidence).not.toBe("low");
    });

    test("an unmatched policy query returns empty evidence with a disclosure", async () => {
      const context = {
        correlationId: "admin-rag-empty",
        requestedBy: "admin",
        permissions: ["rag.search"],
        adminRole: "super_admin",
      };

      const result = await policySearchHandler(
        { query: "quantum gravity tutoring bylaws" },
        context
      );

      expect(result.recordCount).toBe(0);
      expect(result.citations).toHaveLength(0);
      expect(result.limitations.join(" ")).toContain("No effective policy matched");
    });

    test("a policy question without rag.search permission is denied", async () => {
      const result = await executeSupervisor(
        "What is the refund dispute policy?",
        "admin-rag-denied",
        undefined,
        { permissions: [], adminRole: "content" }
      );

      expect(result.status).toBe("failed");
      expect(result.toolResults).toHaveLength(0);
      expect(result.validator.approved).toBe(false);
      expect(result.validator.issues.join(" ")).toContain("rag.search");
    });
  });

  describe("Supervisor — grounded answer synthesis", () => {
    test("an operational query returns a grounded answer with [E] citations", async () => {
      await seedTutors();

      const result = await executeSupervisor(
        "How many tutors are pending verification in Pakistan in the last 30 days?",
        "admin-synth-1",
        undefined,
        { permissions: ["tutor.read"], adminRole: "super_admin" }
      );

      expect(result.status).toBe("success");
      expect(result.intent).toBe("verification_backlog");
      expect(result.tools).toContain("tutor_verification_backlog");
      expect(result.answer).not.toBeNull();
      expect(result.answer).toContain("[E1]");
      expect(result.citations.length).toBeGreaterThanOrEqual(0);
      expect(result.validator.approved).toBe(true);
    });

    test("a policy question returns a grounded answer with [P] citations", async () => {
      const result = await executeSupervisor(
        "What is the refund dispute policy?",
        "admin-synth-2",
        undefined,
        { permissions: ["rag.search"], adminRole: "super_admin" }
      );

      expect(result.status).toBe("success");
      expect(result.intent).toBe("policy_question");
      expect(result.tools).toContain("policy_search");
      expect(result.answer).not.toBeNull();
      expect(result.answer).toContain("[P1]");
      expect(result.citations.length).toBeGreaterThan(0);
      expect(result.validator.approved).toBe(true);
    });

    test("a denied query returns null answer", async () => {
      const result = await executeSupervisor(
        "How many tutors are pending verification?",
        "admin-synth-3",
        undefined,
        { permissions: [], adminRole: "content" }
      );

      expect(result.status).toBe("failed");
      expect(result.answer).toBeNull();
      expect(result.validator.approved).toBe(false);
    });
  });
});
