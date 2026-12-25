// Collects Content-Security-Policy violation reports (audit F-j rollout).
// Reports end up in the Worker logs; nothing is stored. Bodies are size-capped.

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 8 * 1024;

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    if (raw.length <= MAX_BODY_BYTES) {
      const parsed = JSON.parse(raw) as Record<string, Record<string, unknown> | undefined>;
      const report = parsed["csp-report"] ?? parsed;
      console.warn("[csp-report]", {
        directive: report["violated-directive"] ?? report["effective-directive"],
        blocked: report["blocked-uri"],
        document: report["document-uri"],
        source: report["source-file"],
      });
    }
  } catch {
    // Malformed report: ignore.
  }
  return new Response(null, { status: 204 });
}
