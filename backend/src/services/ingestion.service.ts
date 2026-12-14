import Queue from 'bull';
import { downloadFile } from './storage.service';
import { parseDocument } from './parser.service';
import { chunkDocument } from './chunking.service';
import { generateEmbeddings } from './embedding.service';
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

interface IngestionJob {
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

export const QUEUE_UNAVAILABLE = 'Book processing is temporarily unavailable. Please try again later.';

export async function enqueueIngestion(data: IngestionJob): Promise<void> {
    try {
        await within(ingestionQueue.add(data, {
            jobId: data.jobId,
            removeOnComplete: true,
            removeOnFail: 100,
        }), 8_000);
    } catch {
        // Redis may have accepted the command before the client timed out.
        // Never overwrite a worker's claim. A late delivery cannot claim a
        // failed row, so the caller receives one definitive outcome.
        const failure = await query(
            `UPDATE ingestion_jobs SET status = 'failed', error_message = $2, updated_at = NOW()
             WHERE id = $1 AND status = 'pending' RETURNING id`,
            [data.jobId, QUEUE_UNAVAILABLE]
        );
        if (failure.rowCount) throw new Error(QUEUE_UNAVAILABLE);
    }
}

async function progress(jobId: string, value: number): Promise<void> {
    await query(
        `UPDATE ingestion_jobs SET progress = $2, updated_at = NOW()
         WHERE id = $1 AND status = 'processing'`, [jobId, value]
    );
}

ingestionQueue.process(async job => {
    const { jobId, bookId, fileUri, fileType }: IngestionJob = job.data;
    let message = 'Could not read the uploaded file.';
    try {
        const claim = await query(
            `UPDATE ingestion_jobs SET status = 'processing', updated_at = NOW()
             WHERE id = $1 AND book_id = $2 AND status IN ('pending', 'processing') RETURNING id`,
            [jobId, bookId]
        );
        if (!claim.rowCount) return;

        const buffer = await downloadFile(fileUri);
        await progress(jobId, 10);
        const doc = await parseDocument(buffer, fileType).catch(error => {
            message = error.message;
            throw error;
        });
        await progress(jobId, 30);
        const chunks = chunkDocument(doc.pages, 400, 20);
        if (!chunks.length) {
            message = 'No searchable text was found in this book.';
            throw new Error(message);
        }

        await query(
            `UPDATE ingestion_jobs SET total_chunks = $2, progress = 50, updated_at = NOW() WHERE id = $1`,
            [jobId, chunks.length]
        );
        message = 'Could not generate the book index. Please try again later.';
        let previous = 50;
        const embeddings = await generateEmbeddings(chunks.map(c => c.text), async count => {
            const next = 50 + Math.floor(count / chunks.length * 30);
            if (next > previous) await progress(jobId, next);
            previous = next;
        }).catch(error => {
            if (error.message?.startsWith('Embedding quota')) message = error.message;
            throw error;
        });
        if (embeddings.length !== chunks.length) throw new Error('Incomplete embedding batch');

        // Publish book metadata and all chunks together. Replacing the index
        // also makes Bull redelivery after worker interruption idempotent.
        message = 'Could not save the book index. Please try again later.';
        await transaction(async client => {
            const current = await client.query(
                'SELECT status FROM ingestion_jobs WHERE id = $1 FOR UPDATE', [jobId]
            );
            if (current.rows[0]?.status !== 'processing') throw new Error('Job is no longer active');
            await client.query(
                `UPDATE books SET title = COALESCE(NULLIF(title, ''), $1), author = COALESCE(author, $2),
                    total_pages = $3, chapters = $4 WHERE id = $5`,
                [doc.metadata.title || 'Untitled', doc.metadata.author, doc.metadata.totalPages,
                    JSON.stringify(doc.pages.map(p => ({ page: p.pageNumber, chapter: p.chapter }))), bookId]
            );
            await client.query('DELETE FROM chunks WHERE book_id = $1', [bookId]);
            for (let i = 0; i < chunks.length; i += 100) {
                const rows = chunks.slice(i, i + 100).map((chunk, offset) => ({
                    chapter: chunk.chapter, page: chunk.page, chunk_index: chunk.chunkIndex,
                    body: chunk.text, embedding: JSON.stringify(embeddings[i + offset]),
                    metadata: chunk.metadata || {},
                }));
                await client.query(
                    `INSERT INTO chunks (book_id, chapter, page, chunk_index, text, embedding, metadata)
                     SELECT $1, chapter, page, chunk_index, body, embedding::vector, metadata
                     FROM jsonb_to_recordset($2::jsonb) AS r(
                        chapter text, page integer, chunk_index integer, body text, embedding text, metadata jsonb
                     )`, [bookId, JSON.stringify(rows)]
                );
            }
            await client.query(
                'UPDATE ingestion_jobs SET progress = 95, updated_at = NOW() WHERE id = $1', [jobId]
            );
        });

        // Character enrichment is optional. Bound the wait, but give the
        // immediate post-upload conversation a chance to see its cast.
        try {
            await within(extractCharacters(bookId), 45_000);
        } catch {
            console.warn('Character extraction did not finish for job', jobId);
        }
        await query(
            `UPDATE ingestion_jobs SET status = 'completed', progress = 100, updated_at = NOW()
             WHERE id = $1 AND status = 'processing'`, [jobId]
        );
    } catch (error) {
        await query(
            `UPDATE ingestion_jobs SET status = 'failed', error_message = $1, updated_at = NOW()
             WHERE id = $2 AND status IN ('pending', 'processing')`, [message, jobId]
        );
        throw error;
    }
});

ingestionQueue.on('error', () => console.warn('Ingestion queue connection error'));
ingestionQueue.on('failed', job => {
    // Bull can fail a stalled job outside the worker's own try/catch.
    if (!job?.data?.jobId) return;
    query(
        `UPDATE ingestion_jobs SET status = 'failed', error_message = $2, updated_at = NOW()
         WHERE id = $1 AND status IN ('pending', 'processing')`,
        [job.data.jobId, 'Book processing was interrupted. Please try again.']
    ).catch(() => console.error('Could not persist failed job', job.id));
});

export default ingestionQueue;
