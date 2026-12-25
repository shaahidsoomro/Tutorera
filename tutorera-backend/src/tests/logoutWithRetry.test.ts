// Frontend logout helper (tutorera-frontend/src/lib/logoutRequest.ts): retry once, report the outcome.
import { logoutWithRetry, sendLogoutRequest } from "../../../tutorera-frontend/src/lib/logoutRequest";

const noSleep = () => Promise.resolve();
const netErr = () => Object.assign(new Error("Network Error"), {});
const httpErr = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

describe("logoutWithRetry", () => {
  it("succeeds on the first try without retrying and forwards the token", async () => {
    const post = jest.fn().mockResolvedValue({});
    expect(await logoutWithRetry(post, "tok", 0, noSleep)).toEqual({ ok: true, attempts: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("tok");
  });
  it("retries once after a network failure and succeeds", async () => {
    const post = jest.fn().mockRejectedValueOnce(netErr()).mockResolvedValueOnce({});
    expect(await logoutWithRetry(post, null, 0, noSleep)).toEqual({ ok: true, attempts: 2 });
  });
  it("retries once after a 5xx", async () => {
    const post = jest.fn().mockRejectedValueOnce(httpErr(503)).mockResolvedValueOnce({});
    expect((await logoutWithRetry(post, null, 0, noSleep)).ok).toBe(true);
  });
  it("gives up after exactly one retry and never throws", async () => {
    const post = jest.fn().mockRejectedValue(netErr());
    expect(await logoutWithRetry(post, null, 0, noSleep)).toEqual({ ok: false, attempts: 2 });
    expect(post).toHaveBeenCalledTimes(2);
  });
  it("does not retry a 4xx", async () => {
    const post = jest.fn().mockRejectedValue(httpErr(400));
    expect(await logoutWithRetry(post, null, 0, noSleep)).toEqual({ ok: false, attempts: 1 });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe("sendLogoutRequest (non-blocking, keepalive)", () => {
  const okRes = { ok: true, status: 200 } as Response;

  it("POSTs with keepalive + credentials, a bearer when given, and a timeout signal", async () => {
    const f = jest.fn().mockResolvedValue(okRes);
    await sendLogoutRequest("https://api.example/api/v1/", "tok", 1234, f as unknown as typeof fetch);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.example/api/v1/auth/logout");
    expect(init).toMatchObject({ method: "POST", keepalive: true, credentials: "include", headers: { Authorization: "Bearer tok" } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
  it("sends no Authorization header without a token (cookie only)", async () => {
    const f = jest.fn().mockResolvedValue(okRes);
    await sendLogoutRequest("https://x/api", null, 1000, f as unknown as typeof fetch);
    expect(f.mock.calls[0][1].headers).toBeUndefined();
  });
  it("rejects with response.status on non-2xx so the helper can decide to retry", async () => {
    const f = jest.fn().mockResolvedValue({ ok: false, status: 503 } as Response);
    await expect(sendLogoutRequest("https://x/api", null, 1000, f as unknown as typeof fetch)).rejects.toMatchObject({ response: { status: 503 } });
  });
  it("a 503 then success is retried once end-to-end", async () => {
    const f = jest.fn().mockResolvedValueOnce({ ok: false, status: 503 } as Response).mockResolvedValueOnce(okRes);
    const out = await logoutWithRetry((t) => sendLogoutRequest("https://x/api", t, 1000, f as unknown as typeof fetch), "t", 0, noSleep);
    expect(out).toEqual({ ok: true, attempts: 2 });
  });
  it("a hung request is aborted by the timeout (total wait stays capped)", async () => {
    const f = jest.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(new Error("aborted")))));
    const t0 = Date.now();
    const out = await logoutWithRetry((t) => sendLogoutRequest("https://x/api", t, 50, f as unknown as typeof fetch), null, 10);
    expect(out).toEqual({ ok: false, attempts: 2 });
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
