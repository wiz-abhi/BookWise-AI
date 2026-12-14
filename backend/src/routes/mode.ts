import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth';
import { getBookCharacters, getCharacterById } from '../services/character.service';
import { getProgress } from '../services/progress.service';
import { getModePrompt, ExperienceMode } from '../services/prompts.service';
import { searchAndRerank } from '../services/vectordb.service';
import { generateStructuredResponseStream, Citation } from '../services/llm.service';
import { query } from '../db';

const router = Router();

function isValidUUID(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function getBook(bookId: string) {
    const result = await query(
        `SELECT title, author, total_pages,
                (SELECT status FROM ingestion_jobs WHERE book_id = books.id
                 ORDER BY created_at DESC, id DESC LIMIT 1) AS ingestion_status
         FROM books WHERE id = $1`,
        [bookId]
    );
    return result.rows[0];
}

router.get('/characters/:bookId', authenticateToken, async (req: Request, res: Response) => {
    try {
        const { bookId } = req.params;
        if (!isValidUUID(bookId)) return res.status(400).json({ error: 'Invalid bookId' });
        const book = await getBook(bookId);
        if (!book) return res.status(404).json({ error: 'Book not found' });
        if (book.ingestion_status && book.ingestion_status !== 'completed') {
            const status = book.ingestion_status === 'failed' ? 'unavailable' : 'pending';
            return res.json({ characters: [], status });
        }
        const characters = await getBookCharacters(bookId);
        res.json({ characters, status: characters.length ? 'ready' : 'empty' });
    } catch {
        res.status(500).json({ error: 'Failed to get characters' });
    }
});

interface Turn {
    role: 'user' | 'assistant';
    content: string;
    maxPage?: number;
}

function recentHistory(messages: unknown, maxPage?: number): string {
    if (!Array.isArray(messages)) return '';
    // Legacy Companion turns have no page provenance. Never replay them or later
    // turns after a reader rewinds, even when the same conversation ID is used.
    return messages.filter(m =>
        (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' &&
        (maxPage === undefined || (Number.isInteger(m.maxPage) && m.maxPage > 0 && m.maxPage <= maxPage))
    ).slice(-6).map(m => `${m.role}: ${m.content}`).join('\n');
}

function writeEvent(res: Response, event: object) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function modeHandler(mode: ExperienceMode) {
    return async (req: Request, res: Response) => {
        try {
            const userId = req.user!.userId;
            const body = req.body ?? {};
            const companion = mode === 'companion';
            const singleCharacter = !companion && mode !== 'multi_pov';
            const userQuery = mode === 'multi_pov' ? body.sceneDescription :
                mode === 'what_if' ? body.scenario :
                mode === 'motive_decoder' ? body.action || body.query || 'Why did this character do what they did?' :
                body.query;
            if (!isValidUUID(body.bookId) || typeof userQuery !== 'string' || !userQuery.trim()) {
                return res.status(400).json({ error: 'A valid book and question are required' });
            }
            const bookId = body.bookId.toLowerCase();
            if (singleCharacter && !isValidUUID(body.characterId)) {
                return res.status(400).json({ error: 'A valid character is required' });
            }
            const characterId = singleCharacter ? body.characterId.toLowerCase() : null;
            let characterIds: string[] | undefined;
            if (mode === 'multi_pov') {
                const ids = body.characterIds;
                if (!Array.isArray(ids) || ids.length < 2 || ids.length > 4 || !ids.every(isValidUUID)) {
                    return res.status(400).json({ error: 'Select 2–4 characters' });
                }
                characterIds = ids.map(id => id.toLowerCase());
                if (new Set(characterIds).size !== ids.length) {
                    return res.status(400).json({ error: 'Select distinct characters' });
                }
            }
            const conversationId = companion || mode === 'character_voice' ? body.conversationId : null;
            if (conversationId != null && (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 255)) {
                return res.status(400).json({ error: 'Invalid conversationId' });
            }
            if (companion && body.maxPage !== undefined && (!Number.isSafeInteger(body.maxPage) || body.maxPage < 1)) {
                return res.status(400).json({ error: 'Invalid page limit' });
            }

            const book = await getBook(bookId);
            if (!book) return res.status(404).json({ error: 'Book not found' });
            if (book.ingestion_status && book.ingestion_status !== 'completed') {
                return res.status(409).json({ error: 'Book is not ready' });
            }
            const character = characterId ? await getCharacterById(characterId, bookId) : undefined;
            const characters = characterIds
                ? (await getBookCharacters(bookId)).filter(c => characterIds!.includes(c.id))
                : undefined;
            if ((characterId && !character) || (characterIds && characters?.length !== characterIds.length)) {
                return res.status(400).json({ error: 'Character not found in this book' });
            }

            let currentPage: number | undefined;
            let totalPages: number | undefined;
            if (companion) {
                const progress = await getProgress(userId, bookId);
                totalPages = book.total_pages > 0 ? book.total_pages : progress.totalPages ?? undefined;
                // Client may only narrow the server limit (e.g. another tab has advanced).
                currentPage = Math.min(progress.currentPage, totalPages ?? Infinity, body.maxPage ?? Infinity);
            }

            const scope = [conversationId, userId, bookId, mode, characterId];
            let history = '';
            if (conversationId) {
                // Reserve the ID before streaming so even concurrent first requests cannot
                // attach to a different reader, book, mode, or character.
                await query(
                    `INSERT INTO conversations (id, user_id, book_id, mode, character_id, messages)
                     VALUES ($1, $2, $3, $4, $5, '[]'::jsonb) ON CONFLICT (id) DO NOTHING`,
                    scope
                );
                const saved = await query(
                    `SELECT messages FROM conversations
                     WHERE id = $1 AND user_id = $2 AND book_id = $3 AND mode = $4
                     AND character_id IS NOT DISTINCT FROM $5::uuid`,
                    scope
                );
                if (!saved.rows.length) return res.status(409).json({ error: 'Start a new conversation' });
                history = recentHistory(saved.rows[0].messages, currentPage);
            }

            let prompt = getModePrompt(mode, {
                bookTitle: book.title, bookAuthor: book.author, currentPage, totalPages,
                character: character ?? undefined, characters,
                sceneDescription: mode === 'multi_pov' ? userQuery : undefined,
                action: mode === 'motive_decoder' ? userQuery : undefined,
                scenario: mode === 'what_if' ? userQuery : undefined,
            });
            if (history) prompt += `\n\nRecent conversation:\n${history}`;

            const matches = await searchAndRerank(userQuery, {
                bookId, limit: 8, minSimilarity: 0.25, maxPage: currentPage,
            });
            const passages = matches.filter(r => r.bookId === bookId &&
                (currentPage === undefined || (r.page !== null && Number.isInteger(r.page) && r.page >= 1 && r.page <= currentPage))
            );
            const citations: Citation[] = passages.map(r => ({
                bookId: r.bookId, bookTitle: r.bookTitle, page: r.page,
                chapter: r.chapter, excerpt: r.text.substring(0, 250),
            }));
            const context = passages.map((r, i) => {
                const location = [r.page && `Page ${r.page}`, r.chapter].filter(Boolean).join(', ');
                return `[${i + 1}] From "${r.bookTitle}" (${location || 'unknown page'}):\n${r.text}`;
            }).join('\n---\n\n');

            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
            writeEvent(res, { type: 'metadata', citations, currentPage, totalPages });
            const send = (text: string) => writeEvent(res, { type: 'chunk', text });
            let answerText: string;
            if (companion && !passages.length) {
                answerText = `I couldn't find a matching passage through page ${currentPage}. Try naming a character or quoting a line you've read.`;
                send(answerText);
            } else {
                const response = await generateStructuredResponseStream(userQuery, context, citations, send, prompt);
                answerText = response.answerText;
            }

            if (conversationId) {
                const turns: Turn[] = [
                    { role: 'user', content: userQuery, maxPage: currentPage },
                    { role: 'assistant', content: answerText, maxPage: currentPage },
                ];
                const updated = await query(
                    `UPDATE conversations
                     SET messages = COALESCE(messages, '[]'::jsonb) || $6::jsonb, updated_at = NOW()
                     WHERE id = $1 AND user_id = $2 AND book_id = $3 AND mode = $4
                     AND character_id IS NOT DISTINCT FROM $5::uuid`,
                    [...scope, JSON.stringify(turns)], 1
                );
                if (updated.rowCount !== 1) throw new Error('Conversation unavailable');
            }
            writeEvent(res, { type: 'done' });
            res.end();
        } catch {
            const message = 'Could not complete this request. Please try again.';
            if (!res.headersSent) return res.status(500).json({ error: message });
            writeEvent(res, { type: 'error', message });
            res.end();
        }
    };
}

router.post('/companion', authenticateToken, modeHandler('companion'));
router.post('/character', authenticateToken, modeHandler('character_voice'));
router.post('/pov', authenticateToken, modeHandler('multi_pov'));
router.post('/motive', authenticateToken, modeHandler('motive_decoder'));
router.post('/whatif', authenticateToken, modeHandler('what_if'));

export default router;
