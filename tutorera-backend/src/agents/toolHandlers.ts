import AuditLog from "../models/AuditLog.model";
import Bid from "../models/Bid.model";
import Booking from "../models/Booking.model";
import Request from "../models/Request.model";
import StudentProfile from "../models/StudentProfile.model";
import TutorProfile from "../models/TutorProfile.model";
import User from "../models/User.model";
import { ToolExecutionContext, ToolHandler } from "./contracts";
import {
  averageHours,
  combineFilters,
  countryMatch,
  emptyResult,
  periodMatch,
  realtimeFreshness,
  toolResult,
} from "./toolHelpers";
import { baseInput, statusInput, policySearchInput } from "./toolSchemas";
import { searchPolicies, citePolicy, POLICY_DOCUMENTS } from "./rag/retrieval";

const ACTIVE_REQUEST_STATUSES = ["open", "published", "receiving_offers"] as const;

function resolveCountry(
  input: { country?: string },
  context: ToolExecutionContext
): string | undefined {
  const requested = input.country ?? context.countryScopeCode;
  if (context.countryScopeCode && requested && requested !== context.countryScopeCode) {
    throw new Error("COUNTRY_SCOPE_DENIED");
  }
  return requested;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return Math.round(((sorted[middle - 1] + sorted[middle]) / 2) * 100) / 100;
}

function withNumbers(values: Record<string, number | null>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
  );
}

export const tutorVerificationBacklogHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);
  const periodFilter = params.periodDays
    ? { createdAt: { $gte: new Date(Date.now() - params.periodDays * 24 * 60 * 60 * 1000) } }
    : {};
  const pendingFilter = {
    ...filter,
    verificationStatus: "pending" as const,
    ...periodFilter,
  };
  const olderThan30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [pending, approved, rejected, pendingOlderThan30] = await Promise.all([
    TutorProfile.countDocuments(pendingFilter),
    TutorProfile.countDocuments({ ...filter, verificationStatus: "approved", ...periodFilter }),
    TutorProfile.countDocuments({ ...filter, verificationStatus: "rejected", ...periodFilter }),
    TutorProfile.countDocuments({ ...filter, verificationStatus: "pending", createdAt: { $lt: olderThan30 } }),
  ]);

  return toolResult(
    {
      verification: {
        pending,
        approved,
        rejected,
        pendingOlderThan30Days: pendingOlderThan30,
      },
    },
    pending,
    realtimeFreshness("TutorProfile"),
    ["Backlog is a current-state count; age is based on profile creation time because review timestamps are not used."],
    {
      pendingVerification: pending,
      approvedTutors: approved,
      rejectedTutors: rejected,
      pendingOlderThan30Days: pendingOlderThan30,
    }
  );
};

export const tutorCountsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = combineFilters(countryMatch(country), periodMatch(params.periodDays));

  const [total, active, pending, approved, rejected] = await Promise.all([
    User.countDocuments({ role: "tutor", isDeleted: { $ne: true }, ...filter }),
    User.countDocuments({ role: "tutor", isActive: true, isDeleted: { $ne: true }, ...filter }),
    TutorProfile.countDocuments({ verificationStatus: "pending", ...filter }),
    TutorProfile.countDocuments({ verificationStatus: "approved", ...filter }),
    TutorProfile.countDocuments({ verificationStatus: "rejected", ...filter }),
  ]);

  return toolResult(
    {
      accounts: {
        totalRegistered: total,
        active,
        inactive: total - active,
      },
      verification: { pending, approved, rejected },
    },
    total,
    realtimeFreshness("User,TutorProfile"),
    ["Aggregate counts only; no individual tutor records are returned."],
    {
      totalTutors: total,
      activeTutors: active,
      pendingVerification: pending,
      approvedTutors: approved,
      rejectedTutors: rejected,
    }
  );
};

export const tutorProfileCompletenessHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = combineFilters(countryMatch(country), periodMatch(params.periodDays));

  const [complete, incomplete, missingCnic, missingDegree, missingVideo, byStep] = await Promise.all([
    TutorProfile.countDocuments({ onboardingComplete: true, ...filter }),
    TutorProfile.countDocuments({ onboardingComplete: false, ...filter }),
    TutorProfile.countDocuments({ cnicVerificationStatus: "not_submitted", ...filter }),
    TutorProfile.countDocuments({ degreeVerificationStatus: "not_submitted", ...filter }),
    TutorProfile.countDocuments({ demoVideoStatus: "not_submitted", ...filter }),
    TutorProfile.aggregate([
      { $match: { onboardingComplete: false, ...filter } },
      { $group: { _id: "$onboardingStep", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
    ]),
  ]);

  return toolResult(
    {
      onboarding: {
        complete,
        incomplete,
        byStep: byStep.map((step) => ({ step: step._id, count: step.count })),
      },
      missingDocuments: { cnic: missingCnic, degree: missingDegree, video: missingVideo },
    },
    complete + incomplete,
    realtimeFreshness("TutorProfile"),
    ["Counts are based on profile flags and document-submission status; document review outcomes may differ."],
    {
      completeProfiles: complete,
      incompleteProfiles: incomplete,
      missingCnic,
      missingDegree,
      missingVideo,
    }
  );
};

export const tutorSubjectCoverageHandler: ToolHandler = async (input, context) => {
  const params = baseInput.parse(input);
  const country = resolveCountry(params, context);
  const limit = params.limit ?? 15;
  const filter = countryMatch(country);

  const [subjects, curricula, levels, total] = await Promise.all([
    TutorProfile.aggregate([
      { $match: filter },
      { $unwind: "$subjects" },
      { $group: { _id: "$subjects", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    TutorProfile.aggregate([
      { $match: filter },
      { $unwind: { path: "$curricula", preserveNullAndEmptyArrays: false } },
      { $group: { _id: "$curricula", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    TutorProfile.aggregate([
      { $match: filter },
      { $unwind: "$levels" },
      { $group: { _id: "$levels", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    TutorProfile.countDocuments(filter),
  ]);

  return toolResult(
    {
      coverage: {
        subjects: subjects.map((row) => ({ subject: row._id, count: row.count })),
        curricula: curricula.map((row) => ({ curriculum: row._id, count: row.count })),
        levels: levels.map((row) => ({ level: row._id, count: row.count })),
      },
    },
    total,
    realtimeFreshness("TutorProfile"),
    ["Coverage counts subject associations, not unique tutors; a tutor may appear under multiple subjects."],
    { profiledTutors: total }
  );
};

export const tutorGeoDistributionHandler: ToolHandler = async (input, context) => {
  const params = baseInput.parse(input);
  const country = resolveCountry(params, context);
  const limit = params.limit ?? 10;
  const filter = countryMatch(country);

  const [byCountry, byCity, total] = await Promise.all([
    TutorProfile.aggregate([
      { $match: filter },
      { $group: { _id: "$countryCode", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    TutorProfile.aggregate([
      { $match: filter },
      { $group: { _id: "$city", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    TutorProfile.countDocuments(filter),
  ]);

  return toolResult(
    {
      distribution: {
        byCountry: byCountry.map((row) => ({ country: row._id || "unknown", count: row.count })),
        byCity: byCity.map((row) => ({ city: row._id || "unknown", count: row.count })),
      },
    },
    total,
    realtimeFreshness("TutorProfile"),
    ["City values are free-form and may contain inconsistent spelling or missing data."],
    { profiledTutors: total }
  );
};

export const tutorOnboardingBottlenecksHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = combineFilters(countryMatch(country), periodMatch(params.periodDays));

  const byStep = await TutorProfile.aggregate([
    { $match: { onboardingComplete: false, ...filter } },
    { $group: { _id: "$onboardingStep", count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ]);

  const incomplete = byStep.reduce((sum, row) => sum + row.count, 0);
  const bottleneck = byStep[0] ?? null;

  return toolResult(
    {
      onboarding: {
        incomplete,
        byStep: byStep.map((row) => ({ step: row._id, count: row.count })),
        bottleneckStep: bottleneck ? { step: bottleneck._id, count: bottleneck.count } : null,
      },
    },
    incomplete,
    realtimeFreshness("TutorProfile"),
    ["Onboarding step is a numeric stage and does not capture all reasons for delay."],
    { incompleteProfiles: incomplete }
  );
};

export const tutorPublicEligibilityHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);

  const [total, verified, onboarded, withSubjects, active] = await Promise.all([
    TutorProfile.countDocuments(filter),
    TutorProfile.countDocuments({ ...filter, isVerified: true, verificationStatus: "approved" }),
    TutorProfile.countDocuments({ ...filter, onboardingComplete: true }),
    TutorProfile.countDocuments({ ...filter, subjects: { $exists: true, $ne: [] } }),
    TutorProfile.countDocuments({ ...filter, tutorStatus: "active" }),
  ]);

  return toolResult(
    {
      eligibility: {
        totalProfiles: total,
        verifiedAndApproved: verified,
        onboarded,
        withSubjects,
        active,
      },
    },
    total,
    realtimeFreshness("TutorProfile"),
    ["Eligibility indicators are denormalized profile flags and may lag status changes."],
    {
      totalProfiles: total,
      verifiedAndApproved: verified,
      onboarded,
      withSubjects,
      active,
    }
  );
};

export const tutorAnomaliesHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);

  const [missingCountry, missingCity, noSubjects, noRate, pending, incomplete] = await Promise.all([
    TutorProfile.countDocuments({ ...filter, countryCode: { $in: [null, ""] } }),
    TutorProfile.countDocuments({ ...filter, city: { $in: [null, ""] } }),
    TutorProfile.countDocuments({ ...filter, $or: [{ subjects: { $exists: false } }, { subjects: { $size: 0 } }] }),
    TutorProfile.countDocuments({ ...filter, hourlyRate: { $in: [null, 0] } }),
    TutorProfile.countDocuments({ ...filter, verificationStatus: "pending" }),
    TutorProfile.countDocuments({ ...filter, onboardingComplete: false }),
  ]);

  const total = await TutorProfile.countDocuments(filter);

  return toolResult(
    {
      anomalies: {
        missingCountry,
        missingCity,
        noSubjects,
        noRate,
        pendingVerification: pending,
        incompleteOnboarding: incomplete,
      },
      totalProfiles: total,
      note: "Anomaly counts overlap; a profile may appear in multiple categories.",
    },
    total,
    realtimeFreshness("TutorProfile"),
    ["Anomaly counts overlap and identify missing fields or states, not root causes."],
    {
      missingCountry,
      missingCity,
      noSubjects,
      noRate,
      pendingVerification: pending,
      incompleteOnboarding: incomplete,
    }
  );
};

export const studentCountsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = combineFilters(countryMatch(country), periodMatch(params.periodDays));

  const [total, active] = await Promise.all([
    User.countDocuments({ role: "student", isDeleted: { $ne: true }, ...filter }),
    User.countDocuments({ role: "student", isActive: true, isDeleted: { $ne: true }, ...filter }),
  ]);

  return toolResult(
    {
      accounts: {
        totalRegistered: total,
        active,
        inactive: total - active,
      },
    },
    total,
    realtimeFreshness("User"),
    ["Aggregate counts only; no individual student records are returned."],
    {
      totalStudents: total,
      activeStudents: active,
    }
  );
};

export const studentOnboardingStatusHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = combineFilters(countryMatch(country), periodMatch(params.periodDays));

  const [complete, incomplete] = await Promise.all([
    StudentProfile.countDocuments({ onboardingComplete: true, ...filter }),
    StudentProfile.countDocuments({ onboardingComplete: false, ...filter }),
  ]);

  const total = complete + incomplete;

  return toolResult(
    {
      onboarding: {
        complete,
        incomplete,
        completionRatePercent: total > 0 ? Math.round((complete / total) * 10000) / 100 : null,
      },
    },
    total,
    realtimeFreshness("StudentProfile"),
    ["Onboarding completion is based on the student profile flag."],
    withNumbers({ completeProfiles: complete, incompleteProfiles: incomplete })
  );
};

export const studentGeoDistributionHandler: ToolHandler = async (input, context) => {
  const params = baseInput.parse(input);
  const country = resolveCountry(params, context);
  const limit = params.limit ?? 10;
  const filter = countryMatch(country);

  const [byCountry, byCity, total] = await Promise.all([
    User.aggregate([
      { $match: { role: "student", isDeleted: { $ne: true }, ...filter } },
      { $group: { _id: "$countryCode", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    User.aggregate([
      { $match: { role: "student", isDeleted: { $ne: true }, ...filter } },
      { $group: { _id: "$city", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    User.countDocuments({ role: "student", isDeleted: { $ne: true }, ...filter }),
  ]);

  return toolResult(
    {
      distribution: {
        byCountry: byCountry.map((row) => ({ country: row._id || "unknown", count: row.count })),
        byCity: byCity.map((row) => ({ city: row._id || "unknown", count: row.count })),
      },
    },
    total,
    realtimeFreshness("User"),
    ["City values are free-form and may contain inconsistent spelling or missing data."],
    { totalStudents: total }
  );
};

export const studentSubjectDemandHandler: ToolHandler = async (input, context) => {
  const params = baseInput.parse(input);
  const country = resolveCountry(params, context);
  const limit = params.limit ?? 15;
  const match = countryMatch(country, {
    status: { $in: ACTIVE_REQUEST_STATUSES },
  });

  const [bySubject, total] = await Promise.all([
    Request.aggregate([
      { $match: match },
      { $group: { _id: "$subject", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    Request.countDocuments(match),
  ]);

  return toolResult(
    {
      demand: {
        bySubject: bySubject.map((row) => ({ subject: row._id, count: row.count })),
        totalActiveRequests: total,
      },
    },
    total,
    realtimeFreshness("Request"),
    ["Demand includes open, published, and receiving-offer requests; it excludes cancelled, expired, and booked requests."],
    { activeRequests: total }
  );
};

export const studentUnmatchedHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const match = countryMatch(country, {
    status: { $in: ACTIVE_REQUEST_STATUSES },
  });

  const [students, requests] = await Promise.all([
    Request.aggregate([
      { $match: match },
      { $group: { _id: "$student" } },
      { $count: "total" },
    ]),
    Request.countDocuments(match),
  ]);

  const studentsAwaitingMatch = students[0]?.total ?? 0;

  return toolResult(
    {
      demand: {
        studentsAwaitingMatch,
        activeRequests: requests,
      },
    },
    studentsAwaitingMatch,
    realtimeFreshness("Request"),
    ["Distinct students with at least one active unmatched request; the request count is reported separately."],
    {
      studentsAwaitingMatch,
      activeRequests: requests,
    }
  );
};

export const studentRegistrationTrendsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const last7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const last30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const match = countryMatch(country);

  const [last7Days, last30Days, daily] = await Promise.all([
    User.countDocuments({ role: "student", isDeleted: { $ne: true }, createdAt: { $gte: last7 }, ...match }),
    User.countDocuments({ role: "student", isDeleted: { $ne: true }, createdAt: { $gte: last30 }, ...match }),
    User.aggregate([
      {
        $match: {
          role: "student",
          isDeleted: { $ne: true },
          createdAt: { $gte: last30 },
          ...match,
        },
      },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]),
  ]);

  return toolResult(
    {
      registrationTrends: {
        last7Days,
        last30Days,
        daily: daily.map((row) => ({ date: row._id, count: row.count })),
      },
    },
    last30Days,
    realtimeFreshness("User"),
    ["Daily buckets use UTC calendar dates; local-time reporting may differ."],
    {
      registrations7d: last7Days,
      registrations30d: last30Days,
    }
  );
};

export const bookingCountsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = combineFilters(countryMatch(country), periodMatch(params.periodDays));
  const last7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const last30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [total, upcoming, ongoing, completed, cancelled, last7Days, last30Days] = await Promise.all([
    Booking.countDocuments(filter),
    Booking.countDocuments({ ...filter, status: "upcoming" }),
    Booking.countDocuments({ ...filter, status: "ongoing" }),
    Booking.countDocuments({ ...filter, status: "completed" }),
    Booking.countDocuments({ ...filter, status: "cancelled" }),
    Booking.countDocuments({ ...filter, createdAt: { $gte: last7 } }),
    Booking.countDocuments({ ...filter, createdAt: { $gte: last30 } }),
  ]);

  return toolResult(
    {
      bookings: {
        total,
        upcoming,
        ongoing,
        completed,
        cancelled,
        last7Days,
        last30Days,
      },
    },
    total,
    realtimeFreshness("Booking"),
    ["Booking status counts are point-in-time; status transitions may not be reflected instantaneously."],
    {
      totalBookings: total,
      upcomingBookings: upcoming,
      ongoingBookings: ongoing,
      completedBookings: completed,
      cancelledBookings: cancelled,
      bookings7d: last7Days,
      bookings30d: last30Days,
    }
  );
};

export const bookingConversionRateHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const period = periodMatch(params.periodDays);
  const base = countryMatch(country);
  const filter = combineFilters(base, period);

  const [totalRequests, bookedRequests, excludedRequests] = await Promise.all([
    Request.countDocuments(filter),
    Request.countDocuments({ ...filter, status: "booked" }),
    Request.countDocuments({ ...filter, status: { $in: ["draft", "archived"] } }),
  ]);

  const eligibleRequests = totalRequests - excludedRequests;
  const conversionRatePercent = eligibleRequests > 0 ? Math.round((bookedRequests / eligibleRequests) * 10000) / 100 : null;

  const findings = {
    requests: {
      totalRequests,
      eligibleRequests,
      bookedRequests,
      excludedRequests,
      conversionRatePercent,
      conversionRateAvailable: conversionRatePercent !== null,
    },
  };

  const metrics = withNumbers({
    eligibleRequests,
    bookedRequests,
    conversionRatePercent,
  });

  return toolResult(
    findings,
    eligibleRequests,
    realtimeFreshness("Request"),
    [
      "Conversion is booked requests divided by non-draft, non-archived requests; it is not a session-completion rate.",
      ...(conversionRatePercent === null ? ["No eligible requests were available for conversion calculation."] : []),
    ],
    metrics,
    conversionRatePercent === null ? ["Conversion rate unavailable: no eligible requests found."] : undefined
  );
};

export const bookingResponseTimesHandler: ToolHandler = async (input, context) => {
  const params = baseInput.parse(input);
  const country = resolveCountry(params, context);
  const limit = params.limit ?? 1000;
  const match = countryMatch(country, {
    status: { $in: ["viewed", "accepted", "countered", "payment_pending"] },
    viewedAt: { $ne: null },
  });

  const bids = await Bid.find(match)
    .select("createdAt viewedAt")
    .limit(limit)
    .lean();

  const responseHours = bids
    .map((bid) => {
      if (!bid.createdAt || !bid.viewedAt) return null;
      const milliseconds = bid.viewedAt.getTime() - bid.createdAt.getTime();
      return milliseconds >= 0 ? milliseconds / (1000 * 60 * 60) : null;
    })
    .filter((value): value is number => value !== null);

  const average = averageHours(responseHours);

  return toolResult(
    {
      responseTimes: {
        respondedBids: responseHours.length,
        averageResponseTimeHours: average,
        medianResponseTimeHours: median(responseHours),
      },
    },
    responseHours.length,
    realtimeFreshness("Bid"),
    ["Response time is bid creation to first viewed/accepted event; it does not measure tutor availability or booking acceptance."],
    withNumbers({
      respondedBids: responseHours.length,
      averageResponseTimeHours: average,
    })
  );
};

export const bookingUnmatchedRequestsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const now = new Date();
  const match = countryMatch(country, {
    status: { $in: ACTIVE_REQUEST_STATUSES },
    acceptedOffer: null,
    $or: [{ expiresAt: { $gte: now } }, { expiresAt: { $exists: false } }],
  });

  const [unmatched, active] = await Promise.all([
    Request.countDocuments(match),
    Request.countDocuments(countryMatch(country, { status: { $in: ACTIVE_REQUEST_STATUSES } })),
  ]);

  return toolResult(
    {
      demand: {
        unmatchedRequests: unmatched,
        activeRequests: active,
      },
    },
    unmatched,
    realtimeFreshness("Request"),
    ["Unmatched means no accepted offer; it does not prove that no tutor was contacted."],
    {
      unmatchedRequests: unmatched,
      activeRequests: active,
    }
  );
};

export const bookingSubjectDemandHandler: ToolHandler = async (input, context) => {
  const params = baseInput.parse(input);
  const country = resolveCountry(params, context);
  const limit = params.limit ?? 15;
  const match = countryMatch(country, {
    status: { $in: [...ACTIVE_REQUEST_STATUSES, "booked"] },
  });

  const [bySubject, total] = await Promise.all([
    Request.aggregate([
      { $match: match },
      { $group: { _id: "$subject", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
    ]),
    Request.countDocuments(match),
  ]);

  return toolResult(
    {
      demand: {
        bySubject: bySubject.map((row) => ({ subject: row._id, count: row.count })),
        totalDemandRequests: total,
      },
    },
    total,
    realtimeFreshness("Request"),
    ["Demand includes active and booked requests; it excludes cancelled, expired, and archived requests."],
    { demandRequests: total }
  );
};

export const bookingTrendsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const last7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const last30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const match = countryMatch(country);

  const [last7Days, last30Days, daily] = await Promise.all([
    Booking.countDocuments({ ...match, createdAt: { $gte: last7 } }),
    Booking.countDocuments({ ...match, createdAt: { $gte: last30 } }),
    Booking.aggregate([
      { $match: { createdAt: { $gte: last30 }, ...match } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]),
  ]);

  return toolResult(
    {
      bookingTrends: {
        last7Days,
        last30Days,
        daily: daily.map((row) => ({ date: row._id, count: row.count })),
      },
    },
    last30Days,
    realtimeFreshness("Booking"),
    ["Daily buckets use UTC calendar dates; local-time reporting may differ."],
    {
      bookings7d: last7Days,
      bookings30d: last30Days,
    }
  );
};

export const platformKpisHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);
  const last30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [totalUsers, activeUsers, inactiveUsers, totalTutors, totalStudents, totalAdmins, pending, approved, rejected, bookings30d, requests30d] =
    await Promise.all([
      User.countDocuments({ isDeleted: { $ne: true }, isTestAccount: { $ne: true }, ...filter }),
      User.countDocuments({ isActive: true, isDeleted: { $ne: true }, isTestAccount: { $ne: true }, ...filter }),
      User.countDocuments({ isActive: false, isDeleted: { $ne: true }, isTestAccount: { $ne: true }, ...filter }),
      User.countDocuments({ role: "tutor", isDeleted: { $ne: true }, isTestAccount: { $ne: true }, ...filter }),
      User.countDocuments({ role: "student", isDeleted: { $ne: true }, isTestAccount: { $ne: true }, ...filter }),
      User.countDocuments({ role: "admin", isDeleted: { $ne: true }, isTestAccount: { $ne: true }, ...filter }),
      TutorProfile.countDocuments({ verificationStatus: "pending", ...filter }),
      TutorProfile.countDocuments({ verificationStatus: "approved", ...filter }),
      TutorProfile.countDocuments({ verificationStatus: "rejected", ...filter }),
      Booking.countDocuments({ createdAt: { $gte: last30 }, ...filter }),
      Request.countDocuments({ createdAt: { $gte: last30 }, ...filter }),
    ]);

  return toolResult(
    {
      platformKpis: {
        totalUsers,
        activeUsers,
        inactiveUsers,
        totalTutors,
        totalStudents,
        totalAdmins,
        bookingsLast30Days: bookings30d,
        requestsLast30Days: requests30d,
      },
      verificationTrends: { pending, approved, rejected },
      disclaimer:
        "Platform KPIs are operational aggregates. They are not a compliance certification, legal assurance, or security guarantee.",
    },
    totalUsers,
    realtimeFreshness("User,TutorProfile,Booking,Request"),
    ["Aggregates are point-in-time and include records whose status may have changed after the query started."],
    {
      totalUsers,
      activeUsers,
      inactiveUsers,
      totalTutors,
      totalStudents,
      totalAdmins,
      pendingVerification: pending,
      approvedTutors: approved,
      rejectedTutors: rejected,
      bookings30d,
      requests30d,
    }
  );
};

export const platformVerificationTrendsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const last7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const last30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const filter = countryMatch(country);

  const [pending, approved, rejected, last7Profiles, last30Profiles] = await Promise.all([
    TutorProfile.countDocuments({ ...filter, verificationStatus: "pending" }),
    TutorProfile.countDocuments({ ...filter, verificationStatus: "approved" }),
    TutorProfile.countDocuments({ ...filter, verificationStatus: "rejected" }),
    TutorProfile.countDocuments({ ...filter, createdAt: { $gte: last7 } }),
    TutorProfile.countDocuments({ ...filter, createdAt: { $gte: last30 } }),
  ]);

  return toolResult(
    {
      verificationTrends: {
        current: { pending, approved, rejected },
        recentlyCreated: { last7Days: last7Profiles, last30Days: last30Profiles },
      },
    },
    pending + approved + rejected,
    realtimeFreshness("TutorProfile"),
    ["No historical verification snapshots are available; this is a current-state count plus recent profile creation."],
    {
      pendingVerification: pending,
      approvedTutors: approved,
      rejectedTutors: rejected,
      profilesCreated7d: last7Profiles,
      profilesCreated30d: last30Profiles,
    }
  );
};

export const platformDataQualityHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);

  const [usersWithNoCountry, tutorsWithNoSubjects, bookingsMissingCurrency, requestsMissingCurrency] =
    await Promise.all([
      User.countDocuments({ ...filter, countryCode: { $in: [null, ""] }, isDeleted: { $ne: true } }),
      TutorProfile.countDocuments({ ...filter, $or: [{ subjects: { $exists: false } }, { subjects: { $size: 0 } }] }),
      Booking.countDocuments({ ...filter, currency: { $in: [null, ""] } }),
      Request.countDocuments({ ...filter, currency: { $in: [null, ""] } }),
    ]);

  const issueCount = usersWithNoCountry + tutorsWithNoSubjects + bookingsMissingCurrency + requestsMissingCurrency;

  return toolResult(
    {
      dataQuality: {
        usersWithNoCountry,
        tutorsWithNoSubjects,
        bookingsMissingCurrency,
        requestsMissingCurrency,
        issueCount,
      },
      note: "Counts reflect records missing required fields. Does not constitute a compliance audit.",
    },
    issueCount,
    realtimeFreshness("User,TutorProfile,Booking,Request"),
    ["Counts overlap and identify missing fields, not root causes or compliance status."],
    {
      usersWithNoCountry,
      tutorsWithNoSubjects,
      bookingsMissingCurrency,
      requestsMissingCurrency,
      issueCount,
    }
  );
};

export const platformRoleAnomaliesHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);

  const [pendingActive, adminRoleNonAdmin, countryScopeMissingCountry] = await Promise.all([
    User.countDocuments({ ...filter, role: "pending", isActive: true, isDeleted: { $ne: true } }),
    User.countDocuments({ ...filter, adminRole: { $exists: true, $ne: null }, role: { $ne: "admin" } }),
    User.countDocuments({
      ...filter,
      allowedCountryCodes: { $exists: true, $not: { $size: 0 } },
      countryCode: { $in: [null, ""] },
      isDeleted: { $ne: true },
    }),
  ]);

  const anomalyCount = pendingActive + adminRoleNonAdmin + countryScopeMissingCountry;

  return toolResult(
    {
      roleAnomalies: {
        pendingUsersMarkedActive: pendingActive,
        adminRoleOnNonAdmin: adminRoleNonAdmin,
        countryScopeWithoutCountry: countryScopeMissingCountry,
        anomalyCount,
      },
      note: "Role anomalies require manual investigation. This tool does not alter account status.",
    },
    anomalyCount,
    realtimeFreshness("User"),
    ["Anomaly counts overlap and require manual investigation; this tool does not modify accounts."],
    {
      pendingUsersMarkedActive: pendingActive,
      adminRoleOnNonAdmin: adminRoleNonAdmin,
      countryScopeWithoutCountry: countryScopeMissingCountry,
      anomalyCount,
    }
  );
};

export const platformComplianceIndicatorsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);

  const [missingDocuments, incompleteOnboarding, unapprovedEligibility, flaggedBookings, legalHoldRequests] =
    await Promise.all([
      TutorProfile.countDocuments({
        ...filter,
        $or: [
          { cnicVerificationStatus: "not_submitted" },
          { degreeVerificationStatus: "not_submitted" },
          { demoVideoStatus: "not_submitted" },
        ],
      }),
      TutorProfile.countDocuments({ ...filter, onboardingComplete: false }),
      TutorProfile.countDocuments({
        ...filter,
        "subjectEligibility.status": { $in: ["pending", "needs_evidence", "rejected", "suspended", "revoked"] },
      }),
      Booking.countDocuments({ ...filter, flaggedForReview: true }),
      Request.countDocuments({ ...filter, legalHold: true }),
    ]);

  const indicatorCount =
    missingDocuments + incompleteOnboarding + unapprovedEligibility + flaggedBookings + legalHoldRequests;

  return toolResult(
    {
      complianceIndicators: {
        tutorsMissingDocuments: missingDocuments,
        tutorsIncompleteOnboarding: incompleteOnboarding,
        tutorsWithUnapprovedSubjectEligibility: unapprovedEligibility,
        flaggedBookings: flaggedBookings,
        requestsUnderLegalHold: legalHoldRequests,
        indicatorCount,
      },
      disclaimer:
        "These are operational indicators, not a compliance certification, legal assurance, or security guarantee.",
    },
    indicatorCount,
    realtimeFreshness("TutorProfile,Booking,Request"),
    ["Indicators overlap and are not a substitute for a formal compliance review."],
    {
      tutorsMissingDocuments: missingDocuments,
      tutorsIncompleteOnboarding: incompleteOnboarding,
      tutorsWithUnapprovedSubjectEligibility: unapprovedEligibility,
        flaggedBookings,
        requestsUnderLegalHold: legalHoldRequests,
      indicatorCount,
    }
  );
};

export const platformRiskIndicatorsHandler: ToolHandler = async (input, context) => {
  const params = statusInput.parse(input);
  const country = resolveCountry(params, context);
  const filter = countryMatch(country);

  const [pendingVerification, usersWithNoCountry, tutorsWithNoSubjects, pendingActive, flaggedBookings] =
    await Promise.all([
      TutorProfile.countDocuments({ ...filter, verificationStatus: "pending" }),
      User.countDocuments({ ...filter, countryCode: { $in: [null, ""] }, isDeleted: { $ne: true } }),
      TutorProfile.countDocuments({ ...filter, $or: [{ subjects: { $exists: false } }, { subjects: { $size: 0 } }] }),
      User.countDocuments({ ...filter, role: "pending", isActive: true, isDeleted: { $ne: true } }),
      Booking.countDocuments({ ...filter, flaggedForReview: true }),
    ]);

  const thresholds = {
    pendingVerification: 20,
    usersWithNoCountry: 50,
    tutorsWithNoSubjects: 10,
    pendingActive: 1,
    flaggedBookings: 0,
  };

  const indicators = [
    {
      code: "verification_backlog",
      label: "High verification backlog",
      count: pendingVerification,
      threshold: thresholds.pendingVerification,
      severity: pendingVerification > thresholds.pendingVerification ? "high" : "low",
    },
    {
      code: "users_without_country",
      label: "Users without a country",
      count: usersWithNoCountry,
      threshold: thresholds.usersWithNoCountry,
      severity: usersWithNoCountry > thresholds.usersWithNoCountry ? "high" : "low",
    },
    {
      code: "tutors_without_subjects",
      label: "Tutors without subjects",
      count: tutorsWithNoSubjects,
      threshold: thresholds.tutorsWithNoSubjects,
      severity: tutorsWithNoSubjects > thresholds.tutorsWithNoSubjects ? "high" : "low",
    },
    {
      code: "pending_active_users",
      label: "Pending-role accounts marked active",
      count: pendingActive,
      threshold: thresholds.pendingActive,
      severity: pendingActive > thresholds.pendingActive ? "high" : "low",
    },
    {
      code: "flagged_bookings",
      label: "Bookings flagged for review",
      count: flaggedBookings,
      threshold: thresholds.flaggedBookings,
      severity: flaggedBookings > thresholds.flaggedBookings ? "high" : "low",
    },
  ];

  return toolResult(
    {
      riskIndicators: indicators,
      thresholds,
      note: "Risk thresholds are operational heuristics, not compliance or security determinations.",
    },
    indicators.reduce((sum, indicator) => sum + indicator.count, 0),
    realtimeFreshness("TutorProfile,User,Booking"),
    ["Risk thresholds are operational heuristics and do not constitute compliance or security determinations."],
    withNumbers({
      pendingVerification,
      usersWithNoCountry,
      tutorsWithNoSubjects,
      pendingActive,
      flaggedBookings,
    })
  );
};

export const platformAuditSummaryHandler: ToolHandler = async (input, context) => {
  statusInput.parse(input);
  const filter: Record<string, unknown> = {};
  const limitations = [
    "AuditLog does not carry countryCode; this summary is global and is not country-scoped.",
  ];

  const [total, topActions, recent] = await Promise.all([
    AuditLog.countDocuments(filter),
    AuditLog.aggregate([
      { $match: filter },
      { $group: { _id: "$action", count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 10 },
    ]),
    AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(10)
      .select("action entity createdAt")
      .lean(),
  ]);

  return toolResult(
    {
      auditLog: {
        totalEvents: total,
        topActions: topActions.map((row) => ({ action: row._id, count: row.count })),
        recentEvents: recent.map((row) => ({
          action: row.action,
          entity: row.entity,
          at: row.createdAt,
        })),
      },
      note: "Recent events omit actor details to limit PII. Use audit.read-controlled case workflows for actor-level review.",
    },
    total,
    realtimeFreshness("AuditLog"),
    [...limitations, "Recent events omit actor details; this summary is not a substitute for a full audit review."],
    { totalEvents: total }
  );
};

export const datasetHealthHandler: ToolHandler = async (input, context) => {
  statusInput.parse(input);
  const limitations = [
    "Counts are point-in-time and may change between queries.",
    "Index health is a best-effort status; deep index diagnostics require database admin access.",
  ];

  const [totalUsers, totalTutors, totalStudents, totalBookings, totalRequests, totalPolicies] = await Promise.all([
    User.countDocuments({ isDeleted: { $ne: true } }),
    User.countDocuments({ role: "tutor", isDeleted: { $ne: true } }),
    User.countDocuments({ role: "student", isDeleted: { $ne: true } }),
    Booking.countDocuments({}),
    Request.countDocuments({}),
    Promise.resolve(POLICY_DOCUMENTS.length),
  ]);

  return toolResult(
    {
      datasetHealth: {
        sources: [
          { source: "User", documentCount: totalUsers, freshness: "realtime" },
          { source: "TutorProfile", documentCount: totalTutors, freshness: "realtime" },
          { source: "StudentProfile", documentCount: totalStudents, freshness: "realtime" },
          { source: "Booking", documentCount: totalBookings, freshness: "realtime" },
          { source: "Request", documentCount: totalRequests, freshness: "realtime" },
          { source: "PolicyStore", documentCount: totalPolicies, freshness: "realtime" },
        ],
        totalDocuments: totalUsers + totalTutors + totalStudents + totalBookings + totalRequests + totalPolicies,
        indexStatus: "available",
        asOf: new Date().toISOString(),
      },
      note: "Source freshness and document counts. Does not constitute a full index health audit.",
    },
    totalUsers + totalTutors + totalStudents + totalBookings + totalRequests + totalPolicies,
    realtimeFreshness("User,TutorProfile,StudentProfile,Booking,Request,PolicyStore"),
    limitations,
    {
      totalUsers,
      totalTutors,
      totalStudents,
      totalBookings,
      totalRequests,
      totalPolicies,
    }
  );
};

export const policySearchHandler: ToolHandler = async (input, context) => {
  const params = policySearchInput.parse(input);
  const searchResult = searchPolicies(params.query, {
    countryCode: params.country,
    audience: params.audience,
    sensitivity: params.sensitivity,
    type: params.type,
    asOf: new Date().toISOString(),
  });

  const hits = searchResult.hits.slice(0, params.limit ?? 5);

  const citations = hits.map((hit) => hit.citation);
  const findings = {
    query: params.query,
    total: searchResult.total,
    results: hits.map((hit) => ({
      id: hit.document.id,
      type: hit.document.type,
      title: hit.document.title,
      version: hit.document.version,
      effectiveFrom: hit.document.effectiveFrom,
      effectiveTo: hit.document.effectiveTo,
      jurisdiction: hit.document.jurisdiction,
      countryCodes: hit.document.countryCodes,
      audience: hit.document.audience,
      sensitivity: hit.document.sensitivity,
      status: hit.document.status,
      score: hit.score,
      matchedTerms: hit.matchedTerms,
      passage: hit.passage,
      tags: hit.document.tags,
    })),
    note:
      "Policy retrieval is lexical in this phase; production deployments should use hybrid retrieval with vector search and reranking.",
  };

  return {
    findings,
    metrics: { total: searchResult.total },
    recordCount: searchResult.total,
    dataFreshness: realtimeFreshness("PolicyStore"),
    limitations:
      searchResult.total === 0
        ? ["No effective policy matched the query; do not answer policy questions from model memory."]
        : [],
    citations,
  };
};
export const toolHandlers: Record<string, ToolHandler> = {
  tutorVerificationBacklogHandler: tutorVerificationBacklogHandler,
  policySearchHandler: policySearchHandler,
  tutorCountsHandler: tutorCountsHandler,
  tutorProfileCompletenessHandler: tutorProfileCompletenessHandler,
  tutorSubjectCoverageHandler: tutorSubjectCoverageHandler,
  tutorGeoDistributionHandler: tutorGeoDistributionHandler,
  tutorOnboardingBottlenecksHandler: tutorOnboardingBottlenecksHandler,
  tutorPublicEligibilityHandler: tutorPublicEligibilityHandler,
  tutorAnomaliesHandler: tutorAnomaliesHandler,
  studentCountsHandler: studentCountsHandler,
  studentOnboardingStatusHandler: studentOnboardingStatusHandler,
  studentGeoDistributionHandler: studentGeoDistributionHandler,
  studentSubjectDemandHandler: studentSubjectDemandHandler,
  studentUnmatchedHandler: studentUnmatchedHandler,
  studentRegistrationTrendsHandler: studentRegistrationTrendsHandler,
  studentRetentionIndicators: async (input, context) => {
    const params = statusInput.parse(input);
    const country = resolveCountry(params, context);
    const last30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const match = countryMatch(country);

    const [totalStudents, studentsWithRequests, studentsWithBookings30d] = await Promise.all([
      User.countDocuments({ role: "student", isDeleted: { $ne: true }, ...match }),
      Request.distinct("student", { ...match, status: { $in: ACTIVE_REQUEST_STATUSES } }),
      Booking.distinct("student", { ...match, createdAt: { $gte: last30 } }),
    ]);

    const bookedStudents = studentsWithBookings30d.length;
    const requestStudents = studentsWithRequests.length;
    const retentionProxyPercent =
      totalStudents > 0 ? Math.round((bookedStudents / totalStudents) * 10000) / 100 : null;

    return toolResult(
      {
        retention: {
          totalStudents,
          studentsWithActiveRequests: requestStudents,
          studentsWithBookingsLast30Days: bookedStudents,
          bookedStudentRatePercent: retentionProxyPercent,
        },
        note: "Retention is a booking-based proxy, not cohort retention or repeat-session retention.",
      },
      totalStudents,
      realtimeFreshness("User,Request,Booking"),
      ["Retention is a booking-based proxy and does not measure cohort retention, repeat sessions, or churn."],
      withNumbers({
        totalStudents,
        studentsWithActiveRequests: requestStudents,
        studentsWithBookingsLast30Days: bookedStudents,
        bookedStudentRatePercent: retentionProxyPercent,
      })
    );
  },
  bookingCountsHandler: bookingCountsHandler,
  bookingConversionRateHandler: bookingConversionRateHandler,
  bookingResponseTimesHandler: bookingResponseTimesHandler,
  bookingUnmatchedRequestsHandler: bookingUnmatchedRequestsHandler,
  bookingSubjectDemandHandler: bookingSubjectDemandHandler,
  bookingTrendsHandler: bookingTrendsHandler,
  platformKpisHandler: platformKpisHandler,
  platformVerificationTrendsHandler: platformVerificationTrendsHandler,
  platformDataQualityHandler: platformDataQualityHandler,
  platformRoleAnomaliesHandler: platformRoleAnomaliesHandler,
  platformComplianceIndicatorsHandler: platformComplianceIndicatorsHandler,
  platformRiskIndicatorsHandler: platformRiskIndicatorsHandler,
  platformAuditSummaryHandler: platformAuditSummaryHandler,
  datasetHealthHandler: datasetHealthHandler,
};
