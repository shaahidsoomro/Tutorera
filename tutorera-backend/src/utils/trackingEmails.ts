import { escapeHtml } from "./escapeHtml";
import { renderBrandedEmail } from "./emailBrand";

interface CtaArgs {
  applicationId: string;
  statusUrl?: string;
}

const SITE_URL = "https://tutorera.ac.pk";
const trackingCta = (args: CtaArgs, label = "Track My Application") => `
  <div style="text-align:center;margin:24px 0 0;">
    <a href="${escapeHtml(args.statusUrl || `${SITE_URL}/tutor/application-status`)}" target="_blank"
      style="display:inline-block;background:#1a1a2e;color:#ffffff;text-decoration:none;font-weight:800;font-size:14px;line-height:20px;padding:13px 22px;border-radius:999px;">${escapeHtml(label)}</a>
  </div>
  <p style="color:#6b7280;font-size:12px;margin-top:18px;">Application ID: <strong>${escapeHtml(args.applicationId)}</strong></p>
`;

function wrap(html: string, subject: string, category: string, preheader: string) {
  return renderBrandedEmail({ html, subject, category, preheader });
}

export const applicationSubmittedEmail = (
  tutorName: string,
  args: CtaArgs
) => {
  const subject = `Your application ${args.applicationId} has been received - TUTORERA`;
  const innerHtml = `
    <h2 style="color:#1a1a2e;margin:0 0 12px;">We've received your application ✅</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Thanks for applying to become a TUTORERA® tutor. Your application is now in our review queue. We will email you whenever your verification status changes.</p>
    <p style="color:#374151;">You can track the status of your application and your marketplace activation at any time using the link below.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Tutor Application", `Your application ${args.applicationId} has been received — check your dashboard for status.`) };
};

export const educationalDocumentsVerifiedEmail = (tutorName: string, args: CtaArgs) => {
  const subject = "Educational documents verified - TUTORERA";
  const innerHtml = `
    <h2 style="color:#16a34a;margin:0 0 12px;">Educational documents verified ✅</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your educational documents have been reviewed and verified by our team.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Verification Update", "Your educational documents have been reviewed and verified.") };
};

export const educationalDocumentsRejectedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Educational documents need attention - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Educational documents need attention</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Our team could not verify your educational documents and is asking you to re-submit.</p>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:14px 16px;margin:16px 0;">
      <p style="color:#1f2937;margin:0 0 4px;font-weight:700;">Reason</p>
      <p style="color:#374151;margin:0;font-size:14px;">${escapeHtml(reason || "Please upload a clearer copy of your document.")}</p>
    </div>
    ${trackingCta(args, "Upload New Document")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Action Required", "Your educational documents need attention — please re-submit.") };
};

export const cnicVerifiedEmail = (tutorName: string, args: CtaArgs) => {
  const subject = "ID verification complete - TUTORERA";
  const innerHtml = `
    <h2 style="color:#16a34a;margin:0 0 12px;">Identity verification complete 🛡️</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your identity document has been successfully verified. Your TUTORERA® Verified Badge is now active.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Verification Update", "Your identity document has been verified and your badge is now active.") };
};

export const cnicRejectedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "ID verification needs attention - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Identity verification needs attention</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">We were unable to verify your identity document. Please upload a clearer image.</p>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:14px 16px;margin:16px 0;">
      <p style="color:#1f2937;margin:0 0 4px;font-weight:700;">Reason</p>
      <p style="color:#374151;margin:0;font-size:14px;">${escapeHtml(reason || "Uploaded image was unclear. Please upload a clearer photo of your identity document.")}</p>
    </div>
    ${trackingCta(args, "Upload New Identity Document")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Action Required", "Your identity document needs attention — please re-upload a clearer image.") };
};

export const demoVideoApprovedEmail = (tutorName: string, args: CtaArgs) => {
  const subject = "Your demo video has been approved - TUTORERA";
  const innerHtml = `
    <h2 style="color:#16a34a;margin:0 0 12px;">Demo video approved 🎬</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Great work — your demo video has been reviewed and approved. It is now visible on your public tutor profile.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Verification Update", "Your demo video has been approved and is now live on your profile.") };
};

export const demoVideoRejectedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Demo video needs to be re-recorded - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Demo video needs to be re-recorded</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your demo video was not accepted. Please re-record and re-submit.</p>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:14px 16px;margin:16px 0;">
      <p style="color:#1f2937;margin:0 0 4px;font-weight:700;">Reason</p>
      <p style="color:#374151;margin:0;font-size:14px;">${escapeHtml(reason || "Please record the video in a well-lit environment and clearly introduce the subjects you teach.")}</p>
    </div>
    ${trackingCta(args, "Upload New Demo Video")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Action Required", "Your demo video needs to be re-recorded — please submit a new one.") };
};

export const policeVerifiedEmail = (tutorName: string, args: CtaArgs) => {
  const subject = "Background and safety verification complete - TUTORERA";
  const innerHtml = `
    <h2 style="color:#16a34a;margin:0 0 12px;">Background and safety verification approved 🛡️</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your background and safety verification has been approved. You may now offer Home and In-Person Tuition through TUTORERA®.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Verification Update", "Your background and safety verification is complete — home and in-person tuition are now active.") };
};

export const policeRejectedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Background and safety verification needs attention - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Background and safety verification needs attention</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">We could not approve your background and safety verification. Please submit a current certificate.</p>
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:14px 16px;margin:16px 0;">
      <p style="color:#1f2937;margin:0 0 4px;font-weight:700;">Reason</p>
      <p style="color:#374151;margin:0;font-size:14px;">${escapeHtml(reason || "Please submit a current background and safety certificate.")}</p>
    </div>
    ${trackingCta(args, "Submit Background & Safety Certificate")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Action Required", "Your background and safety verification needs attention — please submit a new certificate.") };
};

export const marketplaceActivatedEmail = (tutorName: string, args: CtaArgs) => {
  const subject = "You're live on the marketplace - TUTORERA";
  const innerHtml = `
    <h2 style="color:#16a34a;margin:0 0 12px;">You're live on the TUTORERA® marketplace 🚀</h2>
    <p style="color:#374151;">Congratulations, ${escapeHtml(tutorName)}! Your tutor profile is now active on the TUTORERA® marketplace. You may now receive tutoring opportunities and submit offers.</p>
    ${trackingCta(args, "View My Public Profile")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Marketplace Update", `Congratulations ${tutorName} — your profile is now live on TUTORERA!`) };
};

/** Approval email doubles as the tutor's platform-agreement record. The
 * exact fee for each accepted booking remains the immutable booking snapshot;
 * this document records the approved public starting rate only. */
export const tutorMarketplaceAgreementEmail = (tutorName: string, args: CtaArgs & { hourlyRate?: number; currency?: string }) => {
  const currency = args.currency || "USD";
  const rate = args.hourlyRate ? `${currency} ${args.hourlyRate.toLocaleString()} per hour` : "the rate shown on your approved tutor profile";
  const subject = "Action required: accept your TUTORERA Tutor Agreement";
  const innerHtml = `
    <h2 style="color:#021550;margin:0 0 12px;">Your application is approved — agreement acceptance required</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your approved public starting rate is <strong>${escapeHtml(rate)}</strong>. Before marketplace activation, review and expressly accept Agreement Version TTA-2026.1, including independent-contractor status, professional standards, safeguarding rules, and booking/payout terms.</p>
    <p style="color:#374151;">Every accepted offer and booking records its own final agreed rate, deductions, tax, payout timing, and cancellation terms. That booking fee snapshot controls the transaction.</p>
    <p style="color:#374151;"><a href="${SITE_URL}/terms/tutors" style="color:#0329B2;font-weight:700;">Read the Tutor Marketplace Agreement</a></p>
    <div style="text-align:center;margin:24px 0 0;"><a href="${SITE_URL}/tutor/accept-agreement" style="display:inline-block;background:#0329B2;color:#fff;text-decoration:none;font-weight:800;padding:13px 22px;border-radius:999px;">Review and Accept Agreement</a></div>
  `;
  return { subject, html: wrap(innerHtml, subject, "Tutor Agreement", "Your application is approved. Accept the agreement to activate your tutor account.") };
};

/** Daily nudge for tutors whose admin approval is complete but who have not
 * yet signed the Tutor Agreement — they are stuck at tutorStatus
 * "approved_pending_agreement" and invisible on the marketplace.
 * Subject line and urgency escalate on successive sends (reminderCount > 1). */
export const pendingAgreementNudgeEmail = (
  tutorName: string,
  args: CtaArgs & { hourlyRate?: number; currency?: string; reminderCount: number; version: string }
) => {
  const currency = args.currency || "PKR";
  const rate = args.hourlyRate
    ? `${currency} ${args.hourlyRate.toLocaleString()} per hour`
    : "the rate shown on your approved profile";
  const isFollowUp = args.reminderCount > 1;
  const subject = isFollowUp
    ? `Reminder ${args.reminderCount}: sign your TUTORERA Tutor Agreement to go live`
    : "You're approved — one last step before students can find you";

  const urgencyLine = isFollowUp
    ? `<div style="background:#fff7ed;border-left:4px solid #f97316;padding:12px 16px;border-radius:0 8px 8px 0;margin:16px 0;">
        <p style="color:#9a3412;font-weight:700;margin:0 0 4px;">This is reminder ${args.reminderCount}</p>
        <p style="color:#7c2d12;margin:0;font-size:14px;">Your profile is approved and ready — you just need to sign the agreement. Until you do, you won't appear in search results and students cannot contact you.</p>
       </div>`
    : `<div style="background:#f0fdf4;border-left:4px solid #16a34a;padding:12px 16px;border-radius:0 8px 8px 0;margin:16px 0;">
        <p style="color:#14532d;font-weight:700;margin:0 0 4px;">Great news — your application is approved ✅</p>
        <p style="color:#166534;margin:0;font-size:14px;">Your approved starting rate is <strong>${escapeHtml(rate)}</strong>. You are one step away from appearing on the marketplace.</p>
       </div>`;

  const innerHtml = `
    <h2 style="color:#021550;margin:0 0 12px;">${isFollowUp ? "Your Tutor Agreement is still waiting" : "Sign your Tutor Agreement to activate your account"}</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    ${urgencyLine}
    <p style="color:#374151;">Before you can receive enquiries, bid on tuition requests, or appear in student searches, you need to review and electronically accept the TUTORERA® Tutor Marketplace Agreement (Version ${escapeHtml(args.version)}).</p>
    <p style="color:#374151;">The agreement covers your independent-contractor status, professional standards, safeguarding responsibilities, booking terms, and how your payouts work.</p>
    <p style="color:#374151;"><a href="${SITE_URL}/terms/tutors" style="color:#0329B2;font-weight:600;">Read the full agreement →</a></p>
    <div style="text-align:center;margin:28px 0 8px;">
      <a href="${SITE_URL}/tutor/accept-agreement"
        style="display:inline-block;background:#0329B2;color:#ffffff;text-decoration:none;font-weight:800;font-size:16px;padding:15px 32px;border-radius:999px;letter-spacing:0.01em;">
        Sign My Agreement &amp; Go Live
      </a>
    </div>
    <p style="color:#6b7280;font-size:12px;text-align:center;margin-top:10px;">Takes less than 2 minutes. Your profile goes live immediately after signing.</p>
    ${trackingCta(args, "View My Application")}
  `;
  return {
    subject,
    html: wrap(innerHtml, subject, "Tutor Agreement", isFollowUp
      ? `Reminder ${args.reminderCount}: sign your Tutor Agreement to appear in student searches on TUTORERA®.`
      : "Your TUTORERA application is approved — sign the agreement to go live on the marketplace."),
  };
};

export const marketplaceDeactivatedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Marketplace visibility paused - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Marketplace visibility paused</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your marketplace visibility has been temporarily paused.</p>
    ${reason ? `<p style="color:#374151;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Marketplace Update", "Your marketplace visibility has been paused — check your dashboard for details.") };
};

export const homeTuitionActivatedEmail = (tutorName: string, args: CtaArgs) => {
  const subject = "Home tuition cleared - TUTORERA";
  const innerHtml = `
    <h2 style="color:#16a34a;margin:0 0 12px;">Home tuition approved 🏠</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your background and safety verification has been approved. You are now eligible to respond to Home and In-Person Tuition opportunities on TUTORERA®.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Verification Update", "Home tuition access has been approved — you're now eligible for in-person requests.") };
};

export const homeTuitionDeactivatedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Home tuition paused - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Home tuition paused</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your home tuition access has been temporarily paused.</p>
    ${reason ? `<p style="color:#374151;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Marketplace Update", "Your home tuition access has been paused — check your dashboard for details.") };
};

export const profileSuspendedEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Your profile has been suspended - TUTORERA";
  const innerHtml = `
    <h2 style="color:#dc2626;margin:0 0 12px;">Your profile has been suspended</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">Your tutor profile has been temporarily suspended while we resolve an issue.</p>
    ${reason ? `<p style="color:#374151;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Profile Alert", "Your TUTORERA profile has been suspended — action may be required.") };
};

export const reVerificationRequiredEmail = (tutorName: string, reason: string, args: CtaArgs) => {
  const subject = "Re-verification required - TUTORERA";
  const innerHtml = `
    <h2 style="color:#d97706;margin:0 0 12px;">Re-verification required</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">We need you to re-submit some of your verification documents.</p>
    ${reason ? `<p style="color:#374151;"><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
    ${trackingCta(args, "Complete Verification")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Action Required", "Re-verification is required — please complete your document re-submission.") };
};

export const trackingWelcomeEmail = (
  tutorName: string,
  args: CtaArgs & { trackingUrl: string }
) => {
  const subject = `Your tutor application ${args.applicationId} is being tracked - TUTORERA`;
  const innerHtml = `
    <h2 style="color:#1a1a2e;margin:0 0 12px;">Application received ✅</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374171;">Your Tutorera tutor application has been received.</p>
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:14px 16px;margin:16px 0;">
      <p style="color:#1f2937;margin:0 0 4px;font-weight:700;">Application ID</p>
      <p style="color:#1a1a2e;margin:0;font-size:18px;font-weight:800;letter-spacing:0.04em;">${escapeHtml(args.applicationId)}</p>
    </div>
    <p style="color:#374151;">You can track your verification and marketplace activation status at any time using the secure link below.</p>
    <div style="text-align:center;margin:24px 0;">
      <a href="${escapeHtml(args.trackingUrl)}" target="_blank"
        style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:800;font-size:14px;line-height:20px;padding:13px 22px;border-radius:999px;">Track Application</a>
    </div>
    <p style="color:#6b7280;font-size:12px;">You are signed in to your account, so you can also view your application status at any time from your Tutorera dashboard.</p>
  `;
  return { subject, html: wrap(innerHtml, subject, "Tutor Application", `Your application ${args.applicationId} is being tracked — view your status now.`) };
};

/** Daily reminder for already-activated tutors who still haven't accepted
 * the current (possibly newly published/updated) Tutor Agreement. Distinct
 * from tutorMarketplaceAgreementEmail (which is the one-time "you're
 * approved, accept to activate" email for brand-new tutors) - this one
 * targets tutors who were already active and now need to reaccept, and is
 * safe to re-send daily since it's driven by a cron that stops finding the
 * tutor once they actually sign (see legalAgreementReminder.service.ts). */
export const agreementReminderEmail = (
  tutorName: string,
  args: CtaArgs & { version: string; reminderCount: number; complianceDeadline?: Date }
) => {
  const subject = args.reminderCount > 1
    ? `Reminder: sign the updated TUTORERA Tutor Agreement (${args.version})`
    : `Action required: sign the updated TUTORERA Tutor Agreement (${args.version})`;
  const deadlineLine = args.complianceDeadline
    ? `<p style="color:#b91c1c;font-weight:700;">Please sign by ${escapeHtml(args.complianceDeadline.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }))} to keep bidding on new tuition requests without interruption.</p>`
    : "";
  const innerHtml = `
    <h2 style="color:#021550;margin:0 0 12px;">Your Tutor Agreement needs to be reaccepted</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">TUTORERA has published an updated Tutor Marketplace Agreement (Version ${escapeHtml(args.version)}). As an active tutor, you need to review and accept it to keep your marketplace access uninterrupted.</p>
    ${deadlineLine}
    <div style="text-align:center;margin:24px 0 0;"><a href="${SITE_URL}/tutor/accept-agreement" style="display:inline-block;background:#0329B2;color:#fff;text-decoration:none;font-weight:800;padding:13px 22px;border-radius:999px;">Review and Accept Agreement</a></div>
    ${trackingCta(args, "View My Application")}
  `;
  return { subject, html: wrap(innerHtml, subject, "Tutor Agreement", `Action required: sign the updated Tutor Agreement (${args.version}) to keep marketplace access.`) };
};

export const documentResubmittedEmail = (tutorName: string, documentType: string, args: CtaArgs) => {
  const subject = `${documentType} re-submitted for review - TUTORERA`;
  const innerHtml = `
    <h2 style="color:#1a1a2e;margin:0 0 12px;">${documentType} re-submitted ✅</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">We have received your updated ${documentType}. Our team will review it shortly and update your verification status.</p>
    <p style="color:#374151;">You can track the status of your application at any time using the link below.</p>
    ${trackingCta(args)}
  `;
  return { subject, html: wrap(innerHtml, subject, "Verification Update", `Your ${documentType} has been received and is under review.`) };
};

/** Nudges a tutor whose onboarding is stalled on missing/incomplete
 * education credentials - either no education entries at all, or no
 * subject eligibility requests yet (see services/subjectEligibility.service.ts).
 * Safe to re-send (e.g. daily/weekly via a cron) the same way
 * agreementReminderEmail is - the subject line and tone escalate slightly
 * on repeat sends. Unlike the other tracking emails above, which all point
 * at args.statusUrl, this one is meant to be given the secure, passwordless
 * `/track/tutor/<token>` link (see tracking.service.ts's generateTrackingToken)
 * rather than the plain `/tutor/application-status` page, since a tutor this
 * early in (or stalled in) onboarding may not be signed in. */
export const missingDocumentsReminderEmail = (
  tutorName: string,
  args: CtaArgs & { missingItems: string[]; responseDeadline?: Date; reminderCount?: number }
) => {
  const isFollowUp = (args.reminderCount || 1) > 1;
  const subject = isFollowUp
    ? "Reminder: your TUTORERA tutor application is still missing required documents"
    : "Action required: complete your TUTORERA tutor application";

  const missingList = args.missingItems.length
    ? `<ul style="color:#374151;padding-left:20px;margin:12px 0;">${args.missingItems
        .map((item) => `<li style="margin-bottom:6px;">${escapeHtml(item)}</li>`)
        .join("")}</ul>`
    : "";

  const deadlineLine = args.responseDeadline
    ? `<p style="color:#b91c1c;font-weight:700;">Please submit the items above by ${escapeHtml(
        args.responseDeadline.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })
      )}. Applications with no response by this date may be archived, and you will need to re-apply.</p>`
    : "";

  const innerHtml = `
    <h2 style="color:#1a1a2e;margin:0 0 12px;">${isFollowUp ? "Your application is still incomplete" : "A few things are missing from your application"}</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">To finish setting up your TUTORERA tutor profile, we still need the following from you:</p>
    ${missingList}
    <p style="color:#374151;">A few important notes on how approval works:</p>
    <ul style="color:#374151;padding-left:20px;margin:12px 0;">
      <li style="margin-bottom:6px;">Selecting a subject to teach only <strong>requests</strong> approval - our team reviews and approves each subject individually, per teaching level, before you can bid on or accept related tuition requests.</li>
      <li style="margin-bottom:6px;">A subject outside your declared degree discipline will be flagged for extra review and may require supporting evidence (e.g. a certificate, prior teaching record, or test score) before it can be approved.</li>
      <li style="margin-bottom:6px;">Your profile cannot be activated on the marketplace until all required education information and documents are submitted and verified.</li>
    </ul>
    ${deadlineLine}
    <p style="color:#374151;">Please upload the missing items using the secure link below. If you believe this is a mistake or need help, reply to this email.</p>
    ${trackingCta(args, "Complete My Application")}
  `;
  return {
    subject,
    html: wrap(
      innerHtml,
      subject,
      "Action Required",
      "Your TUTORERA tutor application is missing required education information or documents."
    ),
  };
};

/** Tutor re-verification notice / reminder (audit T1). Generic wording: lists what to provide, not why. */
export const reverificationEmail = (
  tutorName: string,
  args: CtaArgs & { missingItems: string[]; dueAt?: Date; reminder?: boolean }
) => {
  const subject = args.reminder
    ? "Reminder: please complete your TUTORERA profile verification"
    : "Action required: re-verify your TUTORERA tutor profile";
  const list = args.missingItems.length
    ? `<ul style="color:#374151;padding-left:20px;margin:12px 0;">${args.missingItems
        .map((item) => `<li style="margin-bottom:6px;">${escapeHtml(item)}</li>`)
        .join("")}</ul>`
    : "";
  const due = args.dueAt
    ? `<p style="color:#b91c1c;font-weight:700;">Please complete this by ${escapeHtml(
        args.dueAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })
      )}.</p>`
    : "";
  const innerHtml = `
    <h2 style="color:#1a1a2e;margin:0 0 12px;">Please re-verify your tutor profile</h2>
    <p style="color:#374151;">Hi ${escapeHtml(tutorName)},</p>
    <p style="color:#374151;">As part of our ongoing safety checks, we need to confirm the documents on your TUTORERA tutor profile.</p>
    ${list}
    ${due}
    ${trackingCta(args, "Open My Verification")}
  `;
  return {
    subject,
    html: wrap(innerHtml, subject, "Action Required", "Please confirm the documents on your TUTORERA tutor profile."),
  };
};
