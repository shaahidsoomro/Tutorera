import jwt, { SignOptions } from "jsonwebtoken";
import { Response } from "express";
import { IUser } from "../types";

export const generateToken = (userId: string, role: string, notBefore?: Date | null): string => {
  const options: SignOptions = {
    algorithm: "HS256",
    expiresIn: "7d",
  };

  // iatMs lets session revocation distinguish tokens issued within the same
  // second. When a cut-off exists (credential change), the new token is stamped
  // strictly after it so the caller keeps their own fresh session.
  const iatMs = Math.max(Date.now(), notBefore ? notBefore.getTime() + 1 : 0);

  return jwt.sign(
    { id: userId, role, iatMs },
    process.env.JWT_SECRET as string,
    options
  );
};

/**
 * Attributes of the auth cookie that identify it to the browser (everything except its expiry).
 * Clearing a cookie only works when these match the attributes it was set with, so set and clear
 * share this one definition.
 */
export const authCookieAttributes = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "strict" as const,
});

export const sendTokenResponse = (
  user: IUser,
  statusCode: number,
  res: Response
): void => {
  const token = generateToken(user._id.toString(), user.role, user.sessionInvalidBefore);

  const cookieOptions = {
    expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    ...authCookieAttributes(),
  };

  res.cookie("token", token, cookieOptions);

  res.status(statusCode).json({
    success: true,
    token,
    user: {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      accountStatus: user.accountStatus || "registered",
      isVerified: user.isVerified,
      isApproved: user.isApproved,
      avatar: user.avatar,
      isMinor: user.isMinor === true,
      parentConsentVerified: user.parentConsentVerified === true,
    },
  });
};