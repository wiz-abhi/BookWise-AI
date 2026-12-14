-- Before mode-specific chat, generic threads had no book or character.
-- Migration 002 assigned 'companion' even to those pre-existing threads.
UPDATE public.conversations
SET mode = 'legacy_chat'
WHERE book_id IS NULL AND character_id IS NULL
  AND (mode IS NULL OR mode = 'companion');

-- Latest job per book; UUID provides deterministic ordering on tied timestamps.
CREATE INDEX IF NOT EXISTS idx_ingestion_jobs_latest_by_book
  ON public.ingestion_jobs (book_id, created_at DESC, id DESC);
