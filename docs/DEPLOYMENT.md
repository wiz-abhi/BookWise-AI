# BookWise database and release checklist

## Before deploying

1. Target a dedicated PostgreSQL database using the `public` schema. The migration role needs permission to create tables and indexes, alter the existing tables and install pgvector (`vector`) if it is not already installed.
2. Check the target database **and branch** before changing anything. Set `DATABASE_URL` with TLS for remote connections, preferably a direct URL for the migration job. Exported environment variables override `backend/.env`, which overrides the root `.env`. Avoid duplicate settings.
3. For existing installations, take and verify a restorable backup or branch snapshot. Rehearse the upgrade on a copy. Stop writers and queue workers in a maintenance window: converting a UUID primary key may take an exclusive table lock and rewrite rows.
4. Install backend dependencies including development dependencies (`tsx`), and retain the source SQL files in the migration job. From the checkout root:

   ```sh
   npm --prefix backend ci --include=dev
   npm --prefix backend run migrate
   npm --prefix backend run migrate  # verification: Database is up to date.
   ```

The build and server do **not** apply schema changes. Run migrations separately before releasing the backend or workers. No automatic deployment is configured by these steps.

## What runs

- Version 000 (`backend/src/db/schema.sql`) creates the pgvector-backed core schema if missing. It is **not** the complete installation.
- Version 001 upgrades legacy UUID conversation IDs in place; existing string IDs are preserved. It does not drop conversations or their dependent objects. Data already lost to a previous destructive migration must be restored from backup.
- Version 002 adds characters, reading progress, mode and conversation links. Existing compatible tables are adopted; no records are replaced.
- Version 003 labels old bookless, characterless generic conversations with a null or default companion mode as `legacy_chat` and adds an index for the latest ingestion job per book. It leaves book-linked and character-linked conversations unchanged.

- Version 004 adds resumable ingestion checkpoints and preserves existing Gemini vectors. Its original additive columns are retained so existing migration checksums and previously stored indexes remain intact. Current uploads and retrieval use Gemini only. See [large-book indexing](BOOK_INDEXING.md).

The runner checks the expected schema, takes a transaction-scoped advisory lock, and records each applied file and SHA-256 checksum in `public.bookwise_migrations`. One transaction covers all pending SQL, ledger updates and final validation. Never edit or renumber applied migrations: add the next sequential `NNN_description.sql` in `backend/src/db/migrations`. Keep SQL transactional and omit transaction control statements.

## Verification and recovery

- Inspect versions without exposing user data: `SELECT version, filename, applied_at FROM public.bookwise_migrations ORDER BY version;`. Confirm existing conversation counts and representative IDs match the pre-upgrade copy.
- For a lock timeout, stop competing migrations or active writers before retrying. For missing core tables, mismatched types, dependent foreign keys or a checksum mismatch, stop and compare against the backup and the original release. Do not delete the ledger, rerun older destructive SQL, or remove dependencies to force an upgrade. An incompatible custom schema needs a reviewed migration.
- After a connection interruption, check the ledger before retrying; a committed transaction may not have returned its response. If an already committed change must be reversed, restore the verified snapshot in isolation and validate it before switching traffic.
- Set the server's stable random `JWT_SECRET` (at least 32 characters), Gemini key, Redis URL, storage and allowed frontend origin using private environment variables. Only the frontend API base URL is public. Keep local uploads on persistent storage or configure private B2 storage.
- Start the server and check `GET /health` for liveness and `GET /ready` for database/schema and Redis readiness. Smoke-test a signed-in upload, ingestion status, reading progress and conversation reload before resuming normal traffic.
