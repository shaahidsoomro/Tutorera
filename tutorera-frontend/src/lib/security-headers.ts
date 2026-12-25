// Content-Security-Policy for the Next.js frontend (audit finding F-j).
//
// Rollout: the policy is sent as `Content-Security-Policy-Report-Only` first, so a
// missed origin shows up as a violation report instead of a broken page (Google
// sign-in, payment SDK, video embeds ...). Once reports are clean, set
// CSP_ENFORCE=true at build time to send it as an enforcing header.
//
// Next.js injects inline bootstrap scripts, so `script-src` keeps 'unsafe-inline'
// until a nonce-based setup exists; this CSP is a backstop for XSS (audit F-a), not
// a replacement for output escaping.

const DEFAULT_API_URL = "https://api.tutorera.ac.pk/api/v1";

export const CSP_REPORT_PATH = "/api/csp-report";

function originOf(value: string | undefined, fallback: string): string {
  try {
    return new URL(value || fallback).origin;
  } catch {
    return new URL(fallback).origin;
  }
}

export function buildContentSecurityPolicy(options: { apiUrl?: string; isDev?: boolean } = {}): string {
  const apiOrigin = originOf(options.apiUrl, DEFAULT_API_URL);
  const apiWs = apiOrigin.replace(/^http/, "ws");
  const dev = Boolean(options.isDev);

  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      "'unsafe-inline'",
      ...(dev ? ["'unsafe-eval'"] : []),
      "https://accounts.google.com", // Google Identity Services (gsi/client)
      "https://www.googletagmanager.com",
      "https://www.google-analytics.com",
      "https://secure.rapid-gateway.com", // RapidPay checkout SDK
      "https://static.cloudflareinsights.com",
    ],
    "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://accounts.google.com"],
    "font-src": ["'self'", "data:", "https://fonts.gstatic.com"],
    "img-src": ["'self'", "data:", "blob:", "https:"],
    "media-src": ["'self'", "blob:", "https://res.cloudinary.com"],
    "connect-src": [
      "'self'",
      apiOrigin,
      apiWs, // Socket.IO websocket transport
      "https://api.tutorera.ac.pk",
      "wss://api.tutorera.ac.pk",
      "https://accounts.google.com",
      "https://www.googletagmanager.com",
      "https://*.google-analytics.com",
      "https://*.analytics.google.com",
      "https://api.cloudinary.com",
      "https://*.cloudinary.com",
      "https://secure.rapid-gateway.com",
      "https://cloudflareinsights.com",
    ],
    "frame-src": [
      "'self'",
      "https://accounts.google.com",
      "https://www.google.com",
      "https://www.googletagmanager.com",
      "https://www.youtube-nocookie.com",
      "https://player.vimeo.com",
      "https://www.loom.com",
      "https://secure.rapid-gateway.com",
    ],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'", "https://secure.rapid-gateway.com", "https://accounts.google.com"],
    "frame-ancestors": ["'none'"],
    "report-uri": [CSP_REPORT_PATH],
  };

  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(" ")}`)
    .join("; ");
}

/** Header name/value for next.config.ts; report-only unless CSP_ENFORCE=true. */
export function contentSecurityPolicyHeader(env: NodeJS.ProcessEnv = process.env): { key: string; value: string } {
  const enforce = env.CSP_ENFORCE === "true";
  return {
    key: enforce ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only",
    value: buildContentSecurityPolicy({ apiUrl: env.NEXT_PUBLIC_API_URL, isDev: env.NODE_ENV !== "production" }),
  };
}
