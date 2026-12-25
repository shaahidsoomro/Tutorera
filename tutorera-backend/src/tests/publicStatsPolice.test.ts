// Audit E10: the public "police verified" statistic must count only profiles whose
// police verification was approved, never merely uploaded certificates.
const mockUserFind = jest.fn();
const mockUserCount = jest.fn();
const mockProfileCount = jest.fn();
const mockBookingCount = jest.fn();

jest.mock("../models/User.model", () => ({
  __esModule: true,
  default: { find: mockUserFind, countDocuments: mockUserCount },
}));
jest.mock("../models/TutorProfile.model", () => ({ __esModule: true, default: { countDocuments: mockProfileCount } }));
jest.mock("../models/Booking.model", () => ({ __esModule: true, default: { countDocuments: mockBookingCount } }));
jest.mock("../services/payoutReport.service", () => ({ getPayoutReportById: jest.fn() }));

import express from "express";
import request from "supertest";
import publicRoutes from "../routes/public.routes";

describe("GET /public/stats policeVerified (E10)", () => {
  it("counts only profiles with policeVerificationStatus approved", async () => {
    mockUserFind.mockReturnValue({ select: () => ({ lean: () => Promise.resolve([{ _id: "t1" }]) }) });
    mockUserCount.mockResolvedValue(3);
    mockBookingCount.mockResolvedValue(1);
    // Simulate the DB: 5 visible tutors, but only 2 with an approved police check.
    mockProfileCount.mockImplementation(async (filter: Record<string, unknown>) =>
      filter.policeVerificationStatus === "approved" ? 2 : 5);

    const app = express();
    app.use("/api/public", publicRoutes);
    const res = await request(app).get("/api/public/stats");

    expect(res.status).toBe(200);
    expect(res.body.stats.totalTutors).toBe(5);
    expect(res.body.stats.policeVerified).toBe(2);
    const policeCall = mockProfileCount.mock.calls.find(([f]) => "policeVerificationStatus" in f);
    expect(policeCall?.[0]).toMatchObject({ policeVerificationStatus: "approved", isVerified: true, verificationStatus: "approved" });
    expect(JSON.stringify(mockProfileCount.mock.calls)).not.toContain("policeCertificate");
  });
});
