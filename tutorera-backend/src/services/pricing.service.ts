// Authoritative pricing service for new TUTORERA bookings. Both checkout
// and booking creation must use the same versioned quote.
import FeeConfig from "../models/FeeConfig.model";
import TaxConfig from "../models/TaxConfig.model";
import { MARKETPLACE_FEES, calculateMarketplaceFees } from "../config/constants";
import { convertAmount } from "./exchangeRate.service";
import { roundMoney, roundToCurrency } from "../utils/money";

export interface MarketplaceFeeQuote {
  subtotal: number;
  studentFee: number;
  tutorFee: number;
  tax: number;
  studentTotal: number;
  tutorNet: number;
  currency?: string;
  feeConfig: Record<string, unknown>;
}

export interface FeeBreakdown {
  grossAmount: number;
  currency: string;
  studentFeeRate: number;
  studentFee: number;
  studentTotal: number;
  platformFeeRate: number;
  platformFee: number;
  taxRate: number;
  taxAmount: number;
  taxType: string;
  tutorNet: number;
  tutorFee: number;
  platformNet: number;
  amountUSD?: number;
}

// Applies approved FeeConfig rates. Historical bookings retain fee snapshots;
// country TaxConfig describes regulatory classification but must never silently
// override an explicit pricing policy or substitute for legal tax validation.
export async function resolveMarketplaceFees(
  amount: number,
  countryCode = "PK",
  expectedCurrency?: string,
): Promise<MarketplaceFeeQuote> {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error("A positive tuition amount is required."), { statusCode: 422 });
  }
  const code = countryCode.toUpperCase();
  const config = await FeeConfig.findOne({ countryCode: code, isActive: true }).sort("-effectiveDate").lean()
    || await FeeConfig.findOne({ countryCode: "GLOBAL", isActive: true }).sort("-effectiveDate").lean();
  if (!config) {
    // Existing production rates until an admin actively publishes a version.
    const fallback = calculateMarketplaceFees(amount);
    // Same shape as a configured FeeConfig, so every consumer (agreement
    // disclosures, fee previews, booking snapshots) can rely on the same fields.
    const quote = {
      ...fallback,
      currency: MARKETPLACE_FEES.currency,
      feeConfig: {
        ...MARKETPLACE_FEES,
        version: "legacy-2026-08-30", countryCode: code, currency: MARKETPLACE_FEES.currency,
        studentFeePercent: MARKETPLACE_FEES.studentPlatformFeePercent,
        tutorFeePercent: MARKETPLACE_FEES.tutorPlatformFeePercent,
        taxPercent: MARKETPLACE_FEES.taxRatePercent,
        effectiveDate: new Date(MARKETPLACE_FEES.effectiveFrom),
      },
    };
    assertQuoteCurrency(quote, expectedCurrency);
    return quote;
  }
  const cap = config.maximumFee;
  // Round to the currency's minor unit (whole units for PKR, cents for USD etc.).
  const charge = (rate: number) => roundMoney(Math.min(cap, Math.max(config.minimumFee, roundToCurrency(amount * rate / 100, config.currency))));
  const studentFee = charge(config.studentFeePercent);
  const tutorFee = charge(config.tutorFeePercent);
  const tax = roundMoney(roundToCurrency(tutorFee * config.taxPercent / 100, config.currency));
  const tutorNet = roundMoney(amount - tutorFee - tax);
  if (tutorNet < 0) {
    throw Object.assign(new Error("Configured tutor fee and tax exceed the agreed amount."), { statusCode: 422 });
  }
  const quote = {
    subtotal: roundMoney(amount), studentFee, tutorFee, tax,
    studentTotal: roundMoney(amount + studentFee), tutorNet,
    currency: config.currency,
    feeConfig: { version: config.version, countryCode: config.countryCode, currency: config.currency,
      studentFeePercent: config.studentFeePercent, tutorFeePercent: config.tutorFeePercent,
      minimumFee: config.minimumFee, maximumFee: config.maximumFee, taxPercent: config.taxPercent,
      effectiveDate: config.effectiveDate },
  };
  assertQuoteCurrency(quote, expectedCurrency);
  return quote;
}

/**
 * Rates, caps and minimums are denominated in a FeeConfig's currency. Never
 * apply them to an offer in another currency: that would produce a
 * plausible-looking but false amount. Booking and checkout callers therefore
 * pass their authoritative request currency; reporting callers may omit it.
 */
function assertQuoteCurrency(quote: MarketplaceFeeQuote, expectedCurrency?: string): void {
  const expected = expectedCurrency?.trim().toUpperCase();
  if (expected && quote.currency?.toUpperCase() !== expected) {
    throw Object.assign(
      new Error(`No active fee policy is configured for ${expected} in this market.`),
      { statusCode: 409, code: "FEE_CURRENCY_MISMATCH" },
    );
  }
}

export async function calculateFees(amount: number, currency: string, countryCode = "PK", mode: "online" | "in-person" | "both" = "online"): Promise<FeeBreakdown> {
  const quote = await resolveMarketplaceFees(amount, countryCode, currency);
  const cfg = quote.feeConfig;
  const taxCfg = await TaxConfig.findOne({ countryCode: countryCode.toUpperCase(), isActive: true }).lean();
  let amountUSD: number | undefined;
  try { amountUSD = Math.round(await convertAmount(amount, currency, "USD") * 100) / 100; } catch { /* analytics optional */ }
  return {
    grossAmount: roundMoney(amount), currency: currency.toUpperCase(),
    studentFeeRate: Number(cfg.studentFeePercent || 0), studentFee: roundMoney(quote.studentFee), studentTotal: roundMoney(quote.studentTotal),
    platformFeeRate: Number(cfg.tutorFeePercent || 0), platformFee: roundMoney(quote.tutorFee),
    taxRate: Number(cfg.taxPercent || 0), taxAmount: roundMoney(quote.tax),
    taxType: taxCfg?.taxType || "unclassified",
    tutorNet: roundMoney(quote.tutorNet), tutorFee: roundMoney(quote.tutorFee),
    platformNet: roundMoney(quote.studentFee + quote.tutorFee),
    amountUSD,
  };
}

// Legacy calculations only: never use a synchronous fallback to price a
// checkout once the database-backed admin configuration is operational.
export function calculateFeesSync(amount: number, currency = "PKR"): FeeBreakdown {
  const quote = calculateMarketplaceFees(amount);
  return {
    grossAmount: roundMoney(amount), currency: currency.toUpperCase(),
    studentFeeRate: MARKETPLACE_FEES.studentPlatformFeePercent,
    studentFee: roundMoney(quote.studentFee), studentTotal: roundMoney(quote.studentTotal),
    platformFeeRate: MARKETPLACE_FEES.tutorPlatformFeePercent, platformFee: roundMoney(quote.tutorFee),
    taxRate: MARKETPLACE_FEES.taxRatePercent, taxAmount: roundMoney(quote.tax), taxType: "unclassified",
    tutorNet: roundMoney(quote.tutorNet), tutorFee: roundMoney(quote.tutorFee), platformNet: roundMoney(quote.studentFee + quote.tutorFee),
  };
}

/**
 * Seed default TaxConfig records for launch markets (idempotent — uses upsert).
 * Call this from a migration script or server boot (dev-only).
 */
export async function seedTaxConfigs(): Promise<void> {
  const configs = [
    { countryCode: "PK", taxType: "none",        rate: 0,   name: "No Tax",           platformCollects: true,  invoiceRequired: false, appliesOnlineServices: true, appliesHomeTuition: true  },
    { countryCode: "AE", taxType: "VAT",          rate: 5,   name: "VAT (5%)",          platformCollects: true,  invoiceRequired: true,  appliesOnlineServices: true, appliesHomeTuition: true  },
    { countryCode: "GB", taxType: "VAT",          rate: 20,  name: "VAT (20%)",         platformCollects: true,  invoiceRequired: true,  appliesOnlineServices: true, appliesHomeTuition: true  },
    { countryCode: "AU", taxType: "GST",          rate: 10,  name: "GST (10%)",         platformCollects: true,  invoiceRequired: true,  appliesOnlineServices: true, appliesHomeTuition: true  },
    { countryCode: "CA", taxType: "GST",          rate: 5,   name: "GST (5%)",          platformCollects: true,  invoiceRequired: true,  appliesOnlineServices: true, appliesHomeTuition: false },
    { countryCode: "IN", taxType: "GST",          rate: 18,  name: "GST (18%)",         platformCollects: true,  invoiceRequired: true,  appliesOnlineServices: true, appliesHomeTuition: false },
    { countryCode: "SA", taxType: "VAT",          rate: 15,  name: "VAT (15%)",         platformCollects: true,  invoiceRequired: true,  appliesOnlineServices: true, appliesHomeTuition: true  },
    { countryCode: "US", taxType: "service_tax",  rate: 0,   name: "No Federal Tax",    platformCollects: false, invoiceRequired: false, appliesOnlineServices: false, appliesHomeTuition: false },
  ];

  for (const cfg of configs) {
    await TaxConfig.findOneAndUpdate(
      { countryCode: cfg.countryCode },
      { $setOnInsert: { ...cfg, isActive: true } },
      { upsert: true, new: true }
    );
  }

  console.log("[TaxConfig] Seeded default tax configs for", configs.length, "countries.");
}

// Alias kept for backward compatibility with controllers that import this name.
export { resolveMarketplaceFees as calculateMarketplaceFees };
