import api, { type IngestionStatus } from '@/lib/api';

export type ProcessingState = {
    jobId: string;
    status: 'processing' | 'completed' | 'failed' | 'paused';
    progress: number;
    bookId?: string;
    errorMessage?: string;
};

/** One request at a time, including during a slow cold start. Pause, never
 * mark a book failed, if we lose contact or the polling window expires. */
export function watchIngestion(jobId: string, publish: (value: ProcessingState) => void) {
    const signal = new AbortController();
    const deadline = Date.now() + 15 * 60_000;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    let progress = 0;

    async function check() {
        if (signal.signal.aborted) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            publish({ jobId, status: 'paused', progress });
            return;
        }

        try {
            const { data } = await api.get<IngestionStatus>(`/ingest/status/${encodeURIComponent(jobId)}`, {
                timeout: Math.min(15_000, remaining),
                signal: signal.signal,
            });
            if (signal.signal.aborted) return;
            if (data.jobId !== jobId || !data.bookId || !['pending', 'processing', 'completed', 'failed'].includes(data.status)) {
                throw new Error('Unexpected ingestion status');
            }
            failures = 0;
            progress = Math.max(0, Math.min(100, Number(data.progress) || 0));
            const status = data.status === 'pending' ? 'processing' : data.status;
            const stored = data.errorMessage;
            const errorMessage = status === 'failed' && typeof stored === 'string'
                && /^(No readable text found|No searchable text was found|Failed to parse PDF|Could not extract all PDF pages|Failed to read EPUB|Embedding quota reached|Book processing is temporarily unavailable|Book processing was interrupted)\b/.test(stored)
                ? stored.slice(0, 180) : undefined;
            publish({ jobId, bookId: data.bookId, status, progress, ...(errorMessage ? { errorMessage } : {}) });
            if (status !== 'processing') return;
        } catch {
            if (signal.signal.aborted) return;
            if (++failures >= 4) {
                publish({ jobId, status: 'paused', progress });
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
