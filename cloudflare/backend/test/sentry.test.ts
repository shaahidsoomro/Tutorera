import { test } from "node:test";
import assert from "node:assert/strict";
import { sentryOptions, resetSentryWarningForTests } from "../src/sentry.ts";
import { reportError, setErrorReporter, scrubSentryEvent } from "../../../tutorera-backend/src/config/errorReporting.ts";

test("no DSN: options are empty (SDK disabled) and warns exactly once", () => {
  resetSentryWarningForTests();
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    assert.deepEqual(sentryOptions({}), {});
    assert.deepEqual(sentryOptions({ SENTRY_DSN: "   " }), {});
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = original;
  }
});

test("DSN present: PII off, scrubbing hooks installed, DSN taken only from env", () => {
  const options = sentryOptions({ SENTRY_DSN: "https://k@example.invalid/1", NODE_ENV: "production" });
  assert.equal(options.dsn, "https://k@example.invalid/1");
  assert.deepEqual(options.dataCollection, { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false });
  assert.equal(typeof options.beforeSend, "function");
  assert.equal(typeof options.beforeSendTransaction, "function");
});

test("scrubbing removes headers, cookies, bodies, user, query strings and PII in text", () => {
  const event: any = {
    request: {
      url: "https://api.tutorera.ac.pk/api/v1/auth/reset?token=abc123",
      headers: { authorization: "Bearer secret", cookie: "token=x", "x-api-key": "k" },
      cookies: { token: "x" }, data: { email: "a@b.com", otp: "123456" }, query_string: "token=abc123",
    },
    user: { email: "a@b.com", ip_address: "1.2.3.4" },
    exception: { values: [{ value: "failed for a@b.com with otp 123456 jwt eyJhbGciOi.eyJzdWIiOjF9.sig mongodb://u:p@host/db" }] },
    extra: { requestId: "r1", password: "hunter2", nested: { Authorization: "x", note: "mail me at c@d.org" } },
    breadcrumbs: [{ message: "Bearer abcdef", data: { cookie: "z" } }],
  };
  const out = JSON.stringify(scrubSentryEvent(event));
  for (const leak of ["a@b.com", "c@d.org", "123456", "hunter2", "Bearer secret", "abc123", "eyJhbGciOi", "u:p@", "1.2.3.4", "token=x"]) {
    assert.ok(!out.includes(leak), `leaked: ${leak}`);
  }
  assert.ok(out.includes("r1"), "non-sensitive fields kept");
  assert.equal(event.request.url, "https://api.tutorera.ac.pk/api/v1/auth/reset");
});

test("reportError is a no-op without a reporter and never throws from a bad reporter", () => {
  setErrorReporter(undefined);
  assert.doesNotThrow(() => reportError(new Error("x")));
  setErrorReporter(() => { throw new Error("boom"); });
  assert.doesNotThrow(() => reportError(new Error("x")));
  let seen: unknown;
  setErrorReporter((error) => { seen = error; });
  const failure = new Error("y");
  reportError(failure, { statusCode: 500 });
  assert.equal(seen, failure);
  setErrorReporter(undefined);
});
