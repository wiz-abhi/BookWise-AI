import { pipeline, type FeatureExtractionPipelineType } from '@huggingface/transformers';
import { homedir } from 'node:os';
import { join } from 'node:path';

// MIT-licensed intfloat/multilingual-e5-small, exported by Xenova.
// A revision is part of the index contract; changing it requires a new model
// identifier and a re-index, not just changing this hash.
const MODEL = 'Xenova/multilingual-e5-small';
const REVISION = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
const MAX_TOKENS = 512;
const MAX_IN_FLIGHT = 16;
const CPU_BATCH_SIZE = 2;
let ready: Promise<FeatureExtractionPipelineType> | undefined;
let queue: Promise<void> = Promise.resolve();
let queued = 0;

function model(): Promise<FeatureExtractionPipelineType> {
    if (!ready) {
        // The CPU-only q8 weights and tokenizer download once into a revision-
        // specific cache. No request data goes to the Hugging Face Hub.
        ready = pipeline('feature-extraction', MODEL, {
            revision: REVISION,
            cache_dir: process.env.BOOKWISE_EMBEDDING_CACHE_DIR || join(homedir(), '.cache', 'bookwise'),
            local_files_only: process.env.BOOKWISE_EMBEDDING_OFFLINE === 'true',
            device: 'cpu',
            dtype: 'q8',
            session_options: {
                intraOpNumThreads: 1, interOpNumThreads: 1, enableCpuMemArena: false,
            },
        }).catch(() => {
            ready = undefined; // A temporary download failure must not poison the process.
            throw new Error('Local embedding model unavailable. Check the model cache and worker resources.');
        });
    }
    return ready;
}

// Bound concurrent inference (and memory), not just calls from one book.
// Let queued chat queries run between ingestion mini-batches.
async function serial<T>(work: () => Promise<T>): Promise<T> {
    if (queued >= MAX_IN_FLIGHT) throw new Error('Local embedding queue full. Try again later.');
    queued++;
    const task = queue.then(work);
    queue = task.then(() => undefined, () => undefined);
    try {
        return await task;
    } finally {
        queued--;
    }
}

export async function countPassageTokens(text: string): Promise<number> {
    return (await model()).tokenizer.encode('passage: ' + text).length;
}

export async function localEmbeddings(texts: string[], kind: 'query' | 'passage'): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += CPU_BATCH_SIZE) {
        const inputs = texts.slice(start, start + CPU_BATCH_SIZE).map(text => kind + ': ' + text);
        const batch = await serial(async () => {
            const extract = await model();
            // Transformers.js otherwise truncates input silently. Never mark a
            // book ready if its stored passages are only partially represented.
            for (const input of inputs) {
                if (extract.tokenizer.encode(input).length > MAX_TOKENS) {
                    throw new Error('Input exceeds the local embedding model’s 512-token limit.');
                }
            }
            const tensor = await extract(inputs, { pooling: 'mean', normalize: true });
            try {
                const rows: number[][] = tensor.tolist();
                if (rows.length !== inputs.length || rows.some(row =>
                    row.length !== 384 || !row.every(Number.isFinite) ||
                    Math.abs(Math.hypot(...row) - 1) > 0.001
                )) throw new Error('Invalid local embedding output.');
                return rows;
            } finally {
                tensor.dispose();
            }
        });
        vectors.push(...batch);
    }
    return vectors;
}
