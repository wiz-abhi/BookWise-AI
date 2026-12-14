-- Do not reinterpret any old vector as a local embedding. A book keeps
-- its original model even when the default for later uploads changes.
ALTER TABLE public.books
    ADD COLUMN embedding_model text NOT NULL DEFAULT 'gemini-embedding-001'
        CHECK (embedding_model IN ('gemini-embedding-001', 'multilingual-e5-small'));

ALTER TABLE public.chunks
    ADD COLUMN embedding_local vector(384),
    ADD CONSTRAINT chunks_single_embedding
        CHECK (embedding_local IS NULL OR embedding IS NULL);

-- Claim each execution separately; a late worker must not publish over a
-- newer retry. checkpoint_key fingerprints the source, chunker and model.
ALTER TABLE public.ingestion_jobs
    ADD COLUMN run_id uuid,
    ADD COLUMN attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    ADD COLUMN checkpoint_key text,
    ADD COLUMN retryable boolean NOT NULL DEFAULT true;

-- Staging is never joined into search. The worker publishes complete sets
-- transactionally, then deletes the checkpoint rows for this job.
CREATE TABLE public.ingestion_chunk_checkpoints (
    job_id uuid NOT NULL REFERENCES public.ingestion_jobs(id) ON DELETE CASCADE,
    chunk_index integer NOT NULL CHECK (chunk_index >= 0),
    page integer,
    chapter text,
    text text NOT NULL,
    metadata jsonb,
    embedding vector(768),
    embedding_local vector(384),
    PRIMARY KEY (job_id, chunk_index),
    CHECK ((embedding IS NULL) <> (embedding_local IS NULL))
);
