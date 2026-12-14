'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import { useDropzone } from 'react-dropzone';
import { isAxiosError } from 'axios';
import { useChatStore } from '@/lib/store';
import { uploadAPI } from '@/lib/api';
import { type ProcessingState, watchIngestion } from '@/components/library/ingestion';
import type { UploadResponse } from '@/lib/api';
import { Upload, FileText, Loader2, CheckCircle2, XCircle, BookOpen, Sparkles, ArrowRight } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../components/AuthProvider';

export default function UploadPage() {
    const router = useRouter();
    const { user, isAuthenticated, loading: authLoading } = useAuth();

    useEffect(() => {
        if (!authLoading && !isAuthenticated) {
            router.push('/login');
        }
    }, [authLoading, isAuthenticated, router]);

    if (authLoading) {
        return (
            <div className="min-h-screen bg-black flex items-center justify-center">
                <Loader2 className="w-8 h-8 text-indigo-500 animate-spin" />
            </div>
        );
    }

    return user ? <UploadForm key={user.id} userId={user.id} /> : null;
}

// Only mounted after auth hydration. Store the job ID (not the file) per account/tab.
function UploadForm({ userId }: { userId: string }) {
    const router = useRouter();
    const storageKey = `bookwise:ingestion:${userId}`;
    const [uploading, setUploading] = useState(false);
    const [ingestionStatus, setIngestionStatus] = useState<ProcessingState | null>(() => {
        try {
            const jobId = sessionStorage.getItem(storageKey);
            return jobId ? { jobId, status: 'processing', progress: 0 } : null;
        } catch {
            return null;
        }
    });
    const [error, setError] = useState<string | null>(null);
    const [uploadedBook, setUploadedBook] = useState<UploadResponse['book'] | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const activeJobId = ingestionStatus?.status === 'processing' ? ingestionStatus.jobId : null;

    useEffect(() => {
        if (!activeJobId) return;
        return watchIngestion(activeJobId, (state) => {
            if (state.status === 'completed' || state.status === 'failed') {
                try { sessionStorage.removeItem(storageKey); } catch { /* Storage disabled */ }
            }
            setIngestionStatus(state);
        });
    }, [activeJobId, storageKey]);

    // Mouse tracking for spotlight effect
    useEffect(() => {
        const handleMouseMove = (e: MouseEvent) => {
            if (containerRef.current) {
                const { left, top } = containerRef.current.getBoundingClientRect();
                const x = e.clientX - left;
                const y = e.clientY - top;
                containerRef.current.style.setProperty('--mouse-x', `${x}px`);
                containerRef.current.style.setProperty('--mouse-y', `${y}px`);
            }
        };

        window.addEventListener('mousemove', handleMouseMove);
        return () => window.removeEventListener('mousemove', handleMouseMove);
    }, []);

    const onDrop = useCallback(async (acceptedFiles: File[]) => {
        const file = acceptedFiles[0];
        if (!file || uploading || ingestionStatus?.status === 'processing' || ingestionStatus?.status === 'paused') return;

        setUploading(true);
        setError(null);
        setIngestionStatus(null);

        try {
            // Upload file
            const response = await uploadAPI.uploadBook(file, {
                userId,
                title: file.name.replace(/\.[^/.]+$/, ''),
            });

            if (!response.ingestionJobId || !response.book?.id) throw new Error('Invalid upload response');
            try { sessionStorage.setItem(storageKey, response.ingestionJobId); } catch { /* Storage disabled */ }
            setUploadedBook(response.book);
            setIngestionStatus({
                jobId: response.ingestionJobId,
                status: 'processing',
                progress: 0,
            });
        } catch (uploadError) {
            const status = isAxiosError(uploadError) ? uploadError.response?.status : undefined;
            setError(status === 503 ? 'Book processing is temporarily unavailable. Please try again later.'
                : status === 413 ? 'Choose a book of 100 MB or less.'
                : 'Upload failed. Check the file and your connection, then try again.');
        } finally {
            setUploading(false);
        }
    }, [userId, storageKey, uploading, ingestionStatus?.status]);

    const { getRootProps, getInputProps, isDragActive } = useDropzone({
        onDrop,
        accept: {
            'application/pdf': ['.pdf'],
            'application/epub+zip': ['.epub'],
            'text/plain': ['.txt'],
        },
        maxFiles: 1,
        maxSize: 100 * 1024 * 1024,
        onDropRejected: () => setError('Choose one PDF, EPUB or TXT file up to 100 MB.'),
        disabled: uploading || ingestionStatus?.status === 'processing' || ingestionStatus?.status === 'paused',
    });

    const handleStartChat = () => {
        const id = ingestionStatus?.bookId;
        if (id && uploadedBook?.id === id) {
            const { setSelectedBook } = useChatStore.getState();
            setSelectedBook({ ...uploadedBook, language: 'en', totalPages: null });
        }
        router.push(id ? `/book/${id}/modes` : '/library');
    };

    return (
        <div
            ref={containerRef}
            className="min-h-screen bg-black text-gray-100 pt-32 pb-12 px-4 sm:px-6 relative overflow-hidden flex flex-col items-center justify-center"
        >
            <div className="interactive-bg" />

            <div className="max-w-3xl w-full relative z-10 space-y-8 animate-fade-in">

                {/* Header */}
                <div className="text-center space-y-4">
                    <div className="inline-flex items-center justify-center p-3 rounded-2xl bg-white/5 border border-white/10 backdrop-blur-md shadow-2xl mb-4">
                        <BookOpen className="w-8 h-8 text-indigo-400" />
                    </div>
                    <h1 className="text-4xl sm:text-5xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-white via-gray-200 to-gray-500">
                        Upload Your Book
                    </h1>
                    <p className="text-gray-400 font-light text-lg max-w-xl mx-auto">
                        Add PDF, EPUB, or TXT files to your library. Processing may take a few minutes.
                    </p>
                </div>

                {/* Upload Area */}
                {!ingestionStatus ? (
                    <div
                        {...getRootProps()}
                        className={`group relative rounded-3xl p-12 text-center cursor-pointer transition-all duration-500 border-2 border-dashed overflow-hidden ${isDragActive
                            ? 'border-indigo-500 bg-indigo-500/10'
                            : 'border-white/10 hover:border-indigo-500/50 bg-white/5 hover:bg-white/10'
                            } ${uploading ? 'opacity-50 cursor-not-allowed' : ''}`}
                    >
                        <input {...getInputProps()} />

                        {/* Glow Effect */}
                        <div className="absolute inset-0 bg-gradient-to-br from-indigo-500/5 via-purple-500/5 to-pink-500/5 opacity-0 group-hover:opacity-100 transition-opacity duration-500 pointer-events-none" />

                        <div className="relative z-10 flex flex-col items-center gap-6">
                            <div className={`w-20 h-20 rounded-full flex items-center justify-center transition-all duration-500 ${isDragActive ? 'bg-indigo-500 text-white scale-110 shadow-lg shadow-indigo-500/40' : 'bg-white/5 text-gray-400 group-hover:bg-indigo-500/20 group-hover:text-indigo-400'
                                }`}>
                                {uploading ? (
                                    <Loader2 className="w-10 h-10 animate-spin" />
                                ) : (
                                    <Upload className="w-10 h-10" />
                                )}
                            </div>

                            <div className="space-y-2">
                                <p className="text-xl font-bold text-white group-hover:text-indigo-200 transition-colors">
                                    {isDragActive ? 'Drop it like it\'s hot!' : 'Drag & drop a book file'}
                                </p>
                                <p className="text-sm text-gray-500 group-hover:text-gray-400 transition-colors">
                                    or click to browse from your device
                                </p>
                            </div>

                            <div className="flex items-center gap-2 text-xs font-mono text-gray-600 bg-white/5 px-3 py-1 rounded-full border border-white/5">
                                <span>PDF</span>
                                <span className="w-1 h-1 rounded-full bg-gray-600" />
                                <span>EPUB</span>
                                <span className="w-1 h-1 rounded-full bg-gray-600" />
                                <span>TXT</span>
                                <span className="w-1 h-1 rounded-full bg-gray-600" />
                                <span>MAX 100MB</span>
                            </div>
                        </div>
                    </div>
                ) : (
                    /* Ingestion Progress */
                    <div className="glass-panel rounded-3xl p-8 border border-white/10 shadow-2xl relative overflow-hidden">
                        {/* Background Glow */}
                        <div className="absolute top-0 right-0 w-64 h-64 bg-indigo-600/20 rounded-full blur-[100px] -mr-32 -mt-32 pointer-events-none" />

                        <div className="relative z-10 flex items-start gap-6">
                            <div className="flex-shrink-0">
                                {ingestionStatus.status === 'completed' ? (
                                    <div className="w-16 h-16 rounded-full bg-emerald-500/20 flex items-center justify-center border border-emerald-500/30">
                                        <CheckCircle2 className="w-8 h-8 text-emerald-400" />
                                    </div>
                                ) : ingestionStatus.status === 'failed' || ingestionStatus.status === 'paused' ? (
                                    <div className="w-16 h-16 rounded-full bg-red-500/20 flex items-center justify-center border border-red-500/30">
                                        <XCircle className="w-8 h-8 text-red-400" />
                                    </div>
                                ) : (
                                    <div className="w-16 h-16 rounded-full bg-indigo-500/20 flex items-center justify-center border border-indigo-500/30">
                                        <Loader2 className="w-8 h-8 text-indigo-400 animate-spin" />
                                    </div>
                                )}
                            </div>

                            <div className="flex-1 space-y-4">
                                <div>
                                    <h3 className="text-xl font-bold text-white mb-1">
                                        {ingestionStatus.status === 'completed'
                                            ? 'Book Processed Successfully!'
                                            : ingestionStatus.status === 'failed'
                                                ? 'Processing Failed'
                                                : ingestionStatus.status === 'paused' ? 'Status checks paused' : 'Processing your book…'}
                                    </h3>
                                    {uploadedBook && (
                                        <div className="flex items-center gap-2 text-sm text-gray-400">
                                            <FileText className="w-3.5 h-3.5" />
                                            <span className="truncate max-w-[200px] font-medium text-gray-300">{uploadedBook.title}</span>
                                        </div>
                                    )}
                                </div>

                                {ingestionStatus.status === 'processing' && (
                                    <div className="space-y-3">
                                        <div className="flex justify-between text-xs font-medium text-indigo-300 uppercase tracking-widest">
                                            <span>System Progress</span>
                                            <span>{Math.round(ingestionStatus.progress)}%</span>
                                        </div>
                                        <div className="h-2 bg-gray-800 rounded-full overflow-hidden border border-white/5">
                                            <div
                                                className="h-full bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500 transition-all duration-300 relative"
                                                style={{ width: `${ingestionStatus.progress}%` }}
                                            >
                                                <div className="absolute inset-0 bg-white/20 animate-pulse" />
                                            </div>
                                        </div>
                                        <p className="text-xs text-gray-500 animate-pulse">
                                            Generating embeddings and linguistic index...
                                        </p>
                                    </div>
                                )}

                                {ingestionStatus.status === 'completed' && (
                                    <div className="pt-2 animate-fade-in">
                                        <button
                                            onClick={handleStartChat}
                                            className="group flex items-center gap-2 px-6 py-3 bg-white text-black rounded-xl font-bold shadow-[0_0_20px_-5px_rgba(255,255,255,0.4)] hover:shadow-[0_0_30px_-5px_rgba(255,255,255,0.6)] hover:scale-105 transition-all"
                                        >
                                            <Sparkles className="w-4 h-4 text-indigo-600 group-hover:rotate-12 transition-transform" />
                                            Start Conversation
                                            <ArrowRight className="w-4 h-4" />
                                        </button>
                                    </div>
                                )}

                                {ingestionStatus.status === 'paused' && (
                                    <div role="status" className="space-y-3 text-sm">
                                        <p>Your upload was accepted. Processing may still be running.</p>
                                        <button className="text-indigo-300 underline" onClick={() =>
                                            setIngestionStatus({ ...ingestionStatus, status: 'processing' })
                                        }>Resume status checks</button>
                                        <button className="ml-4 underline" onClick={() => {
                                            try { sessionStorage.removeItem(storageKey); } catch { /* Storage disabled */ }
                                            setIngestionStatus(null);
                                            setUploadedBook(null);
                                        }}>Upload another book</button>
                                    </div>
                                )}

                                {ingestionStatus.status === 'failed' && (
                                    <div className="pt-2">
                                        <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 p-3 rounded-lg">
                                            {ingestionStatus.errorMessage || "An error occurred during processing. Please try again."}
                                        </p>
                                        <button
                                            onClick={() => setIngestionStatus(null)}
                                            className="mt-4 text-sm text-gray-400 hover:text-white underline decoration-gray-600 underline-offset-4 hover:decoration-white transition-all"
                                        >
                                            Try Again
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                )}

                {/* File Error Toast */}
                {error && !ingestionStatus && (
                    <div className="mx-auto max-w-md p-4 bg-red-500/10 border border-red-500/20 rounded-xl flex items-center gap-3 text-red-400 animate-fade-in">
                        <XCircle className="w-5 h-5 flex-shrink-0" />
                        <p className="text-sm">{error}</p>
                    </div>
                )}
            </div>

            <div className="absolute bottom-8 text-xs text-gray-600 font-mono">
                PDF • EPUB • TXT
            </div>
        </div>
    );
}
