"use client";

import api from "@/lib/axios";
import { logoutWithRetry, sendLogoutRequest } from "@/lib/logoutRequest";
import { createContext,ReactNode,useContext,useEffect,useState } from "react";

interface User {
  _id: string;
  name: string;
  email: string;
  role: "student" | "tutor" | "admin" | "pending" | "parent";
  avatar?: string;
  isVerified: boolean;
  isApproved: boolean;
  phone?: string;
  city?: string;
  countryCode?: string;
  countryName?: string;
  currency?: string;
  preferredLanguage?: string;
  adminRole?: string;
  adminPermissions?: string[];
  isMinor?: boolean;
  parentConsentVerified?: boolean;
}

interface GoogleAuthResult {
  user: User;
  needsRole: boolean;
}

interface RegisterData {
  name: string;
  email: string;
  password: string;
  role: "student" | "tutor" | "parent";
  phone?: string;
  city?: string;
  countryCode?: string;
  preferredLanguage?: string;
  dateOfBirth?: string;
  guardianEmail?: string;
  guardianName?: string;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<User>;
  register: (data: RegisterData) => Promise<User>;
  loginWithGoogle: (idToken: string, role?: "student" | "tutor" | "parent", countryCode?: string, preferredLanguage?: string, studentDetails?: { dateOfBirth?: string; guardianEmail?: string; guardianName?: string }) => Promise<GoogleAuthResult>;
  selectRole: (role: "student" | "tutor" | "parent", details?: { dateOfBirth?: string; guardianEmail?: string; guardianName?: string }) => Promise<User>;
  forgotPassword: (email: string) => Promise<string>;
  resetPassword: (email: string, otp: string, newPassword: string) => Promise<string>;
  logout: () => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<string>;
}

const AuthContext = createContext<AuthContextType>({} as AuthContextType);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get("/auth/me")
      .then((res) => {
        setUser(res.data.user);
        setToken(res.data.token ?? null);
      })
      .catch(() => setUser(null))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (token) api.defaults.headers.common.Authorization = `Bearer ${token}`;
    else delete api.defaults.headers.common.Authorization;
  }, [token]);

  const login = async (email: string, password: string): Promise<User> => {
    const res = await api.post("/auth/login", { email, password });
    setToken(res.data.token ?? null);
    setUser(res.data.user);
    return res.data.user;
  };

  const register = async (data: RegisterData) => {
    const res = await api.post("/auth/register", data);
    setToken(res.data.token ?? null);
    setUser(res.data.user);
    return res.data.user;
  };

  const loginWithGoogle = async (
    idToken: string,
    role?: "student" | "tutor" | "parent",
    countryCode?: string,
    preferredLanguage?: string,
    studentDetails?: { dateOfBirth?: string; guardianEmail?: string; guardianName?: string }
  ): Promise<GoogleAuthResult> => {
    const res = await api.post("/auth/google", { idToken, role, countryCode, preferredLanguage, ...studentDetails });
    setToken(res.data.token ?? null);
    setUser(res.data.user);
    return { user: res.data.user, needsRole: res.data.needsRole };
  };

  const selectRole = async (role: "student" | "tutor" | "parent", details?: { dateOfBirth?: string; guardianEmail?: string; guardianName?: string }): Promise<User> => {
    const res = await api.patch("/auth/select-role", { role, ...details });
    setToken(res.data.token ?? null);
    setUser(res.data.user);
    return res.data.user;
  };

  const forgotPassword = async (email: string): Promise<string> => {
    const res = await api.post("/auth/forgot-password", { email });
    return res.data.message;
  };

  const resetPassword = async (
    email: string,
    otp: string,
    newPassword: string
  ): Promise<string> => {
    const res = await api.post("/auth/reset-password", { email, otp, newPassword });
    return res.data.message;
  };

  // The backend revokes every earlier session on a password change and returns a
  // fresh token (also set as the httpOnly cookie) for this device. Store it the same
  // way login does so the caller stays signed in; other devices are signed out.
  const changePassword = async (currentPassword: string, newPassword: string): Promise<string> => {
    const res = await api.patch("/auth/change-password", { currentPassword, newPassword });
    if (res.data?.token) {
      setToken(res.data.token);
    } else {
      // No token in the response: the cookie was still refreshed server-side, so re-sync.
      try {
        const me = await api.get("/auth/me");
        setUser(me.data.user);
        setToken(me.data.token ?? null);
      } catch {
        // The next authenticated request will surface an expired session.
      }
    }
    return res.data?.message || "Password changed successfully";
  };

  const logout = async () => {
    // Clear local session state synchronously: the UI is signed out immediately.
    const sessionToken = token;
    setUser(null);
    setToken(null);
    // The httpOnly cookie and server session can only be ended by the backend. Fire the request
    // (keepalive, so it survives navigation) with one background retry, and never await it:
    // logout must not block the redirect on the network. Callers that `await logout()` resolve now.
    void logoutWithRetry((t) => sendLogoutRequest(String(api.defaults.baseURL ?? ""), t), sessionToken).then((outcome) => {
      if (!outcome.ok) console.error("Logout request failed after retry; the server session may still be active.");
    });
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        login,
        register,
        loginWithGoogle,
        selectRole,
        forgotPassword,
        resetPassword,
        logout,
        changePassword,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
