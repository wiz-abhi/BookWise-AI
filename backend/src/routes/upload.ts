import { Router, Request, Response } from 'express';
import multer from 'multer';
import { randomUUID } from 'crypto';
import { deleteFile, uploadFile } from '../services/storage.service';
import { query, transaction } from '../db';
import { assertIngestionReady, enqueueIngestion, QUEUE_UNAVAILABLE } from '../services/ingestion.service';
import { authenticateToken } from '../middleware/auth';

const router = Router();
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
        const language = req.body.language || 'en';
        fileUri = await uploadFile(buffer, originalname, userId);
        let createdAt: Date | undefined;
        await transaction(async client => {
            const book = await client.query(
                `INSERT INTO books (id, title, author, language, file_uri, file_type, file_size, uploaded_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING created_at`,
                [bookId, title, author, language, fileUri, fileType, size, userId]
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
            book: { id: bookId, title, author, createdAt },
            ingestionJobId: jobId,
        });
    } catch {
        if (fileUri && !recorded) {
            await deleteFile(fileUri).catch(() => console.warn('Upload cleanup failed for book', bookId));
        }
        const message = recorded ? QUEUE_UNAVAILABLE : 'Failed to save the uploaded book.';
        res.status(recorded ? 503 : 500).json({ error: message, message });
    }
});

router.get('/status/:jobId', authenticateToken, async (req: Request, res: Response) => {
    try {
        const result = await query(
            `SELECT j.id, j.book_id, j.status, j.progress, j.total_chunks, j.error_message, j.created_at, j.updated_at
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
            errorMessage: job.error_message,
            createdAt: job.created_at,
            updatedAt: job.updated_at,
        });
    } catch {
        res.status(500).json({ error: 'Failed to get ingestion status' });
    }
});

export default router;
