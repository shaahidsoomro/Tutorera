import { expect, test } from "@playwright/test";

// Audit F-j: CSP rolls out as Report-Only first so it cannot break Google sign-in,
// the RapidPay SDK, video embeds, Socket.IO or uploads.
test.describe("Content-Security-Policy rollout", () => {
  test("is sent report-only (not enforcing) with the third-party origins the app needs", async ({ request }) => {
    const res = await request.get("/login");
    const headers = res.headers();
    expect(headers["content-security-policy"]).toBeUndefined();
    const csp = headers["content-security-policy-report-only"];
    expect(csp).toBeTruthy();

    const directive = (name: string) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";
    expect(directive("script-src")).toContain("https://accounts.google.com");
    expect(directive("script-src")).toContain("https://secure.rapid-gateway.com");
    expect(directive("connect-src")).toContain("https://api.tutorera.ac.pk");
    expect(directive("connect-src")).toContain("wss://api.tutorera.ac.pk");
    expect(directive("frame-src")).toContain("https://accounts.google.com");
    expect(directive("media-src")).toContain("https://res.cloudinary.com");
    expect(directive("frame-ancestors")).toContain("'none'");
    expect(directive("object-src")).toContain("'none'");
    expect(csp).not.toContain("upgrade-insecure-requests");
  });

  test("violation report endpoint accepts reports and returns 204", async ({ request }) => {
    const res = await request.post("/api/csp-report", {
      data: JSON.stringify({ "csp-report": { "violated-directive": "script-src", "blocked-uri": "https://example.invalid/x.js" } }),
      headers: { "content-type": "application/csp-report" },
    });
    expect(res.status()).toBe(204);
  });
});
