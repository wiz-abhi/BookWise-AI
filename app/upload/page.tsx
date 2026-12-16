'use client';

import { Suspense, useState, useCallback, useRef, useEffect } from 'react';
import { useDropzone } from 'react-dropzone';
import { isAxiosError } from 'axios';
import { uploadAPI } from '@/lib/api';
import { type ProcessingState, ingestionTitle, savedPassages, watchIngestion } from '@/components/library/ingestion';
import { Upload, FileText, Loader2, CheckCircle2, XCircle, BookOpen, Sparkles, ArrowRight } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '../components/AuthProvider';

function LoadingUpload() {
    return (
        <div className="min-h-screen bg-black flex items-center justify-center">
            <Loader2 className="w-8 h-8 text-indigo-500 animate-spin" aria-label="Loading upload" />
        </div>
    );
}

export default function UploadPage() {
    return (
        <Suspense fallback={<LoadingUpload />}>
            <UploadRoute />
        </Suspense>
    );
}

function UploadRoute() {
    const router = useRouter();
    const linked = useSearchParams().get('job');
    const { user, isAuthenticated, loading: authLoading } = useAuth();

    useEffect(() => {
        if (!authLoading && !isAuthenticated) {
            router.push('/login');
        }
    }, [authLoading, isAuthenticated, router]);

    if (authLoading) return <LoadingUpload />;

    // During a soft navigation Next's query is current before window.location is.
    // Remount only on a new account or job, not on unrelated query changes.
    const linkedJob = linked && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(linked) ? linked : null;
    return user ? <UploadForm key={`${user.id}:${linkedJob ?? ''}`} userId={user.id} linkedJob={linkedJob} /> : null;
}

// Only mounted after auth hydration. Store the job ID (not the file) per account/tab.
function UploadForm({ userId, linkedJob }: { userId: string; linkedJob: string | null }) {
    const router = useRouter();
    const storageKey = `bookwise:ingestion:${userId}`;
    const [uploading, setUploading] = useState(false);
    const [resuming, setResuming] = useState(false);
    const [resumeError, setResumeError] = useState<string | null>(null);
    const requests = useRef<AbortController | null>(null);
    useEffect(() => () => requests.current?.abort(), []);
    const [ingestionStatus, setIngestionStatus] = useState<ProcessingState | null>(() => {
        try {
            const jobId = linkedJob ?? sessionStorage.getItem(storageKey);
            return jobId ? { jobId, status: 'processing', progress: 0 } : null;
        } catch {
            return null;
        }
    });
    const [error, setError] = useState<string | null>(null);
    const [bookTitle, setBookTitle] = useState('');
    const containerRef = useRef<HTMLDivElement>(null);
    const activeJobId = ingestionStatus?.status === 'processing' ? ingestionStatus.jobId : null;

    useEffect(() => {
        if (!activeJobId) return;
        return watchIngestion(activeJobId, (state) => {
            if (state.status === 'completed' || (state.status === 'failed' && !state.canResume)) {
                try {
                    if (sessionStorage.getItem(storageKey) === state.jobId) sessionStorage.removeItem(storageKey);
                } catch { /* Storage disabled */ }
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

        const request = new AbortController();
        requests.current = request;
        setUploading(true);
        setError(null);
        setIngestionStatus(null);

        try {
            // Upload file
            const response = await uploadAPI.uploadBook(file, {
                userId,
                title: file.name.replace(/\.[^/.]+$/, ''),
            }, request.signal);

            if (request.signal.aborted) return;
            if (!response.ingestionJobId || !response.book?.id) throw new Error('Invalid upload response');
            try { sessionStorage.setItem(storageKey, response.ingestionJobId); } catch { /* Storage disabled */ }
            setBookTitle(response.book.title);
            setIngestionStatus({
                jobId: response.ingestionJobId,
                status: 'processing',
                progress: 0,
            });
        } catch (uploadError) {
            if (request.signal.aborted) return;
            const response = isAxiosError(uploadError) ? uploadError.response : undefined;
            const status = response?.status;
            // A queue outage after file storage can still yield a recoverable job.
            const jobId: unknown = response?.data?.ingestionJobId;
            if (status === 503 && typeof jobId === 'string' && jobId && response?.data?.book?.id) {
                try { sessionStorage.setItem(storageKey, jobId); } catch { /* Storage disabled */ }
                setBookTitle(file.name);
                setIngestionStatus({ jobId, status: 'processing', progress: 0 });
                return;
            }
            setError(status === 503 ? 'Book processing is temporarily unavailable. Please try again later.'
                : status === 413 ? 'Choose a book of 100 MB or less.'
                : 'Upload failed. Check the file and your connection, then try again.');
        } finally {
            if (!request.signal.aborted) setUploading(false);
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

    const resetForm = () => {
        try {
            // A linked job can supersede a different upload previously viewed in this tab.
            sessionStorage.removeItem(storageKey);
        } catch { /* Storage disabled */ }
        if (linkedJob) router.replace('/upload');
        setIngestionStatus(null);
        setResumeError(null);
        setBookTitle('');
    };

    const resumeIndexing = async () => {
        if (resuming || !ingestionStatus?.canResume || !ingestionStatus.bookId) return;
        const { jobId, bookId } = ingestionStatus;
        const request = new AbortController();
        requests.current = request;
        setResuming(true);
        setResumeError(null);
        try {
            const nextId = await uploadAPI.resumeIndexing(jobId, bookId, request.signal);
            if (request.signal.aborted) return;
            try { sessionStorage.setItem(storageKey, nextId); } catch { /* Storage disabled */ }
            if (nextId !== jobId) router.replace('/upload?job=' + encodeURIComponent(nextId));
            setIngestionStatus({ jobId: nextId, status: 'processing', progress: 0 });
        } catch (err) {
            if (request.signal.aborted) return;
            if (isAxiosError(err) && err.response?.status === 409) {
                // Another tab can win the retry; refresh the job rather than re-submitting.
                setIngestionStatus({ jobId, status: 'processing', progress: 0 });
            } else {
                setResumeError('Could not confirm the retry. Check the latest status before trying again.');
            }
        } finally {
            if (!request.signal.aborted) setResuming(false);
        }
    };

    const saved = ingestionStatus && savedPassages(ingestionStatus);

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
                        Upload one searchable PDF, EPUB or TXT file up to 100 MB.
                        Once indexing finishes, signed-in readers can access the book in the shared library.
                    </p>
                </div>

                {/* Upload Area */}
                {!ingestionStatus ? (
                    <div
                        {...getRootProps({ role: 'button', 'aria-label': 'Choose a PDF, EPUB or TXT book', 'aria-disabled': uploading })}
                        className={`group relative rounded-3xl p-5 sm:p-12 text-center cursor-pointer transition-all duration-500 border-2 border-dashed overflow-hidden ${isDragActive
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
                                    {uploading ? 'Uploading…' : isDragActive ? 'Drop your book here' : 'Choose a book or drop it here'}
                                </p>
                                <p className="text-sm text-gray-500 group-hover:text-gray-400 transition-colors">
                                    {uploading ? 'Keep this tab open until the upload finishes.' : 'Scanned PDFs need text recognition (OCR) first.'}
                                </p>
                            </div>

                            <div className="flex flex-wrap justify-center items-center gap-2 text-xs font-mono text-gray-300 bg-white/5 px-3 py-1 rounded-full border border-white/5">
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
                    <div className="glass-panel rounded-3xl p-5 sm:p-8 border border-white/10 shadow-2xl relative overflow-hidden">
                        {/* Background Glow */}
                        <div className="absolute top-0 right-0 w-64 h-64 bg-indigo-600/20 rounded-full blur-[100px] -mr-32 -mt-32 pointer-events-none" />

                        <div className="relative z-10 flex flex-col sm:flex-row items-start gap-4 sm:gap-6">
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

                            <div className="flex-1 w-full min-w-0 space-y-4">
                                <div>
                                    <h2 aria-live="polite" className="text-xl font-bold text-white mb-1">
                                        {ingestionTitle(ingestionStatus)}
                                    </h2>
                                    {bookTitle && (
                                        <div className="flex items-center gap-2 text-sm text-gray-400">
                                            <FileText className="w-3.5 h-3.5" />
                                            <span className="truncate max-w-[200px] font-medium text-gray-300">{bookTitle}</span>
                                        </div>
                                    )}
                                </div>

                                {ingestionStatus.status === 'processing' && (
                                    <div className="space-y-3">
                                        <div className="flex justify-between text-xs font-medium text-indigo-300 uppercase tracking-widest">
                                            <span>Progress</span>
                                            <span>{Math.round(ingestionStatus.progress)}%</span>
                                        </div>
                                        <div role="progressbar" aria-label="Book indexing" aria-valuemin={0}
                                            aria-valuemax={100} aria-valuenow={Math.round(ingestionStatus.progress)}
                                            className="h-2 bg-gray-800 rounded-full overflow-hidden border border-white/5">
                                            <div
                                                className="h-full bg-gradient-to-r from-indigo-500 via-purple-500 to-pink-500 transition-all duration-300 relative"
                                                style={{ width: `${ingestionStatus.progress}%` }}
                                            >
                                                <div className="absolute inset-0 bg-white/20 animate-pulse" />
                                            </div>
                                        </div>
                                        <p className="text-sm text-gray-300">
                                            Large books can take longer. You can check progress from your library.
                                        </p>
                                    </div>
                                )}

                                {saved && <p className="text-sm text-indigo-200 tabular-nums">{saved}</p>}

                                {ingestionStatus.status === 'completed' && (
                                    <div className="pt-2 animate-fade-in">
                                        <button
                                            onClick={() => router.push(ingestionStatus.bookId ? `/book/${ingestionStatus.bookId}/modes` : '/library')}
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
                                        <p>We couldn’t confirm the latest status. The server may still be working.</p>
                                        <button className="text-indigo-300 underline" onClick={() =>
                                            setIngestionStatus({ ...ingestionStatus, status: 'processing' })
                                        }>Resume status checks</button>
                                        <button className="block underline" onClick={resetForm}>Upload another book</button>
                                    </div>
                                )}

                                {ingestionStatus.status === 'failed' && (
                                    <div className="space-y-3 text-sm">
                                        <p role="alert" className="text-red-300 bg-red-500/10 border border-red-500/20 p-3 rounded-lg">
                                            {ingestionStatus.errorMessage || 'We couldn’t finish indexing this book.'}
                                        </p>
                                        {ingestionStatus.canResume && (
                                            <>
                                                <p className="text-gray-300">Retry without uploading the file again.</p>
                                                {resumeError ? (
                                                    <>
                                                        <p role="alert">{resumeError}</p>
                                                        <button className="text-indigo-300 underline" onClick={() => {
                                                            setResumeError(null);
                                                            setIngestionStatus({ jobId: ingestionStatus.jobId, status: 'processing', progress: 0 });
                                                        }}>Check latest status</button>
                                                    </>
                                                ) : (
                                                    <button disabled={resuming} onClick={resumeIndexing}
                                                        className="px-4 py-3 bg-indigo-600 rounded-xl text-white font-semibold disabled:opacity-60">
                                                        {resuming ? 'Requesting retry…' : 'Resume indexing'}
                                                    </button>
                                                )}
                                            </>
                                        )}
                                        <button disabled={resuming} onClick={resetForm}
                                            className="block text-gray-300 underline underline-offset-4 disabled:opacity-60">
                                            Upload another file
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                )}

                {/* File Error Toast */}
                {error && !ingestionStatus && (
                    <div role="alert" className="mx-auto max-w-md p-4 bg-red-500/10 border border-red-500/20 rounded-xl flex items-center gap-3 text-red-400 animate-fade-in">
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
