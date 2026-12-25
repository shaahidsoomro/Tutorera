/** Typed delivery failure. `message` is generic and safe to log or return; provider detail is only on `detail` (for server logs). */
export class EmailDeliveryError extends Error {
  readonly code = "EMAIL_DELIVERY_FAILED";
  readonly detail?: unknown;
  constructor(cause?: unknown) {
    super("Email delivery failed");
    this.name = "EmailDeliveryError";
    if (cause !== undefined) this.detail = cause;
  }
}
export const isEmailDeliveryError = (error: unknown): error is EmailDeliveryError => error instanceof EmailDeliveryError;
