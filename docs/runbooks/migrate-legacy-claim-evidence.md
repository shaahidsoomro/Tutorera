# Migrate legacy guarantee-claim evidence to private storage

Legacy attachments (`evidence.attachments[]` with a permanent `url`, API flag `legacy: true`) are public Cloudinary assets; anyone with the link can open them. This script copies each one to private (`authenticated`) storage and rewrites the DB record. Only `evidence.attachments[].url` ever held file URLs; the older `reason`/`details` fields never did (links a student typed into free text are not touched).

Script: `tutorera-backend/src/scripts/migrateLegacyClaimEvidence.ts`. Run from `tutorera-backend/` with `MONGO_URI` and the `CLOUDINARY_*` variables set (`.env` is loaded). Back up / snapshot the `guaranteeclaims` collection first.

## Steps
1. **Dry run** (default; writes nothing, no Cloudinary calls):
   `npm run migrate:legacy-claim-evidence` (or `npx ts-node src/scripts/migrateLegacyClaimEvidence.ts`)
   Prints counts and `claim=<id> attachment=<n> would_migrate|failed(code)`.
2. **Canary**: `npm run migrate:legacy-claim-evidence -- --apply --claim <claimId> --report canary.json`
3. **Batches**: `npm run migrate:legacy-claim-evidence -- --apply --limit 25 --report batch1.json`, repeat until the dry run reports 0.
4. **Verify**: as an admin, open a migrated claim's evidence (`GET /api/guarantee/claims/:id/evidence/:key/url` returns a signed URL, `legacy: false`). Confirm the report's `failed` count is 0 or understood.
5. **Optional, last**: once verified, `--apply --delete-public-original` removes the public originals of attachments migrated in that run.

## Behaviour
- Per attachment: download (<= 8 MB, PDF/JPEG/PNG/WebP, magic-byte check, `res.cloudinary.com` https only) -> private upload -> verify the private asset exists with the same size -> update DB (`private: true`, new `key`, `resourceType`, `format`, `url` removed, `migratedFromKey`, `migratedAt`) -> only then, if asked, delete the original.
- Any failure leaves the DB record and the public original untouched. Idempotent and resumable: private attachments are skipped; re-run to retry failures. Concurrency 2; 420/429/5xx are retried with backoff.
- Logs and the JSON report (`--report`, default `./legacy-claim-evidence-report-<ts>.json`, apply mode only) contain claim ids, attachment indexes and outcome codes, never URLs.
- Failure codes: `source_gone` (original already 404; nothing changed, investigate), `bad_content_type`/`bad_file_signature`/`too_large`/`empty`, `unsupported_url`, `upload_failed`, `verify_failed`/`verify_mismatch`, `db_update_conflict`/`db_update_failed`. The last two report `orphanPrivateKey`: a private copy was created but not linked; it is harmless and can be deleted by the operator, and a re-run makes a fresh copy.
- Exit code 2 if any attachment failed.

## Rollback
Without `--delete-public-original`, the public original still exists. To roll back an attachment, set its `key` back to `migratedFromKey`, `private` false and `url` to the original delivery URL (`https://res.cloudinary.com/<cloud>/<image|raw|video>/upload/<migratedFromKey>`), and unset `migratedFromKey`/`migratedAt`. After `--delete-public-original` there is no rollback except restoring from your DB snapshot plus Cloudinary backup, so use it only after step 4, and ideally after a few days of no complaints.
