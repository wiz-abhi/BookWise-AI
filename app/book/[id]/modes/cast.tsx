'use client';

import { ReactNode, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { modeAPI } from '@/app/lib/api';
import { Character, Citation } from '@/lib/store';

type State = 'checking' | 'pending' | 'empty' | 'ready' | 'error';

export function useCast(bookId: string) {
    const [characters, setCharacters] = useState<Character[]>([]);
    const [status, setStatus] = useState<State>('checking');
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        const deadline = setTimeout(() => {
            controller.abort();
            clearTimeout(timer);
            setStatus('empty');
        }, 60_000);
        let delay = 2_000;
        async function check() {
            try {
                const result = await modeAPI.getCharacters(bookId, controller.signal);
                if (controller.signal.aborted) return;
                const cast = result.characters.filter((c: Character) => c.bookId === bookId);
                setCharacters(cast);
                if (cast.length) setStatus('ready');
                else if (result.status === 'empty') setStatus('empty');
                else if (result.status === 'unavailable') setStatus('error');
                else {
                    // An older API may return [] while extraction runs, without a status.
                    setStatus('pending');
                    timer = setTimeout(check, delay);
                    delay = Math.min(delay * 2, 10_000);
                    return;
                }
            } catch {
                if (controller.signal.aborted) return;
                setStatus('error');
            }
            clearTimeout(deadline);
        }
        void check();
        return () => {
            controller.abort();
            clearTimeout(timer);
            clearTimeout(deadline);
        };
    }, [bookId, attempt]);

    const refresh = () => {
        setStatus('checking');
        setAttempt(n => n + 1);
    };
    return { characters, status, refresh };
}

export function CastNotice({ cast }: { cast: ReturnType<typeof useCast> }) {
    const { status, refresh, characters } = cast;
    if (characters.length >= 2) return null;
    const waiting = status === 'checking' || status === 'pending';
    const message = status === 'checking' ? 'Checking characters…'
        : status === 'pending' ? 'Character analysis is in progress. Checking automatically…'
        : status === 'error' ? 'Could not load the cast.'
        : characters.length === 1 ? 'Multi-POV Replay needs at least two characters.'
        : 'No characters available. You can still use Companion.';
    return (
        <div role="status" className="text-sm text-gray-300">
            {message}
            {!waiting && <button onClick={refresh} className="ml-3 underline text-white">Check again</button>}
        </div>
    );
}

export function CastRequired({ children, minimum = 1 }: {
    children: (characters: Character[]) => ReactNode;
    minimum?: number;
}) {
    const { id } = useParams<{ id: string }>();
    const cast = useCast(id);
    if (cast.characters.length >= minimum) return children(cast.characters);
    return (
        <div className="min-h-screen bg-black text-gray-300 flex flex-col gap-4 items-center justify-center px-6">
            <CastNotice cast={cast} />
            <Link href={`/book/${id}/modes`} className="underline">Back to modes</Link>
        </div>
    );
}

export function RetrievedPassages({ citations }: { citations: Citation[] }) {
    if (!citations.length) return null;
    return (
        <section className="glass-panel rounded-xl p-4 border-white/10 space-y-2">
            <h3 className="text-xs text-gray-400 uppercase tracking-wider">Retrieved passages</h3>
            {citations.map((c, i) => (
                <details key={i} className="text-gray-300 text-sm">
                    <summary className="cursor-pointer">
                        {i + 1}. {c.bookTitle} {c.page ? `· p.${c.page}` : ''} {c.chapter}
                    </summary>
                    <p className="mt-1 text-gray-400 break-words">{c.excerpt}</p>
                </details>
            ))}
        </section>
    );
}
