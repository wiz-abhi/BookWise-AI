'use client';

import { useState, useEffect, useRef, useCallback, useEffectEvent } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useChatStore } from '@/lib/store';
import { getLibrary, canRead, bookStatus, type LibraryBook } from '@/components/library/listing';
import { ReaderFallback, TextViewer } from '@/components/library/TextViewer';
import { queryAPI } from '@/lib/api';
import { progressAPI } from '@/app/lib/api';
import {
    ChevronLeft,
    ChevronRight,
    ZoomIn,
    ZoomOut,
    MessageSquare,
    Mic,
    MicOff,
    Sparkles,
    Square,
    X,
    Loader2,
    Compass
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import dynamic from 'next/dynamic';
import ReactMarkdown from 'react-markdown';
import { useAuth } from '../../../components/AuthProvider';

// Dynamically import PDFViewer with no SSR to avoid DOMMatrix error
const PDFViewer = dynamic(() => import('@/components/library/PDFViewer'), {
    ssr: false,
    loading: () => (
        <div className="w-full h-full bg-white/5 flex flex-col items-center justify-center text-gray-400 animate-pulse border border-white/10">
            <p>Loading PDF Viewer...</p>
        </div>
    )
});

export default function BookReaderPage() {
    const { id } = useParams<{ id: string }>();
    const { user, loading } = useAuth();
    const router = useRouter();
    useEffect(() => {
        if (!loading && !user) router.replace('/login');
    }, [user, loading, router]);

    return user ? <LoadBook key={`${user.id}:${id}`} userId={user.id} bookId={id} /> : null;
}

interface ReaderSession {
    selectedBook: LibraryBook;
    userId: string;
    initialPage: number;
    restoreFailed: boolean;
}

function LoadBook({ bookId, userId }: { bookId: string; userId: string }) {
    const router = useRouter();
    const [session, setSession] = useState<ReaderSession | null>(null);
    const [error, setError] = useState('');
    const [attempt, setAttempt] = useState(0);
    const setSelectedBook = useChatStore(s => s.setSelectedBook);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        async function load() {
            try {
                const [books, saved] = await Promise.all([
                    getLibrary(signal),
                    progressAPI.get(encodeURIComponent(bookId)).catch(() => null),
                ]);
                if (signal.aborted) return;
                const book = books.find(b => b.id === bookId);
                if (!book || !canRead(book)) {
                    setError(book ? bookStatus(book) : 'Book not found in your library.');
                    return;
                }
                setSelectedBook(book);
                const page = saved?.progress?.currentPage;
                const restoreFailed = !Number.isSafeInteger(page) || page < 1;
                const initialPage = restoreFailed ? 1 :
                    book.totalPages && book.totalPages > 0 ? Math.min(page, book.totalPages) : page;
                setSession({ selectedBook: book, userId, initialPage, restoreFailed });
            } catch {
                if (!signal.aborted) setError('Could not load this book.');
            }
        }
        void load();
        return () => controller.abort();
    }, [bookId, userId, setSelectedBook, attempt]);

    if (session) return <Reader {...session} />;
    return (
        <div className="min-h-screen bg-neutral-900 text-gray-100 flex flex-col gap-4 items-center justify-center">
            {error ? <>
                <p role="alert">{error}</p>
                <button onClick={() => { setError(''); setAttempt(n => n + 1); }} className="underline">Try again</button>
                <button onClick={() => router.push('/library')} className="underline">Library</button>
            </> : <Loader2 aria-label="Loading book" className="w-8 h-8 animate-spin" />}
        </div>
    );
}

interface Recognition {
    start(): void;
    stop(): void;
    abort(): void;
    onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
    onend: (() => void) | null;
    onerror: (() => void) | null;
}

function Reader({ selectedBook, userId, initialPage, restoreFailed }: ReaderSession) {
    const router = useRouter();
    const bookId = selectedBook.id;
    const [numPages, setNumPages] = useState<number | null>(null);
    const [pageNumber, setPageNumber] = useState(initialPage);
    const [pageError, setPageError] = useState(false);
    const [saveError, setSaveError] = useState(restoreFailed);
    const requestedPage = useRef(initialPage);
    const userMoved = useRef(false);
    const saving = useRef(Promise.resolve());
    const savedPage = useRef(initialPage);
    const viewport = useRef<HTMLElement>(null);
    const onError = useCallback(() => setPageError(true), []);
    const onReady = useCallback((page: number, total: number) => {
        // Ignore late render callbacks and never overwrite a saved page on initial load.
        if (page !== Math.min(requestedPage.current, total)) return;
        requestedPage.current = page;
        setNumPages(total);
        setPageNumber(page);
        if (!userMoved.current || savedPage.current === page || restoreFailed) return;
        savedPage.current = page;
        // Keep writes in order even when a user flips through several pages quickly.
        saving.current = saving.current.then(async () => {
            if (useChatStore.getState().userId !== userId || savedPage.current !== page) return;
            try {
                await progressAPI.update(bookId, page, total);
                setSaveError(false);
            } catch {
                setSaveError(true);
            }
        });
    }, [bookId, userId, restoreFailed]);

    function turnTo(page: number) {
        userMoved.current = true;
        requestedPage.current = page;
        setSelectionCoords(null);
        setPageError(false);
        setPageNumber(page);
        viewport.current?.scrollTo(0, 0);
    }

    const [scale, setScale] = useState(1.0);

    // AI Interaction State
    const [isVoiceActive, setIsVoiceActive] = useState(false);
    const [selectedText, setSelectedText] = useState('');
    const [selectionCoords, setSelectionCoords] = useState<{ x: number, y: number } | null>(null);
    const [isProcessing, setIsProcessing] = useState(false);

    // Sidebar State
    const [aiResponse, setAiResponse] = useState('');
    const [isSidebarOpen, setIsSidebarOpen] = useState(false);
    const [isSpeaking, setIsSpeaking] = useState(false);

    // Refs
    const recognitionRef = useRef<Recognition | null>(null);
    const [canListen, setCanListen] = useState(false);
    const stopTypingRef = useRef<boolean>(false);

    useEffect(() => {
        const browser = window as Window & {
            SpeechRecognition?: new () => Recognition;
            webkitSpeechRecognition?: new () => Recognition;
        };
        const Speech = browser.SpeechRecognition || browser.webkitSpeechRecognition;
        if (Speech) {
            const recognizer = new Speech();
            recognitionRef.current = recognizer;
            recognizer.onresult = event => askByVoice(event.results[0][0].transcript);
            recognizer.onend = recognizer.onerror = () => setIsVoiceActive(false);
            setCanListen(true);
        }
        return () => {
            const recognizer = recognitionRef.current;
            if (recognizer) {
                recognizer.onresult = recognizer.onend = recognizer.onerror = null;
                recognizer.abort();
            }
            stopTypingRef.current = true;
            window.speechSynthesis?.cancel();
        };
    }, []);

    // Handle Text Selection
    const handleTextSelection = () => {
        const selection = window.getSelection();
        if (selection && selection.toString().trim().length > 0) {
            const range = selection.getRangeAt(0);
            const rect = range.getBoundingClientRect();
            setSelectedText(selection.toString());
            setSelectionCoords({
                x: rect.left + (rect.width / 2),
                y: rect.top - 10
            });
        } else {
            setSelectionCoords(null);
        }
    };

    const stopAI = () => {
        // Stop Speaking
        if (window.speechSynthesis) {
            window.speechSynthesis.cancel();
        }
        setIsSpeaking(false);
        setIsProcessing(false);
        stopTypingRef.current = true;
    };

    // AI Query Handler
    const handleAiQuery = async (query: string, context?: string) => {
        setIsProcessing(true);
        setAiResponse(''); // Reset text
        setIsSidebarOpen(true); // Open sidebar
        stopTypingRef.current = false;

        try {
            const fullQuery = context
                ? `Context: "${context}". Question: ${query}`
                : query;

            const response = await queryAPI.query({
                query: fullQuery,
                userId,
                bookId,
                k: 3
            });

            if (stopTypingRef.current) return;

            // Stream text effect to sidebar
            typeWriterEffect(response.answer);

            // Speak response
            speakResponse(response.answer);

        } catch (error) {
            console.error('AI Query failed:', error);
            setAiResponse("Sorry, I couldn't process that request.");
        } finally {
            setIsProcessing(false);
            setSelectionCoords(null); // Clear menu
        }
    };

    const askByVoice = useEffectEvent((transcript: string) => void handleAiQuery(transcript));

    // Strip Markdown for cleaner speech
    const stripMarkdown = (text: string) => {
        return text
            .replace(/#{1,6}\s?/g, '') // Remove headers
            .replace(/\*\*/g, '')      // Remove bold
            .replace(/\*/g, '')        // Remove italic
            .replace(/`/g, '')         // Remove code
            .replace(/\[\d+\]/g, '')   // Remove citations
            .replace(/\n/g, '. ')      // Pause on newlines
            .trim();
    };

    const typeWriterEffect = (text: string) => {
        let i = 0;
        const speed = 20; // Slightly faster

        const type = () => {
            if (stopTypingRef.current) return;

            if (i < text.length) {
                setAiResponse(text.substring(0, i + 1));
                i++;
                setTimeout(type, speed);
            }
        };
        type();
    };

    const speakResponse = (text: string) => {
        if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel(); // Cancel previous
            const cleanText = stripMarkdown(text);
            const utterance = new SpeechSynthesisUtterance(cleanText);
            utterance.rate = 1.0;
            utterance.pitch = 1.0;
            utterance.onstart = () => setIsSpeaking(true);
            utterance.onend = () => setIsSpeaking(false);
            utterance.onerror = () => setIsSpeaking(false);
            window.speechSynthesis.speak(utterance);
        }
    };

    const toggleVoice = () => {
        if (isVoiceActive) {
            recognitionRef.current?.stop();
            setIsVoiceActive(false);
        } else {
            recognitionRef.current?.start();
            setIsVoiceActive(true);
        }
    };

    const Viewer = selectedBook.fileType === 'txt' || selectedBook.fileType === 'epub' ? TextViewer : PDFViewer;
    return (
        <div className="h-screen bg-neutral-900 text-gray-100 flex flex-col overflow-hidden">

            {/* Top Bar */}
            <header className="h-16 bg-neutral-900/80 backdrop-blur-md border-b border-white/10 flex items-center justify-between px-6 z-50 shrink-0">
                <div className="flex items-center gap-4">
                    <button onClick={() => router.back()} className="p-2 hover:bg-white/10 rounded-full transition-colors">
                        <ChevronLeft className="w-5 h-5" />
                    </button>
                    <h1 className="font-semibold truncate max-w-xs md:max-w-md">
                        {selectedBook?.title || 'Book Reader'}
                    </h1>
                </div>

                <div className="flex items-center gap-3">
                    <button
                        onClick={toggleVoice}
                        disabled={!canListen}
                        title={canListen ? 'Ask by voice' : 'Voice input is unavailable in this browser'}
                        className={`p-2.5 rounded-full transition-all ${isVoiceActive
                            ? 'bg-red-500/20 text-red-500 animate-pulse ring-2 ring-red-500/50'
                            : 'bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white'
                            }`}
                    >
                        {isVoiceActive ? <Mic className="w-5 h-5" /> : <MicOff className="w-5 h-5" />}
                    </button>

                    <button
                        onClick={() => router.push(`/book/${bookId}/modes`)}
                        className="flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/20 transition-colors"
                    >
                        <Compass className="w-4 h-4" />
                        <span className="hidden sm:inline">Explore Modes</span>
                    </button>

                    <button
                        onClick={() => setIsSidebarOpen(!isSidebarOpen)}
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${isSidebarOpen ? 'bg-indigo-600 text-white' : 'bg-white/5 hover:bg-white/10 text-gray-300'
                            }`}
                    >
                        <MessageSquare className="w-4 h-4" />
                        <span className="hidden sm:inline">AI Panel</span>
                    </button>

                    <div className="w-px h-6 bg-white/10 mx-1" />

                    <button onClick={() => setScale(s => Math.max(0.5, s - 0.1))} className="p-2 hover:bg-white/10 rounded-full text-gray-400 hover:text-white">
                        <ZoomOut className="w-4 h-4" />
                    </button>
                    <span className="text-xs font-mono text-gray-500 w-12 text-center">{Math.round(scale * 100)}%</span>
                    <button onClick={() => setScale(s => Math.min(2.0, s + 0.1))} className="p-2 hover:bg-white/10 rounded-full text-gray-400 hover:text-white">
                        <ZoomIn className="w-4 h-4" />
                    </button>
                </div>
            </header>

            {/* Main Content Area */}
            <div className="flex-1 flex overflow-hidden relative">

                <main ref={viewport} onMouseUp={handleTextSelection}
                    className="flex-1 overflow-auto bg-neutral-900 scrollbar-thin scrollbar-thumb-white/10 p-3 pb-28 sm:p-8 sm:pb-28">
                    {saveError && <p role="alert" className="mb-3 text-center text-sm text-amber-300">
                        {restoreFailed ? 'Could not restore progress. Saving is paused. Reload to retry.' : 'Could not save your place.'}
                    </p>}
                    <div className="relative mx-auto h-fit w-fit">
                        {pageError ? (
                            <ReaderFallback book={selectedBook} retry={() => setPageError(false)} />
                        ) : (
                            <Viewer bookId={bookId} scale={scale} pageNumber={pageNumber}
                                onReady={onReady} onError={onError} />
                        )}
                    </div>
                </main>

                {/* Right Sidebar - AI Panel */}
                <AnimatePresence>
                    {isSidebarOpen && (
                        <motion.aside
                            initial={{ width: 0, opacity: 0 }}
                            animate={{ width: 350, opacity: 1 }}
                            exit={{ width: 0, opacity: 0 }}
                            transition={{ type: "spring", stiffness: 300, damping: 30 }}
                            className="bg-neutral-900 border-l border-white/10 flex flex-col z-40"
                        >
                            <div className="p-4 border-b border-white/10 flex items-center justify-between bg-neutral-900/50 backdrop-blur-sm">
                                <h2 className="font-semibold text-indigo-400 flex items-center gap-2">
                                    <Sparkles className="w-4 h-4" />
                                    AI Insight
                                </h2>
                                <button onClick={() => setIsSidebarOpen(false)} className="p-1 hover:bg-white/10 rounded-lg text-gray-400">
                                    <X className="w-4 h-4" />
                                </button>
                            </div>

                            <div className="flex-1 overflow-y-auto p-4 pt-4 space-y-4">
                                {aiResponse ? (
                                    <div className="prose prose-invert prose-sm max-w-none text-gray-300">
                                        <ReactMarkdown>{aiResponse}</ReactMarkdown>
                                    </div>
                                ) : (
                                    <div className="h-full flex flex-col items-center justify-center text-gray-500 space-y-3 opacity-60">
                                        <MessageSquare className="w-10 h-10" />
                                        <p className="text-center text-sm px-8">
                                            Select text in the book or use voice to start a discussion.
                                        </p>
                                    </div>
                                )}
                            </div>

                            {/* Control Bar */}
                            {(isSpeaking || isProcessing) && (
                                <div className="p-4 border-t border-white/10 bg-neutral-900/50 backdrop-blur-sm">
                                    <button
                                        onClick={stopAI}
                                        className="w-full py-2 bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-lg flex items-center justify-center gap-2 transition-colors border border-red-500/20"
                                    >
                                        <Square className="w-4 h-4 fill-current" />
                                        Stop Generation
                                    </button>
                                </div>
                            )}
                        </motion.aside>
                    )}
                </AnimatePresence>
            </div>

            {/* Floating Selection Menu */}
            <AnimatePresence>
                {selectionCoords && (
                    <motion.div
                        initial={{ opacity: 0, scale: 0.9, y: 5 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.9 }}
                        style={{ top: selectionCoords.y, left: selectionCoords.x }}
                        className="fixed z-50 -translate-x-1/2 -translate-y-full mb-2 flex gap-1 p-1 bg-neutral-900/90 backdrop-blur-xl border border-white/20 rounded-xl shadow-2xl"
                    >
                        <button
                            onClick={() => handleAiQuery("Explain this", selectedText)}
                            className="flex items-center gap-2 px-3 py-1.5 hover:bg-white/10 rounded-lg text-sm text-white transition-colors"
                        >
                            <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                            Explain
                        </button>
                        <div className="w-px bg-white/10 my-1" />
                        <button
                            onClick={() => handleAiQuery("Discuss this", selectedText)}
                            className="flex items-center gap-2 px-3 py-1.5 hover:bg-white/10 rounded-lg text-sm text-white transition-colors"
                        >
                            <MessageSquare className="w-3.5 h-3.5 text-emerald-400" />
                            Discuss
                        </button>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* Bottom Navigation Overlay (Centered on Main Area Only) */}
            <div className={`fixed bottom-6 transition-all duration-300 z-30 ${isSidebarOpen ? 'left-[calc(50%-175px)]' : 'left-1/2'} -translate-x-1/2 px-4 py-2 bg-neutral-900/80 backdrop-blur-md border border-white/10 rounded-full flex items-center gap-6 shadow-xl`}>
                <button
                    disabled={!numPages || pageNumber <= 1}
                    aria-label="Previous page"
                    onClick={() => turnTo(pageNumber - 1)}
                    className="p-2 hover:bg-white/10 rounded-full disabled:opacity-30 disabled:hover:bg-transparent"
                >
                    <ChevronLeft className="w-5 h-5 text-white" />
                </button>

                <span className="text-sm font-mono text-gray-300 min-w-[80px] text-center">
                    Page {pageNumber} of {numPages || '--'}
                </span>

                <button
                    disabled={!numPages || pageNumber >= numPages}
                    aria-label="Next page"
                    onClick={() => turnTo(pageNumber + 1)}
                    className="p-2 hover:bg-white/10 rounded-full disabled:opacity-30 disabled:hover:bg-transparent"
                >
                    <ChevronRight className="w-5 h-5 text-white" />
                </button>
            </div>
        </div>
    );
}
