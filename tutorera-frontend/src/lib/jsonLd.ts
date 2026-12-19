/**
 * Serialize structured data for a `<script type="application/ld+json">` tag.
 *
 * JSON.stringify does not escape `<`, so any string containing `</script>`
 * (a tutor bio, a city slug from the URL, a subject name from the DB) would
 * close the tag early and let the rest run as HTML/JS. Escaping `<`, `>` and
 * `&` as unicode keeps the output valid JSON while making it inert in HTML.
 * U+2028/U+2029 are escaped too because some parsers treat them as newlines.
 */
export function toJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
