// Server-side half of logout. The auth cookie is httpOnly, so only the backend can delete it and
// only the backend can revoke the session (sessionInvalidBefore). A single dropped request would
// leave both alive, so the call is retried once. Local state is cleared by the caller regardless.
//
// Nothing here may block the UI: callers start it without awaiting, and each attempt is capped by
// a timeout, so the whole thing finishes in at most 2 * timeout + retry delay. The request uses
// fetch with `keepalive`, which lets the browser finish it even if the page navigates away.

export interface LogoutOutcome {
  ok: boolean;
  attempts: number;
}

type LogoutPost = (token: string | null) => Promise<unknown>;

const isRetryable = (err: unknown): boolean => {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  // No response (network error / timeout) or a server-side failure: worth one more try.
  return status === undefined || status >= 500;
};

export async function logoutWithRetry(
  post: LogoutPost,
  token: string | null,
  delayMs = 300,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<LogoutOutcome> {
  try {
    await post(token);
    return { ok: true, attempts: 1 };
  } catch (first) {
    if (!isRetryable(first)) return { ok: false, attempts: 1 };
    await sleep(delayMs);
    try {
      await post(token);
      return { ok: true, attempts: 2 };
    } catch {
      return { ok: false, attempts: 2 };
    }
  }
}

export const LOGOUT_TIMEOUT_MS = 4000;

/** One logout attempt. Rejects on a network error, timeout, or any non-2xx (carrying `response.status`). */
export function sendLogoutRequest(
  baseUrl: string,
  token: string | null,
  timeoutMs = LOGOUT_TIMEOUT_MS,
  doFetch: typeof fetch = fetch,
): Promise<unknown> {
  return doFetch(`${baseUrl.replace(/\/+$/, "")}/auth/logout`, {
    method: "POST",
    keepalive: true,
    credentials: "include",
    // The httpOnly cookie is sent via credentials; the bearer covers sessions restored from it.
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  }).then((res) => {
    if (!res.ok) throw Object.assign(new Error(`Logout failed: HTTP ${res.status}`), { response: { status: res.status } });
    return res;
  });
}
