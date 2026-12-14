import { Router, Request, Response } from 'express';
import { ragQuery, ragQueryWithContext } from '../services/rag.service';
import { query } from '../db';
import { authenticateToken } from '../middleware/auth';

const router = Router();

// Helper function to validate UUID format
function isValidUUID(str: string): boolean {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return uuidRegex.test(str);
}

/**
 * POST /api/query
 * Perform a RAG query
 */
router.post('/', authenticateToken, async (req: Request, res: Response) => {
    try {
        const userId = req.user!.userId;
        const { query: userQuery, bookId, k, persona } = req.body;

        if (typeof userQuery !== 'string' || !userQuery.trim() || userQuery.length > 12_000) {
            return res.status(400).json({ error: 'Query is required' });
        }

        if (bookId !== undefined && (typeof bookId !== 'string' || !isValidUUID(bookId))) {
            return res.status(400).json({ error: 'Invalid book ID.' });
        }
        if (k !== undefined && (!Number.isInteger(k) || k < 1 || k > 20)) {
            return res.status(400).json({ error: 'k must be between 1 and 20.' });
        }

        // Get signed-in user memory/preferences
        let userMemory: string | undefined;
        if (userId && isValidUUID(userId)) {
            try {
                const memoryResult = await query(
                    `SELECT quote_text, memory_type, metadata 
             FROM user_memory 
             WHERE user_id = $1 
             ORDER BY created_at DESC 
             LIMIT 5`,
                    [userId]
                );

                if (memoryResult.rows.length > 0) {
                    userMemory = memoryResult.rows
                        .map((m) => `${m.memory_type}: ${m.quote_text || JSON.stringify(m.metadata)}`)
                        .join('; ');
                }
            } catch (error) {
                console.warn('Failed to fetch user memory:', error);
            }
        }

        // Perform RAG query
        const response = await ragQuery(userQuery, {
            bookId,
            userId,
            k: k || 5,
            persona: persona || 'friend',
            userMemory,
        });

        res.json({
            answer: response.answerText,
            citations: response.citations,
            confidence: response.confidence,
        });
    } catch (error: any) {
        console.error('Query error:', error);
        res.status(500).json({
            error: 'Failed to process query',
            message: error.message,
        });
    }
});

/**
 * POST /api/chat/:convId/message
 * Send a message in a conversation
 */
router.post('/:convId/message', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { convId } = req.params;
        const userId = req.user!.userId;
        const { message, bookId, persona } = req.body;

        if (typeof message !== 'string' || !message.trim() || message.length > 12_000) {
            return res.status(400).json({ error: 'Message is required' });
        }

        if (!convId || convId.length > 128
            || (bookId !== undefined && (typeof bookId !== 'string' || !isValidUUID(bookId)))) {
            return res.status(400).json({ error: 'Invalid conversation or book ID.' });
        }

        // Do not share histories between legacy chat and the reading modes.
        const convResult = await query(
            `SELECT messages FROM conversations
             WHERE id = $1 AND user_id = $2 AND mode = 'legacy_chat'
               AND book_id IS NOT DISTINCT FROM $3::uuid`,
            [convId, userId, bookId ?? null]
        );

        let messages: Array<{ role: string; content: string }> = [];

        if (convResult.rows.length > 0) {
            messages = convResult.rows[0].messages || [];
        }

        // Get user memory (only if valid UUID)
        let userMemory: string | undefined;
        if (userId && isValidUUID(userId)) {
            try {
                const memoryResult = await query(
                    `SELECT quote_text, memory_type FROM user_memory WHERE user_id = $1 LIMIT 5`,
                    [userId]
                );

                if (memoryResult.rows.length > 0) {
                    userMemory = memoryResult.rows
                        .map((m) => `${m.memory_type}: ${m.quote_text}`)
                        .join('; ');
                }
            } catch (error) {
                console.warn('Failed to fetch user memory:', error);
            }
        }

        // Perform RAG query with conversation context
        const response = await ragQueryWithContext(message, messages, {
            bookId,
            userId,
            persona: persona || 'friend',
            userMemory,
        });

        const turns = JSON.stringify([
            { role: 'user', content: message },
            { role: 'assistant', content: response.answerText },
        ]);
        const saved = await query(
            `INSERT INTO conversations (id, user_id, book_id, mode, messages, created_at, updated_at)
                 VALUES ($1, $2, $3, 'legacy_chat', $4::jsonb, NOW(), NOW())
             ON CONFLICT (id) DO UPDATE
                 SET messages = COALESCE(conversations.messages, '[]'::jsonb) || EXCLUDED.messages,
                     updated_at = NOW()
             WHERE conversations.user_id = EXCLUDED.user_id
               AND conversations.mode = 'legacy_chat'
               AND conversations.book_id IS NOT DISTINCT FROM EXCLUDED.book_id
             RETURNING id`,
            [convId, userId, bookId ?? null, turns]
        );
        if (!saved.rows.length) {
            return res.status(409).json({ error: 'Start a new conversation to continue.' });
        }

        res.json({
            conversationId: convId,
            message: {
                role: 'assistant',
                content: response.answerText,
                citations: response.citations,
                confidence: response.confidence,
            },
        });
    } catch (error: any) {
        console.error('Chat error:', error);
        res.status(500).json({
            error: 'Failed to process message',
            message: error.message,
        });
    }
});

/**
 * GET /api/chat/:convId
 * Get conversation history
 */
router.get('/:convId', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { convId } = req.params;

        const result = await query(
            `SELECT id, user_id, title, messages, created_at, updated_at
       FROM conversations
       WHERE id = $1 AND user_id = $2 AND mode = 'legacy_chat'`,
            [convId, req.user!.userId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Conversation not found' });
        }

        const conversation = result.rows[0];

        res.json({
            id: conversation.id,
            userId: conversation.user_id,
            title: conversation.title,
            messages: conversation.messages || [],
            createdAt: conversation.created_at,
            updatedAt: conversation.updated_at,
        });
    } catch (error: any) {
        console.error('Get conversation error:', error);
        res.status(500).json({
            error: 'Failed to get conversation',
            message: error.message,
        });
    }
});

export default router;
