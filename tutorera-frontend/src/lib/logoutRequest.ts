// Server-side half of logout. The auth cookie is httpOnly, so only the backend can delete it and
// only the backend can revoke the session (sessionInvalidBefore). A single dropped request would
// leave both alive, so the call is retried once. Local state is cleared by the caller regardless.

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
