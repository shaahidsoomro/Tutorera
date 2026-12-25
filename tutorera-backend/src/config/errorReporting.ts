// Runtime-agnostic error reporting seam.
//
// The Express app must not import a Sentry SDK directly: @sentry/node does not
// work inside Cloudflare Workers, and @sentry/cloudflare needs the workerd
// runtime. Instead the app calls reportError(); the Worker entry registers the
// real @sentry/cloudflare reporter via setErrorReporter(). In Node (Jest, local
// dev) no reporter is registered, so reportError() is a harmless no-op.

export interface ErrorReportContext {
  requestId?: string;
  method?: string;
  /** Path only. Query strings may carry tokens and are never forwarded. */
  path?: string;
  statusCode?: number;
}

export type ErrorReporter = (error: unknown, context: ErrorReportContext) => void;

let reporter: ErrorReporter | undefined;

export function setErrorReporter(next: ErrorReporter | undefined): void {
  reporter = next;
}

/** Report an unexpected (5xx) error. Never throws: telemetry must not break a request. */
export function reportError(error: unknown, context: ErrorReportContext = {}): void {
  if (!reporter) return;
  try {
    reporter(error, context);
  } catch {
    // Swallow: a failing reporter must never change the HTTP response.
  }
}

const REDACTED = "[redacted]";
const SENSITIVE_KEY = /(authorization|cookie|set-cookie|api[-_]?key|token|secret|password|passwd|otp|email|phone|mobile|cnic|signature|session|jwt|credential|card|cvv|iban)/i;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const JWT = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g;
const BEARER = /\b(Bearer|Basic)\s+[\w.~+/=-]+/gi;
const URI_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const OTP_LIKE = /\b(otp|code|pin)\b(\s*(?:is|=|:)?\s*)\d{4,8}\b/gi;

export function scrubString(value: string): string {
  return value
    .replace(URI_CREDENTIALS, `$1${REDACTED}@`)
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(EMAIL, REDACTED)
    .replace(OTP_LIKE, `$1$2${REDACTED}`);
}

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return scrubString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY.test(key) ? REDACTED : scrubValue(inner, depth + 1);
  }
  return out;
}

type AnyRecord = Record<string, any>;

/**
 * Sentry beforeSend/beforeSendTransaction hook. Structural typing keeps this
 * module free of any Sentry import. Returns the same event, scrubbed.
 */
export function scrubSentryEvent<T extends AnyRecord>(event: T): T {
  const e = event as AnyRecord;
  if (e.request) {
    const req = e.request as AnyRecord;
    delete req.cookies;
    delete req.data; // request bodies: credentials, OTPs, personal data
    delete req.headers; // authorization/cookie/x-api-key and any custom secret header
    delete req.query_string; // tokens often travel in query strings
    if (typeof req.url === "string") req.url = scrubString(req.url.split(/[?#]/)[0]);
    delete req.env;
  }
  delete e.user; // sendDefaultPii is false, but never forward user objects
  delete e.server_name;
  for (const key of ["extra", "contexts", "tags"] as const) {
    if (e[key]) e[key] = scrubValue(e[key], 0);
  }
  if (e.exception?.values) {
    for (const ex of e.exception.values as AnyRecord[]) {
      if (typeof ex.value === "string") ex.value = scrubString(ex.value);
      delete ex.mechanism?.data;
      for (const frame of (ex.stacktrace?.frames ?? []) as AnyRecord[]) {
        delete frame.vars;
      }
    }
  }
  if (typeof e.message === "string") e.message = scrubString(e.message);
  if (e.logentry?.message) e.logentry.message = scrubString(String(e.logentry.message));
  if (Array.isArray(e.breadcrumbs)) {
    e.breadcrumbs = (e.breadcrumbs as AnyRecord[]).map((crumb) => ({
      ...crumb,
      message: typeof crumb.message === "string" ? scrubString(crumb.message) : crumb.message,
      data: crumb.data ? scrubValue(crumb.data, 0) : crumb.data,
    }));
  }
  return event;
}
