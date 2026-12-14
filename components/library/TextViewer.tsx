'use client';

import { useEffect, useState } from 'react';
import api from '@/lib/api';
import type { LibraryBook } from './listing';

interface TextPage {
    page: number;
    totalPages: number;
    text: string;
}

interface TextViewerProps {
    bookId: string;
    scale: number;
    pageNumber: number;
    onReady: (page: number, total: number) => void;
    onError: () => void;
}

export function TextViewer({ bookId, scale, pageNumber, onReady, onError }: TextViewerProps) {
    const [content, setContent] = useState<TextPage>();
    useEffect(() => {
        const controller = new AbortController();
        api.get<TextPage>(`/book/${bookId}/pages/${pageNumber}`, {
            signal: controller.signal, timeout: 45_000,
        }).then(({ data }) => {
            if (controller.signal.aborted) return;
            if (!Number.isSafeInteger(data.totalPages) || data.totalPages < 1 ||
                data.page !== Math.min(pageNumber, data.totalPages) || typeof data.text !== 'string') {
                throw new Error('Invalid reader page');
            }
            setContent(data);
            onReady(data.page, data.totalPages);
        }).catch(() => {
            if (!controller.signal.aborted) onError();
        });
        return () => controller.abort();
    }, [bookId, pageNumber, onReady, onError]);

    if (!content || content.page !== pageNumber) return <p>Loading page…</p>;
    // Never inject the original EPUB XHTML, or interpret extracted text as markup.
    return (
        <article className="max-w-3xl whitespace-pre-wrap break-words rounded-lg bg-stone-100 p-5 font-serif leading-relaxed text-stone-900 sm:p-10"
            style={{ fontSize: `${scale * 1.2}rem` }}>
            {content.text || 'This page has no readable text.'}
        </article>
    );
}

export function ReaderFallback({ book, retry }: { book: LibraryBook; retry: () => void }) {
    const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
    async function download() {
        setState('loading');
        try {
            const { data } = await api.get<Blob>(`/book/${book.id}/file`, { responseType: 'blob', timeout: 90_000 });
            const anchor = document.createElement('a');
            const extension = ['txt', 'epub', 'pdf'].find(ext => ext === book.fileType) || 'bin';
            anchor.download = `${book.title}.${extension}`;
            anchor.href = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(anchor.href), 30_000);
            setState('idle');
        } catch {
            setState('failed');
        }
    }
    return (
        <div role="alert" className="space-y-4 px-3 py-10 text-center">
            <p>We couldn’t display this page. You can still try the original file.</p>
            <button onClick={retry} className="underline">Retry</button>
            <button onClick={download} disabled={state === 'loading'} className="ml-5 underline">
                {state === 'loading' ? 'Downloading…' : 'Download original'}
            </button>
            {state === 'failed' && <p>Download failed. Check your connection and try again.</p>}
        </div>
    );
}
