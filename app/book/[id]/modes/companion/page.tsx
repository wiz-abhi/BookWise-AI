'use client';

import { useState, useEffect, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useChatStore } from '@/lib/store';
import { useModeThread } from '../useModeThread';
import { progressAPI } from '@/app/lib/api';

import { ChatInput } from '@/components/chat/ChatInput';
import { MessageList } from '@/components/chat/MessageList';
import {
    Coffee, ArrowLeft, BookOpen, Loader2,
    HelpCircle, Compass, Lightbulb, Settings
} from 'lucide-react';
import { ModeConfigModal } from '@/components/chat/ModeConfigModal';

const QUICK_ACTIONS = [
    { label: "What just happened?", icon: HelpCircle, prompt: "Can you explain what just happened in the part I just read? I want to make sure I understood it correctly." },
    { label: "Gossip time", icon: Coffee, prompt: "Let's gossip! What do you think about the characters so far? Who's your favorite? Anyone annoying you?" },
    { label: "What might happen next?", icon: Compass, prompt: "What do you think is going to happen next? I have some theories but I want to hear yours first!" },
    { label: "Explain context", icon: Lightbulb, prompt: "Can you help me understand the context or historical/cultural background of what's happening in the story right now?" },
];

export default function CompanionModePage() {
    const params = useParams();
    const router = useRouter();
    const selectedBook = useChatStore(state => state.selectedBook);
    const [readingProgress, setReadingProgress] = useState<{ currentPage: number; totalPages: number | null } | null>(null);
    const [progressError, setProgressError] = useState(false);
    const [isConfigOpen, setIsConfigOpen] = useState(false);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const bookId = params.id as string;

    // Mouse spotlight
    useEffect(() => {
        const handleMouseMove = (e: MouseEvent) => {
            if (containerRef.current) {
                const { left, top } = containerRef.current.getBoundingClientRect();
                containerRef.current.style.setProperty('--mouse-x', `${e.clientX - left}px`);
                containerRef.current.style.setProperty('--mouse-y', `${e.clientY - top}px`);
            }
        };
        window.addEventListener('mousemove', handleMouseMove);
        return () => window.removeEventListener('mousemove', handleMouseMove);
    }, []);

    useEffect(() => {
        let active = true;
        progressAPI.get(bookId)
            .then(data => { if (active) setReadingProgress(data.progress); })
            .catch(() => { if (active) setProgressError(true); });
        return () => { active = false; };
    }, [bookId]);

    const { messages, isLoading, handleSendMessage } = useModeThread({
        bookId,
        maxPage: readingProgress?.currentPage ?? 1,
        onPage: page => setReadingProgress(prev => ({ currentPage: page, totalPages: prev?.totalPages ?? null })),
    });

    // Auto-scroll
    useEffect(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [messages]);

    if (!readingProgress && !progressError) {
        return (
            <div className="min-h-screen bg-black flex items-center justify-center">
                <Loader2 className="w-8 h-8 text-amber-500 animate-spin" />
            </div>
        );
    }

    return (
        <div ref={containerRef} className="flex flex-col h-screen bg-[#0d0d0d] text-gray-100 overflow-hidden relative">
            <div className="absolute inset-0 bg-gradient-to-br from-teal-900/10 to-black pointer-events-none" />

            {/* Header */}
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-white/5 bg-[#0d0d0d]/80 backdrop-blur-md relative z-10 flex-shrink-0">
                <div className="flex items-center gap-3">
                    <button
                        onClick={() => router.push(`/book/${bookId}/modes`)}
                        className="p-2 rounded-xl glass-panel border border-white/10 text-gray-400 hover:text-white hover:bg-white/10 transition-all"
                        title="Back to Modes"
                    >
                        <ArrowLeft className="w-5 h-5" />
                    </button>
                    <div className="flex flex-col">
                        <h1 className="text-lg font-serif text-teal-50 font-medium">Reading {selectedBook?.title || 'Book'} together</h1>
                        <button 
                            onClick={() => setIsConfigOpen(true)}
                            className="flex items-center gap-1.5 mt-1 px-2.5 py-0.5 rounded-full bg-teal-500/10 border border-teal-500/20 text-[10px] text-teal-400 hover:bg-teal-500/20 transition-colors self-start"
                        >
                            {progressError ? 'Progress unavailable · searching page 1 only' : `Search through page ${readingProgress?.currentPage}`}
                        </button>
                    </div>
                </div>
                
                <button
                    onClick={() => setIsConfigOpen(true)}
                    className="p-2 rounded-xl glass-panel border border-white/10 text-gray-400 hover:text-white hover:bg-white/10 transition-all"
                    title="Configure Mode"
                >
                    <Settings className="w-4 h-4" />
                </button>
            </div>



            <ModeConfigModal
                isOpen={isConfigOpen}
                onClose={() => setIsConfigOpen(false)}
                onBack={() => router.push(`/book/${bookId}/modes`)}
                title="Companion Mode"
                description={`Reading ${selectedBook?.title || 'your book'} together${readingProgress ? ` · pg ${readingProgress.currentPage}${readingProgress.totalPages ? `/${readingProgress.totalPages}` : ''}` : ''}`}
            >
                <div className="space-y-4">
                    <button
                        onClick={() => router.push(`/library/book/${bookId}`)}
                        className="w-full flex items-center justify-center gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-400 hover:bg-amber-500/20 hover:text-amber-300 transition-all font-medium shadow-[0_0_15px_rgba(245,158,11,0.15)]"
                    >
                        <BookOpen className="w-4 h-4" />
                        Open Book to Read
                    </button>
                    <p className="text-xs text-gray-400 text-center px-4">
                        Companion searches through your saved page. Reopen this mode after reading further to refresh the limit.
                    </p>
                </div>
            </ModeConfigModal>

            {/* Main Chat Area */}
            <main className="flex-1 flex flex-col h-full pt-6 pb-2 max-w-5xl mx-auto w-full px-4 sm:px-6 relative z-10 overflow-hidden">

                {/* Messages */}
                <div className="flex-1 overflow-y-auto min-h-0 space-y-6 pr-2 scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent">
                    {messages.length === 0 ? (
                        <div className="h-full flex flex-col items-center justify-center space-y-8">
                            {/* Welcome message */}
                            <div className="text-center space-y-4 max-w-lg">
                                <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-teal-500/20 to-emerald-500/20 border border-teal-500/20 flex items-center justify-center mx-auto">
                                    <span className="text-3xl">☕</span>
                                </div>
                                <h2 className="text-xl font-bold text-teal-50">Hey! Ready to chat about the book? 📖</h2>
                                <p className="text-teal-100/60 text-sm leading-relaxed">
                                    Discuss what you’ve read, gossip about the characters, or guess what might happen next. I’ll search only the pages you’ve reached.
                                </p>
                            </div>

                            {/* Quick Actions */}
                            <div className="grid grid-cols-2 gap-3 w-full max-w-lg">
                                {QUICK_ACTIONS.map((action, idx) => {
                                    const Icon = action.icon;
                                    return (
                                        <button
                                            key={idx}
                                            onClick={() => handleSendMessage(action.prompt)}
                                            className="flex items-center gap-3 p-4 rounded-xl glass-panel border-white/5 hover:border-teal-500/30 hover:bg-teal-500/5 transition-all text-left group"
                                        >
                                            <Icon className="w-5 h-5 text-teal-400/60 group-hover:text-teal-400 transition-colors flex-shrink-0" />
                                            <span className="text-sm text-gray-400 group-hover:text-gray-200 transition-colors">{action.label}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    ) : (
                        <div className="pb-16">
                            <MessageList messages={messages} mode="companion" onReaction={handleSendMessage} isLoading={isLoading} />
                            <div ref={messagesEndRef} className="pt-2" />
                        </div>
                    )}
                </div>

                {/* Input */}
                <div className="mt-2">
                    <ChatInput
                        onSend={handleSendMessage}
                        isLoading={isLoading}
                        placeholder="Gossip, ask, or vent about the book..."
                    />
                </div>
            </main>
        </div>
    );
}
