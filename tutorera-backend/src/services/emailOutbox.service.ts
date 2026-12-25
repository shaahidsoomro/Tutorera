import EmailLog from "../models/EmailLog.model";
import EmailOutbox from "../models/EmailOutbox.model";
import { renderBrandedEmail } from "../utils/emailBrand";
export type OutboxEmail = { to: string; subject: string; html: string; preheader?: string; category?: string; userId?: string; eventType: string; templateId: string; relatedEntityType?: string; relatedEntityId?: string };
const retryDelayMs = (attempt: number) => Math.min(6 * 60 * 60 * 1000, 60_000 * 2 ** Math.max(0, attempt - 1));
async function sendWithSendPulse(job: { recipientEmail: string; subject: string; html: string; preheader?: string; category?: string; eventType: string }) {
  const brandedHtml = renderBrandedEmail({ subject: job.subject, html: job.html, preheader: job.preheader, category: job.category || job.eventType });
  const response = await fetch("https://api.sendpulse.com/smtp/emails", { method: "POST", headers: { Authorization: `Bearer ${process.env.SENDPULSE_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ email: { html: Buffer.from(brandedHtml, "utf8").toString("base64"), text: brandedHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), subject: job.subject, from: { email: process.env.SENDPULSE_FROM_EMAIL?.trim() || "noreply@tutorera.ac.pk", name: process.env.SENDPULSE_FROM_NAME?.trim() || "TUTORERA" }, to: [{ email: job.recipientEmail }], auto_plain_text: false } }) });
  const payload = await response.json().catch(() => ({})) as { result?: boolean; id?: string; message?: string; error?: string };
  if (!response.ok || payload.result === false) throw new Error(payload.message || payload.error || `SendPulse request failed with HTTP ${response.status}`);
  return payload.id;
}
export async function enqueueEmail(input: OutboxEmail) { const log = await EmailLog.create({ user: input.userId, eventType: input.eventType, templateId: input.templateId, recipientEmail: input.to, subject: input.subject, relatedEntityType: input.relatedEntityType, relatedEntityId: input.relatedEntityId, status: "queued", queuedAt: new Date() }); return EmailOutbox.create({ emailLog: log._id, recipientEmail: input.to, subject: input.subject, html: input.html, preheader: input.preheader, category: input.category, eventType: input.eventType, templateId: input.templateId }); }
/** Resolves true only when the provider accepted the message; false when the job was not claimable. Throws on provider failure. */
export async function deliverOutboxEmail(id: string): Promise<boolean> {
  const job = await EmailOutbox.findOneAndUpdate({ _id: id, status: "queued", nextAttemptAt: { $lte: new Date(Date.now() + 5000) } }, { $set: { status: "processing" }, $inc: { attempts: 1 } }, { returnDocument: "after" });
  if (!job) { console.warn(`[emailOutbox] job ${id} not found or not ready`); return false; }
  try { const providerMessageId = await sendWithSendPulse(job); await Promise.all([EmailOutbox.updateOne({ _id: job._id }, { $set: { status: "sent", sentAt: new Date() } }), EmailLog.updateOne({ _id: job.emailLog }, { $set: { status: "sent", sentAt: new Date(), providerMessageId } })]); return true; }
  catch (error) { const message = error instanceof Error ? error.message : "Unknown email provider error"; const retry = job.attempts < job.maxAttempts; await Promise.all([EmailOutbox.updateOne({ _id: job._id }, { $set: { status: retry ? "queued" : "failed", lastError: message, nextAttemptAt: new Date(Date.now() + retryDelayMs(job.attempts)) } }), EmailLog.updateOne({ _id: job.emailLog }, { $set: { status: "failed", failedAt: new Date(), bounceReason: message, retryCount: job.attempts } })]); throw error; }
}
/** Stop retrying a job whose caller rolled back the secret it carried (e.g. an OTP) so a dead code is never emailed later. */
export async function abandonOutboxEmail(id: string, reason: string): Promise<void> {
  await EmailOutbox.updateOne({ _id: id, status: { $in: ["queued", "processing"] } }, { $set: { status: "failed", lastError: reason } });
}
export async function processEmailOutbox(limit = 50) { const due = await EmailOutbox.find({ status: "queued", nextAttemptAt: { $lte: new Date() } }).sort({ nextAttemptAt: 1 }).limit(limit).select("_id").lean(); const results = await Promise.allSettled(due.map(job => deliverOutboxEmail(job._id.toString()))); return { attempted: due.length, sent: results.filter(item => item.status === "fulfilled").length, failed: results.filter(item => item.status === "rejected").length }; }
