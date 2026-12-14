# BookWise stability update

## Before deploying

- Back up the production database or take a Neon branch snapshot. Test the upgrade first on a separate staging database. Make sure `DATABASE_URL` points at the intended database.
- Using Node 22.3 or newer, run `npm ci` and `npm --prefix backend ci`, then follow the migration and setup instructions in the README. Never use an old checkout's conversation migration.
- Set a stable, unique backend `JWT_SECRET`, the Redis URL, a Gemini API key, and persistent file storage. Configure the frontend API origin at build time and the corresponding frontend CORS origin on the backend.
- Deploy the backend and frontend together; the updated reader authenticates original-file requests and uses a new text-pages endpoint. Old clients that directly request reader files without a session must be refreshed after rollout.
- `/health` is liveness only. `/ready` checks the database schema and Redis. Neither proves Gemini access, storage or deployment-specific browser settings; verify those via a staged upload.

## What to smoke-test

1. Sign in, hard-refresh `/upload`, and process a short searchable two-page PDF. Verify that a sentence found only on page 2 cites page 2. Interrupt a status check briefly, then confirm polling recovers or offers a clear retry.
2. Upload a genuine EPUB and a TXT file. Check that their reader pages load as plain text without invoking the PDF viewer, and that the original remains downloadable. From the library, open another book and verify the title, file and saved progress all follow its URL.
3. Leave a book on a page past 1 and use Continue Reading. In Companion, confirm a new reader sees the page-1 boundary with no text from later pages. In Character Voice, switch characters and verify the conversation does not carry over.
4. Run all five chat modes. Confirm Motive and What-If display results, Multi-POV shows separate perspectives, and a failed stream shows a useful error rather than indefinite loading. Passage cards show retrieved material, not proof that every claim is grounded.
5. Check the signed-in shared library behavior with two staging accounts. Completed books remain shared; failed and processing books are visible in their uploader's library only.

## Known limits

- Image-only PDFs must be OCR'd before uploading. Existing book indexes aren't silently rebuilt: old PDF page citations can still reflect the old index. Use a fresh upload from the original to verify the corrected paging before deciding what to do with the old copy; deleting an old book removes its linked progress and chats.
- EPUB uses chapter-based pages and TXT uses 500-word sections. EPUB presents plain text instead of publisher styling.
- Chat content and progress safety are checked with local fixtures and mocks. This does not replace a staging test with the actual model, storage and database.
