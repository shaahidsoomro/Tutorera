import * as Sentry from "@sentry/cloudflare";
import { scrubSentryEvent, setErrorReporter } from "../../../tutorera-backend/src/config/errorReporting";

interface SentryEnv {
  SENTRY_DSN?: string;
  SENTRY_RELEASE?: string;
  NODE_ENV?: string;
}

let warnedMissingDsn = false;

/**
 * Options for withSentry / instrumentDurableObjectWithSentry. The DSN comes
 * only from the SENTRY_DSN binding (`wrangler secret put SENTRY_DSN`). Without
 * it the SDK is not initialised (dsn undefined = disabled) and one warning is
 * logged per isolate.
 */
export function sentryOptions(env: SentryEnv): Sentry.CloudflareOptions {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) {
    if (!warnedMissingDsn) {
      warnedMissingDsn = true;
      console.warn("[Sentry] SENTRY_DSN not set - error tracking disabled.");
    }
    return {};
  }
  return {
    dsn,
    environment: env.NODE_ENV || "production",
    release: env.SENTRY_RELEASE,
    // SDK 11.x replaced sendDefaultPii with dataCollection: collect no user info,
    // cookies, headers, bodies or query params (beforeSend scrubs as a second layer).
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    tracesSampleRate: 0,
    beforeSend: (event) => scrubSentryEvent(event),
    beforeSendTransaction: (event) => scrubSentryEvent(event),
  };
}

/** Route Express-level 5xx errors (which never propagate to the Worker) to Sentry. */
export function registerSentryErrorReporter(): void {
  setErrorReporter((error, context) => {
    Sentry.captureException(error, {
      tags: { method: context.method, status: context.statusCode === undefined ? undefined : String(context.statusCode) },
      extra: { requestId: context.requestId, path: context.path },
    });
  });
}

/** Test seam. */
export function resetSentryWarningForTests(): void {
  warnedMissingDsn = false;
}
