# Error tracking (Sentry on Cloudflare Workers)

Backend errors are captured with `@sentry/cloudflare` (the Node-only `@sentry/node` was removed).

| Piece | Where |
| --- | --- |
| Worker `fetch` handler wrapped with `withSentry` | `cloudflare/backend/src/index.ts` |
| Durable Object `TutoreraBackend` wrapped with `instrumentDurableObjectWithSentry` (fetch + alarm) | same |
| Options (DSN, PII settings, scrubbing hooks) | `cloudflare/backend/src/sentry.ts` |
| Express 5xx errors -> `reportError()` -> Sentry reporter | `tutorera-backend/src/middlewares/errorHandler.ts`, `tutorera-backend/src/config/errorReporting.ts` |

Express handles its own errors, so they never reach the Worker runtime. The app only
calls `reportError()`; the Worker registers the Sentry reporter. In Node (Jest, local dev)
no reporter is registered and it is a no-op.

## Configuration

- `SENTRY_DSN` - **secret**, set with `wrangler secret put SENTRY_DSN` (and `--env production`). Never commit a value. Unset = tracking disabled, one warning per isolate.
- `SENTRY_RELEASE` - optional release id.
- Requires the `nodejs_compat` compatibility flag (already set in `wrangler.jsonc`).

## Privacy

`dataCollection` disables user info, cookies, headers, request bodies and query params, and
`beforeSend`/`beforeSendTransaction` (`scrubSentryEvent`) additionally drop request data,
user, query strings, local variables, and redact emails, bearer tokens, JWTs, URI
credentials, OTP-like values and sensitive keys. Only 5xx errors are reported from Express.
