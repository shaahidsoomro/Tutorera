// src/config/sentry.ts
import * as Sentry from "@sentry/node";
import { expressIntegration, httpIntegration, setupExpressErrorHandler } from "@sentry/node";

export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;
  const env = process.env.NODE_ENV || "development";
  const release = process.env.SENTRY_RELEASE;

  if (!dsn) {
    console.warn("[Sentry] SENTRY_DSN not set — error tracking disabled.");
    return;
  }

  Sentry.init({
    dsn,
    environment: env,
    release,
    tracesSampleRate: 0.1,
    profileSessionSampleRate: 0.1,
    integrations: [
      expressIntegration(),
      httpIntegration(),
    ],
    beforeSend(event, hint) {
      // Never send secrets or credentials to Sentry.
      if (event.request && event.request.headers) {
        const headers = { ...event.request.headers };
        delete headers.authorization;
        delete headers.cookie;
        delete headers["x-api-key"];
        event.request.headers = headers;
      }
      return event;
    },
  });

  console.log(`[Sentry] initialized for environment "${env}"`);
}

export { setupExpressErrorHandler };
