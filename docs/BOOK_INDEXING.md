# Large-book indexing on Vercel and Render

The Node backend uses Gemini for both new embeddings and retrieval. There is no local model, downloadable model weight, native model runtime, or embedding provider selector to configure. The Vercel frontend only displays upload and indexing progress.

1. Follow [DEPLOYMENT.md](DEPLOYMENT.md) and run the database migration on staging before releasing the new backend.
2. Use persistent object storage for originals, PostgreSQL for checkpoints, and Redis for the queue. [Render Free](https://render.com/docs/free) sleeps after inactivity and does not preserve local files across restarts. Do not assume jobs always continue while the web service sleeps.
3. Upload a large **searchable** PDF, EPUB or TXT and monitor progress from the library. Image-only PDFs still need OCR. The complete index is published together; a partial book is not searchable.
4. If a retryable job stops, the uploader can open **Check indexing → Resume indexing** from the library without uploading again. Completed batches are reused when the file and chunk boundaries are unchanged.
5. Set `BOOKWISE_GEMINI_BATCH_DELAY_MS` on the backend if needed. It controls the gap between groups of up to five requests (500–60,000 ms; default 500). Use the active Gemini project quota as a guide: slowing down helps with per-minute limits, not an exhausted daily quota. This is per-worker pacing, not a shared quota limiter.

A restart can resume via Bull when Redis retains its job. If Redis loses a job, or the service stops between recording a pending job and adding it to Bull, an operator must verify there is no active delivery before recovering an orphan. Partial checkpoint rows are removed after successful publication or when the owning job is deleted.

Migration 004 remains unchanged for databases that already applied it. If a staging book was indexed with the removed experimental model, re-upload the original to index it with Gemini. Those old experimental rows are retained but not searched. Existing Gemini books require no re-index.
