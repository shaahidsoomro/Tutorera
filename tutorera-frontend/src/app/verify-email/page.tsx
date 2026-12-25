"use client";

import { FormEvent, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import api from "@/lib/axios";
import BrandLogo from "@/components/BrandLogo";

export default function VerifyEmailPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setEmail(new URLSearchParams(window.location.search).get("email") || ""), []);

  const requestCode = async () => {
    setBusy(true); setError(""); setMessage("");
    try {
      const res = await api.post("/auth/verify-email/request", { email });
      setMessage(res.data.message);
    } catch (err: any) { setError(err.response?.data?.message || "Could not send a verification code."); }
    finally { setBusy(false); }
  };

  const verify = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      await api.post("/auth/verify-email", { email, otp });
      setMessage("Email verified. Redirecting…");
      setTimeout(() => router.push("/dashboard"), 500);
    } catch (err: any) { setError(err.response?.data?.message || "Invalid or expired verification code."); }
    finally { setBusy(false); }
  };

  return <main style={{ minHeight: "100vh", background: "#F5F7FF", display: "grid", placeItems: "center", padding: "1rem" }}>
    <section style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 16, padding: "2rem", width: "100%", maxWidth: 460 }}>
      <div style={{ textAlign: "center", marginBottom: "1.5rem" }}><BrandLogo size="lg" /><h1 style={{ color: "#0329B2" }}>Verify your email</h1><p style={{ color: "#64748b" }}>Enter the six-digit code sent to your email address.</p></div>
      <form onSubmit={verify} style={{ display: "grid", gap: "1rem" }}>
        <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com" style={{ padding: ".8rem", border: "1px solid #cbd5e1", borderRadius: 8 }} />
        <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} required value={otp} onChange={e => setOtp(e.target.value.replace(/\D/g, ""))} placeholder="6-digit code" style={{ padding: ".8rem", border: "1px solid #cbd5e1", borderRadius: 8, letterSpacing: 5, textAlign: "center" }} />
        {error && <p style={{ color: "#b91c1c", margin: 0 }}>{error}</p>}{message && <p style={{ color: "#15803d", margin: 0 }}>{message}</p>}
        <button disabled={busy} type="submit" style={{ padding: ".8rem", border: 0, borderRadius: 8, background: "#0329B2", color: "white", fontWeight: 700 }}>{busy ? "Please wait…" : "Verify email"}</button>
      </form>
      <button disabled={busy} onClick={requestCode} style={{ width: "100%", marginTop: "1rem", padding: ".7rem", border: "1px solid #cbd5e1", borderRadius: 8, background: "white", color: "#0329B2", fontWeight: 700 }}>Resend code</button>
    </section>
  </main>;
}
