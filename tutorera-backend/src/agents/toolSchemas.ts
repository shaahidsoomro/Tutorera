import { z } from "zod";

export const baseInput = z
  .object({
    country: z.string().trim().min(2).max(8).optional(),
    curriculum: z.string().trim().max(100).optional(),
    subject: z.string().trim().max(100).optional(),
    periodDays: z.number().int().min(1).max(365).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const statusInput = baseInput.extend({
  status: z.string().trim().min(1).max(50).optional(),
}).strict();

export const policySearchInput = z
  .object({
    query: z.string().trim().min(1).max(500),
    country: z.string().trim().min(2).max(8).optional(),
    audience: z.enum(["public", "operations", "finance", "compliance", "admin"]).optional(),
    sensitivity: z.enum(["public", "internal", "restricted"]).optional(),
    type: z.enum(["policy", "sop", "compliance", "regulation"]).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

export const toolOutputSchema = z.object({
  findings: z.unknown(),
  metrics: z.record(z.string(), z.number()).optional(),
  recordCount: z.number().int().min(0),
  dataFreshness: z.object({
    source: z.string(),
    asOf: z.string(),
    stalenessSeconds: z.number().int().min(0),
    status: z.enum(["realtime", "cached", "stale"]),
  }),
  limitations: z.array(z.string()),
  warnings: z.array(z.string()).optional(),
});
