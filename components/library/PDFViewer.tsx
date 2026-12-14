'use client';

import { useEffect, useState } from 'react';
import { Document, Page, pdfjs } from 'react-pdf';
import api from '@/lib/api';
import 'react-pdf/dist/Page/TextLayer.css';
import 'react-pdf/dist/Page/AnnotationLayer.css';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url
).toString();

interface PDFViewerProps {
    bookId: string;
    scale: number;
    pageNumber: number;
    onReady: (page: number, total: number) => void;
    onError: () => void;
}

export default function PDFViewer({ bookId, scale, pageNumber, onReady, onError }: PDFViewerProps) {
    const [url, setUrl] = useState<string>();
    const [total, setTotal] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        let resource: string | undefined;
        // Keep the JWT in the existing client rather than exposing it in a PDF URL.
        api.get<Blob>(`/book/${bookId}/file`, {
            responseType: 'blob', signal: controller.signal, timeout: 90_000,
        }).then(({ data }) => {
            if (controller.signal.aborted) return;
            resource = URL.createObjectURL(data);
            setUrl(resource);
        }).catch(() => {
            if (!controller.signal.aborted) onError();
        });
        return () => {
            controller.abort();
            if (resource) URL.revokeObjectURL(resource);
        };
    }, [bookId, onError]);

    if (!url) return <p>Loading PDF…</p>;
    const page = Math.min(pageNumber, total);
    return (
        <Document
            file={url}
            onLoadSuccess={({ numPages }) => setTotal(numPages)}
            onLoadError={onError}
            onSourceError={onError}
            onPassword={onError}
            className="shadow-2xl"
        >
            {total > 0 && <Page
                key={page}
                pageNumber={page}
                scale={scale}
                onRenderSuccess={() => onReady(page, total)}
                onRenderError={onError}
                onLoadError={onError}
                renderAnnotationLayer={false}
                renderTextLayer
                className="border border-white/5"
            />}
        </Document>
    );
}
