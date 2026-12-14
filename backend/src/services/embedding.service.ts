import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });
export type EmbeddingModel = 'gemini-embedding-001' | 'multilingual-e5-small';
export const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';

export function configuredEmbeddingModel(): EmbeddingModel {
    const name = process.env.BOOKWISE_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
    if (name !== DEFAULT_EMBEDDING_MODEL && name !== 'multilingual-e5-small') {
        throw new Error('Unsupported BOOKWISE_EMBEDDING_MODEL configuration.');
    }
    if (name === 'multilingual-e5-small') assertLocalCapacity();
    return name;
}

function assertLocalCapacity(): void {
    // Never load the CPU model on a known low-memory host. This is a guardrail,
    // not a guarantee of spare RAM on hosts with unknown or shared limits.
    const limit = process.constrainedMemory?.();
    if (limit && limit < 1024 * 1024 * 1024) {
        throw new Error('Local multilingual embeddings require a worker with at least 1 GiB memory.');
    }
}

async function localRuntime() {
    // Also recheck existing local books after a host change or deployment.
    assertLocalCapacity();
    return import('./local-embedding.service');
}

export async function countPassageTokens(text: string): Promise<number> {
    return (await localRuntime()).countPassageTokens(text);
}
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
                model: DEFAULT_EMBEDDING_MODEL,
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

// Never silently fall back to a different vector space on a provider error.
export async function generateEmbeddingBatch(texts: string[], model: EmbeddingModel): Promise<number[][]> {
    if (model === DEFAULT_EMBEDDING_MODEL) return generateEmbeddings(texts);
    if (model === 'multilingual-e5-small') return (await localRuntime()).localEmbeddings(texts, 'passage');
    throw new Error('Unknown document embedding model.');
}

export async function generateEmbedding(
    text: string,
    model: EmbeddingModel = DEFAULT_EMBEDDING_MODEL
): Promise<number[]> {
    if (model === DEFAULT_EMBEDDING_MODEL) return embed(text, 'RETRIEVAL_QUERY');
    if (model === 'multilingual-e5-small') {
        if (text.length > 8_192) throw new Error('Please shorten your search question.');
        const { localEmbeddings } = await localRuntime();
        return (await localEmbeddings([text], 'query'))[0];
    }
    throw new Error('Unknown query embedding model.');
}
