// Tests for adminApproval.service.ts — human-approval workflow

const mockSave = jest.fn().mockResolvedValue(undefined);
const mockCreate = jest.fn();
const mockFindById = jest.fn();
const mockFindOneAndUpdate = jest.fn();
const mockUpdateMany = jest.fn().mockResolvedValue({});
const mockFind = jest.fn();
const mockUpdateOne = jest.fn().mockResolvedValue({});

jest.mock("../models/AdminApprovalRequest.model", () => ({
  __esModule: true,
  default: {
    create: mockCreate,
    findById: mockFindById,
    findOneAndUpdate: mockFindOneAndUpdate,
    updateOne: mockUpdateOne,
    updateMany: mockUpdateMany,
    find: jest.fn().mockReturnValue({ sort: jest.fn().mockResolvedValue([]) }),
  },
}));
jest.mock("../models/AuditLog.model", () => ({
  __esModule: true,
  default: { create: jest.fn().mockResolvedValue({}) },
}));

import {
  submitApprovalRequest,
  reviewApprovalRequest,
} from "../services/adminApproval.service";

const BASE_INPUT = {
  requestedByAdminId: "admin-a",
  requestedByAdminName: "Admin A",
  action: "tutor.suspend",
  targetEntity: "TutorProfile",
  targetId: "tutor-123",
  rationale: "Policy violation detected",
};

describe("submitApprovalRequest", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreate.mockResolvedValue({
      _id: "req-1",
      status: "pending",
      ...BASE_INPUT,
    });
  });

  it("creates an approval request with status pending", async () => {
    const result = await submitApprovalRequest(BASE_INPUT);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending", action: "tutor.suspend" })
    );
    expect(result.status).toBe("pending");
  });

  it("sets an expiresAt ~48h in the future", async () => {
    await submitApprovalRequest(BASE_INPUT);
    const createArg = mockCreate.mock.calls[0][0];
    const diff = createArg.expiresAt.getTime() - Date.now();
    expect(diff).toBeGreaterThan(47 * 60 * 60 * 1000);
    expect(diff).toBeLessThan(49 * 60 * 60 * 1000);
  });
});

describe("reviewApprovalRequest", () => {
  function makePendingRequest(overrides = {}) {
    return {
      _id: "req-1",
      status: "pending",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      requestedByAdminId: "admin-a",
      action: "tutor.suspend",
      save: mockSave,
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockSave.mockResolvedValue(undefined);
    mockFindOneAndUpdate.mockResolvedValue(undefined);
  });

  it("throws when request is not found", async () => {
    mockFindById.mockResolvedValue(null);
    await expect(
      reviewApprovalRequest({
        approvalRequestId: "missing",
        reviewingAdminId: "admin-b",
        reviewingAdminName: "Admin B",
        decision: "approved",
      })
    ).rejects.toThrow("Approval request not found");
  });

  it("throws when the same admin tries to approve their own request", async () => {
    mockFindById.mockResolvedValue(makePendingRequest());
    await expect(
      reviewApprovalRequest({
        approvalRequestId: "req-1",
        reviewingAdminId: "admin-a",
        reviewingAdminName: "Admin A",
        decision: "approved",
      })
    ).rejects.toThrow("cannot approve their own request");
  });

  it("throws when request is already actioned", async () => {
    mockFindById.mockResolvedValue(makePendingRequest({ status: "approved" }));
    await expect(
      reviewApprovalRequest({
        approvalRequestId: "req-1",
        reviewingAdminId: "admin-b",
        reviewingAdminName: "Admin B",
        decision: "approved",
      })
    ).rejects.toThrow("already approved");
  });

  it("approves a valid request and saves it", async () => {
    const req = makePendingRequest();
    mockFindById.mockResolvedValue(req);
    const reviewed = { ...req, status: "approved", reviewedByAdminId: "admin-b", reviewedByAdminName: "Admin B", reviewNote: "Looks good", reviewedAt: new Date() };
    mockFindOneAndUpdate.mockResolvedValue(reviewed);
    const result = await reviewApprovalRequest({
      approvalRequestId: "req-1",
      reviewingAdminId: "admin-b",
      reviewingAdminName: "Admin B",
      decision: "approved",
      reviewNote: "Looks good",
    });
    expect(result.status).toBe("approved");
    expect(result.reviewedByAdminId).toBe("admin-b");
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: "req-1", status: "pending" },
      expect.objectContaining({ $set: expect.objectContaining({ status: "approved" }) }),
      expect.anything()
    );
  });

  it("rejects a valid request and saves it", async () => {
    const req = makePendingRequest();
    mockFindById.mockResolvedValue(req);
    const reviewed = { ...req, status: "rejected", reviewedByAdminId: "admin-b", reviewedByAdminName: "Admin B", reviewNote: "Insufficient evidence", reviewedAt: new Date() };
    mockFindOneAndUpdate.mockResolvedValue(reviewed);
    const result = await reviewApprovalRequest({
      approvalRequestId: "req-1",
      reviewingAdminId: "admin-b",
      reviewingAdminName: "Admin B",
      decision: "rejected",
      reviewNote: "Insufficient evidence",
    });
    expect(result.status).toBe("rejected");
    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: "req-1", status: "pending" },
      expect.objectContaining({ $set: expect.objectContaining({ status: "rejected" }) }),
      expect.anything()
    );
  });

  it("records an 'unsupported' execution outcome for actions with no handler", async () => {
    const req = makePendingRequest();
    mockFindById.mockResolvedValue(req);
    mockFindOneAndUpdate.mockResolvedValue({ ...req, status: "approved", payload: {} });
    const result = await reviewApprovalRequest({
      approvalRequestId: "req-1",
      reviewingAdminId: "admin-b",
      reviewingAdminName: "Admin B",
      decision: "approved",
    });
    expect(result.executionStatus).toBe("unsupported");
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: "req-1" },
      { $set: { executionStatus: "unsupported" } }
    );
  });

  it("records a 'failed' execution outcome (with the error) when the handler throws", async () => {
    const req = makePendingRequest({ action: "user.ban" });
    mockFindById.mockResolvedValue(req);
    // user.ban without a safetyCaseId throws before touching the database.
    mockFindOneAndUpdate.mockResolvedValue({ ...req, status: "approved", payload: { targetId: "u1", reason: "abuse" } });
    const result = await reviewApprovalRequest({
      approvalRequestId: "req-1",
      reviewingAdminId: "admin-b",
      reviewingAdminName: "Admin B",
      decision: "approved",
    });
    expect(result.status).toBe("approved");
    expect(result.executionStatus).toBe("failed");
    expect(result.executionError).toMatch(/safety case/i);
  });

  it("does not run or record execution for a rejection", async () => {
    const req = makePendingRequest({ action: "user.ban" });
    mockFindById.mockResolvedValue(req);
    mockFindOneAndUpdate.mockResolvedValue({ ...req, status: "rejected" });
    await reviewApprovalRequest({
      approvalRequestId: "req-1",
      reviewingAdminId: "admin-b",
      reviewingAdminName: "Admin B",
      decision: "rejected",
    });
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });
});
