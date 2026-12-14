import { query } from '../db';
import { generateEmbedding } from './embedding.service';

// Shared library: keep legacy books without jobs, but never retrieve a partial index.
const readyBook = `COALESCE((
    SELECT status FROM ingestion_jobs WHERE book_id = b.id
    ORDER BY created_at DESC, id DESC LIMIT 1
), 'completed') = 'completed'`;

export interface SearchResult {
    chunkId: string;
    bookId: string;
    bookTitle: string;
    author: string | null;
    page: number | null;
    chapter: string | null;
    text: string;
    similarity: number;
    metadata: Record<string, any>;
}

export interface SearchOptions {
    bookId?: string;
    limit?: number;
    minSimilarity?: number;
    maxPage?: number; // For companion mode — only search chunks up to this page
}

type Filters = SearchOptions & { author?: string; minPage?: number };

// Deliberately exclude indexes built by an experimental provider. Preserve
// the old rows for rollback without comparing them in Gemini's vector space.
const readyGeminiBook = `b.embedding_model = 'gemini-embedding-001' AND ${readyBook}`;

async function hasReadyBook(options: Filters): Promise<boolean> {
    const params: string[] = [];
    let sql = `SELECT 1 FROM books b WHERE ${readyGeminiBook}`;
    if (options.bookId) sql += ` AND b.id = $${params.push(options.bookId)}`;
    if (options.author) sql += ` AND b.author ILIKE $${params.push('%' + options.author + '%')}`;
    return (await query(sql + ' LIMIT 1', params)).rows.length > 0;
}

async function searchGemini(vector: number[], options: Filters, limit: number): Promise<SearchResult[]> {
    const { bookId, author, minPage, maxPage, minSimilarity = 0.5 } = options;
    if (vector.length !== 768 || !vector.every(Number.isFinite)) {
        throw new Error('Unexpected query embedding.');
    }
    const distance = '(c.embedding <=> $1::vector)';
    let sql = `
        SELECT c.id AS chunk_id, c.book_id, b.title AS book_title, b.author,
               c.page, c.chapter, c.text, c.metadata, 1 - ${distance} AS similarity
        FROM chunks c JOIN books b ON c.book_id = b.id
        WHERE c.embedding IS NOT NULL AND ${readyGeminiBook} AND 1 - ${distance} >= $2`;
    const params: Array<string | number> = [JSON.stringify(vector), minSimilarity];
    if (bookId) sql += ` AND c.book_id = $${params.push(bookId)}`;
    if (author) sql += ` AND b.author ILIKE $${params.push('%' + author + '%')}`;
    if (minPage !== undefined) sql += ` AND c.page >= $${params.push(minPage)}`;
    if (maxPage !== undefined) sql += ` AND c.page BETWEEN 1 AND $${params.push(maxPage)}`;

    // Exact, deterministic distance sorting over eligible rows for scoped
    // searches. A global ANN scan with post-filtering can miss an entire book.
    const scoped = !!bookId || !!author || minPage !== undefined || maxPage !== undefined;
    const ordering = scoped ? 'similarity DESC, c.chunk_index, c.id' : distance;
    sql += ` ORDER BY ${ordering} LIMIT $${params.push(limit)}`;
    const { rows } = await query(sql, params);
    return rows.map(row => ({
        chunkId: row.chunk_id,
        bookId: row.book_id,
        bookTitle: row.book_title,
        author: row.author,
        page: row.page,
        chapter: row.chapter,
        text: row.text,
        similarity: Number(row.similarity),
        metadata: row.metadata || {},
    }));
}

async function search(queryText: string, options: Filters, rerank: boolean): Promise<SearchResult[]> {
    if (!await hasReadyBook(options)) return [];
    const limit = options.limit ?? 10;
    const vector = await generateEmbedding(queryText);
    const rows = await searchGemini(vector, options, rerank ? limit * 2 : limit);
    return (rerank ? rerankResults(rows, queryText) : rows).slice(0, limit);
}

export function searchSimilarChunks(queryText: string, options: SearchOptions = {}) {
    return search(queryText, options, false);
}

export function hybridSearch(queryText: string, options: Filters = {}) {
    return search(queryText, options, false);
}

export function searchAndRerank(queryText: string, options: SearchOptions = {}) {
    return search(queryText, options, true);
}

// Keep combining marks attached to their letters (including Hindi vowels).
function terms(text: string): Set<string> {
    return new Set((text.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [])
        .filter(word => word.length > 2));
}

function overlap(words: Set<string>, text: string): number {
    if (!words.size) return 0;
    const passage = terms(text);
    let common = 0;
    for (const word of words) if (passage.has(word)) common++;
    return common / (words.size + passage.size - common);
}

/** Rerank within a single embedding space using Jaccard overlap and cosine similarity. */
export function rerankResults(results: SearchResult[], queryText: string): SearchResult[] {
    const words = terms(queryText);
    return results.map(result => ({
        ...result,
        similarity: result.similarity * 0.7 + overlap(words, result.text) * 0.3,
    })).sort((a, b) => b.similarity - a.similarity);
}
