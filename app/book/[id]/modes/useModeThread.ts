'use client';

import { useRef, useState } from 'react';
import { modeAPI } from '@/app/lib/api';
import { Citation, Message } from '@/lib/store';

type Thread = {
    bookId: string;
    characterId: string;
} | {
    bookId: string;
    maxPage: number;
    onPage: (page: number) => void;
};

/** Local to a keyed book/reader/mode/character. Late chunks cannot update the next session. */
export function useModeThread(scope: Thread) {
    const [messages, setMessages] = useState<Message[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const conversationId = useRef<string | null>(null);
    const pending = useRef(false);
    const nextId = useRef(0);

    async function handleSendMessage(query: string) {
        if (pending.current || !query.trim()) return;
        if (!conversationId.current) {
            conversationId.current = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        }
        const request = { bookId: scope.bookId, query, conversationId: conversationId.current };
        pending.current = true;
        setIsLoading(true);
        const timestamp = new Date();
        const userId = String(nextId.current++);
        const id = String(nextId.current++);
        setMessages(prev => [
            ...prev,
            { role: 'user', id: userId, content: query, timestamp },
            { role: 'assistant', id, content: '', timestamp, citations: [] },
        ]);
        function update(fn: (m: Message) => Message) {
            setMessages(prev => prev.map(m => m.id === id ? fn(m) : m));
        }
        const onChunk = (text: string) => update(m => ({ ...m, content: m.content + text }));
        function onMetadata(metadata: { citations?: Citation[]; currentPage?: number }) {
            if (metadata.citations) update(m => ({ ...m, citations: metadata.citations }));
            if ('onPage' in scope && metadata.currentPage && metadata.currentPage < scope.maxPage) {
                setMessages(prev => prev.slice(-2));
                scope.onPage(metadata.currentPage);
            }
        }
        try {
            if ('characterId' in scope) {
                await modeAPI.characterVoice({ ...request, characterId: scope.characterId }, onChunk, onMetadata);
            } else {
                await modeAPI.companion({ ...request, maxPage: scope.maxPage }, onChunk, onMetadata);
            }
        } catch {
            onChunk('\n\nThe response was interrupted. Please try again.');
        } finally {
            pending.current = false;
            setIsLoading(false);
        }
    }

    return { messages, isLoading, handleSendMessage };
}
