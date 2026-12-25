// Frontend logout helper (tutorera-frontend/src/lib/logoutRequest.ts): retry once, report the outcome.
import { logoutWithRetry } from "../../../tutorera-frontend/src/lib/logoutRequest";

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
