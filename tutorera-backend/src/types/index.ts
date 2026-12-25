import { Request } from "express";
import { Document, Types } from "mongoose";

// User Roles
export type UserRole = "student" | "tutor" | "admin" | "pending" | "parent";
export type AuthProvider = "local" | "google";
export type AccountStatus = "registered" | "onboarding" | "profile_complete" | "submitted" | "verified" | "rejected" | "suspended" | "banned" | "deleted";
export type ModerationStatus = "active" | "suspended" | "banned" | "deleted";

// User Document Interface
export interface IUser extends Document {
  _id: Types.ObjectId;
  name: string;
  email: string;
  password?: string;
  role: UserRole;
  adminRole?: string;
  adminPermissions?: string[];
  allowedCountryCodes?: string[];
  phone?: string;
  city?: string;
  address?: string;
  postalCode?: string;
  location?: {
    type: string;
    coordinates: number[];
  };
  avatar?: string;
  isVerified: boolean;
  isApproved: boolean;
  isActive: boolean;
  moderationStatus?: ModerationStatus;
  suspendedAt?: Date;
  suspendedUntil?: Date;
  bannedAt?: Date;
  moderationReason?: string;
  moderatedBy?: Types.ObjectId;
  moderationCase?: Types.ObjectId;
  sessionInvalidBefore?: Date;
  isTestAccount?: boolean;
  resetPasswordToken?: string;
  resetPasswordExpire?: Date;
  resetPasswordAttempts?: number;
  resetPasswordLockedUntil?: Date;
  emailVerificationToken?: string;
  emailVerificationExpire?: Date;
  referralCode?: string;
  referralCredit: number;
  referralCreditCurrency: string;
  referredBy?: Types.ObjectId;
  googleId?: string;
  authProvider: AuthProvider;
  countryCode?: string;
  countryName?: string;
  country?: Types.ObjectId;
  region?: Types.ObjectId;
  cityRef?: Types.ObjectId;
  locality?: Types.ObjectId;
  preferredLanguage?: string;
  timezone?: string;
  currency?: string;
  applicationId?: string;
  trackingTokenHash?: string;
  trackingTokenCreatedAt?: Date;
  trackingTokenRotatedAt?: Date;
  applicationSubmittedAt?: Date;
  accountStatus?: AccountStatus;

  // ── Legal, Privacy & Compliance ──
  legalTermsVersionAccepted?: string;
  privacyVersionAccepted?: string;
  legalAcceptedAt?: Date;
  legalAcceptedIp?: string;
  parentConsentVerified?: boolean;
  guardianConsentVerifiedAt?: Date;
  parentGuardianEmail?: string;
  parentGuardianName?: string;
  children?: Types.ObjectId[];
  dateOfBirth?: Date;
  isMinor?: boolean;
  marketingConsent?: boolean;
  cookieConsent?: { necessary: boolean; analytics: boolean; marketing: boolean; updatedAt: Date };
  notificationPreferences?: INotificationPreferences;
  isDeleted?: boolean;
  deletedAt?: Date;
  deletionReason?: string;
  deletedBy?: Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
  comparePassword(enteredPassword: string): Promise<boolean>;
}

export interface INotificationPreferences {
  emailNotifications: boolean;
  pushNotifications: boolean;
  bookingUpdates: boolean;
  bidNotifications: boolean;
  chatMessages: boolean;
  paymentUpdates: boolean;
  securityAlerts: boolean;
  platformUpdates: boolean;
}

// Extend Express Request to include user
export interface AuthRequest extends Request {
  user?: IUser;
  countryScopeCode?: string;
}
