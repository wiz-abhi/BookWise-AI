import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIMS = 768;
const BATCH_SIZE = 5;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function embed(text: string, taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY'): Promise<number[]> {
    // Retry only the throttled request. Disable SDK retries so this is an
    // actual bound, including for a permanently exhausted daily quota.
    const attempts = taskType === 'RETRIEVAL_DOCUMENT' ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
        try {
            const result = await ai.models.embedContent({
                model: EMBEDDING_MODEL,
                contents: text,
                config: {
                    taskType,
                    outputDimensionality: EMBEDDING_DIMS,
                    httpOptions: { timeout: 30_000, retryOptions: { attempts: 1 } },
                },
            });
            const values = result.embeddings?.[0]?.values;
            if (values?.length !== EMBEDDING_DIMS || !values.every(Number.isFinite)) {
                throw new Error('Invalid embedding vector');
            }
            return values;
        } catch (error: any) {
            if (Number(error?.status) !== 429) throw new Error('Failed to generate embeddings.');
            if (attempt >= attempts) throw new Error('Embedding quota reached. Please try again later.');
            await sleep(2_000 * 2 ** (attempt - 1) + Math.random() * 500);
        }
    }
}

export async function generateEmbeddings(
    texts: string[],
    onProgress?: (completed: number) => Promise<void>
): Promise<number[][]> {
    const embeddings: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        if (i > 0) await sleep(500);
        const batch = texts.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(batch.map(text => embed(text, 'RETRIEVAL_DOCUMENT')));
        for (const result of results) {
            if (result.status === 'rejected') throw result.reason;
            embeddings.push(result.value);
        }
        await onProgress?.(embeddings.length);
    }
    return embeddings;
}

export function generateEmbedding(text: string): Promise<number[]> {
    return embed(text, 'RETRIEVAL_QUERY');
}
