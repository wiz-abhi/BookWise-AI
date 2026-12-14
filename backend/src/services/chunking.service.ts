export interface TextChunk {
    text: string;
    chunkIndex: number;
    page?: number;
    chapter?: string;
    metadata?: Record<string, any>;
}

/**
 * Chunk text into overlapping windows
 * @param text - Text to chunk
 * @param windowSize - Number of whitespace-delimited words per chunk (default: 400)
 * @param overlapPercent - Overlap percentage (default: 20)
 */
export function chunkText(
    text: string,
    page?: number,
    chapter?: string,
    windowSize: number = 400,
    overlapPercent: number = 20
): TextChunk[] {
    // Simple tokenization (split by whitespace)
    // In production, use a proper tokenizer like tiktoken
    const words = text.split(/\s+/).filter(word => word.length > 0);

    if (words.length === 0) {
        return [];
    }

    const chunks: TextChunk[] = [];
    const overlapSize = Math.floor(windowSize * (overlapPercent / 100));
    const step = windowSize - overlapSize;

    let chunkIndex = 0;

    for (let i = 0; i < words.length; i += step) {
        const chunkWords = words.slice(i, i + windowSize);

        if (chunkWords.length > 0) {
            chunks.push({
                text: chunkWords.join(' '),
                chunkIndex: chunkIndex++,
                page,
                chapter,
            });
        }

        // Break if we've reached the end
        if (i + windowSize >= words.length) {
            break;
        }
    }

    return chunks;
}

/**
 * Chunk an entire document page by page
 */
export function chunkDocument(
    pages: Array<{ pageNumber: number; text: string; chapter?: string }>,
    windowSize: number = 400,
    overlapPercent: number = 20
): TextChunk[] {
    const allChunks: TextChunk[] = [];

    for (const page of pages) {
        const pageChunks = chunkText(
            page.text,
            page.pageNumber,
            page.chapter,
            windowSize,
            overlapPercent
        );

        allChunks.push(...pageChunks);
    }

    // Renumber chunk indices globally
    allChunks.forEach((chunk, index) => {
        chunk.chunkIndex = index;
    });

    return allChunks;
}

/**
 * E5's 512-token limit includes "passage: " and special tokens. A word count
 * alone is unsafe for Hindi, mixed scripts and text without spaces. Refine
 * each existing page-local window until its *actual* tokenized input fits.
 * Keep the original text, rather than decoding an array of subword tokens.
 */
export async function chunkForEmbedding(
    pages: Array<{ pageNumber: number; text: string; chapter?: string }>,
    countPassageTokens: (text: string) => Promise<number>
): Promise<TextChunk[]> {
    const output: TextChunk[] = [];
    async function split(chunk: TextChunk, text: string): Promise<void> {
        // Do not hand an entire whitespace-free chapter to the tokenizer.
        if (text.length <= 8_192 && await countPassageTokens(text) <= 512) {
            output.push({ ...chunk, text, chunkIndex: output.length });
            if (output.length % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
            return;
        }

        let midpoint = Math.floor(text.length / 2);
        const quarter = Math.floor(text.length / 4);
        const left = text.lastIndexOf(' ', midpoint);
        const right = text.indexOf(' ', midpoint);
        const best = left >= 0 && (right < 0 || midpoint - left <= right - midpoint) ? left : right;
        if (best > quarter && best < text.length - quarter) {
            // Overlap up to 10% on either side, only at whole-word boundaries.
            const margin = Math.floor(text.length / 10);
            const start = text.indexOf(' ', best - margin);
            const end = text.lastIndexOf(' ', best + margin);
            await split(chunk, text.slice(0, end));
            await split(chunk, text.slice(start + 1));
        } else {
            // No useful word boundary: split Unicode code points, not surrogate pairs.
            if (/[\uDC00-\uDFFF]/.test(text[midpoint])) midpoint++;
            if (midpoint <= 0 || midpoint >= text.length) throw new Error('Unable to split an oversized token');
            await split(chunk, text.slice(0, midpoint));
            await split(chunk, text.slice(midpoint));
        }
    }
    for (const chunk of chunkDocument(pages)) await split(chunk, chunk.text);
    return output;
}
