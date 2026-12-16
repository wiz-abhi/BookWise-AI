import { Router, Request, Response } from 'express';
import { query } from '../db';
import { authenticateToken } from '../middleware/auth';
import { deleteFile, downloadFile } from '../services/storage.service';
import { parseDocument, PageContent } from '../services/parser.service';

const router = Router();

// Helper function to validate UUID format
function isValidUUID(str: string): boolean {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return uuidRegex.test(str);
}

/**
 * POST /api/user/memory
 * Save user memory (quotes, preferences, goals)
 */
router.post('/memory', authenticateToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.userId;
        const { bookId, quoteText, page, memoryType, metadata } = req.body;

        if (!userId || !memoryType) {
            return res.status(400).json({ error: 'userId and memoryType are required' });
        }

        // Validate UUIDs before inserting
        const validUserId = userId && isValidUUID(userId) ? userId : null;
        const validBookId = bookId && isValidUUID(bookId) ? bookId : null;

        if (!validUserId) {
            return res.status(400).json({ error: 'Valid UUID required for userId' });
        }

        const result = await query(
            `INSERT INTO user_memory (user_id, book_id, quote_text, page, memory_type, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, created_at`,
            [validUserId, validBookId, quoteText || null, page || null, memoryType, JSON.stringify(metadata || {})]
        );

        res.status(201).json({
            message: 'Memory saved successfully',
            memoryId: result.rows[0].id,
            createdAt: result.rows[0].created_at,
        });
    } catch (error: any) {
        console.error('Save memory error:', error);
        res.status(500).json({
            error: 'Failed to save memory',
            message: error.message,
        });
    }
});

/**
 * GET /api/book/:id/quotes
 * Get saved quotes for a book
 */
router.get('/:id/quotes', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { id: bookId } = req.params;
        const userId = req.user!.userId;
        if (!isValidUUID(bookId)) return res.status(400).json({ error: 'Invalid book ID.' });

        const sql = `
      SELECT um.id, um.quote_text, um.page, um.metadata, um.created_at,
             b.title as book_title, b.author
      FROM user_memory um
      JOIN books b ON um.book_id = b.id
      WHERE um.book_id = $1 AND um.user_id = $2 AND um.memory_type = 'quote'
      ORDER BY um.created_at DESC
    `;

        const result = await query(sql, [bookId, userId]);

        res.json({
            bookId,
            quotes: result.rows.map((row) => ({
                id: row.id,
                text: row.quote_text,
                page: row.page,
                metadata: row.metadata,
                bookTitle: row.book_title,
                author: row.author,
                createdAt: row.created_at,
            })),
        });
    } catch (error: any) {
        console.error('Get quotes error:', error);
        res.status(500).json({
            error: 'Failed to get quotes',
            message: error.message,
        });
    }
});

/**
 * GET /api/user/library
 * Get all books (public library) with ownership status
 */
router.get('/library', authenticateToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.userId;

        // Fetch ALL books, ordered by creation date
        const result = await query(
            `SELECT b.id, b.title, b.author, b.language, b.total_pages, b.file_type, b.uploaded_by, b.created_at,
                    COALESCE(latest.status, 'completed') AS ingestion_status,
                    CASE WHEN b.uploaded_by = $1 AND latest.status <> 'completed'
                         THEN latest.id END AS ingestion_job_id,
                    (SELECT count(*)::int FROM characters c WHERE c.book_id = b.id) AS character_count
               FROM books b
               LEFT JOIN LATERAL (
                   SELECT id, status FROM ingestion_jobs
                   WHERE book_id = b.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
               WHERE b.uploaded_by = $1 OR COALESCE(latest.status, 'completed') = 'completed'
               ORDER BY b.created_at DESC`,
            [userId]
        );

        res.json({
            books: result.rows.map((row) => ({
                id: row.id,
                title: row.title,
                author: row.author,
                language: row.language,
                fileType: row.file_type,
                totalPages: row.total_pages,
                createdAt: row.created_at,
                ingestionStatus: row.ingestion_status,
                ingestionJobId: row.ingestion_job_id ?? undefined,
                characterCount: row.character_count,
                isOwner: row.uploaded_by === userId || row.uploaded_by === null, // Allow deletion if owner or orphan
                uploadedBy: row.uploaded_by
            })),
        });
    } catch (error: any) {
        console.error('Get library error:', error);
        res.status(500).json({
            error: 'Failed to get library',
            message: error.message,
        });
    }
});

/**
 * DELETE /api/user/book/:id
 * Delete a book (only if owner)
 */
router.delete('/book/:id', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const userId = req.user!.userId;

        // Check ownership
        const bookResult = await query(
            'SELECT uploaded_by, file_uri FROM books WHERE id = $1',
            [id]
        );

        if (bookResult.rows.length === 0) {
            return res.status(404).json({ error: 'Book not found' });
        }

        const book = bookResult.rows[0];

        // Allow deletion if:
        // 1. User is the owner
        // 2. Book has no owner (uploaded_by is NULL)
        if (book.uploaded_by !== userId && book.uploaded_by !== null) {
            return res.status(403).json({ error: 'You do not have permission to delete this book' });
        }

        // Delete file from storage
        try {
            await deleteFile(book.file_uri);
        } catch (err) {
            console.error('Failed to delete file from storage:', err);
        }

        // Delete from database (CASCADE will handle chunks, memory, jobs)
        await query('DELETE FROM books WHERE id = $1', [id]);

        res.json({ message: 'Book deleted successfully' });
    } catch (error: any) {
        console.error('Delete book error:', error);
        res.status(500).json({
            error: 'Failed to delete book',
            message: error.message,
        });
    }
});

/**
 * GET /api/user/:userId/library
 * Get user's book library
 */
router.get('/:userId/library', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { userId } = req.params;

        // Validate userId is a UUID
        if (!isValidUUID(userId)) {
            return res.status(400).json({ error: 'Invalid user ID.' });
        }
        if (userId !== req.user!.userId) return res.status(403).json({ error: 'Library unavailable.' });

        const result = await query(
            `SELECT b.id, b.title, b.author, b.language, b.total_pages, b.file_type, b.created_at,
                    COALESCE(latest.status, 'completed') AS ingestion_status,
                    CASE WHEN b.uploaded_by = $1 AND latest.status <> 'completed'
                         THEN latest.id END AS ingestion_job_id,
                    (SELECT count(*)::int FROM characters c WHERE c.book_id = b.id) AS character_count
               FROM books b
               LEFT JOIN LATERAL (
                   SELECT id, status FROM ingestion_jobs
                   WHERE book_id = b.id ORDER BY created_at DESC, id DESC LIMIT 1
               ) latest ON true
               WHERE b.uploaded_by = $1 ORDER BY b.created_at DESC`,
            [userId]
        );

        res.json({
            books: result.rows.map((row) => ({
                id: row.id,
                title: row.title,
                author: row.author,
                language: row.language,
                fileType: row.file_type,
                totalPages: row.total_pages,
                createdAt: row.created_at,
                ingestionStatus: row.ingestion_status,
                ingestionJobId: row.ingestion_job_id ?? undefined,
                characterCount: row.character_count,
                isOwner: true,
                uploadedBy: userId,
            })),
        });
    } catch (error: any) {
        console.error('Get library error:', error);
        res.status(500).json({
            error: 'Failed to get library',
            message: error.message,
        });
    }
});


async function findReadableBook(id: string, userId: string) {
    return query(
        `SELECT b.file_uri, b.file_type, b.title FROM books b
         LEFT JOIN LATERAL (
             SELECT status FROM ingestion_jobs
             WHERE book_id = b.id ORDER BY created_at DESC, id DESC LIMIT 1
         ) latest ON true
         WHERE b.id = $1 AND (b.uploaded_by = $2 OR COALESCE(latest.status, 'completed') = 'completed')`,
        [id, userId]
    );
}

const readerCache = new Map<string, { pages: PageContent[]; bytes: number; expiresAt: number }>();
const readerInflight = new Map<string, Promise<PageContent[]>>();
const READER_TTL_MS = 5 * 60_000;
const READER_CACHE_BYTES = 16 * 1024 * 1024;
const READER_MAX_PARSES = 3;
const READER_MAX_ENTRIES = 16;

function readerPages(fileKey: string, type: 'epub' | 'txt'): Promise<PageContent[]> | undefined {
    const key = `${type}:${fileKey}`;
    const now = Date.now();
    for (const [entryKey, entry] of readerCache) {
        if (entry.expiresAt <= now) readerCache.delete(entryKey);
    }
    const cached = readerCache.get(key);
    if (cached) {
        readerCache.delete(key);
        readerCache.set(key, cached);
        return Promise.resolve(cached.pages);
    }
    const inflight = readerInflight.get(key);
    if (inflight) return inflight;
    if (readerInflight.size >= READER_MAX_PARSES) return undefined;

    const request = (async () => {
        const file = await downloadFile(fileKey);
        const document = await parseDocument(file, type);
        if (!document.pages.length || !document.pages.some(page => page.text.trim())) {
            throw new Error('The file has no readable text.');
        }
        const bytes = document.pages.reduce((size, page) => size + Buffer.byteLength(page.text), 0);
        if (bytes <= READER_CACHE_BYTES) {
            let cachedBytes = [...readerCache.values()].reduce((size, entry) => size + entry.bytes, 0);
            while (cachedBytes + bytes > READER_CACHE_BYTES || readerCache.size >= READER_MAX_ENTRIES) {
                const oldest = readerCache.keys().next().value;
                if (oldest === undefined) break;
                cachedBytes -= readerCache.get(oldest)!.bytes;
                readerCache.delete(oldest);
            }
            readerCache.set(key, { pages: document.pages, bytes, expiresAt: Date.now() + READER_TTL_MS });
        }
        return document.pages;
    })().finally(() => { readerInflight.delete(key); });
    readerInflight.set(key, request);
    return request;
}

/**
 * Serve the same plain-text EPUB chapters / TXT pages used for indexing.
 * Like the shared library, books are readable by signed-in members.
 */
router.get('/:id/pages/:page', authenticateToken, async (req: Request, res: Response) => {
    const { id, page: rawPage } = req.params;
    const page = Number(rawPage);
    if (!isValidUUID(id) || !/^\d+$/.test(rawPage) || !Number.isSafeInteger(page) || page < 1) {
        return res.status(400).json({ error: 'A valid book ID and page number are required.' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    try {
        const result = await findReadableBook(id, req.user!.userId);
        if (!result.rows.length) return res.status(404).json({ error: 'Book not found.' });
        const book = result.rows[0];
        const type = String(book.file_type).toLowerCase();
        if (type !== 'epub' && type !== 'txt') {
            return res.status(415).json({ error: 'This format uses the PDF reader.' });
        }
        const request = readerPages(book.file_uri, type);
        if (!request) {
            res.setHeader('Retry-After', '2');
            return res.status(503).json({ error: 'The reader is busy. Please try again.' });
        }
        let pages: PageContent[];
        try {
            pages = await request;
        } catch (error) {
            console.error('Could not prepare reader pages:', error instanceof Error ? error.message : 'unknown error');
            return res.status(422).json({ error: 'This book could not be opened as text. You can download the original.' });
        }
        const selected = pages.find(candidate => candidate.pageNumber === page);
        if (!selected) return res.status(404).json({ error: 'That page is not in this book.' });
        res.json({ text: selected.text, page, totalPages: pages.length });
    } catch (error) {
        console.error('Get reader page error:', error instanceof Error ? error.message : 'unknown error');
        res.status(500).json({ error: 'Failed to retrieve this page.' });
    }
});

/** Serve the original file to signed-in members of the shared library. */
router.get('/:id/file', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        if (!isValidUUID(id)) return res.status(400).json({ error: 'Invalid book ID.' });

        const result = await findReadableBook(id, req.user!.userId);
        if (!result.rows.length) return res.status(404).json({ error: 'Book not found.' });

        const book = result.rows[0];
        const type = String(book.file_type).toLowerCase();
        const types: Record<string, string> = { pdf: 'application/pdf', epub: 'application/epub+zip', txt: 'text/plain; charset=utf-8' };
        const extension = ['pdf', 'epub', 'txt'].includes(type) ? type : 'bin';
        const title = String(book.title || 'book').replace(/[^\w .-]/g, '_').slice(0, 100);
        const fileBuffer = await downloadFile(book.file_uri);

        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Type', types[extension] || 'application/octet-stream');
        res.setHeader('Content-Disposition', `${extension === 'pdf' ? 'inline' : 'attachment'}; filename="${title}.${extension}"`);
        res.send(fileBuffer);
    } catch (error) {
        console.error('Get book file error:', error instanceof Error ? error.message : 'unknown error');
        res.status(500).json({ error: 'Failed to retrieve book file.' });
    }
});

export default router;
