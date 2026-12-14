import { Router, Request, Response } from 'express';
import multer from 'multer';
import { randomUUID } from 'crypto';
import { deleteFile, uploadFile } from '../services/storage.service';
import { query, transaction } from '../db';
import { assertIngestionReady, enqueueIngestion, QUEUE_UNAVAILABLE } from '../services/ingestion.service';
import { configuredEmbeddingModel } from '../services/embedding.service';
import { authenticateToken } from '../middleware/auth';

const router = Router();
const validJobId = (id: unknown): id is string =>
    typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
}).single('file');

router.post('/', authenticateToken, (req, res, next) => {
    upload(req, res, error => {
        if (!error) return next();
        const tooLarge = error.code === 'LIMIT_FILE_SIZE';
        const message = tooLarge ? 'Files must be 100 MB or smaller.' : 'Invalid upload.';
        res.status(tooLarge ? 413 : 400).json({ error: message, message });
    });
}, async (req: Request, res: Response) => {
    if (!req.file?.size) {
        return res.status(400).json({ error: 'Empty file', message: 'Select a non-empty book.' });
    }
    const { originalname, buffer, size } = req.file;
    const fileType = originalname.match(/\.(pdf|epub|txt)$/i)?.[1].toLowerCase();
    if (!fileType) {
        return res.status(400).json({ error: 'Unsupported file', message: 'Select a PDF, EPUB or TXT file.' });
    }

    // Reject invalid model settings or known low-memory deployments before
    // writing an orphaned file or a job that can never start.
    let embeddingModel: ReturnType<typeof configuredEmbeddingModel>;
    try {
        embeddingModel = configuredEmbeddingModel();
    } catch {
        const message = 'Book indexing is unavailable. Please ask the administrator to check model settings.';
        return res.status(503).json({ error: message, message });
    }
    try {
        await assertIngestionReady();
    } catch {
        return res.status(503).json({ error: QUEUE_UNAVAILABLE, message: QUEUE_UNAVAILABLE });
    }

    const userId = req.user!.userId;
    const bookId = randomUUID();
    const jobId = randomUUID();
    let fileUri: string | undefined;
    let recorded = false;
    try {
        const title = req.body.title || originalname.replace(/\.[^/.]+$/, '');
        const author = req.body.author || null;
        const language = req.body.language || 'und';
        fileUri = await uploadFile(buffer, originalname, userId);
        let createdAt: Date | undefined;
        await transaction(async client => {
            const book = await client.query(
                `INSERT INTO books (id, title, author, language, file_uri, file_type, file_size, uploaded_by, embedding_model)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING created_at`,
                [bookId, title, author, language, fileUri, fileType, size, userId, embeddingModel]
            );
            createdAt = book.rows[0].created_at;
            await client.query(
                `INSERT INTO ingestion_jobs (id, book_id, status, progress) VALUES ($1, $2, 'pending', 0)`,
                [jobId, bookId]
            );
        });
        recorded = true;
        await enqueueIngestion({ jobId, bookId, fileUri, fileType });
        res.status(201).json({
            message: 'File uploaded successfully',
            book: { id: bookId, title, author, createdAt, embeddingModel },
            ingestionJobId: jobId,
        });
    } catch {
        if (fileUri && !recorded) {
            await deleteFile(fileUri).catch(() => console.warn('Upload cleanup failed for book', bookId));
        }
        const message = recorded ? QUEUE_UNAVAILABLE : 'Failed to save the uploaded book.';
        res.status(recorded ? 503 : 500).json({
            error: message, message, ...(recorded ? { ingestionJobId: jobId, book: { id: bookId } } : {}),
        });
    }
});

router.get('/status/:jobId', authenticateToken, async (req: Request, res: Response) => {
    if (!validJobId(req.params.jobId)) return res.status(400).json({ error: 'Invalid job ID' });
    try {
        const result = await query(
            `SELECT j.id, j.book_id, j.status, j.progress, j.total_chunks, j.error_message, j.created_at, j.updated_at,
                    b.embedding_model,
                    (SELECT COUNT(*)::integer FROM ingestion_chunk_checkpoints WHERE job_id = j.id) AS checkpointed,
                    (j.status = 'failed' AND j.retryable AND j.id = (SELECT id FROM ingestion_jobs WHERE book_id = b.id
                                                     ORDER BY created_at DESC, id DESC LIMIT 1)) AS can_resume
             FROM ingestion_jobs j JOIN books b ON b.id = j.book_id
             WHERE j.id = $1 AND b.uploaded_by = $2`,
            [req.params.jobId, req.user!.userId]
        );
        const job = result.rows[0];
        if (!job) return res.status(404).json({ error: 'Ingestion job not found' });
        res.json({
            jobId: job.id,
            bookId: job.book_id,
            status: job.status,
            progress: job.progress,
            totalChunks: job.total_chunks,
            checkpointedChunks: job.checkpointed,
            embeddingModel: job.embedding_model,
            canResume: job.can_resume,
            errorMessage: job.error_message,
            createdAt: job.created_at,
            updatedAt: job.updated_at,
        });
    } catch {
        res.status(500).json({ error: 'Failed to get ingestion status' });
    }
});

// Only the uploader can restart the latest failed job. The conditional
// UPDATE means concurrent clicks cannot enqueue two fresh generations.
router.post('/resume/:jobId', authenticateToken, async (req: Request, res: Response) => {
    const jobId = req.params.jobId;
    if (!validJobId(jobId)) return res.status(400).json({ error: 'Invalid job ID' });
    try {
        await assertIngestionReady();
    } catch {
        return res.status(503).json({ error: QUEUE_UNAVAILABLE, message: QUEUE_UNAVAILABLE });
    }
    try {
        const result = await query(
            `UPDATE ingestion_jobs AS j SET status = 'pending', run_id = NULL, error_message = NULL,
                attempt = j.attempt + 1, progress = 0, updated_at = NOW()
             FROM books b WHERE j.id = $1 AND b.id = j.book_id AND b.uploaded_by = $2
                AND j.status = 'failed' AND j.retryable
                AND j.id = (SELECT id FROM ingestion_jobs WHERE book_id = b.id
                            ORDER BY created_at DESC, id DESC LIMIT 1)
             RETURNING j.book_id, j.attempt, b.file_uri, b.file_type`, [jobId, req.user!.userId]
        );
        const job = result.rows[0];
        if (!job) return res.status(409).json({ error: 'This job cannot be resumed.' });
        try {
            await enqueueIngestion({
                jobId, bookId: job.book_id, attempt: job.attempt, fileUri: job.file_uri, fileType: job.file_type,
            });
        } catch {
            return res.status(503).json({ error: QUEUE_UNAVAILABLE, message: QUEUE_UNAVAILABLE });
        }
        res.status(202).json({ ingestionJobId: jobId, book: { id: job.book_id } });
    } catch {
        res.status(500).json({ error: 'Could not resume book processing.' });
    }
});

export default router;
