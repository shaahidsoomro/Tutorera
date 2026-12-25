import { reportError, scrubSentryEvent, scrubString, setErrorReporter } from "../config/errorReporting";

describe("errorReporting seam (Node, no reporter registered)", () => {
  afterEach(() => setErrorReporter(undefined));

  it("is a no-op when no reporter is registered", () => {
    expect(() => reportError(new Error("boom"), { statusCode: 500 })).not.toThrow();
  });

  it("forwards to the registered reporter and swallows reporter failures", () => {
    const seen: unknown[] = [];
    setErrorReporter((e) => { seen.push(e); });
    const err = new Error("x");
    reportError(err, { requestId: "r1" });
    expect(seen).toEqual([err]);
    setErrorReporter(() => { throw new Error("reporter down"); });
    expect(() => reportError(err)).not.toThrow();
  });
});

describe("scrubbing", () => {
  it("redacts emails, bearer tokens, JWTs, URI credentials and OTPs in strings", () => {
    const out = scrubString("a@b.com Bearer abc.def mongodb+srv://user:pw@h/db otp 123456 eyJhbGciOi.eyJzdWIiOjF9.sig");
    expect(out).not.toMatch(/a@b\.com|abc\.def|user:pw|123456|eyJhbGciOi/);
  });

  it("strips request data, headers, cookies, user and query string", () => {
    const event: any = scrubSentryEvent({
      request: { url: "https://x.test/p?token=1", headers: { authorization: "z" }, cookies: { a: "b" }, data: { password: "p" }, query_string: "token=1" },
      user: { email: "a@b.com" },
      extra: { token: "t", ok: "fine" },
    });
    expect(event.request).toEqual({ url: "https://x.test/p" });
    expect(event.user).toBeUndefined();
    expect(event.extra).toEqual({ token: "[redacted]", ok: "fine" });
  });
});
