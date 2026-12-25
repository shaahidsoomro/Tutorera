import request from "supertest";
import app from "../../app";
import User from "../../models/User.model";
import TutorProfile from "../../models/TutorProfile.model";
import { generateToken } from "../../utils/generateToken";

let counter = 0;

export const DOCS = {
  cnicFront: "https://cdn.test/cnic-front.jpg",
  policeCertificate: "https://cdn.test/police.pdf",
  videoIntro: "https://cdn.test/video.mp4",
  education: [{ degree: "BSCS", institution: "NUST", year: 2020, degreeDoc: "https://cdn.test/degree.pdf", degreeDocPublicId: "deg-1" }],
};

/**
 * A tutor in the shape the bulk-verify bypass produced: every component
 * approved, adminApprovalExempt set, and no document on file.
 */
export async function makeTutor(overrides: Record<string, any> = {}, userOverrides: Record<string, any> = {}) {
  counter += 1;
  const user = await User.create({
    name: `Tutor ${counter}`,
    email: `reverif-tutor-${counter}-${Date.now()}@tutorera-test.pk`,
    password: "Password123!",
    role: "tutor",
    ...userOverrides,
  });
  const profile = await TutorProfile.create({
    user: user._id,
    fullName: user.name,
    hourlyRate: 1500,
    subjects: ["Mathematics"],
    teachingMode: "online",
    countryCode: "PK",
    city: "Lahore",
    onboardingComplete: true,
    verificationStatus: "approved",
    isVerified: true,
    marketplaceEligible: true,
    adminApprovalExempt: true,
    cnicVerificationStatus: "approved",
    degreeVerificationStatus: "approved",
    demoVideoStatus: "approved",
    policeVerificationStatus: "not_required",
    ...overrides,
  });
  return { user, profile };
}

export async function makeAdmin(adminRole = "super_admin", allowedCountryCodes?: string[]) {
  counter += 1;
  const admin = await User.create({
    name: `Admin ${counter}`,
    email: `reverif-admin-${counter}-${Date.now()}@tutorera-test.pk`,
    password: "Password123!",
    role: "admin",
    adminRole,
    ...(allowedCountryCodes ? { allowedCountryCodes } : {}),
  });
  const token = generateToken(admin._id.toString(), "admin");
  return { admin, token, auth: (req: request.Test) => req.set("Authorization", `Bearer ${token}`) };
}

export function tutorToken(user: { _id: any }) {
  return generateToken(user._id.toString(), "tutor");
}

export { request, app };
