/**
 * Regression tests for the critical audit fixes (A1, M1, T1).
 *
 * Each test exercises a guard that runs before any database access, so these
 * tests need no fixtures: they pass the request shape in and check the
 * response. M2 (payout re-queue) is covered in payout.test.ts.
 */
import { NextFunction, Response } from "express";
import { enforceCountryScope } from "../middlewares/countryScope.middleware";
import { verifyTutor, updatePaymentStatus } from "../controllers/admin.controller";
import type { AuthRequest } from "../types";

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response & { status: jest.Mock; json: jest.Mock };
}

describe("A1: country scope cannot be bypassed through the query string", () => {
  const countryAdmin = {
    adminRole: "country_admin",
    allowedCountryCodes: ["PK"],
  };

  it("rejects an unsupported route even when the query string contains a supported prefix", () => {
    const req = {
      user: countryAdmin,
      query: { countryCode: "PK", x: "/bookings" },
      body: {},
      path: "/students",
      originalUrl: "/api/v1/admin/students?countryCode=PK&x=/bookings",
    } as unknown as AuthRequest;
    const res = mockRes();
    const next = jest.fn() as unknown as NextFunction;

    enforceCountryScope(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "COUNTRY_SCOPE_ROUTE_UNSUPPORTED" }));
  });

  it("rejects /users appearing only in the query string of a bookings request", () => {
    const req = {
      user: countryAdmin,
      query: { countryCode: "PK", x: "/users" },
      body: {},
      path: "/bookings",
      originalUrl: "/api/v1/admin/bookings?countryCode=PK&x=/users",
    } as unknown as AuthRequest;
    const res = mockRes();
    const next = jest.fn() as unknown as NextFunction;

    enforceCountryScope(req, res, next);

    // /bookings is a supported route, so this is allowed through with the
    // country scope applied; the query-string /users must not change that.
    expect(next).toHaveBeenCalled();
    expect(req.countryScopeCode).toBe("PK");
  });

  it("passes non-country admins through unchanged", () => {
    const req = {
      user: { adminRole: "super_admin" },
      query: {},
      body: {},
      path: "/students",
      originalUrl: "/api/v1/admin/students",
    } as unknown as AuthRequest;
    const res = mockRes();
    const next = jest.fn() as unknown as NextFunction;

    enforceCountryScope(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe("M1: confirming a payment requires evidence", () => {
  it("returns 409 PAYMENT_EVIDENCE_REQUIRED when confirming without a reference", async () => {
    const req = {
      params: { id: "64b000000000000000000001" },
      body: { paymentStatus: "confirmed", paymentNote: "Money arrived, trust me" },
      user: { _id: "64b000000000000000000002", role: "admin", adminRole: "super_admin", name: "Admin" },
    } as unknown as AuthRequest;
    const res = mockRes();

    await updatePaymentStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "PAYMENT_EVIDENCE_REQUIRED" }));
  });

  it("rejects an evidence reference shorter than 8 characters", async () => {
    const req = {
      params: { id: "64b000000000000000000001" },
      body: { paymentStatus: "confirmed", paymentNote: "Money arrived", paymentEvidenceReference: "abc" },
      user: { _id: "64b000000000000000000002", role: "admin", adminRole: "super_admin", name: "Admin" },
    } as unknown as AuthRequest;
    const res = mockRes();

    await updatePaymentStatus(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "PAYMENT_EVIDENCE_REQUIRED" }));
  });
});

describe("T1: tutor rejection requires a reason", () => {
  it("returns 400 when rejecting a tutor without a reason", async () => {
    const req = {
      params: { id: "64b000000000000000000003" },
      body: { status: "rejected" },
      user: { _id: "64b000000000000000000002", role: "admin", adminRole: "super_admin", name: "Admin" },
      app: { get: () => undefined },
    } as unknown as AuthRequest;
    const res = mockRes();

    await verifyTutor(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });

  it("returns 400 when the rejection reason is shorter than 8 characters", async () => {
    const req = {
      params: { id: "64b000000000000000000003" },
      body: { status: "rejected", reason: "no" },
      user: { _id: "64b000000000000000000002", role: "admin", adminRole: "super_admin", name: "Admin" },
      app: { get: () => undefined },
    } as unknown as AuthRequest;
    const res = mockRes();

    await verifyTutor(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });
});
