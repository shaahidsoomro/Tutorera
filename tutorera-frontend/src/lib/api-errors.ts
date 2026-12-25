// Helpers for reading the API's error envelope: { success:false, message, code?, ...extra }.

export interface ApiErrorInfo {
  status?: number;
  /** Machine-readable code such as PAYMENT_UNDER_VERIFICATION, when the API sends one. */
  code?: string;
  message: string;
  /** Any extra fields the API attached (e.g. `cap` on INVALID_DISPUTE_AMOUNT). */
  data: Record<string, unknown>;
}

export function apiErrorInfo(err: unknown, fallback: string): ApiErrorInfo {
  const e = err as { response?: { status?: number; data?: Record<string, unknown> } } | undefined;
  const data = (e?.response?.data && typeof e.response.data === "object" ? e.response.data : {}) as Record<string, unknown>;
  const message = typeof data.message === "string" && data.message.trim() ? data.message : fallback;
  return {
    status: e?.response?.status,
    code: typeof data.code === "string" ? data.code : undefined,
    message,
    data,
  };
}

/** Message from an API error (422 policy violations included), else the fallback. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  return apiErrorInfo(err, fallback).message;
}
