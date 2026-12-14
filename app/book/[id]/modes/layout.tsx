'use client';

import { ReactNode, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useAuth } from '@/app/components/AuthProvider';
import { apiRequest } from '@/app/lib/api';
import { Book, useChatStore } from '@/lib/store';

// Remount all local drafts, selections and streams if the reader or URL book changes.
export default function ModesLayout({ children }: { children: ReactNode }) {
    const { id } = useParams<{ id: string }>();
    const { user, loading } = useAuth();
    const router = useRouter();
    useEffect(() => {
        if (!loading && !user) router.replace('/login');
    }, [loading, user, router]);

    if (!user || loading) return null;
    return <BookSession key={`${user.id}:${id}`} bookId={id}>{children}</BookSession>;
}

function BookSession({ bookId, children }: { bookId: string; children: ReactNode }) {
    const book = useChatStore(state => state.selectedBook);
    const setBook = useChatStore(state => state.setSelectedBook);
    const [error, setError] = useState(false);

    useEffect(() => {
        if (book?.id === bookId) return;
        const controller = new AbortController();
        apiRequest('/user/library', { signal: controller.signal })
            .then(async res => {
                if (!res.ok) throw new Error('Library unavailable');
                const { books } = await res.json();
                const match = books.find((b: Book) => b.id === bookId);
                if (!match) throw new Error('Book unavailable');
                if (!controller.signal.aborted) setBook(match);
            })
            .catch(() => { if (!controller.signal.aborted) setError(true); });
        return () => controller.abort();
    }, [bookId, book?.id, setBook]);

    if (book?.id === bookId) return children;
    return (
        <div role="status" className="min-h-screen bg-black text-gray-300 flex flex-col gap-4 items-center justify-center">
            {error ? 'Could not open this book.' : 'Opening book…'}
            <Link href="/library" className="underline">Back to library</Link>
        </div>
    );
}
