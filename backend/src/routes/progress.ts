import { Router, Request, Response } from 'express';
import { query } from '../db';
import { authenticateToken } from '../middleware/auth';
import { updateProgress, getProgress, getAllProgress } from '../services/progress.service';

const router = Router();

// Helper function to validate UUID format
function isValidUUID(str: string): boolean {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return typeof str === 'string' && uuidRegex.test(str);
}

/**
 * POST /api/progress
 * Update reading progress
 */
router.post('/', authenticateToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.userId;
        const { bookId, page, totalPages } = req.body;

        if (!bookId || page === undefined) {
            return res.status(400).json({ error: 'bookId and page are required' });
        }

        if (!isValidUUID(bookId)) {
            return res.status(400).json({ error: 'Invalid bookId format' });
        }

        const validPage = (n: number) => Number.isInteger(n) && n >= 1 && n <= 2147483647;
        if (!validPage(page) || (totalPages != null && (!validPage(totalPages) || page > totalPages))) {
            return res.status(400).json({ error: 'Invalid page or totalPages' });
        }
        const book = await query('SELECT total_pages FROM books WHERE id = $1', [bookId]);
        if (!book.rows.length) return res.status(404).json({ error: 'Book not found' });
        const knownTotal = book.rows[0].total_pages;
        if (knownTotal > 0 && page > knownTotal) {
            return res.status(400).json({ error: 'Page exceeds book length' });
        }
        await updateProgress(userId, bookId, page, knownTotal > 0 ? knownTotal : totalPages);

        res.json({ message: 'Progress updated', page });
    } catch (error: any) {
        console.error('Update progress error:', error);
        res.status(500).json({ error: 'Failed to update progress' });
    }
});

/**
 * GET /api/progress/:bookId
 * Get reading progress for a specific book
 */
router.get('/:bookId', authenticateToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.userId;
        const { bookId } = req.params;

        if (!isValidUUID(bookId)) {
            return res.status(400).json({ error: 'Invalid bookId format' });
        }

        const progress = await getProgress(userId, bookId);

        res.json({ progress });
    } catch (error: any) {
        console.error('Get progress error:', error);
        res.status(500).json({ error: 'Failed to get progress' });
    }
});

/**
 * GET /api/progress
 * Get all reading progress for the authenticated user
 */
router.get('/', authenticateToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.userId;
        const progress = await getAllProgress(userId);
        res.json({ progress });
    } catch (error: any) {
        console.error('Get all progress error:', error);
        res.status(500).json({ error: 'Failed to get progress' });
    }
});

export default router;
