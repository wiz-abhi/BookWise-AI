import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import Queue from 'bull';
import { downloadFile } from './storage.service';
import { parseDocument } from './parser.service';
import { chunkDocument, chunkForEmbedding } from './chunking.service';
import { countPassageTokens, generateEmbeddingBatch, type EmbeddingModel } from './embedding.service';
import { query, transaction } from '../db';
import { extractCharacters } from './character.service';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const ingestionQueue = new Queue('book-ingestion', redisUrl, {
    redis: {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        tls: redisUrl.startsWith('rediss://') ? {} : undefined,
    },
});

export interface IngestionJob {
    attempt?: number;
    jobId: string;
    bookId: string;
    fileUri: string;
    fileType: string;
}

async function within<T>(operation: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Operation timed out')), ms);
    });
    try {
        return await Promise.race([operation, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

export async function assertIngestionReady(): Promise<void> {
    await within(ingestionQueue.isReady().then(() => ingestionQueue.client.ping()), 3_000);
}

// Operators can slow down five-request Gemini batches without changing
// pacing for local embeddings. This is a per-worker delay, not a quota API.
export function geminiBatchDelayMs(raw = process.env.BOOKWISE_GEMINI_BATCH_DELAY_MS): number {
    const value = Number(raw);
    return raw && /^\d+$/.test(raw) && Number.isInteger(value) && value >= 500 && value <= 60_000
        ? value : 500;
}

export const QUEUE_UNAVAILABLE = 'Book processing is temporarily unavailable. Please try again later.';

export async function enqueueIngestion(data: IngestionJob): Promise<void> {
    try {
        await within(ingestionQueue.add(data, {
            // A completed/failed Bull record may still exist for the previous attempt.
            jobId: data.attempt ? data.jobId + '-' + data.attempt : data.jobId,
            removeOnComplete: true,
            removeOnFail: 100,
        }), 8_000);
    } catch {
        // Redis may have accepted the command before the client timed out.
        // Never overwrite a worker's claim. A late delivery cannot claim a
        // failed row, so the caller receives one definitive outcome.
        const failure = await query(
            `UPDATE ingestion_jobs SET status = 'failed', error_message = $2, updated_at = NOW()
             WHERE id = $1 AND status = 'pending' AND attempt = $3 RETURNING id`,
            [data.jobId, QUEUE_UNAVAILABLE, data.attempt ?? 0]
        );
        if (failure.rowCount) throw new Error(QUEUE_UNAVAILABLE);
    }
}

// A new manual attempt fences off failed Bull events; a new run ID also
// fences off an earlier worker after a stalled-job redelivery.
export async function processIngestion(data: IngestionJob, runId = randomUUID()): Promise<void> {
    const { jobId, bookId, attempt = 0 } = data;
    let retryable = true;
    let claimed = false;
    let message = 'Could not read the uploaded file.';

    async function lockRun(client: PoolClient, model: EmbeddingModel) {
        const current = await client.query(
            `SELECT j.checkpoint_key FROM ingestion_jobs j JOIN books b ON b.id = j.book_id
             WHERE j.id = $1 AND j.run_id = $2 AND j.status = 'processing' AND b.embedding_model = $3
               AND j.id = (SELECT id FROM ingestion_jobs WHERE book_id = j.book_id
                           ORDER BY created_at DESC, id DESC LIMIT 1)
             FOR UPDATE OF j, b`, [jobId, runId, model]
        );
        if (!current.rowCount) throw new Error('Job is no longer active');
        return current.rows[0];
    }

    async function progress(value: number) {
        const result = await query(
            `UPDATE ingestion_jobs SET progress = $3, updated_at = NOW()
             WHERE id = $1 AND run_id = $2 AND status = 'processing'`, [jobId, runId, value]
        );
        if (!result.rowCount) throw new Error('Job is no longer active');
    }

    try {
        const claim = await query(
            `UPDATE ingestion_jobs SET status = 'processing', run_id = $4, updated_at = NOW()
             FROM books b WHERE ingestion_jobs.id = $1 AND ingestion_jobs.book_id = $2
               AND b.id = ingestion_jobs.book_id AND ingestion_jobs.attempt = $3
               AND ingestion_jobs.status IN ('pending', 'processing')
               AND ingestion_jobs.id = (SELECT id FROM ingestion_jobs WHERE book_id = b.id
                                        ORDER BY created_at DESC, id DESC LIMIT 1)
             RETURNING b.embedding_model, b.file_uri, b.file_type`,
            [jobId, bookId, attempt, runId]
        );
        if (!claim.rowCount) return;
        claimed = true;
        // Use DB metadata, never the worker's current env or a queue-supplied URI.
        const book = claim.rows[0];
        const model: EmbeddingModel = book.embedding_model;
        const local = model === 'multilingual-e5-small';
        if (!local && model !== 'gemini-embedding-001') throw new Error('Unsupported embedding model');
        const buffer = await downloadFile(book.file_uri);
        await progress(10);
        const doc = await parseDocument(buffer, book.file_type).catch(error => {
            // Retrying a corrupt, unsupported or scanned source will not fix it.
            retryable = false;
            message = error.message;
            throw error;
        });
        await progress(30);
        message = 'Could not prepare the book for indexing. Please try again later.';
        const chunks = local ? await chunkForEmbedding(doc.pages, countPassageTokens) : chunkDocument(doc.pages);
        if (!chunks.length) {
            retryable = false;
            message = 'No searchable text was found in this book.';
            throw new Error(message);
        }

        // Version this key whenever document embedding semantics change.
        // Hash actual chunk boundaries too: a parser update may change output
        // even when the upstream object and embedding dimensions are unchanged.
        const hash = createHash('sha256').update('bookwise-index-v1:').update(model).update(buffer);
        for (const chunk of chunks) hash.update(JSON.stringify([chunk.page, chunk.chapter, chunk.text]));
        const checkpointKey = hash.digest('hex');
        let offset = 0;
        const progressAt = (n: number) => 50 + Math.floor(n / chunks.length * 40);
        await transaction(async client => {
            const run = await lockRun(client, model);
            if (run.checkpoint_key === checkpointKey) {
                const existing = await client.query(
                    `SELECT count(*)::int AS count, min(chunk_index) AS first, max(chunk_index) AS last,
                            bool_and(CASE WHEN $2 THEN embedding_local IS NOT NULL ELSE embedding IS NOT NULL END) AS valid
                     FROM ingestion_chunk_checkpoints WHERE job_id = $1`, [jobId, local]
                );
                const { count, first, last, valid } = existing.rows[0];
                if (valid && first === 0 && last === count - 1 && count <= chunks.length) offset = count;
            }
            if (!offset) await client.query('DELETE FROM ingestion_chunk_checkpoints WHERE job_id = $1', [jobId]);
            await client.query(
                `UPDATE ingestion_jobs SET total_chunks = $2, progress = $3, checkpoint_key = $4, updated_at = NOW()
                 WHERE id = $1`, [jobId, chunks.length, progressAt(offset), checkpointKey]
            );
        });

        const batchSize = local ? 8 : 5;
        const delayMs = local ? 0 : geminiBatchDelayMs();
        // A fixed backoff, not an estimate of the API project's quota.
        // The runtime bounds Gemini 429 retries; failed runs are never auto-looped.
        for (let i = offset; i < chunks.length; i += batchSize) {
            if (delayMs && i > offset) await new Promise(resolve => setTimeout(resolve, delayMs));
            message = 'Could not generate the book index. Please try again later.';
            const batch = chunks.slice(i, i + batchSize);
            const vectors = await generateEmbeddingBatch(batch.map(c => c.text), model).catch(error => {
                if (error.message?.startsWith('Embedding quota')) message = error.message;
                throw error;
            });
            if (vectors.length !== batch.length || vectors.some(v =>
                v.length !== (local ? 384 : 768) || !v.every(Number.isFinite))) {
                throw new Error('Invalid embedding batch');
            }
            message = 'Could not save indexing progress. Please try again later.';
            const rows = batch.map((chunk, n) => ({
                chapter: chunk.chapter, page: chunk.page, chunk_index: chunk.chunkIndex,
                body: chunk.text, vector_data: JSON.stringify(vectors[n]), metadata: chunk.metadata || {},
            }));
            await transaction(async client => {
                await lockRun(client, model);
                await client.query(
                    `INSERT INTO ingestion_chunk_checkpoints
                        (job_id, chapter, page, chunk_index, text, embedding, embedding_local, metadata)
                     SELECT $1, chapter, page, chunk_index, body,
                           CASE WHEN NOT $3::boolean THEN vector_data::vector END,
                           CASE WHEN $3::boolean THEN vector_data::vector END, metadata
                     FROM jsonb_to_recordset($2::jsonb) AS r(
                         chapter text, page integer, chunk_index integer, body text, vector_data text, metadata jsonb
                     )`, [jobId, JSON.stringify(rows), local]
                );
                await client.query(
                    'UPDATE ingestion_jobs SET progress = $2, updated_at = NOW() WHERE id = $1',
                    [jobId, progressAt(i + batch.length)]
                );
            });
        }

        // Publish all passages atomically, without materializing all the vectors
        // again in the worker. Retain checkpoints until the job is marked ready.
        message = 'Could not save the book index. Please try again later.';
        await transaction(async client => {
            await lockRun(client, model);
            await client.query(
                `UPDATE books SET title = COALESCE(NULLIF(title, ''), $1), author = COALESCE(author, $2),
                    total_pages = $3, chapters = $4 WHERE id = $5`,
                [doc.metadata.title || 'Untitled', doc.metadata.author, doc.metadata.totalPages,
                    JSON.stringify(doc.pages.map(p => ({ page: p.pageNumber, chapter: p.chapter }))), bookId]
            );
            await client.query('DELETE FROM chunks WHERE book_id = $1', [bookId]);
            const published = await client.query(
                `INSERT INTO chunks (book_id, chapter, page, chunk_index, text, embedding, embedding_local, metadata)
                 SELECT $1, left(chapter, 255), page, chunk_index, text, embedding, embedding_local, metadata
                 FROM ingestion_chunk_checkpoints
                 WHERE job_id = $2 AND chunk_index >= 0 AND chunk_index < $3
                   AND (CASE WHEN $4::boolean THEN embedding_local IS NOT NULL ELSE embedding IS NOT NULL END)
                 ORDER BY chunk_index`, [bookId, jobId, chunks.length, local]
            );
            if (published.rowCount !== chunks.length) throw new Error('Incomplete staged index');
            await client.query(
                'UPDATE ingestion_jobs SET progress = 95, updated_at = NOW() WHERE id = $1', [jobId]
            );
        });

        try {
            await within(extractCharacters(bookId), 45_000);
        } catch {
            console.warn('Character extraction did not finish for job', jobId);
        }
        await transaction(async client => {
            await lockRun(client, model);
            await client.query('DELETE FROM ingestion_chunk_checkpoints WHERE job_id = $1', [jobId]);
            await client.query(
                `UPDATE ingestion_jobs SET status = 'completed', progress = 100, run_id = NULL, updated_at = NOW()
                 WHERE id = $1`, [jobId]
            );
        });
    } catch (error) {
        const failed = await query(
            `UPDATE ingestion_jobs SET status = 'failed', error_message = $1, updated_at = NOW(), run_id = NULL, retryable = $4
             WHERE id = $2 AND run_id = $3 AND status = 'processing'`, [message, jobId, runId, retryable]
        );
        // A claim failure still has to reach Bull's 'failed' listener. A
        // displaced worker, however, must not fail its replacement.
        if (!claimed || failed.rowCount) throw error;
    }
}

// 'failed' for an ordinary throw carries this same Bull Job object. A
// terminal stall instead arrives via Redis in a newly hydrated Job object.
const activeRuns = new WeakMap<object, string>();
ingestionQueue.process(job => {
    const runId = randomUUID();
    activeRuns.set(job, runId);
    return processIngestion(job.data, runId);
});
ingestionQueue.on('error', () => console.warn('Ingestion queue connection error'));
ingestionQueue.on('failed', (job, error) => {
    // Bull can fail a stalled job outside the worker's own try/catch.
    if (!job?.data?.jobId) return;
    const runId = activeRuns.get(job);
    const stalled = error?.message === 'job stalled more than allowable limit';
    if (!runId && !stalled) return;
    query(
        `UPDATE ingestion_jobs SET status = 'failed', error_message = $2, updated_at = NOW(), run_id = NULL
         WHERE id = $1 AND attempt = $3 AND status IN ('pending', 'processing')
           AND ($4::boolean OR run_id = $5 OR status = 'pending')`,
        [job.data.jobId, 'Book processing was interrupted. Please try again.', job.data.attempt ?? 0, stalled, runId ?? null]
    ).catch(() => console.error('Could not persist failed job', job.id));
});

export default ingestionQueue;
