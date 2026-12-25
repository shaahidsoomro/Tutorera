// src/controllers/adminControlTower.controller.ts
// Centralized Controller for Marketplace Control Tower, At-Risk Requests,
// Supply Gaps, Safety Cases, Reconciliation, Markets, and RBAC Roles

import { Response } from "express";
import { AuthRequest } from "../types";
import Request from "../models/Request.model";
import Bid from "../models/Bid.model";
import Booking from "../models/Booking.model";
import TutorProfile from "../models/TutorProfile.model";
import User from "../models/User.model";
import SafetyCase from "../models/SafetyCase.model";
import AccountEnforcement from "../models/AccountEnforcement.model";
import FeeConfig from "../models/FeeConfig.model";
import MarketConfig from "../models/MarketConfig.model";
import PaymentLedger from "../models/PaymentLedger.model";
import RefundRequest from "../models/RefundRequest.model";
import AcademicDiscipline from "../models/AcademicDiscipline.model";
import Subject from "../models/Subject.model";
import TeachingEligibilityRule from "../models/TeachingEligibilityRule.model";
import { resolveTeachingEligibility } from "../services/subjectEligibility.service";
import { AtRiskRequestService } from "../services/atRiskRequest.service";
import { ROLE_PERMISSIONS, ALL_PERMISSIONS, hasPermission, Permission } from "../config/rbac";
import mongoose from "mongoose";
import logger from "../config/logger";
import { logAudit } from "../utils/logAudit";
import ScheduledJobLease from "../models/ScheduledJobLease.model";
import ScheduledJobRun from "../models/ScheduledJobRun.model";
import { JOB_SCHEDULES } from "../config/scheduledJobs";
import { countStaleCheckoutHolds } from "../services/staleCheckoutHolds.service";
import { sumMoney, roundMoney } from "../utils/money";
import { safetyCaseActionLabel } from "../config/safetyCaseActions";
import { recordSafetyCaseRefundDecision, SafetyRefundDecision } from "../services/safetyCaseRefund.service";
import {
  SAFETY_CATEGORIES, SAFETY_SEVERITIES, SAFETY_STATUSES, SAFETY_STATUS_TRANSITIONS, isObjectIdString,
  loadScopedSafetyCase, nextSafetyCaseId, scopedReportedUserIds, withSlaView,
} from "../services/safetyCaseWorkflow.service";
import { SAFETY_CASE_ACTIVE_STATUSES, SAFETY_CASE_SLA_HOURS, computeSafetyCaseSlaDueAt } from "../config/safetyCaseSla";

// ─── 1. Control Tower Operational Pulse & Action Triage ───────────────────────

export const getControlTowerPulse = async (_req: AuthRequest, res: Response): Promise<void> => {
  const now = new Date();
  const dayAgo = new Date(now.getTime() - 24 * 3600000);
  const twoDaysAgo = new Date(now.getTime() - 48 * 3600000);
  const expiringCutoff = new Date(now.getTime() + 24 * 3600000);

  const [
    activeRequests,
    successfulBookings,
    zeroOfferRequests,
    expiringToday,
    verificationBacklog,
    failedPayments,
    openSafetyCases,
    disputedBookings,
    staleCheckoutHolds,
    atRiskItems,
  ] = await Promise.all([
    Request.countDocuments({
      status: { $in: ["open", "published", "receiving_offers", "negotiating"] },
      expiresAt: { $gt: now },
    }),
    Booking.countDocuments({ status: { $in: ["upcoming", "ongoing", "completed"] } }),
    Request.countDocuments({
      status: { $in: ["open", "published", "receiving_offers"] },
      expiresAt: { $gt: now },
      createdAt: { $lte: dayAgo },
    }),
    Request.countDocuments({
      status: { $in: ["open", "published", "receiving_offers", "negotiating"] },
      expiresAt: { $gt: now, $lte: expiringCutoff },
    }),
    TutorProfile.countDocuments({
      verificationStatus: "pending",
      createdAt: { $lte: twoDaysAgo },
    }),
    Booking.countDocuments({ paymentStatus: "failed" }),
    SafetyCase.countDocuments({ status: { $in: ["open", "under_investigation"] } }),
    Booking.countDocuments({ paymentStatus: "disputed" }),
    countStaleCheckoutHolds(now),
    AtRiskRequestService.getAtRiskRequests(15, _req.app.get("io")),
  ]);

  // Compile "Requires Action Now" list
  const urgentActions = [];

  if (zeroOfferRequests > 0) {
    urgentActions.push({
      id: "zero-offers",
      type: "liquidity",
      severity: "high",
      title: `${zeroOfferRequests} tuition requests have received no tutor offers >24h`,
      detail: "Students risk abandoning platform without relevant tutor outreach.",
      actionLabel: "Triage Requests",
      link: "/admin/at-risk-requests",
    });
  }

  if (expiringToday > 0) {
    urgentActions.push({
      id: "expiring-today",
      type: "lifecycle",
      severity: "medium",
      title: `${expiringToday} requests expire within 24 hours`,
      detail: "Review pending offers or extend request validity.",
      actionLabel: "Review Expiring",
      link: "/admin/at-risk-requests?filter=expiring",
    });
  }

  if (verificationBacklog > 0) {
    urgentActions.push({
      id: "verification-sla",
      type: "verification",
      severity: "high",
      title: `${verificationBacklog} tutor applications exceed 48-hour review SLA`,
      detail: "Tutors are waiting for marketplace credential approval.",
      actionLabel: "Review Tutors",
      link: "/admin/applications?status=UNDER_REVIEW",
    });
  }

  if (failedPayments > 0) {
    urgentActions.push({
      id: "failed-payments",
      type: "finance",
      severity: "critical",
      title: `${failedPayments} student checkouts failed payment processing`,
      detail: "Follow up with students to assist with gateway completion.",
      link: "/admin/payments?status=failed",
      actionLabel: "Inspect Payments",
    });
  }

  if (openSafetyCases > 0) {
    urgentActions.push({
      id: "safety-cases",
      type: "safety",
      severity: "critical",
      title: `${openSafetyCases} trust & safety incident cases require investigation`,
      detail: "Conduct or harassment reports awaiting officer resolution.",
      link: "/admin/safety-cases",
      actionLabel: "Manage Cases",
    });
  }

  if (disputedBookings > 0) {
    urgentActions.push({
      id: "disputed-bookings",
      type: "finance",
      severity: "high",
      title: `${disputedBookings} booking payment dispute${disputedBookings !== 1 ? "s" : ""} awaiting resolution`,
      detail: "Students or tutors have contested payment — needs finance decision.",
      link: "/admin/disputes",
      actionLabel: "Resolve Disputes",
    });
  }

  if (staleCheckoutHolds > 0) {
    urgentActions.push({
      id: "stale-checkout-holds",
      type: "finance",
      severity: "high",
      title: `${staleCheckoutHolds} checkout hold${staleCheckoutHolds !== 1 ? "s" : ""} past expiry awaiting review`,
      detail: "Held checkouts are never auto-released; check payment evidence before resolving.",
      link: "/admin/reconciliation",
      actionLabel: "Review Holds",
    });
  }

  res.json({
    success: true,
    pulse: {
      activeRequests,
      successfulBookings,
      requestsAtRisk: atRiskItems.length,
      zeroOfferRequests,
      expiringToday,
      verificationBacklog,
      failedPayments,
      openSafetyCases,
      disputedBookings,
      staleCheckoutHolds,
    },
    urgentActions,
    atRiskPreview: atRiskItems.slice(0, 5),
  });
};

// ─── 2. At-Risk Requests Queue & Actions ─────────────────────────────────────

export const listAtRiskRequests = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const io = _req.app.get("io");
    const items = await AtRiskRequestService.getAtRiskRequests(100, io);
    res.json({ success: true, count: items.length, items });
  } catch (err: any) {
    logger.error({ err }, "Failed to load at-risk requests");
    res.status(500).json({ success: false, message: "Failed to evaluate at-risk requests" });
  }
};

export const handleAtRiskAction = async (req: AuthRequest, res: Response): Promise<void> => {
  const id = req.params.id as string;
  const { action } = req.body;
  const io = req.app.get("io");

  if (!["rematch", "extend", "suggest_online", "escalate"].includes(action)) {
    res.status(400).json({ success: false, message: "Invalid rescue action." });
    return;
  }

  const permissionByAction: Record<string, Permission> = {
    rematch: "request.rematch",
    suggest_online: "request.rematch",
    extend: "request.extend",
    escalate: "request.escalate",
  };
  const requiredPermission = permissionByAction[action];
  if (!hasPermission(req.user?.adminRole, req.user?.adminPermissions, requiredPermission)) {
    res.status(403).json({
      success: false,
      code: "PERMISSION_DENIED",
      message: `You do not have permission to ${action.replace("_", " ")} this request.`,
    });
    return;
  }

  const result = await AtRiskRequestService.executeRescueAction(
    id,
    action,
    req.user?._id?.toString() || "admin",
    io
  );
  if (result.success) {
    await logAudit({
      action: `request_${action}`,
      actor: req.user?.name || "Administrator",
      actorId: req.user?._id?.toString(),
      entity: "Request",
      targetId: id,
      metadata: { source: "admin_control_tower" },
    });
  }
  res.json(result);
};

// ─── 3. Supply Gaps Intelligence ─────────────────────────────────────────────

export const getSupplyGapsIntelligence = async (_req: AuthRequest, res: Response): Promise<void> => {
  const now = new Date();
  // Aggregate demand by subject and city
  const demandAgg = await Request.aggregate([
    {
      $match: {
        status: { $in: ["open", "published", "receiving_offers", "negotiating"] },
        expiresAt: { $gt: now },
      },
    },
    {
      $group: {
        _id: { subject: "$subject", city: { $ifNull: ["$city", "All Cities"] }, mode: "$teachingMode" },
        requestCount: { $sum: 1 },
      },
    },
    { $sort: { requestCount: -1 } },
    { $limit: 40 },
  ]);

  // Aggregate tutor supply by subject and city
  const tutorAgg = await TutorProfile.aggregate([
    {
      $match: {
        isVerified: true,
      },
    },
    { $unwind: "$subjects" },
    {
      $group: {
        _id: { subject: "$subjects", city: { $ifNull: ["$city", "All Cities"] } },
        tutorCount: { $sum: 1 },
        policeVerifiedCount: {
          $sum: { $cond: [{ $eq: ["$policeVerificationStatus", "approved"] }, 1, 0] },
        },
      },
    },
  ]);

  const tutorMap = new Map<string, { tutorCount: number; policeVerifiedCount: number }>();
  for (const t of tutorAgg) {
    const key = `${t._id.subject.toLowerCase()}|${t._id.city.toLowerCase()}`;
    tutorMap.set(key, { tutorCount: t.tutorCount, policeVerifiedCount: t.policeVerifiedCount });
  }

  const gaps = demandAgg.map((d) => {
    const sub = d._id.subject;
    const city = d._id.city;
    const key = `${sub.toLowerCase()}|${city.toLowerCase()}`;
    const supply = tutorMap.get(key) || { tutorCount: 0, policeVerifiedCount: 0 };
    const ratio = d.requestCount > 0 ? supply.tutorCount / d.requestCount : 1;

    let gapStatus: "CRITICAL_GAP" | "MODERATE_GAP" | "HEALTHY" = "HEALTHY";
    if (ratio < 0.25) gapStatus = "CRITICAL_GAP";
    else if (ratio < 0.6) gapStatus = "MODERATE_GAP";

    return {
      subject: sub,
      city,
      teachingMode: d._id.mode,
      activeRequests: d.requestCount,
      eligibleTutors: supply.tutorCount,
      policeVerifiedTutors: supply.policeVerifiedCount,
      supplyDemandRatio: Number(ratio.toFixed(2)),
      gapStatus,
    };
  });

  // Sort critical gaps first
  gaps.sort((a, b) => a.supplyDemandRatio - b.supplyDemandRatio);

  res.json({ success: true, gaps });
};

// ─── 4. Finance Reconciliation Ledger ────────────────────────────────────────

export const getFinanceReconciliation = async (req: AuthRequest, res: Response): Promise<void> => {
  const { page = "1", limit = "30", status } = req.query;
  const pageNum = Math.max(1, parseInt(page as string) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit as string) || 30));
  const skip = (pageNum - 1) * limitNum;

  const filter: Record<string, unknown> = {};
  if (status) filter.paymentStatus = status;

  const [total, bookings, ledgerStatusRows, recentLedgerRows] = await Promise.all([
    Booking.countDocuments(filter),
    Booking.find(filter)
      .populate("student", "name email")
      .populate("tutor", "name email")
      .populate("request", "subject level")
      .sort("-createdAt")
      .skip(skip)
      .limit(limitNum)
      .lean(),
    PaymentLedger.aggregate([
      { $group: { _id: { status: "$status", currency: "$currency" }, count: { $sum: 1 }, grossAmount: { $sum: "$grossAmount" }, platformNet: { $sum: "$platformNet" }, tutorPayable: { $sum: "$tutorPayable" } } },
      { $sort: { "_id.status": 1, "_id.currency": 1 } },
    ]),
    PaymentLedger.find()
      .populate("student", "name email")
      .populate("tutor", "name email")
      .sort("-createdAt")
      .limit(20)
      .lean(),
  ]);

  const [unreconciledPaymentEvents, payoutsAwaitingVerification, approvedRefundsAwaitingSettlement] = await Promise.all([
    PaymentLedger.countDocuments({ settlementStatus: "exception" }),
    Booking.countDocuments({ payoutStatus: "processing" }),
    RefundRequest.countDocuments({ status: "approved" }),
  ]);

  // Reconciliation summary — sums are per-currency; amounts in different
  // currencies are never combined into a single total (M8).
  const allBookings = await Booking.find({ paymentStatus: "confirmed" }).select("studentTotal subtotal tutorFee studentFee platformFee tax paymentStatus tutorNet currency").lean();
  const totalsByCurrency: Record<string, { gmv: number; tutorNet: number; platformGross: number }> = {};
  // Gateway fees must come from real settlement statements; this API does not
  // know the provider fee and must not manufacture 2.9% + PKR 30.
  const totalEstimatedGatewayFees: number | null = null;

  for (const b of allBookings) {
    if (b.paymentStatus !== "confirmed") continue;
    const currency = (b.currency || "USD").toUpperCase();
    if (!totalsByCurrency[currency]) {
      totalsByCurrency[currency] = { gmv: 0, tutorNet: 0, platformGross: 0 };
    }
    const t = totalsByCurrency[currency];
    t.gmv = roundMoney(t.gmv + (b.studentTotal || b.subtotal || 0));
    t.tutorNet = roundMoney(t.tutorNet + (b.tutorNet || 0));
    t.platformGross = roundMoney(t.platformGross + (b.studentFee || 0) + (b.tutorFee || b.platformFee || 0));
  }

  res.json({
    success: true,
    summary: {
      unreconciledPaymentEvents,
      payoutsAwaitingVerification,
      approvedRefundsAwaitingSettlement,
      totalsByCurrency,
      totalEstimatedGatewayFees,
      netPlatformSettlement: null, // unavailable until actual gateway settlement fees are supplied
      gatewayFeeEstimateAvailable: false,
      ledger: ledgerStatusRows.reduce((acc, row) => {
        const key = `${row._id?.status || "unknown"}:${row._id?.currency || "USD"}`;
        acc[key] = {
          status: row._id?.status || "unknown",
          currency: row._id?.currency || "USD",
          count: row.count,
          grossAmount: row.grossAmount,
          platformNet: row.platformNet,
          tutorPayable: row.tutorPayable,
        };
        return acc;
      }, {} as Record<string, { status: string; currency: string; count: number; grossAmount: number; platformNet: number; tutorPayable: number }>),
    },
    ledger: recentLedgerRows,
    bookings: bookings.map((b) => {
      const gmv = b.studentTotal || b.subtotal || 0;
      const expectedSettlement = null;
      return {
        ...b,
        estimatedGatewayFee: null,
        expectedSettlement,
        settlementDiscrepancy: (b as any).gatewaySettlementStatus === "discrepancy",
      };
    }),
    pagination: {
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      limit: limitNum,
    },
  });
};

// Explicit finance exception queue (not inferred from report totals).
export const getFinanceExceptions = async (req: AuthRequest, res: Response): Promise<void> => {
  const pageNum = Math.max(1, Number.parseInt(String(req.query.page || 1), 10) || 1);
  const limitNum = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || 25), 10) || 25));
  const filter = { settlementStatus: "exception" as const };
  const [total, exceptions] = await Promise.all([
    PaymentLedger.countDocuments(filter),
    PaymentLedger.find(filter).populate("student", "name email").populate("tutor", "name email")
      .populate("booking", "status paymentStatus currency studentTotal").sort("-createdAt")
      .skip((pageNum - 1) * limitNum).limit(limitNum).lean(),
  ]);
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({ success: true, total, page: pageNum,
    pages: Math.ceil(total / limitNum), exceptions });
};

// ─── 5. System Health & Jobs ─────────────────────────────────────────────────

export const getSystemHealth = async (req: AuthRequest, res: Response): Promise<void> => {
  const dbStatus = mongoose.connection.readyState === 1 ? "healthy" : "degraded";
  const memoryUsage = process.memoryUsage();
  const uptimeSeconds = Math.floor(process.uptime());

  const native = process.env.CLOUDFLARE_NATIVE_RUNTIME === "true";
  // The Cloudflare runtime registers an inspector for its Durable Object job
  // queue; an unreachable queue is reported as unavailable, never as empty.
  let nativeQueue: unknown = null;
  const inspect = native ? req.app.get("nativeJobQueueInspector") : undefined;
  if (typeof inspect === "function") {
    try { nativeQueue = await inspect(); }
    catch (error) { logger.warn({ err: error }, "Native job queue inspection failed"); }
  }

  const now = new Date();
  const [leases, failures] = await Promise.all([
    ScheduledJobLease.find().lean(),
    ScheduledJobRun.find({ status: "failed" }).sort({ finishedAt: -1 }).limit(10).lean(),
  ]);
  const leaseByName = new Map(leases.map((lease) => [lease.name, lease]));
  const names = Array.from(new Set([...JOB_SCHEDULES.map((job) => job.name as string), ...leases.map((lease) => lease.name)])).sort();
  const jobs = names.map((name) => {
    const lease = leaseByName.get(name);
    const schedule = JOB_SCHEDULES.find((job) => job.name === name);
    const failing = (lease?.consecutiveFailures ?? 0) > 0;
    const leaseActive = !!lease && lease.leaseExpiresAt > now;
    return {
      name,
      cron: schedule?.cron ?? null,
      holderId: lease?.holderId ?? null,
      status: !lease ? "idle" : leaseActive ? "running" : failing ? "error" : "healthy",
      isLeaseActive: leaseActive,
      leaseExpiresAt: lease?.leaseExpiresAt?.toISOString() ?? null,
      lastStartedAt: lease?.lastStartedAt?.toISOString() ?? null,
      lastCompletedAt: lease?.lastCompletedAt?.toISOString() ?? null,
      lastSucceededAt: lease?.lastCompletedAt?.toISOString() ?? null,
      lastDurationMs: lease?.lastDurationMs ?? null,
      consecutiveFailures: lease?.consecutiveFailures ?? 0,
      totalRuns: lease?.totalRuns ?? 0,
      totalFailures: lease?.totalFailures ?? 0,
      lastError: lease?.lastError || null,
    };
  });

  res.json({
    success: true,
    health: {
      api: "healthy",
      database: dbStatus,
      uptimeSeconds,
      uptimeFormatted: `${Math.floor(uptimeSeconds / 3600)}h ${Math.floor((uptimeSeconds % 3600) / 60)}m`,
      memory: {
        rssMb: Math.round(memoryUsage.rss / 1024 / 1024),
        heapUsedMb: Math.round(memoryUsage.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(memoryUsage.heapTotal / 1024 / 1024),
      },
      scheduler: {
        engine: native ? "cloudflare-alarms" : "in-process",
        enabled: native ? process.env.ENABLE_SCHEDULED_JOBS === "true" : true,
        mode: !native ? "in-process" : process.env.ENABLE_SCHEDULED_JOBS === "true" ? "durable-object-alarms" : "paused",
        queueVisibility: !native ? "not_applicable" : nativeQueue ? "available" : "unavailable",
      },
      nativeQueue,
      jobs,
      degradedJobs: jobs.filter((job) => job.consecutiveFailures > 0).map((job) => job.name),
      recentJobFailures: failures.map((run) => ({
        jobName: run.jobName, error: run.error ?? null, startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: run.durationMs,
      })),
    },
  });
};

// ─── 6. Trust & Safety Cases ─────────────────────────────────────────────────

export const listSafetyCases = async (req: AuthRequest, res: Response): Promise<void> => {
  const { status, severity, category, caseType, assignedOfficer, overdue } = req.query;
  const filter: Record<string, unknown> = {};
  // Only plain, allow-listed strings reach the query: array/object query values
  // (?status[$ne]=x) are ignored rather than interpreted as Mongo operators.
  if (typeof status === "string" && (SAFETY_STATUSES as readonly string[]).includes(status)) filter.status = status;
  if (typeof severity === "string" && (SAFETY_SEVERITIES as readonly string[]).includes(severity)) filter.severity = severity;
  if (typeof category === "string" && (SAFETY_CATEGORIES as readonly string[]).includes(category)) filter.category = category;
  if (caseType === "billing_dispute") filter.caseType = "billing_dispute";
  if (caseType === "safety") filter.caseType = { $exists: false };
  if (assignedOfficer === "me" && req.user?._id) filter.assignedOfficer = req.user._id;
  else if (isObjectIdString(assignedOfficer)) filter.assignedOfficer = new mongoose.Types.ObjectId(assignedOfficer);

  const now = new Date();
  if (overdue === "true") {
    // Overdue = still awaiting a decision and past its target. Legacy rows without slaDueAt are derived below.
    const legacyCutoffs = (["critical", "high", "medium", "low"] as const).map((sev) => ({
      slaDueAt: { $exists: false }, caseType: { $exists: false }, severity: sev,
      createdAt: { $lt: new Date(now.getTime() - SAFETY_CASE_SLA_HOURS[sev] * 3_600_000) },
    }));
    filter.status = filter.status && (SAFETY_CASE_ACTIVE_STATUSES as readonly string[]).includes(filter.status as string)
      ? filter.status : { $in: [...SAFETY_CASE_ACTIVE_STATUSES] };
    filter.$or = [{ slaDueAt: { $lt: now } }, ...legacyCutoffs];
  }

  const pageNum = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "100"), 10) || 100));

  if (req.countryScopeCode) {
    filter.reportedUser = { $in: await scopedReportedUserIds(req.countryScopeCode) };
  }

  const [total, cases] = await Promise.all([
    SafetyCase.countDocuments(filter),
    SafetyCase.find(filter)
      .populate("reporter", "name email avatar")
      .populate("reportedUser", "name email avatar role")
      .populate("assignedOfficer", "name")
      .populate("internalNotes.author", "name")
      .sort("-createdAt")
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .lean(),
  ]);

  const withSla = cases.map((c) => withSlaView(c as any, now));
  res.json({
    success: true,
    cases: withSla,
    overdueCount: withSla.filter((c) => c.slaOverdue).length,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
  });
};

const cleanText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

export const createSafetyCase = async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body ?? {};
  const bad = (code: string, message: string) => res.status(400).json({ success: false, code, message });

  if (!isObjectIdString(body.reportedUserId)) { bad("INVALID_REPORTED_USER", "reportedUserId must be a valid user id."); return; }
  if (typeof body.category !== "string" || !(SAFETY_CATEGORIES as readonly string[]).includes(body.category)) {
    bad("INVALID_CATEGORY", `category must be one of: ${SAFETY_CATEGORIES.join(", ")}.`); return;
  }
  const severity = body.severity === undefined ? "medium" : body.severity;
  if (typeof severity !== "string" || !(SAFETY_SEVERITIES as readonly string[]).includes(severity)) {
    bad("INVALID_SEVERITY", `severity must be one of: ${SAFETY_SEVERITIES.join(", ")}.`); return;
  }
  for (const key of ["bookingId", "requestId"] as const) {
    if (body[key] !== undefined && body[key] !== null && !isObjectIdString(body[key])) { bad("INVALID_REFERENCE", `${key} must be a valid id.`); return; }
  }
  if (body.evidence !== undefined && !Array.isArray(body.evidence)) { bad("INVALID_EVIDENCE", "evidence must be an array."); return; }
  const evidence = (body.evidence ?? []).slice(0, 20).map((e: any) => ({
    type: cleanText(e?.type, 40) ?? "message", url: cleanText(e?.url, 2000), note: cleanText(e?.note, 2000), submittedAt: new Date(),
  }));
  if (body.initialNote !== undefined && typeof body.initialNote !== "string") { bad("INVALID_NOTE", "initialNote must be text."); return; }

  const reported = await User.findById(body.reportedUserId).select("countryCode").lean();
  const outOfScope = req.countryScopeCode && String(reported?.countryCode || "").toUpperCase() !== req.countryScopeCode;
  if (!reported || outOfScope) { res.status(404).json({ success: false, message: "Reported user not found" }); return; }

  const now = new Date();
  const initialNote = cleanText(body.initialNote, 4000);
  const doc: Record<string, unknown> = {
    reporter: req.user?._id,
    reportedUser: body.reportedUserId,
    booking: body.bookingId || undefined,
    request: body.requestId || undefined,
    category: body.category,
    severity,
    evidence,
    slaDueAt: computeSafetyCaseSlaDueAt(severity, body.category, now),
    internalNotes: initialNote ? [{ author: req.user?._id, text: initialNote, createdAt: now }] : [],
  };

  let created = null;
  // The counter is atomic, so a duplicate caseId can only come from a stale counter
  // (e.g. restored database). Take the next number and retry rather than failing.
  for (let attempt = 0; attempt < 3 && !created; attempt++) {
    const caseId = await nextSafetyCaseId(now);
    try {
      created = await SafetyCase.create({ caseId, ...doc });
    } catch (error: any) {
      if (error?.code !== 11000 || attempt === 2) throw error;
    }
  }

  await logAudit({
    action: "safety_case_created", actor: req.user?.name ?? "admin", actorId: req.user?._id?.toString(),
    entity: "SafetyCase", targetId: created!._id.toString(),
    metadata: { caseId: created!.caseId, category: body.category, severity, slaDueAt: doc.slaDueAt },
  });
  res.status(201).json({ success: true, case: withSlaView(created!.toObject() as any, now) });
};

export const resolveSafetyCase = async (req: AuthRequest, res: Response): Promise<void> => {
  const { actionTaken, resolutionSummary, paymentAction } = req.body;

  const safetyCase = await loadScopedSafetyCase(req, res, true);
  if (!safetyCase) return;

  if (safetyCase.caseType === "billing_dispute") {
    res.status(409).json({ success: false, code: "USE_BILLING_DISPUTE_ENDPOINT", message: "Billing disputes are resolved through /api/admin/billing-disputes (evidence gate, payout hold and refund audit apply)." });
    return;
  }

  // T5: Prevent re-resolving an already closed safety case
  if (safetyCase.status === "resolved" || safetyCase.status === "dismissed") {
    res.status(409).json({
      success: false,
      message: `Safety case already ${safetyCase.status} — cannot resolve again.`,
    });
    return;
  }

  // T5: A resolution summary is required to document what was done and why
  if (!resolutionSummary || resolutionSummary.trim().length < 8) {
    res.status(400).json({
      success: false,
      message: "A resolution summary of at least 8 characters is required.",
    });
    return;
  }

  // T5: High and critical severity cases require a concrete action, not "none"
  if (
    (safetyCase.severity === "high" || safetyCase.severity === "critical") &&
    (!actionTaken || actionTaken === "none")
  ) {
    res.status(400).json({
      success: false,
      message: `A ${safetyCase.severity} severity case requires a concrete action (warning, suspension, ban, or refund).`,
    });
    return;
  }

  safetyCase.status = "resolved";
  // A refund decision always goes through the refund workflow and is "pending settlement" until the
  // RefundRequest is verified (legacy clients may still send "refund_processed").
  const refundActions = ["refund_processed", "refund_pending_settlement"];
  const wantsRefund = paymentAction === "refund" || actionTaken === "refund_pending_settlement";
  if (actionTaken === "refund_pending_settlement" && !safetyCase.booking) {
    res.status(400).json({ success: false, message: "A refund decision requires a safety case linked to a booking." });
    return;
  }
  safetyCase.actionTaken = wantsRefund && safetyCase.booking && refundActions.includes(actionTaken) ? "refund_pending_settlement" : (actionTaken || "none");
  safetyCase.resolutionSummary = resolutionSummary.trim();
  safetyCase.resolvedAt = new Date();
  safetyCase.assignedOfficer = req.user?._id;

  const baseFinanceTasks = [...(safetyCase.financeTasks ?? [])];
  let refundDecision: SafetyRefundDecision | undefined;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      refundDecision = undefined;
      // Finance first, so the case record carries the refund tasks. Recomputed on every
      // transaction attempt (a retry must not duplicate tasks or lose the field writes).
      if (safetyCase.booking && wantsRefund) {
        const refundBookingId = (safetyCase.booking as any)._id ?? safetyCase.booking;
        refundDecision = await recordSafetyCaseRefundDecision(safetyCase, refundBookingId, req.user?._id, resolutionSummary.trim(), session);
      }
      safetyCase.financeTasks = [...baseFinanceTasks, ...(refundDecision?.tasks ?? [])] as any;
      for (const path of ["status", "actionTaken", "resolutionSummary", "resolvedAt", "assignedOfficer", "financeTasks"]) safetyCase.markModified(path);
      await safetyCase.save({ session });

      // If action is suspend/ban, update reported user and create enforcement record
      if (["account_suspended", "account_banned"].includes(actionTaken)) {
        const reportedUser = await User.findById(safetyCase.reportedUser).session(session);
        if (reportedUser) {
          // T5: write the canonical moderation fields (the same ones
          // enforceAccountAction uses) so the account is blocked everywhere
          // moderationStatus/suspendedAt is checked and can be reinstated via
          // the normal enforcement path. `accountStatus` is the tutor
          // application lifecycle and has no suspended/banned values.
          const enforcedAt = new Date();
          const banned = actionTaken === "account_banned";
          const previousStatus = reportedUser.moderationStatus || "active";
          reportedUser.isActive = false;
          reportedUser.moderationStatus = banned ? "banned" : "suspended";
          if (banned) {
            reportedUser.bannedAt = enforcedAt;
            reportedUser.suspendedAt = undefined;
            reportedUser.suspendedUntil = undefined;
          } else {
            reportedUser.suspendedAt = enforcedAt;
            reportedUser.bannedAt = undefined;
          }
          reportedUser.moderationReason = resolutionSummary.trim().slice(0, 1000);
          reportedUser.moderatedBy = req.user?._id;
          reportedUser.moderationCase = safetyCase._id;
          reportedUser.sessionInvalidBefore = enforcedAt;
          await reportedUser.save({ session, validateBeforeSave: false });

          await AccountEnforcement.create([{
            user: safetyCase.reportedUser,
            action: actionTaken === "account_banned" ? "banned" : "suspended",
            reason: resolutionSummary.trim().slice(0, 1000),
            actor: new mongoose.Types.ObjectId(req.user?._id),
            safetyCase: safetyCase._id,
            previousStatus,
            resultingStatus: reportedUser.moderationStatus,
          }], { session });
        }
      }

      // Finance resolution for disputed bookings
      if (safetyCase.booking && paymentAction) {
        const bookingId = (safetyCase.booking as any)._id ?? safetyCase.booking;
        // "refund" is a decision only (see recordSafetyCaseRefundDecision above): the booking is set
        // to refunded solely by the verified-settlement step of the refund workflow.
        // "dismiss" only releases a booking this process could have held; it never overwrites
        // refunded/partially_refunded/chargeback states.
        if (paymentAction === "dismiss") {
          await Booking.findOneAndUpdate({ _id: bookingId, paymentStatus: "disputed" }, { $set: { paymentStatus: "confirmed" } }, { session });
        }
      }

      await logAudit({
        action: "safety_case_resolved",
        actor: req.user?.name ?? "admin",
        actorId: req.user?._id?.toString(),
        entity: "SafetyCase",
        targetId: safetyCase._id.toString(),
        metadata: { actionTaken: safetyCase.actionTaken, actionLabel: safetyCaseActionLabel(safetyCase.actionTaken), paymentAction: paymentAction ?? null, refundExecution: refundDecision?.execution ?? null, refundRequest: refundDecision?.refundRequest?.toString() ?? null },
      }, session);
    });
  } finally {
    await session.endSession();
  }

  res.json({
    success: true,
    message: "Safety case resolved successfully.",
    ...(refundDecision ? { refund: { execution: refundDecision.execution, refundRequest: refundDecision.refundRequest ?? null, financeTasks: refundDecision.tasks.length } } : {}),
  });
};

// @desc    Assign a safety case to an officer
// @route   PATCH /api/admin/safety/cases/:id/assign
// @access  Private (admin, safety.update)
export const assignSafetyCase = async (req: AuthRequest, res: Response): Promise<void> => {
  const { assignedOfficerId } = req.body ?? {};

  const safetyCase = await loadScopedSafetyCase(req, res);
  if (!safetyCase) return;

  if (safetyCase.status === "resolved" || safetyCase.status === "dismissed") {
    res.status(409).json({ success: false, message: `Safety case already ${safetyCase.status} — cannot assign.` });
    return;
  }
  const previousOfficer = safetyCase.assignedOfficer?.toString();

  if (assignedOfficerId === undefined || assignedOfficerId === null || assignedOfficerId === "") {
    safetyCase.assignedOfficer = undefined;
    await safetyCase.save({ validateBeforeSave: false });
    await logAudit({
      action: "safety_case_unassigned", actor: req.user?.name ?? "admin", actorId: req.user?._id?.toString(),
      entity: "SafetyCase", targetId: safetyCase._id.toString(), metadata: { previousOfficer },
    });
    res.json({ success: true, message: "Safety case unassigned." });
    return;
  }

  if (!isObjectIdString(assignedOfficerId)) {
    res.status(400).json({ success: false, code: "INVALID_OFFICER", message: "assignedOfficerId must be a valid user id." });
    return;
  }
  const officer = await User.findOne({ _id: assignedOfficerId, role: "admin", isActive: true }).select("name adminRole adminPermissions allowedCountryCodes");
  if (!officer || !hasPermission(officer.adminRole, officer.adminPermissions || [], "safety.update")) {
    res.status(400).json({ success: false, code: "INELIGIBLE_OFFICER", message: "The selected user cannot be assigned safety cases." });
    return;
  }
  // A country administrator may only hand cases to officers who cover that country.
  if (req.countryScopeCode && officer.adminRole === "country_admin" &&
      !(officer.allowedCountryCodes || []).map((c) => c.toUpperCase()).includes(req.countryScopeCode)) {
    res.status(400).json({ success: false, code: "INELIGIBLE_OFFICER", message: "The selected officer does not cover this country." });
    return;
  }

  safetyCase.assignedOfficer = officer._id as mongoose.Types.ObjectId;
  await safetyCase.save({ validateBeforeSave: false });
  await logAudit({
    action: "safety_case_assigned", actor: req.user?.name ?? "admin", actorId: req.user?._id?.toString(),
    entity: "SafetyCase", targetId: safetyCase._id.toString(),
    metadata: { assignedOfficerId, previousOfficer },
  });
  res.json({ success: true, message: "Safety case assigned." });
};

// @desc    Officers a safety case can be assigned to (same eligibility rules as assignSafetyCase)
// @route   GET /api/admin/safety/officers
// @access  Private (admin, safety.update)
export const listSafetyOfficers = async (req: AuthRequest, res: Response): Promise<void> => {
  const admins = await User.find({ role: "admin", isActive: true })
    .select("name adminRole adminPermissions allowedCountryCodes")
    .sort("name")
    .lean();
  const officers = admins
    .filter((a) => hasPermission(a.adminRole, a.adminPermissions || [], "safety.update"))
    .filter((a) => !req.countryScopeCode || a.adminRole !== "country_admin" ||
      (a.allowedCountryCodes || []).map((code) => code.toUpperCase()).includes(req.countryScopeCode as string))
    .map((a) => ({ _id: a._id, name: a.name, adminRole: a.adminRole }));
  res.json({ success: true, officers });
};

// @desc    Add an internal note to a safety case
// @route   POST /api/admin/safety/cases/:id/notes
// @access  Private (admin, safety.update)
export const addSafetyCaseNote = async (req: AuthRequest, res: Response): Promise<void> => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text || text.length > 4000) {
    res.status(400).json({ success: false, message: "Note text is required (max 4000 characters)." });
    return;
  }

  const safetyCase = await loadScopedSafetyCase(req, res);
  if (!safetyCase) return;

  safetyCase.internalNotes.push({ author: new mongoose.Types.ObjectId(req.user?._id), text, createdAt: new Date() });
  await safetyCase.save({ validateBeforeSave: false });
  await logAudit({
    action: "safety_case_note_added", actor: req.user?.name ?? "admin", actorId: req.user?._id?.toString(),
    entity: "SafetyCase", targetId: safetyCase._id.toString(), metadata: { notePreview: text.slice(0, 80) },
  });
  res.json({ success: true, message: "Note added." });
};

// @desc    Update safety case status (investigation workflow only)
// @route   PATCH /api/admin/safety/cases/:id/status
// @access  Private (admin, safety.update)
// Closing a case (resolved / dismissed) is not possible here: those need a documented
// outcome and the stronger safety.resolve permission (resolve / dismiss endpoints).
export const updateSafetyCaseStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  const status = req.body?.status;
  if (status === "dismissed" || status === "resolved") {
    res.status(400).json({ success: false, code: "USE_CLOSING_ENDPOINT",
      message: `Use the ${status === "dismissed" ? "dismiss" : "resolve"} endpoint to close a case.` });
    return;
  }
  if (typeof status !== "string" || !["open", "under_investigation", "action_taken"].includes(status)) {
    res.status(400).json({ success: false, message: "Invalid status. Must be one of: open, under_investigation, action_taken." });
    return;
  }

  const safetyCase = await loadScopedSafetyCase(req, res);
  if (!safetyCase) return;

  if (safetyCase.caseType === "billing_dispute" && status === "action_taken") {
    res.status(409).json({ success: false, code: "USE_BILLING_DISPUTE_ENDPOINT", message: "Billing disputes are resolved through /api/admin/billing-disputes (evidence gate, payout hold and refund audit apply)." });
    return;
  }
  if (safetyCase.status === "resolved" || safetyCase.status === "dismissed") {
    res.status(409).json({ success: false, message: `Safety case already ${safetyCase.status} — status cannot be changed.` });
    return;
  }

  const previousStatus = safetyCase.status;
  if (!(SAFETY_STATUS_TRANSITIONS[previousStatus] ?? []).includes(status)) {
    res.status(409).json({ success: false, code: "INVALID_TRANSITION",
      message: `Cannot move a case from ${previousStatus} to ${status}.` });
    return;
  }

  // Taking a case under investigation needs an owner: default to the acting officer.
  const set: Record<string, unknown> = { status };
  if (status === "under_investigation" && !safetyCase.assignedOfficer && req.user?._id) set.assignedOfficer = req.user._id;
  // Compare-and-set so two officers cannot both apply a transition from the same state.
  const updated = await SafetyCase.findOneAndUpdate({ _id: safetyCase._id, status: previousStatus }, { $set: set }, { new: true });
  if (!updated) {
    res.status(409).json({ success: false, code: "STATUS_CONFLICT", message: "The case status changed. Refresh and try again." });
    return;
  }
  await logAudit({
    action: `safety_case_status_${status}`, actor: req.user?.name ?? "admin", actorId: req.user?._id?.toString(),
    entity: "SafetyCase", targetId: safetyCase._id.toString(), metadata: { previousStatus, newStatus: status },
  });
  res.json({ success: true, message: `Safety case status updated to ${status}.` });
};

// @desc    Dismiss a safety case
// @route   POST /api/admin/safety/cases/:id/dismiss
// @access  Private (admin, safety.resolve)
export const dismissSafetyCase = async (req: AuthRequest, res: Response): Promise<void> => {
  const reason = typeof req.body?.reason === "string" ? req.body.reason : undefined;

  const safetyCase = await loadScopedSafetyCase(req, res);
  if (!safetyCase) return;

  if (safetyCase.caseType === "billing_dispute") {
    res.status(409).json({ success: false, code: "USE_BILLING_DISPUTE_ENDPOINT", message: "Billing disputes are resolved through /api/admin/billing-disputes (evidence gate, payout hold and refund audit apply)." });
    return;
  }
  if (safetyCase.status === "resolved" || safetyCase.status === "dismissed") {
    res.status(409).json({ success: false, message: `Safety case already ${safetyCase.status} — cannot dismiss again.` });
    return;
  }

  safetyCase.status = "dismissed";
  safetyCase.resolutionSummary = reason?.trim() ? reason.trim().slice(0, 2000) : "Dismissed without further action.";
  safetyCase.resolvedAt = new Date();
  safetyCase.assignedOfficer = req.user?._id;
  await safetyCase.save({ validateBeforeSave: false });

  await logAudit({
    action: "safety_case_dismissed", actor: req.user?.name ?? "admin", actorId: req.user?._id?.toString(),
    entity: "SafetyCase", targetId: safetyCase._id.toString(), metadata: { reason: safetyCase.resolutionSummary },
  });
  res.json({ success: true, message: "Safety case dismissed." });
};

// @desc    List disputed bookings for finance triage
// @route   GET /api/admin/disputes
// @access  Private (admin, claims.read)
export const getDisputedBookings = async (req: AuthRequest, res: Response): Promise<void> => {
  const { page = "1", limit = "20", status = "disputed" } = req.query;
  const pageNum = Math.max(1, parseInt(page as string) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit as string) || 20));
  const skip = (pageNum - 1) * limitNum;

  const validStatuses = ["disputed", "refunded"] as const;
  type PSFilter = typeof validStatuses[number];
  const paymentStatusFilter: PSFilter = validStatuses.includes(status as PSFilter) ? (status as PSFilter) : "disputed";

  const [bookings, total] = await Promise.all([
    Booking.find({ paymentStatus: paymentStatusFilter })
      .populate("student", "name email avatar")
      .populate("tutor", "name email avatar")
      .populate("request", "subject")
      .sort("-updatedAt")
      .skip(skip)
      .limit(limitNum)
      .lean(),
    Booking.countDocuments({ paymentStatus: paymentStatusFilter }),
  ]);

  // Attach linked safety case info
  const bookingIds = bookings.map((b) => b._id);
  const cases = await SafetyCase.find({ booking: { $in: bookingIds } })
    .select("booking caseId status category severity resolvedAt actionTaken")
    .lean();
  const casesByBooking = new Map(cases.map((c) => [c.booking?.toString() ?? "", c]));

  const enriched = bookings.map((b) => ({
    ...b,
    safetyCase: casesByBooking.get(b._id.toString()) ?? null,
  }));

  res.json({ success: true, total, page: pageNum, pages: Math.ceil(total / limitNum), bookings: enriched });
};

// ─── 7. Fee Configuration ────────────────────────────────────────────────────

export const getFeeConfig = async (_req: AuthRequest, res: Response): Promise<void> => {
  let active = await FeeConfig.findOne({ isActive: true }).sort("-updatedAt").lean();
  if (!active) {
    active = await FeeConfig.create({
      version: "2026.1",
      countryCode: "GLOBAL",
      currency: "PKR",
      studentFeePercent: 0,
      tutorFeePercent: 20,
      minimumFee: 0,
      maximumFee: 5000,
      taxPercent: 15,
    });
  }
  const history = await FeeConfig.find().sort("-createdAt").limit(10).lean();
  res.json({ success: true, config: active, history });
};

export const updateFeeConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  const { studentFeePercent, tutorFeePercent, minimumFee, maximumFee, taxPercent, gatewayFeePercent, gatewayFixedFee, notes } = req.body;

  // Resolve the market being edited. The admin fee page does not send
  // countryCode/currency; it edits the config that getFeeConfig displays (the
  // most recently updated active one), so default to that market instead of a
  // fixed GLOBAL/USD, which would create a second active config in the wrong
  // currency next to it. Explicit values always win.
  const requestedCountry = typeof req.body.countryCode === "string" && req.body.countryCode.trim() ? req.body.countryCode.trim() : undefined;
  const requestedCurrency = typeof req.body.currency === "string" && req.body.currency.trim() ? req.body.currency.trim().toUpperCase() : undefined;
  const baseFilter: Record<string, unknown> = { isActive: true };
  if (requestedCountry) baseFilter.countryCode = requestedCountry;
  if (requestedCurrency) baseFilter.currency = requestedCurrency;
  const base = await FeeConfig.findOne(baseFilter).sort("-updatedAt").lean();
  const countryCode = requestedCountry ?? base?.countryCode ?? "GLOBAL";
  const currency = requestedCurrency ?? base?.currency ?? "USD";

  // Build the update object from only the fields the caller provided, so
  // missing fields keep their existing values instead of resetting to
  // schema defaults. Numeric fields are validated when present.
  const values: Record<string, unknown> = {};
  if (studentFeePercent !== undefined) {
    const v = Number(studentFeePercent);
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      res.status(400).json({ success: false, message: "studentFeePercent must be a number between 0 and 100." });
      return;
    }
    values.studentFeePercent = v;
  }
  if (tutorFeePercent !== undefined) {
    const v = Number(tutorFeePercent);
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      res.status(400).json({ success: false, message: "tutorFeePercent must be a number between 0 and 100." });
      return;
    }
    values.tutorFeePercent = v;
  }
  if (minimumFee !== undefined) {
    const v = Number(minimumFee);
    if (!Number.isFinite(v) || v < 0) {
      res.status(400).json({ success: false, message: "minimumFee must be a non-negative number." });
      return;
    }
    values.minimumFee = v;
  }
  if (maximumFee !== undefined) {
    const v = Number(maximumFee);
    if (!Number.isFinite(v) || v < 0) {
      res.status(400).json({ success: false, message: "maximumFee must be a non-negative number." });
      return;
    }
    values.maximumFee = v;
  }
  if (taxPercent !== undefined) {
    const v = Number(taxPercent);
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      res.status(400).json({ success: false, message: "taxPercent must be a number between 0 and 100." });
      return;
    }
    values.taxPercent = v;
  }
  if (gatewayFeePercent !== undefined) {
    const v = Number(gatewayFeePercent);
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      res.status(400).json({ success: false, message: "gatewayFeePercent must be a number between 0 and 100." });
      return;
    }
    values.gatewayFeePercent = v;
  }
  if (gatewayFixedFee !== undefined) {
    const v = Number(gatewayFixedFee);
    if (!Number.isFinite(v) || v < 0) {
      res.status(400).json({ success: false, message: "gatewayFixedFee must be a non-negative number." });
      return;
    }
    values.gatewayFixedFee = v;
  }

  // maximumFee must be >= minimumFee when both are provided; when only one
  // is provided, compare against the existing active config for this market.
  if (minimumFee !== undefined || maximumFee !== undefined) {
    const effMin = minimumFee !== undefined ? (values.minimumFee as number) : base?.minimumFee ?? 0;
    const effMax = maximumFee !== undefined ? (values.maximumFee as number) : base?.maximumFee ?? 5000;
    if (effMax < effMin) {
      res.status(400).json({ success: false, message: "maximumFee must be greater than or equal to minimumFee." });
      return;
    }
  }

  const nextVersion = `2026.${Date.now().toString().slice(-4)}`;
  const session = await mongoose.startSession();
  let created: any;
  try {
    await session.withTransaction(async () => {
      // Only deactivate configs for this countryCode+currency — not every
      // market's fees. Previously updateMany({ isActive: true }) deactivated
      // every country's config and a single global PKR config was created,
      // breaking non-PKR markets with FEE_CURRENCY_MISMATCH.
      await FeeConfig.updateMany(
        { countryCode, currency, isActive: true },
        { isActive: false },
        { session }
      );
      [created] = await FeeConfig.create([{
        version: nextVersion,
        countryCode,
        currency,
        // Carry forward every rate the caller did not send, so a partial save
        // never resets them to schema defaults.
        ...(base && base.countryCode === countryCode && base.currency === currency
          ? {
              studentFeePercent: base.studentFeePercent,
              tutorFeePercent: base.tutorFeePercent,
              minimumFee: base.minimumFee,
              maximumFee: base.maximumFee,
              taxPercent: base.taxPercent,
              gatewayFeePercent: base.gatewayFeePercent,
              gatewayFixedFee: base.gatewayFixedFee,
            }
          : {}),
        ...values,
        notes: notes || "Updated via Admin Console",
        isActive: true,
        updatedBy: req.user?._id,
      }], { session });
    });
  } finally {
    await session.endSession();
  }
  await logAudit({ action: "fee_config_updated", actor: req.user?.name || "Administrator", actorId: req.user?._id?.toString(), entity: "FeeConfig", targetId: created._id.toString(), metadata: { version: nextVersion, countryCode, currency, ...values } });

  res.json({ success: true, message: `Fee configuration updated to version ${nextVersion}`, config: created });
};

// ─── 8. Global Market Configuration ──────────────────────────────────────────

export const getMarketConfigs = async (req: AuthRequest, res: Response): Promise<void> => {
  const { ensureLaunchMarkets } = await import("../services/market.service");
  await ensureLaunchMarkets();
  let markets = await MarketConfig.find(req.countryScopeCode ? { countryCode: req.countryScopeCode } : {}).sort("countryCode").lean();
  if (markets.length === 0) {
    // Seed standard initial markets
    await MarketConfig.create([
      {
        countryCode: "PK",
        countryName: "Pakistan",
        currency: "PKR",
        currencySymbol: "Rs",
        timezone: "Asia/Karachi",
        onlineEnabled: true,
        homeTuitionEnabled: true,
        backgroundCheckRequired: true,
        isActive: true,
        launchStatus: "live",
        supportedCities: ["Lahore", "Karachi", "Islamabad", "Rawalpindi", "Faisalabad"],
      },
      {
        countryCode: "SA",
        countryName: "Kingdom of Saudi Arabia",
        currency: "SAR",
        currencySymbol: "SR",
        timezone: "Asia/Riyadh",
        onlineEnabled: true,
        homeTuitionEnabled: true,
        backgroundCheckRequired: true,
        isActive: true,
        launchStatus: "live",
        supportedCities: ["Riyadh", "Jeddah", "Dammam", "Mecca", "Medina"],
      },
      {
        countryCode: "AE",
        countryName: "United Arab Emirates",
        currency: "AED",
        currencySymbol: "AED",
        timezone: "Asia/Dubai",
        onlineEnabled: true,
        homeTuitionEnabled: true,
        backgroundCheckRequired: true,
        isActive: true,
        launchStatus: "live",
        supportedCities: ["Dubai", "Abu Dhabi", "Sharjah"],
      },
      {
        countryCode: "GB",
        countryName: "United Kingdom",
        currency: "GBP",
        currencySymbol: "£",
        timezone: "Europe/London",
        onlineEnabled: true,
        homeTuitionEnabled: false,
        backgroundCheckRequired: true,
        isActive: true,
        launchStatus: "beta",
        supportedCities: ["London", "Manchester", "Birmingham"],
      },
    ]);
    markets = await MarketConfig.find().sort("countryCode").lean();
  }
  res.json({ success: true, markets });
};

export const updateMarketConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params;
  const current = await MarketConfig.findById(id);
  if (!current) { res.status(404).json({ success: false, message: "Market configuration not found." }); return; }
  if (req.countryScopeCode && current.countryCode !== req.countryScopeCode) { res.status(404).json({ success: false, message: "Market configuration not found." }); return; }
  const allowed = ["onlineEnabled", "homeTuitionEnabled", "studentRegistration", "tutorRegistration", "backgroundCheckRequired", "isActive", "supportedCities", "supportedLanguages", "defaultLanguage", "verificationPolicy"];
  const changes = Object.fromEntries(allowed.filter((key) => req.body[key] !== undefined).map((key) => [key, req.body[key]]));
  // Payment activation is intentionally code/provider gated; an admin toggle cannot make an unconfigured market transactional.
  if (["AE", "GB"].includes(current.countryCode)) Object.assign(changes, { paymentsEnabled: false, payoutsEnabled: false, paymentProvider: "none", launchStatus: "beta", "featureFlags.acceptance": false });
  const updated = await MarketConfig.findByIdAndUpdate(id, { $set: changes }, { new: true, runValidators: true });
  await logAudit({ action: "market_config_updated", actor: req.user?.name || "Administrator", actorId: req.user?._id?.toString(), entity: "MarketConfig", targetId: id as string, metadata: { countryCode: current.countryCode, changes } });
  res.json({ success: true, market: updated });
};

// ─── 9. Admin RBAC Roles Management ──────────────────────────────────────────

export const getAdminRolesOverview = async (_req: AuthRequest, res: Response): Promise<void> => {
  const adminUsers = await User.find({ role: "admin" })
    .select("name email avatar adminRole adminPermissions createdAt")
    .lean();

  res.json({
    success: true,
    availableRoles: Object.keys(ROLE_PERMISSIONS),
    allPermissions: ALL_PERMISSIONS,
    rolePermissions: ROLE_PERMISSIONS,
    adminUsers,
  });
};

export const updateAdminUserRole = async (req: AuthRequest, res: Response): Promise<void> => {
  const { userId } = req.params;
  const { adminRole, adminPermissions } = req.body;

  // Prevent a caller from modifying their own admin role/permissions
  if (userId === req.user?._id?.toString()) {
    res.status(400).json({ success: false, message: "You cannot modify your own admin role or permissions." });
    return;
  }

  const target = await User.findById(userId);
  if (!target || target.role !== "admin") {
    res.status(404).json({ success: false, message: "Admin user not found" });
    return;
  }

  // Only super_admin may assign or modify the super_admin role
  const callerRole = req.user?.adminRole;
  if (
    (adminRole === "super_admin" || target.adminRole === "super_admin") &&
    callerRole !== "super_admin"
  ) {
    res.status(403).json({ success: false, message: "Only a super administrator may assign or modify the super_admin role." });
    return;
  }

  // Validate every requested permission against the known permission list.
  // Reject "*" unless the caller is super_admin — otherwise a non-super admin
  // could grant wildcard access to another admin and escalate privileges.
  if (adminPermissions) {
    if (!Array.isArray(adminPermissions)) {
      res.status(400).json({ success: false, message: "adminPermissions must be an array of permission strings." });
      return;
    }
    const unknown = adminPermissions.filter((p: string) => !(ALL_PERMISSIONS as readonly string[]).includes(p));
    if (unknown.length > 0) {
      res.status(400).json({ success: false, message: `Unknown permission(s): ${unknown.join(", ")}.` });
      return;
    }
    if (adminPermissions.includes("*") && callerRole !== "super_admin") {
      res.status(403).json({ success: false, message: "Only a super administrator may grant the '*' wildcard permission." });
      return;
    }
    target.adminPermissions = adminPermissions;
  }

  if (adminRole !== undefined) target.adminRole = adminRole;
  await target.save();

  await logAudit({
    action: "admin_role_updated",
    actor: req.user?.name || "Admin",
    actorId: req.user?._id?.toString(),
    entity: "User",
    targetId: target._id.toString(),
    targetName: target.name,
    metadata: { adminRole: target.adminRole, adminPermissions: target.adminPermissions },
  });

  res.json({ success: true, message: `Admin role updated to '${target.adminRole}'`, user: { id: target._id, name: target.name, adminRole: target.adminRole } });
};

// @desc    Promote any user to an admin role, or demote an admin back to a base role
// @route   POST /api/admin/users/:id/promote
// @access  super_admin only
export const promoteUser = async (req: AuthRequest, res: Response): Promise<void> => {
  const callerRole = req.user?.adminRole;
  if (callerRole !== "super_admin") {
    res.status(403).json({ success: false, message: "Only a super administrator may promote or demote users." });
    return;
  }

  const { id } = req.params;
  const { role, adminRole, adminPermissions } = req.body;

  const VALID_ROLES = ["student", "tutor", "parent", "admin"];
  const VALID_ADMIN_ROLES = Object.keys(ROLE_PERMISSIONS);

  if (role && !VALID_ROLES.includes(role)) {
    res.status(400).json({ success: false, message: `Invalid role. Must be one of: ${VALID_ROLES.join(", ")}` });
    return;
  }
  if (adminRole && !VALID_ADMIN_ROLES.includes(adminRole)) {
    res.status(400).json({ success: false, message: `Invalid adminRole. Must be one of: ${VALID_ADMIN_ROLES.join(", ")}` });
    return;
  }

  // Validate every requested permission against the known permission list.
  if (adminPermissions) {
    if (!Array.isArray(adminPermissions)) {
      res.status(400).json({ success: false, message: "adminPermissions must be an array of permission strings." });
      return;
    }
    const unknown = adminPermissions.filter((p: string) => !(ALL_PERMISSIONS as readonly string[]).includes(p) && p !== "*");
    if (unknown.length > 0) {
      res.status(400).json({ success: false, message: `Unknown permission(s): ${unknown.join(", ")}.` });
      return;
    }
  }

  const target = await User.findById(id);
  if (!target) {
    res.status(404).json({ success: false, message: "User not found" });
    return;
  }

  // Prevent self-demotion
  if (target._id.toString() === req.user?._id?.toString() && role && role !== "admin") {
    res.status(400).json({ success: false, message: "You cannot demote your own super_admin account." });
    return;
  }

  // There is no implicit admin role: promoting to admin must name one (or the
  // target must already hold one), otherwise the account would be an admin
  // with no defined scope.
  if (role === "admin" && !adminRole && !target.adminRole) {
    res.status(400).json({ success: false, message: "adminRole is required when promoting a user to admin." });
    return;
  }

  const prevRole = target.role;
  const prevAdminRole = target.adminRole;

  if (role) target.role = role;
  if (role === "admin" && adminRole) {
    target.adminRole = adminRole;
    target.adminPermissions = adminPermissions || (ROLE_PERMISSIONS[adminRole as keyof typeof ROLE_PERMISSIONS] as string[]) || [];
  } else if (role && role !== "admin") {
    // Demoting from admin: strip admin fields
    target.adminRole = undefined as any;
    target.adminPermissions = [];
  }
  if (role === "admin" && adminPermissions) {
    target.adminPermissions = adminPermissions;
  }

  await target.save({ validateBeforeSave: false });

  await logAudit({
    action: role === "admin" ? "user_promoted_to_admin" : "admin_demoted",
    actor: req.user?.name || "Super Admin",
    actorId: req.user?._id?.toString(),
    entity: "User",
    targetId: target._id.toString(),
    targetName: target.name,
    metadata: { prevRole, prevAdminRole, newRole: target.role, newAdminRole: target.adminRole },
  });

  res.json({
    success: true,
    message: role === "admin"
      ? `${target.name} promoted to admin with role '${target.adminRole}'.`
      : `${target.name} demoted from admin to '${target.role}'.`,
    user: { id: target._id, name: target.name, email: target.email, role: target.role, adminRole: target.adminRole },
  });
};

// @desc    Ban, suspend, or reactivate any user
// @route   PATCH /api/admin/users/:id/moderate
// @access  Private (admin) — super_admin required for admin targets
export const moderateUser = async (req: AuthRequest, res: Response): Promise<void> => {
  const { action, reason, suspendUntil } = req.body;
  const VALID_ACTIONS = ["ban", "suspend", "reactivate"];
  if (!VALID_ACTIONS.includes(action)) {
    res.status(400).json({ success: false, message: `Invalid action. Must be one of: ${VALID_ACTIONS.join(", ")}` });
    return;
  }

  const target = await User.findById(req.params.id);
  if (!target) {
    res.status(404).json({ success: false, message: "User not found" });
    return;
  }

  // Only super_admin may moderate another admin
  if (target.role === "admin" && req.user?.adminRole !== "super_admin") {
    res.status(403).json({ success: false, message: "Only a super administrator may moderate an administrator account." });
    return;
  }
  // Prevent self-moderation
  if (target._id.toString() === req.user?._id?.toString()) {
    res.status(400).json({ success: false, message: "You cannot moderate your own account." });
    return;
  }

  const now = new Date();
  if (action === "ban") {
    target.isActive = false;
    target.sessionInvalidBefore = now;
    (target as any).banReason = reason || "Banned by administrator";
    (target as any).bannedAt = now;
    (target as any).suspendedUntil = undefined;
  } else if (action === "suspend") {
    target.isActive = false;
    target.sessionInvalidBefore = now;
    (target as any).suspendReason = reason || "Suspended by administrator";
    (target as any).suspendedAt = now;
    (target as any).suspendedUntil = suspendUntil ? new Date(suspendUntil) : undefined;
  } else {
    // reactivate
    target.isActive = true;
    target.sessionInvalidBefore = undefined as any;
    (target as any).banReason = undefined;
    (target as any).bannedAt = undefined;
    (target as any).suspendReason = undefined;
    (target as any).suspendedAt = undefined;
    (target as any).suspendedUntil = undefined;
  }

  await target.save({ validateBeforeSave: false });

  await logAudit({
    action: `user_${action}ned`,
    actor: req.user?.name || "Admin",
    actorId: req.user?._id?.toString(),
    entity: "User",
    targetId: target._id.toString(),
    targetName: target.name,
    metadata: { action, reason, suspendUntil },
  });

  const statusLabel = action === "ban" ? "banned" : action === "suspend" ? "suspended" : "reactivated";
  const moderationStatus = action === "ban" ? "banned" : action === "suspend" ? "suspended" : "active";
  res.json({
    success: true,
    message: `${target.name} has been ${statusLabel}.`,
    user: { _id: target._id, id: target._id, name: target.name, email: target.email, isActive: target.isActive, moderationStatus },
  });
};

// ─── 10. Student & Tutor 360° Profiles ───────────────────────────────────────

export const getStudent360 = async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params;
  const user = await User.findById(id).select("-password").lean();
  if (!user || user.role !== "student") {
    res.status(404).json({ success: false, message: "Student not found" });
    return;
  }

  const [requests, bookings] = await Promise.all([
    Request.find({ student: id }).sort("-createdAt").lean(),
    Booking.find({ student: id }).populate("tutor", "name email").sort("-createdAt").lean(),
  ]);

  const totalSpent = sumMoney(bookings
    .filter((b) => ["received", "confirmed"].includes(b.paymentStatus))
    .map((b) => b.studentTotal || b.subtotal || 0));
  const spendByCurrency = bookings
    .filter((b) => ["received", "confirmed"].includes(b.paymentStatus))
    .reduce<Record<string, number>>((totals, booking: any) => {
      const currency = booking.currency || "USD";
      totals[currency] = roundMoney((totals[currency] || 0) + (booking.studentTotal || booking.subtotal || 0));
      return totals;
    }, {});

  res.json({
    success: true,
    student: {
      ...user,
      requests,
      bookings,
      lifetimeSpend: totalSpent,
      lifetimeSpendByCurrency: Object.entries(spendByCurrency).map(([currency, amount]) => ({ currency, amount })),
      totalRequestsCount: requests.length,
      completedBookingsCount: bookings.filter((b) => b.status === "completed").length,
    },
  });
};

export const getTutor360 = async (req: AuthRequest, res: Response): Promise<void> => {
  const { id } = req.params;
  const tutorProfile = await TutorProfile.findOne({ user: id }).populate("user", "-password").lean();
  if (!tutorProfile) {
    res.status(404).json({ success: false, message: "Tutor profile not found" });
    return;
  }

  const [bids, bookings] = await Promise.all([
    Bid.find({ tutor: id }).populate("request", "subject level budget").sort("-createdAt").lean(),
    Booking.find({ tutor: id }).populate("student", "name email").sort("-createdAt").lean(),
  ]);

  const acceptedBids = bids.filter((b) => b.status === "accepted").length;
  const winRate = bids.length ? Math.round((acceptedBids / bids.length) * 100) : 0;
  const totalEarnings = sumMoney(
    bookings
      .filter((b) => ["received", "confirmed"].includes(b.paymentStatus))
      .map((b) => b.tutorNet || b.tutorPayout || 0)
  );

  res.json({
    success: true,
    tutor: {
      ...tutorProfile,
      bids,
      bookings,
      winRate,
      totalEarnings,
      offersSubmittedCount: bids.length,
      completedBookingsCount: bookings.filter((b) => b.status === "completed").length,
    },
  });
};

// ─── Maintenance: Seed Zoology eligibility rules ──────────────────────────────
// POST /admin/maintenance/seed-zoology-rules
// Super-admin only. Idempotent — existing rules are never duplicated.
export const seedZoologyEligibilityRules = async (req: AuthRequest, res: Response): Promise<void> => {
  const ZOOLOGY_RULES: { subjectName: string; eligibilityType: "direct" | "conditional"; evidenceRequired: boolean; notes: string }[] = [
    { subjectName: "Biology",              eligibilityType: "direct",      evidenceRequired: false, notes: "Biology is the core subject of a Zoology degree — direct eligibility." },
    { subjectName: "General Science",      eligibilityType: "direct",      evidenceRequired: false, notes: "General Science at school level is fully covered by a Zoology qualification." },
    { subjectName: "Environmental Science",eligibilityType: "direct",      evidenceRequired: false, notes: "Ecology and environmental biology are core components of a Zoology degree." },
    { subjectName: "Chemistry",            eligibilityType: "conditional", evidenceRequired: true,  notes: "Biochemistry studied within Zoology; conditional — transcript evidence required." },
    { subjectName: "Botany",               eligibilityType: "conditional", evidenceRequired: true,  notes: "Plant biology overlaps with zoology; conditional — botany coursework evidence required." },
  ];

  const zoologyDiscipline = await AcademicDiscipline.findOne({ name: /^zoology$/i, status: "active" }).lean();
  if (!zoologyDiscipline) {
    res.status(404).json({ success: false, message: "No active AcademicDiscipline named 'Zoology' found. Create it first." });
    return;
  }

  const report = { created: 0, skipped: 0, missing_subjects: [] as string[] };

  for (const spec of ZOOLOGY_RULES) {
    const subject = await Subject.findOne({ name: new RegExp(`^${spec.subjectName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"), status: "active" }).lean();
    if (!subject) { report.missing_subjects.push(spec.subjectName); continue; }

    const exists = await TeachingEligibilityRule.exists({ discipline: zoologyDiscipline._id, subject: subject._id });
    if (exists) { report.skipped++; continue; }

    await TeachingEligibilityRule.create({
      discipline: zoologyDiscipline._id,
      subject: subject._id,
      eligibilityType: spec.eligibilityType,
      evidenceRequired: spec.evidenceRequired,
      notes: spec.notes,
      status: "active",
    });
    report.created++;
  }

  await logAudit({ action: "maintenance_seed_zoology_rules", actor: (req.user as any)?.name || "admin", entity: "TeachingEligibilityRule", targetId: zoologyDiscipline._id.toString() });
  res.json({ success: true, message: "Zoology eligibility rules seeded.", report });
};

// ─── Maintenance: Recalculate matchesDiscipline for all pending subjects ──────
// POST /admin/maintenance/recalculate-matches-discipline
// Super-admin only. Updates only pending/needs_evidence/rejected entries.
export const recalculateMatchesDiscipline = async (req: AuthRequest, res: Response): Promise<void> => {
  const RECALCULATE_STATUSES = new Set(["pending", "needs_evidence", "rejected"]);
  const report = { profilesScanned: 0, entriesScanned: 0, entriesUpdated: 0, profilesUpdated: 0 };

  const cursor = TutorProfile.find({ "subjectEligibility.0": { $exists: true } }).cursor();

  for await (const profile of cursor) {
    report.profilesScanned++;
    const qualifications = profile.education || [];
    let dirty = false;

    for (const entry of profile.subjectEligibility || []) {
      if (!RECALCULATE_STATUSES.has(entry.status)) continue;
      report.entriesScanned++;

      const targetQualifications = entry.qualificationIndex != null && qualifications[entry.qualificationIndex]
        ? [qualifications[entry.qualificationIndex]]
        : qualifications;

      const disciplines: string[] = [];
      for (const q of targetQualifications) {
        if (q.disciplineRef) {
          const disc = await AcademicDiscipline.findById(q.disciplineRef).lean();
          if (disc?.name) disciplines.push(disc.name);
        } else if (q.discipline?.trim()) {
          disciplines.push(q.discipline.trim());
        }
      }
      if (disciplines.length === 0) continue;

      const resolutions = await Promise.all(disciplines.map((d) => resolveTeachingEligibility(d, entry.subject)));
      const best = resolutions.find((r) => r.eligibilityType === "direct") ?? resolutions.find((r) => r.eligibilityType === "conditional") ?? resolutions[0];

      const newMatch = best.eligibilityType !== "unmapped";
      const changed = entry.matchesDiscipline !== newMatch || entry.eligibilityType !== best.eligibilityType || entry.evidenceRequired !== best.evidenceRequired;
      if (!changed) continue;

      entry.matchesDiscipline = newMatch;
      entry.eligibilityType = best.eligibilityType as typeof entry.eligibilityType;
      entry.evidenceRequired = best.evidenceRequired;
      if (best.subjectId) entry.subjectRef = best.subjectId;
      if (best.ruleId) entry.eligibilityRuleRef = best.ruleId;
      if (entry.status === "pending" && best.eligibilityType === "conditional" && best.evidenceRequired) {
        entry.status = "needs_evidence";
      }

      report.entriesUpdated++;
      dirty = true;
    }

    if (dirty) {
      await profile.save({ validateModifiedOnly: true });
      report.profilesUpdated++;
    }
  }

  await logAudit({ action: "maintenance_recalculate_matches_discipline", actor: (req.user as any)?.name || "admin", entity: "TutorProfile", targetId: "batch" });
  res.json({ success: true, message: "matchesDiscipline recalculated.", report });
};

export const getGlobalAnalytics = async (req: AuthRequest, res: Response) => {
  const [markets, tutorsByCountry, studentsByCountry, requestsByCountry, bookingsByCountry] = await Promise.all([
    MarketConfig.find({}, { countryCode: 1, countryName: 1, launchStatus: 1, flagEmoji: 1, flag: 1 }).lean(),
    User.aggregate([
      { $match: { role: "tutor" } },
      { $group: { _id: "$countryCode", total: { $sum: 1 } } },
    ]),
    User.aggregate([
      { $match: { role: { $in: ["student", "parent"] } } },
      { $group: { _id: "$countryCode", total: { $sum: 1 } } },
    ]),
    Request.aggregate([
      { $group: { _id: "$countryCode", total: { $sum: 1 }, active: { $sum: { $cond: [{ $in: ["$status", ["open", "published", "receiving_offers", "negotiating"]] }, 1, 0] } } } },
    ]),
    Booking.aggregate([
      { $group: { _id: "$countryCode", total: { $sum: 1 }, revenueUSD: { $sum: "$amount" } } },
    ]),
  ]);

  const verifiedTutorsByCountry = await TutorProfile.aggregate([
    { $match: { isVerified: true } },
    { $lookup: { from: "users", localField: "user", foreignField: "_id", as: "u" } },
    { $unwind: { path: "$u", preserveNullAndEmptyArrays: true } },
    { $group: { _id: "$u.countryCode", verified: { $sum: 1 }, avgRating: { $avg: "$averageRating" } } },
  ]);

  const toMap = <T extends { _id: string | null }>(arr: T[]) =>
    Object.fromEntries(arr.map((r) => [r._id ?? "UNKNOWN", r]));

  const tutorMap = toMap(tutorsByCountry as any[]);
  const studentMap = toMap(studentsByCountry as any[]);
  const requestMap = toMap(requestsByCountry as any[]);
  const bookingMap = toMap(bookingsByCountry as any[]);
  const verifiedMap = toMap(verifiedTutorsByCountry as any[]);

  const knownCodes = new Set([
    ...markets.map((m) => m.countryCode),
    ...Object.keys(tutorMap),
    ...Object.keys(studentMap),
    ...Object.keys(requestMap),
    ...Object.keys(bookingMap),
  ].filter(Boolean));

  const marketByCode = Object.fromEntries(markets.map((m) => [m.countryCode, m]));

  const countries = Array.from(knownCodes).map((cc) => {
    const m = marketByCode[cc];
    const t = (tutorMap[cc] as any) ?? { total: 0 };
    const s = (studentMap[cc] as any) ?? { total: 0 };
    const r = (requestMap[cc] as any) ?? { total: 0, active: 0 };
    const b = (bookingMap[cc] as any) ?? { total: 0, revenueUSD: 0 };
    const v = (verifiedMap[cc] as any) ?? { verified: 0, avgRating: 0 };
    const totalReqs = r.total || 0;
    const totalBookings = b.total || 0;
    return {
      countryCode: cc,
      countryName: m?.countryName ?? cc,
      flag: (m as any)?.flagEmoji ?? (m as any)?.flag ?? undefined,
      launchStatus: m?.launchStatus ?? "coming_soon",
      totalTutors: t.total,
      verifiedTutors: v.verified,
      totalStudents: s.total,
      totalRequests: totalReqs,
      activeRequests: r.active,
      totalBookings,
      totalRevenueUSD: Math.round(b.revenueUSD ?? 0),
      avgRating: v.avgRating ? Math.round(v.avgRating * 10) / 10 : 0,
      matchRate: totalReqs > 0 ? Math.round((totalBookings / totalReqs) * 1000) / 10 : 0,
      avgResponseMin: 0, // placeholder — no response-time data model yet
    };
  });

  countries.sort((a, b) => b.totalBookings - a.totalBookings);

  const liveStatuses = new Set(["live", "beta"]);
  res.json({
    success: true,
    totalCountries: countries.length,
    liveCountries: countries.filter((c) => liveStatuses.has(c.launchStatus)).length,
    totalTutors: countries.reduce((s, c) => s + c.totalTutors, 0),
    totalStudents: countries.reduce((s, c) => s + c.totalStudents, 0),
    totalBookings: countries.reduce((s, c) => s + c.totalBookings, 0),
    totalRevenueUSD: sumMoney(countries.map((c) => c.totalRevenueUSD)),
    countries,
  });
};
