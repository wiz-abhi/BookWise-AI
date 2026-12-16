import api, { type IngestionStatus } from '@/lib/api';

export type ProcessingState = {
    jobId: string;
    status: 'processing' | 'completed' | 'failed' | 'paused';
    progress: number;
    bookId?: string;
    errorMessage?: string;
    totalChunks?: number;
    checkpointedChunks?: number;
    canResume?: boolean;
    queued?: boolean;
};

export function ingestionTitle(state: ProcessingState) {
    if (state.status === 'completed') return 'Your book is ready';
    if (state.status === 'failed') return 'Indexing stopped';
    if (state.status === 'paused') return 'Status checks paused';
    if (state.queued) return 'Waiting to start';
    if (state.progress >= 95) return 'Finishing book details';
    if (state.progress >= 50) return 'Building the search index';
    if (state.progress >= 30) return 'Preparing passages';
    if (state.progress >= 10) return 'Extracting the text';
    return 'Checking your upload';
}

export function savedPassages(state: ProcessingState) {
    const { totalChunks, checkpointedChunks } = state;
    if (state.status === 'completed' || state.progress >= 95 || totalChunks === undefined ||
        checkpointedChunks === undefined || !Number.isSafeInteger(totalChunks) ||
        !Number.isSafeInteger(checkpointedChunks) || totalChunks < 1 ||
        checkpointedChunks < 0 || checkpointedChunks > totalChunks) return null;
    return `${checkpointedChunks.toLocaleString('en-US')} of ${totalChunks.toLocaleString('en-US')} passages saved`;
}

/** One request at a time. A polling pause is never a server failure and
 * resuming checks must not enqueue another indexing job. */
export function watchIngestion(jobId: string, publish: (value: ProcessingState) => void) {
    const signal = new AbortController();
    const deadline = Date.now() + 15 * 60_000;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    let latest: ProcessingState = { jobId, status: 'processing', progress: 0 };

    async function check() {
        if (signal.signal.aborted) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            publish({ ...latest, status: 'paused' });
            return;
        }

        try {
            const { data } = await api.get<IngestionStatus>(`/ingest/status/${encodeURIComponent(jobId)}`, {
                timeout: Math.min(15_000, remaining),
                signal: signal.signal,
            });
            if (signal.signal.aborted) return;
            if (data.jobId !== jobId || typeof data.bookId !== 'string' || !data.bookId ||
                (latest.bookId && data.bookId !== latest.bookId) ||
                !['pending', 'processing', 'completed', 'failed'].includes(data.status)) {
                throw new Error('Unexpected ingestion status');
            }
            failures = 0;
            const status = data.status === 'pending' ? 'processing' : data.status;
            const stored = data.errorMessage;
            const errorMessage = status === 'failed' && typeof stored === 'string'
                && /^(No readable text found|No searchable text was found|Failed to parse PDF|Could not extract all PDF pages|Failed to read EPUB|Embedding quota reached|Book processing is temporarily unavailable|Book processing was interrupted)\b/.test(stored)
                ? stored.slice(0, 180) : undefined;
            latest = {
                jobId, bookId: data.bookId, status,
                progress: status === 'completed' ? 100 : Math.max(0, Math.min(99, Number(data.progress) || 0)),
                queued: data.status === 'pending',
                totalChunks: data.totalChunks ?? undefined,
                checkpointedChunks: data.checkpointedChunks,
                canResume: status === 'failed' && data.canResume === true,
                errorMessage,
            };
            publish(latest);
            if (status !== 'processing') return;
        } catch {
            if (signal.signal.aborted) return;
            if (++failures >= 4) {
                publish({ ...latest, status: 'paused' });
                return;
            }
        }
        timer = setTimeout(check, Math.min(2000 * 2 ** failures, Math.max(0, deadline - Date.now())));
    }

    void check();
    return () => {
        clearTimeout(timer);
        signal.abort();
    };
}
