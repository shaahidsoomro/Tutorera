import { Types } from "mongoose";
import { calculateMarketplaceFees } from "../config/constants";
import PaymentLedger from "../models/PaymentLedger.model";
import PaymentCheckoutIntent from "../models/PaymentCheckoutIntent.model";
import { assertRapidPayCheckoutCapability, assertRapidPayRuntimeConfiguration, normalizePkMobile } from "./rapidPayProvider.service";
import Booking from "../models/Booking.model";
import Bid from "../models/Bid.model";
import type { MarketplaceFeeQuote } from "./pricing.service";
import { roundMoney } from "../utils/money";
import { verifyWebhookSignature } from "../utils/rapidGateway";
import { rapidPayProvider, RapidPayCheckoutParams, RapidPayCheckoutResult } from "./rapidPayProvider.service";

export type PaymentProviderName = "rapidpay";

export interface CheckoutParams {
  amount: number;
  currency?: string;
  customerMobileNo: string;
  customerEmail: string;
  basketId: string;
  description: string;
  successUrl: string;
  failureUrl: string;
  checkoutUrl: string;
  bookingId?: string;
  bidId?: string;
  studentId?: string;
  payerId?: string;
  tutorId?: string;
  metadata?: Record<string, unknown>;
  feeSnapshot?: MarketplaceFeeQuote;
  marketCountryCode?: string;
}

export type PaymentCheckoutResult = RapidPayCheckoutResult;

export interface ProviderWebhookEvent {
  provider: PaymentProviderName;
  eventId: string;
  eventType: string;
  merchantTransactionId: string;
  status: string;
  amount: number;
  currency: string;
}

export const paymentProvider = {
  name: "rapidpay" as PaymentProviderName,

  async createCheckout(params: CheckoutParams): Promise<PaymentCheckoutResult> {
    const currency = (params.currency || "").toUpperCase();
    if (!currency) {
      throw { statusCode: 422, code: "PAYMENT_CURRENCY_REQUIRED", message: "Checkout currency is required." };
    }

    const checkoutParams: RapidPayCheckoutParams = {
      amount: params.amount,
      currency,
      marketCountryCode: params.marketCountryCode,
      reference: params.basketId,
      customerEmail: params.customerEmail,
      customerMobile: params.customerMobileNo,
      description: params.description,
      successUrl: params.successUrl,
      failureUrl: params.failureUrl,
      checkoutUrl: params.checkoutUrl,
      metadata: {
        bookingId: params.bookingId,
        bidId: params.bidId,
        studentId: params.studentId,
        payerId: params.payerId,
        tutorId: params.tutorId,
      },
    };
    // Validate known local requirements before persisting or dispatching.
    assertRapidPayCheckoutCapability(params.marketCountryCode, currency);
    assertRapidPayRuntimeConfiguration();
    if (!normalizePkMobile(params.customerMobileNo)) throw { statusCode: 422, code: "PHONE_REQUIRED", message: "Enter a valid Pakistani mobile number before starting payment." };
    if (!Number.isFinite(params.amount) || params.amount <= 0 || !params.basketId) throw { statusCode: 422, code: "INVALID_PAYMENT_AMOUNT", message: "A valid payment amount and reference are required." };

    const priorCheckout = await PaymentLedger.exists({ providerTransactionId: params.basketId, eventType: "checkout.created" });
    if (priorCheckout) throw { statusCode: 409, code: "PAYMENT_ATTEMPT_BLOCKED", message: "A checkout with this reference already exists or requires review." };

    // Never send the same basket twice. A process crash after dispatch must be
    // reviewed because a provider timeout is not evidence of failure.
    try {
      await PaymentCheckoutIntent.create({ _id: params.basketId, provider: "rapidpay", amount: params.amount, currency, state: "prepared", ...(params.bookingId && { booking: params.bookingId }), ...(params.bidId && { bid: params.bidId }), ...(params.studentId && { student: params.studentId }), ...(params.payerId && { payer: params.payerId }), ...(params.tutorId && { tutor: params.tutorId }), ...(params.feeSnapshot && { feeSnapshot: params.feeSnapshot }) });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw { statusCode: 409, code: "PAYMENT_ATTEMPT_BLOCKED", message: "A checkout with this reference already exists or requires review." };
      throw error;
    }
    const marked = await PaymentCheckoutIntent.updateOne({ _id: params.basketId, state: "prepared" }, { $set: { state: "dispatched" } });
    if (!marked.matchedCount) throw { statusCode: 409, code: "PAYMENT_ATTEMPT_BLOCKED", message: "This checkout needs review before retrying." };
    let result: PaymentCheckoutResult;
    try {
      result = await rapidPayProvider.createCheckout(checkoutParams);
      await recordPaymentLedger({
        providerTransactionId: params.basketId, eventType: "checkout.created", status: "pending", amount: params.amount, currency,
        bookingId: params.bookingId, bidId: params.bidId, studentId: params.studentId, payerId: params.payerId || params.studentId, tutorId: params.tutorId, feeSnapshot: params.feeSnapshot,
        metadata: { checkoutUrl: result.checkoutUrl, platformAmount: params.amount, platformCurrency: currency, ...(params.metadata || {}) },
      });
      await PaymentCheckoutIntent.updateOne({ _id: params.basketId, state: "dispatched" }, { $set: { state: "responded" } });
    } catch (error) {
      await PaymentCheckoutIntent.updateOne({ _id: params.basketId, state: "dispatched" }, { $set: { state: "unknown" } }).catch(() => undefined);
      throw { statusCode: 503, code: "PAYMENT_OUTCOME_UNKNOWN", message: "The checkout outcome needs review before another attempt. Contact support." };
    }

    return result;
  },

  verifyWebhookSignature,

  normalizeWebhook(body: {
    eventId: string;
    eventType: string;
    merchantTransactionId: string;
    status: string;
    amount: number;
    currency?: string;
  }): ProviderWebhookEvent {
    return {
      provider: "rapidpay",
      eventId: body.eventId,
      eventType: body.eventType,
      merchantTransactionId: body.merchantTransactionId,
      status: body.status,
      amount: body.amount,
      currency: body.currency || "PKR",
    };
  },
};

export async function recordPaymentLedger(args: {
  providerTransactionId: string;
  providerEventId?: string;
  eventType: "checkout.created" | "payment.succeeded" | "payment.failed" | "payment.refunded" | "payout.requested" | "payout.completed" | "manual.adjustment";
  status: "pending" | "succeeded" | "failed" | "refunded" | "processing";
  amount: number;
  currency?: string;
  bookingId?: string;
  bidId?: string;
  studentId?: string;
  payerId?: string;
  tutorId?: string;
  metadata?: Record<string, unknown>;
  feeSnapshot?: MarketplaceFeeQuote;
}) {
  // Signed webhooks identify only a checkout basket; restore the authenticated
  // parent payer from its checkout record rather than assuming the learner paid.
  let originalCheckout: { payer?: Types.ObjectId } | null = null;
  if (args.eventType !== "checkout.created") {
    const checkoutQuery = PaymentLedger.findOne({
      providerTransactionId: args.providerTransactionId,
      eventType: "checkout.created",
    }) as any;
    originalCheckout = typeof checkoutQuery?.select === "function"
      ? await checkoutQuery.select("payer").sort("-createdAt").lean()
      : await checkoutQuery;
  }
  const payerId = args.payerId || originalCheckout?.payer?.toString() || args.studentId;
  // Ledger values use the agreed checkout/booking quote, never today's rates.
  let fees: MarketplaceFeeQuote | undefined = args.feeSnapshot;
  if (!fees && args.bookingId) {
    const booking = await Booking.findById(args.bookingId).select("subtotal studentFee tutorFee tax studentTotal tutorNet currency feeConfig").lean();
    if (booking) fees = { subtotal: booking.subtotal, studentFee: booking.studentFee, tutorFee: booking.tutorFee,
      tax: booking.tax, studentTotal: booking.studentTotal, tutorNet: booking.tutorNet,
      currency: booking.currency, feeConfig: booking.feeConfig };
  }
  if (!fees && args.bidId) {
    const bid = await Bid.findById(args.bidId).select("feeQuote").lean();
    if (bid?.feeQuote) fees = bid.feeQuote;
  }
  // Backwards compatibility for old transactions without an archived quote.
  const resolvedFees = fees || calculateMarketplaceFees(args.amount);
  const platformNet = roundMoney(resolvedFees.studentFee + resolvedFees.tutorFee);
  const settlementStatus: "expected" | "unsettled" = args.status === "succeeded" ? "expected" : "unsettled";
  // Legacy compound unique index includes the always-present provider field;
  // missing providerEventId was indexed as null and blocked second checkouts.
  // Use deterministic internal IDs for checkout records, preserving idempotency.
  const eventId = args.providerEventId || (args.eventType === "checkout.created" ? `checkout:${args.providerTransactionId}` : undefined);
  const doc = {
    provider: paymentProvider.name,
    providerEventId: eventId,
    providerTransactionId: args.providerTransactionId,
    eventType: args.eventType,
    status: args.status,
    grossAmount: args.amount,
    currency: args.currency || "PKR",
    studentPayment: resolvedFees.studentTotal,
    studentFee: resolvedFees.studentFee,
    tutorFee: resolvedFees.tutorFee,
    tax: resolvedFees.tax,
    gatewayFee: 0,
    refundAmount: args.eventType === "payment.refunded" ? args.amount : 0,
    tutorPayable: resolvedFees.tutorNet,
    platformNet,
    settlementStatus,
    booking: args.bookingId ? new Types.ObjectId(args.bookingId) : undefined,
    bid: args.bidId ? new Types.ObjectId(args.bidId) : undefined,
    student: args.studentId ? new Types.ObjectId(args.studentId) : undefined,
    payer: payerId ? new Types.ObjectId(payerId) : undefined,
    tutor: args.tutorId ? new Types.ObjectId(args.tutorId) : undefined,
    metadata: args.metadata || {},
  };

  if (eventId) {
    return PaymentLedger.findOneAndUpdate(
      { provider: paymentProvider.name, providerEventId: eventId },
      { $setOnInsert: doc },
      { upsert: true, new: true }
    );
  }

  return PaymentLedger.create(doc);
}
