# Tutorera Platform Audit — 2026-12-19

Written for: engineering leads and the product/operations owner deciding what to fix first and whether to build an autonomous operations agent.

Scope: full-stack read-only audit of `tutorera-backend` (Express + Mongoose on a Cloudflare Durable Object), `tutorera-frontend` (Next.js on OpenNext), `cloudflare/backend`, CI/CD, and existing docs. Seven parallel audits covered: auth/security/runtime, marketplace core, payments and finance, trust and safety, agents and automation, frontend, and tests/CI/deploy.

Method: findings were verified against code where marked **verified**. Anything not confirmed by reading code or running a test is marked **unverified**. No production systems were touched. Nothing was deployed.

---

## 1. Summary

- The platform is feature-rich: a full marketplace (requests, bids, offers, payments, bookings, reviews), a safeguarded minor flow, admin tooling, and SEO surface.
- **The biggest risks are authorization and money-movement controls**, not missing features. Several single-admin actions can confirm payments, re-queue sent payouts, bypass tutor verification, or read other countries' data.
- **Deploys have never succeeded through CI.** Production ships manually.
- **The current "AI Supervisor" is not an agent.** It runs fixed database counts. Approvals are recorded but never executed.
- **An autonomous operations agent is not supported by the current architecture.** It needs a machine identity, typed action services, domain events, a policy layer, a kill switch, and a decision log before it can act.

---

## 2. Fixes applied during this audit (uncommitted)

| # | Change | File | Verification |
|---|---|---|---|
| F1 | Bookings list crashed for any user with a booking (`toObject()` on a lean result). Also restored fields the dashboards read. | `tutorera-backend/src/controllers/booking.controller.ts` | **verified** — new test `booking-list.test.ts` fails on old code (`booking.toObject is not a function`), passes on new |
| F2 | Chat inbox populated a non-existent field `booking` (schema is `bookings`), causing `StrictPopulateError`. Now populates `bookings` and exposes the latest as `booking`. | `tutorera-backend/src/controllers/chat.controller.ts` | **reproduced** the error; post-fix test written, **result pending** |
| F3 | Stored XSS in public JSON-LD: tutor bio (and URL-derived slugs) injected via `JSON.stringify` could close the script tag. New `toJsonLd()` escapes `<`, `>`, `&`, U+2028/2029. Applied to 33 call sites. | `tutorera-frontend/src/lib/jsonLd.ts` + 33 pages/components | frontend `tsc --noEmit` passes; **browser rendering not checked** |

Backend `tsc --noEmit` passes. The full backend Jest run was started but had not finished when this document was written; see §8.

---

## 3. Critical and high findings

Ordered by severity. Each needs an owner and a decision on the fix.

### 3.1 Authorization and data isolation

| ID | Finding | Evidence | Severity |
|---|---|---|---|
| A1 | **Country admins can read other countries' data.** Scope check uses `req.originalUrl.includes(prefix)`, which includes the query string. `?x=/users` passes the check; `getAllBookings` has no country filter, exposing student and tutor PII across countries. Same pattern for audit logs and payouts. | `middlewares/countryScope.middleware.ts:35`; `controllers/admin.controller.ts:513-523` | High (verified by reading; exploit not run) |
| A2 | **Password change, reset and logout don't revoke existing tokens.** `sessionInvalidBefore` is never set on these paths. Stolen 7-day tokens remain valid. | `controllers/auth.controller.ts:536-539, 611-637, 701-737` | High |
| A3 | **Every user defaults to `adminRole: "super_admin"`.** Promoting a user to admin without naming a role makes them super admin. Some controllers call `hasPermission` directly, outside the admin router. | `models/User.model.ts:35-52`; `controllers/adminControlTower.controller.ts:838-847` | High |
| A4 | **`roles.manage` can grant `["*"]`.** No validation of `adminPermissions` against the permission list; no self-target check. | `controllers/adminControlTower.controller.ts:763-783` | Medium |
| A5 | **Agent endpoints have no permission check.** Any admin role (e.g. `content`) can request platform-wide aggregates, including audit summaries. | `routes/admin.routes.ts:159-162` | High |
| A6 | **Approvals can be made by read-only roles.** Submit, list and review need only `system.monitor`, which the `analyst` and `country_admin` roles hold. Review step has a race (no compare-and-set on `pending`). | `routes/admin.routes.ts:243-245`; `services/adminApproval.service.ts:79-97` | High |
| A7 | **Account moderation skips the ban ledger.** `toggleUserStatus` flips `isActive` without `moderationStatus`, `AccountEnforcement` or a safety case. Timed suspensions (`suspendedUntil`) are never lifted by any job. | `controllers/admin.controller.ts:489-507`; `accountModeration.controller.ts:46` | Medium |
| A8 | **Google sign-in links to any existing local account with the same email.** Registration has no email verification, so an attacker can pre-register a victim's address. | `controllers/auth.controller.ts:265-273` | Medium |
| A9 | **Login OTP has no per-account attempt counter.** Only a per-IP limit held in memory, which resets on eviction. | `middlewares/rateLimiters.ts:48-55` | Medium |

### 3.2 Money

| ID | Finding | Evidence | Severity |
|---|---|---|---|
| M1 | **One admin confirms a payment with no money received.** Booking payment status can go pending → received → confirmed with no gateway evidence, no ledger row, no second reviewer. The booking then qualifies for payout. | `routes/admin.routes.ts:224`; `controllers/admin.controller.ts:559, 580-585` | Critical |
| M2 | **A sent payout batch can be paid twice.** `markPayoutFailed` accepts the "initiated" state (money may already be sent), resets bookings to pending with no state filter, and any single admin can call it. | `services/payout.service.ts:339-379` | Critical |
| M3 | **Two simultaneous payout scans create duplicate batches.** In-flight check is outside the transaction; the booking update doesn't re-check `payoutStatus`. Unguarded update can also overwrite a "held" booking. | `services/payout.service.ts:88-93, 177-188` | High (race, unverified in practice) |
| M4 | **Tutors can be paid while a refund is open.** Scan ignores refund requests and guarantee claims. Once paid, refunds are blocked and no reversal workflow exists. | `services/payout.service.ts:98-103`; `controllers/refundRequest.controller.ts:287-289` | High |
| M5 | **Promo codes break refunds and ledger.** Student is charged the discounted amount but the booking stores the full total. Refunds pay back the full total. Redemptions stay `reserved` forever. | `controllers/offer.controller.ts:294, 348-356`; `request.controller.ts:1084`; `refundRequest.controller.ts:58, 284` | High |
| M6 | **Saving the fee config deactivates all countries' fees** and creates one global PKR config. Missing fields reset to defaults. Non-PKR markets then fail with `FEE_CURRENCY_MISMATCH`. | `controllers/adminControlTower.controller.ts:635-662` | High |
| M7 | Money stored as floats; USD loses cents; payout totals are float sums. | `services/pricing.service.ts:71-74`; `payout.service.ts:122` | Medium |
| M8 | Reconciliation sums mixed currencies. | `controllers/adminControlTower.controller.ts:321-355` | Medium |
| M9 | Guarantee claims have no state guard, no audit log, and don't hold payouts. | `controllers/guaranteeClaim.controller.ts:160-172` | Medium |
| M10 | `POST /promo-codes/redeem` accepts client-supplied amounts and booking IDs. | `controllers/promoCode.controller.ts:217-275` | Medium |

Webhook authentication (HMAC, timestamp window, constant-time compare) and webhook deduplication are **verified sound**.

### 3.3 Marketplace and bookings

| ID | Finding | Evidence | Severity |
|---|---|---|---|
| B1 | **Bookings list crashed** for any user with a booking. **Fixed (F1).** | `controllers/booking.controller.ts:48, 66` | Critical (now fixed locally) |
| B2 | **Chat inbox crashed** on populate of non-existent field. **Fixed (F2).** | `controllers/chat.controller.ts:157` | Critical (now fixed locally) |
| B3 | **Public tutor pages: stored XSS via JSON-LD.** **Fixed (F3).** | `app/tutors/_shared/TutorProfilePage.tsx:289` | Critical (now fixed locally) |
| B4 | Rejecting an offer while the student is paying: request stuck in `awaiting_payment` permanently if payment then arrives. | `controllers/request.controller.ts:1422, 1434`; `:1034` | High |
| B5 | Abandoned checkouts are never auto-released (skipped by release job, retry and cancel). | `services/requestLifecycle.service.ts:312`; `offer.controller.ts:429`; `request.controller.ts:387` | High |
| B6 | Admin booking completion passes a full user record where an ID is expected. Referral credit and notifications fail silently. | `controllers/admin.controller.ts:884, 940, 955, 961` | High |
| B7 | Accepting a reschedule doesn't update `BookedSlot`: old slot stays blocked, new time can be double-booked. | `controllers/booking.controller.ts:434` | High |
| B8 | Parent journey half-built: `Booking.parent` never set; parent-posted requests use the parent as `student`; chat blocked for those requests. | `booking.controller.ts:31`; `request.controller.ts:123`; `chatAccess.service.ts:28`; `chat.routes.ts:15` | High |
| B9 | Tutor email and phone exposed in ranked offers before payment. | `controllers/matching.controller.ts:94` | Medium |
| B10 | Match feedback overwritable by any logged-in user. | `controllers/matching.controller.ts:125` | Medium |
| B11 | "In-Person" filter searches `in_person`/`home` but data uses `in-person`. | `request.controller.ts:277, 1494` | Medium |
| B12 | Disputes set `paymentStatus: "disputed"` regardless of current state; no unique index on case per booking; one billing dispute blocks later safety reports on the same booking. | `booking.controller.ts:529-549`; `:538-545` | Medium |

Booking lifecycle: `Request.status` values `booked`, `in_progress`, `completed`, `disputed` are **never written**, so dispute resolution can never run.

### 3.4 Trust, safety and verification

| ID | Finding | Evidence | Severity |
|---|---|---|---|
| T1 | **Bulk verify skips every gate.** One call with `tutor.verify` approves all components (including police), sets `adminApprovalExempt=true`, and lists the tutor. No check that documents exist; no reason required for rejection. | `controllers/admin.controller.ts:166-182, 344`; `services/eligibility.service.ts:107-111` | Critical |
| T2 | Rejecting a live tutor's document doesn't remove them from the marketplace. Queue and tracking surfaces disagree. | `services/verification.service.ts:294-296`; `models/TutorProfile.model.ts:577` | High |
| T3 | New agreement versions never force re-acceptance. Every acceptance sets a permanent legacy flag; pre-save hook overwrites `agreement_reacceptance_required` back to `active`. | `controllers/legalAgreement.controller.ts:318, 601-673`; `services/tutorActivation.service.ts:196-199`; `models/TutorProfile.model.ts:611-618` | High |
| T4 | Home-tuition access can be granted without a police check; police waiver needs no reason. | `controllers/tracking.controller.ts:762-796, 881-903` | High |
| T5 | Resolving a safety case only sets `isActive=false`: no enforcement record, no session invalidation, not reinstatable through normal path. Refund "action" only flips status; no gateway refund. | `controllers/adminControlTower.controller.ts:532-578` | High |
| T6 | Minor status probe: parent accounts can distinguish student-under-18 emails from others. Consent-code attempt counter is read-then-write. | `controllers/parent.controller.ts:93-104, 194-196` | Medium |
| T7 | Subject auto-approval after degree approval, with a canned 39-character rationale that satisfies the "explicit rationale" check. Attributed to the degree approver. | `services/subjectDecision.service.ts:76-96, 84-86`; `subjectEligibility.service.ts:242` | Medium |
| T8 | Upload limits: 50 MB per field held in memory; internal errors returned to clients; post-upload sync failure leaves documents pending with no queue item. | `middlewares/upload.middleware.ts:48-52`; `controllers/upload.controller.ts:286-336` | Medium |
| T9 | Safety case IDs generated by `countDocuments()` with "2026" hard-coded; collisions possible under concurrency; filters accept raw objects (operator injection surface). | `controllers/adminControlTower.controller.ts:493-511` | Medium |
| T10 | No safety-case assign, note, status-change or dismiss endpoints, so `under_investigation` and `action_taken` are unreachable. No SLA for `student_protection`. | — | High (process gap) |
| T11 | No job changes `isMinor` when a student turns 18. | — | Medium |
| T12 | No frontend screen for age reviews (child-safety workflow). | `app/admin/*` (none) | High (process gap) |

Deterministic rules are sound for: completeness checks, subject-eligibility matching, recomputing activation, reminders, and file type checks.

### 3.5 Frontend

| ID | Finding | Evidence | Severity |
|---|---|---|---|
| F-a | Public JSON-LD XSS. **Fixed (F3).** | see §2 | Critical (now fixed locally) |
| F-b | Chat and live notifications break after page reload: socket needs a token that `/auth/me` doesn't return. | `context/SocketContext.tsx:54`; `controllers/auth.controller.ts:543-546`; `utils/socket.ts:31-32` | Critical (very likely; not reproduced) |
| F-c | Approval queue not connected to any execution. Sidebar badge suggests a control that doesn't exist. | `services/adminApproval.service.ts:92-97`; `app/admin/layout.tsx:86` | High |
| F-d | Admin payments totals computed from the 20 newest bookings. | `app/admin/payments/page.tsx:57`; `admin.controller.ts:514-519` | High |
| F-e | Admin tutor, student and parent lists stop at 100 rows with no pagination. | `admin/tutors/page.tsx:70`; `students/page.tsx:46`; `parents/page.tsx:43` | Medium |
| F-f | Two permission maps disagree (`AdminGuard` lacks `country_admin`); many admin routes missing from guard map. | `components/AdminGuard.tsx:45-57`; `admin/layout.tsx:63` | Medium |
| F-g | Approval notes shared across all cards. | `app/admin/approvals/page.tsx:57` | Medium |
| F-h | Logout can leave user signed in if the request fails. | `context/AuthContext.tsx:121-128` | Medium |
| F-i | Duplicate tutor profile routes; legacy redirect unreachable; temporary 307 instead of 301. | `app/tutors/[slug]/page.tsx`; `app/tutors/[...segments]/page.tsx:22-24, 36` | Medium |
| F-j | No Content-Security-Policy in `next.config.ts`. | — | Low (backstop for F-a) |

Admin pages are well wired: every endpoint they call exists on the backend (verified by the frontend audit).

---

## 4. Engineering, CI/CD and operations

| ID | Finding | Severity |
|---|---|---|
| E1 | **Deploys have never succeeded through GitHub.** Missing `CLOUDFLARE_API_TOKEN`. 36 of the last 40 Deploy Backend runs failed; 0 succeeded. Production ships manually. | Critical |
| E2 | **Backend CI on `main` is red** (715/716 tests; one environment-dependent failure in `infrastructureProbe.test.ts:24`). | High |
| E3 | **Database and auth secrets were committed to git history** (`tutorera-backend/.env`, May 2026). Removed in 804d6e45 but reachable from `origin`. Confirm Atlas credentials were rotated; production secret state not verified. | High |
| E4 | **No error tracking** on a payments platform. Docs claim Sentry. | High |
| E5 | **Full backend Jest suite runs out of memory** in-band (exit 134 after ~14 min). Subsets pass (70/70 in 12 suites). | High |
| E6 | Frontend Playwright: 29 failed / 37 passed locally (9 Nov run). Not run in CI. Root docs claim "TESTED". | High |
| E7 | Deploy syncs secrets after deploying; skips Worker unit tests and `test:marketplace`. | Medium |
| E8 | Three overlapping backend test workflows; stale triggers (`refactor/cloudflare-mongodb-foundation`, `chore/unified-tutorera-backend`); Render-era scripts remain. | Low |
| E9 | Migration ledger is audit-only; scripts rely on being idempotent. Only `schemaSync` is a real run-once gate. | Medium |
| E10 | Public stats count uploaded police certificates as "policeVerified". | Medium |
| E11 | Mongo connection pool default 5 in `config/db.ts`; Durable Object uses `maxPoolSize: 1`, serializing all DB work. | Medium (load untested) |

Environment note: `.env.cloudflare.local` contains a `RENDER_API_KEY` for the retired Render setup. Both `.env.*.local` files are gitignored and untracked.

Unmerged branches of note: `integration/branch-reconciliation-20261109` (only a lockfile bump on top of `main`), `fix/rapidpay-only-gateway` and `fix/rapidpay-webhook-cleanup` (superseded), `security/backend-audit-fixes` (same dependency fix). 15 branches are not merged into `main`.

---

## 5. What is built

**Marketplace core:** requests with open/receiving_offers/negotiating/awaiting_payment/closed states; bids with 24-hour expiry; counter-offers; offers; RapidPay checkout with signed webhooks; bookings with reschedule proposals; chat (students and tutors); reviews both ways.

**Automation** (`config/scheduledJobs.ts`, Durable Object queue + MongoDB lease):

| Job | Cadence (UTC) | Does |
|---|---|---|
| email-outbox-delivery | every 5 min | sends queued emails with backoff |
| offer-expiry-processing | every 15 min | expiry reminders and expiry |
| request-lifecycle-processing | every 15 min | warnings, re-matching, archival, hold release, review invitations |
| abandoned-journey-recovery | hourly | reminders for incomplete journeys |
| pending-payout-processing | hourly | **counts only**; no money moves |
| exchange-rate-refresh | hourly | stores rates |
| agreement-reminder-delivery | daily 03:00 (moved from 04:00 to stay within 5 crons) | agreement reminders |
| missing-document-reminder-delivery | daily 03:00 | document reminders |

**Safeguarding:** age gate at registration, guardian consent with hashed codes and attempt counting, restricted access for unconsented minors, two-person age-review approval.

**Legal:** six mandatory consents, typed signature matched to verified name, immutable contract snapshot, PDF download.

**Admin:** about 60 pages; RBAC with 12 roles and about 50 permissions; account moderation with safety-case linkage; two-reviewer payout and refund settlement; academic framework; data-integrity scans.

**Public:** country/city/intent SEO pages for six markets, tutor directory, blog, research pages, sitemap, robots.

---

## 6. What remains

**Must decide before production use of a broader admin team:** A1, A2, A3, M1, M2, T1, M6, M5.

**Before any autonomous agent gets write access:**
- A machine identity (service account with scoped permissions), not a human admin JWT.
- An `actorType` (human / agent / system) and `requestId` on `AuditLog`; append-only and not swallowed on failure.
- `Idempotency-Key` support on all mutating admin endpoints.
- Required reasons on every override (exemption, police waiver, suspend, home-tuition grant).
- Stored decision traces for agent runs (currently only intent and status are logged).

**Missing product capabilities:** per-lesson records (attendance, no-show, lesson-level completion); lesson reminders and auto-complete; parent booking flow; partial refunds, payout clawback and chargebacks; gateway refund API; automated payouts (disabled pending a second gateway); referral credit redemption; guarantee-claim remedies; safety-case workflow tools.

**Engineering:** fix CI secrets and get one successful deploy through GitHub; repair the Jest memory issue; add error tracking; add a nightly Playwright run; purge or rotate exposed secrets.

---

## 7. Agent readiness

| Capability | Status | Evidence |
|---|---|---|
| Machine identity / scoped credentials | **MISSING** | Only `INTERNAL_JOB_TOKEN` (disabled in production) |
| Typed action layer | **PARTIAL** | Some services (`payout`, `requestLifecycle`, `atRiskRequest`, `offerReservation`); most mutations inside controllers using `req`/`res` |
| Domain events | **MISSING** | `publishEvent` is synchronous notification fan-out, not durable or subscribable |
| Durable workflows | **PARTIAL** | Fixed-job queue with retries and dead letter; no general workflow or human-wait steps |
| Approval execution | **MISSING** | Approved requests are not executed; nothing reads `status: "approved"` |
| Policy / risk tiers | **MISSING** | No spend limits, blast-radius limits or per-action policy |
| Kill switch | **PARTIAL** | Scheduler and maintenance mode only; no AI-specific flag |
| Decision observability | **PARTIAL** | Correlation ID and audit entries for plan/execute; no findings stored |
| Evaluation harness | **PARTIAL** | Unit tests with mocks; no LLM evaluations |
| Cost controls | **PARTIAL** | Per-user rate limits; no input-size caps or budgets |
| LLM usage | — | Groq (`llama-3.3-70b-versatile`) only, in chat and request autofill; no tool calling |

**Recommendation:** build the agent as a sequence of gates, not a single system:
1. Read-only analyst agent: drafts and pre-screens; no write credentials.
2. Agent with its own service account, allowed to act alone only on content moderation, reminders and data-integrity fixes, each with an audit trail and a kill switch.
3. Never autonomous: payments, payouts, refunds, fee and tax configuration, bans, child-safety decisions, police-certificate acceptance, legal agreement publication. These stay human-decided, with two reviewers where money moves.

---

## 8. Verification status

- Backend type-check: **passes**.
- Frontend type-check: **passes** after F3.
- New booking-list test: **passes**; fails on old code.
- Chat conversation-list test: **written; result pending**.
- Full backend Jest suite: **started; not complete at time of writing**. Previous attempt ran out of memory.
- Frontend E2E: **not run** in this audit.
- Nothing committed or deployed.

## 9. Not verified

- Exploitability of A1 (country scope), M2 (payout re-queue) and F-b (socket after reload) was not demonstrated against a running system.
- Race conditions M3 and B7 are read from code only.
- Production secret state (E3) and Atlas rotation status are unknown.
- Behaviour under load (E11) was not tested.
- Whether request creation validates AI-prefilled fields was not confirmed.

---

## Appendix: method

Seven read-only audits ran in parallel with file-level evidence. Lead verification was done on F1, F2 and F3 by reproducing or reading the code. Findings marked "verified" were checked by reading the cited line; findings marked "unverified" are inferences and should be confirmed before fixing.
