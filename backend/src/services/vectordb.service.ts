import { query } from '../db';
import { generateEmbedding, type EmbeddingModel } from './embedding.service';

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
    onPartialSearch?: () => void;
}

type Filters = SearchOptions & { author?: string; minPage?: number };

// The deployment default is for new uploads only. Trust the persisted model,
// never a client-provided name, a vector's width or an arbitrary SQL identifier.
async function availableModels(options: Filters): Promise<EmbeddingModel[]> {
    const params: string[] = [];
    let sql = `SELECT DISTINCT b.embedding_model FROM books b WHERE ${readyBook}`;
    if (options.bookId) sql += ` AND b.id = $${params.push(options.bookId)}`;
    if (options.author) sql += ` AND b.author ILIKE $${params.push('%' + options.author + '%')}`;
    const { rows } = await query(sql + ' ORDER BY b.embedding_model', params);
    return rows.map(({ embedding_model: model }) => {
        if (model !== 'gemini-embedding-001' && model !== 'multilingual-e5-small') {
            throw new Error('Unavailable book embedding model.');
        }
        return model;
    });
}

async function searchModel(
    model: EmbeddingModel, vector: number[], options: Filters, limit: number
): Promise<SearchResult[]> {
    const { bookId, author, minPage, maxPage, minSimilarity = 0.5 } = options;
    const local = model === 'multilingual-e5-small';
    if (vector.length !== (local ? 384 : 768) || !vector.every(Number.isFinite)) {
        throw new Error('Unexpected query embedding.');
    }
    const column = local ? 'c.embedding_local' : 'c.embedding';
    const distance = `(${column} <=> $1::vector)`;
    // Similarity floors are candidate filters, not probabilities. Never rank
    // a Gemini result against an E5 result by their raw similarity values.
    let sql = `
        SELECT c.id AS chunk_id, c.book_id, b.title AS book_title, b.author,
               c.page, c.chapter, c.text, c.metadata, 1 - ${distance} AS similarity
        FROM chunks c JOIN books b ON c.book_id = b.id
        WHERE b.embedding_model = $3 AND ${column} IS NOT NULL
          AND ${readyBook} AND 1 - ${distance} >= $2`;
    const params: Array<string | number> = [JSON.stringify(vector), minSimilarity, model];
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

// Search each model's separate index using its own query encoder. For global
// requests only, one offline encoder can degrade coverage without losing the
// other library. SQL failures and invalid vectors always propagate.
async function search(
    queryText: string, options: Filters, rerank: boolean
): Promise<SearchResult[]> {
    const models = await availableModels(options);
    if (!models.length) return [];
    const limit = options.limit ?? 10;
    const vectors = await Promise.allSettled(models.map(async model => generateEmbedding(queryText, model)));
    const ready: Array<Promise<SearchResult[]>> = [];
    for (const [i, result] of vectors.entries()) {
        if (result.status === 'fulfilled') {
            ready.push(searchModel(models[i], result.value, options, rerank ? limit * 2 : limit));
        }
    }
    if (!ready.length) throw new Error('Book search is temporarily unavailable.');
    if (ready.length < models.length) options.onPartialSearch?.();
    const lists = (await Promise.all(ready)).map(rows => rerank ? rerankResults(rows, queryText) : rows);
    if (lists.length === 1) return lists[0].slice(0, limit);

    // Books are disjoint by model. Fuse by within-list rank, breaking ties
    // by query-term overlap, not incomparable cosine scores. A limit of one
    // should not always favor the alphabetically first encoder.
    const words = terms(queryText);
    const merged: SearchResult[] = [];
    for (let rank = 0; rank < limit && merged.length < limit; rank++) {
        const tied = lists.flatMap(rows => rows[rank] ? [rows[rank]] : []);
        if (!tied.length) break;
        tied.sort((a, b) => overlap(words, b.text) - overlap(words, a.text));
        merged.push(...tied.slice(0, limit - merged.length));
    }
    return merged;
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
