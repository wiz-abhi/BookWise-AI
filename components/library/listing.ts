import api from '@/lib/api';
import type { Book } from '@/lib/store';

export type LibraryBook = Book & {
    fileType?: string;
    isOwner: boolean;
    ingestionJobId?: string;
    characterCount?: number;
    ingestionStatus?: 'pending' | 'processing' | 'completed' | 'failed';
};

export async function getLibrary(signal: AbortSignal) {
    const { data } = await api.get<{ books: LibraryBook[] }>('/user/library', { signal, timeout: 20_000 });
    if (!Array.isArray(data.books)) throw new Error('Invalid library response');
    return data.books;
}

export function canRead(book: LibraryBook) {
    return !book.ingestionStatus || book.ingestionStatus === 'completed';
}

export function bookStatus(book: LibraryBook) {
    return book.ingestionStatus === 'failed' ? 'Processing failed' : 'Processing…';
}

export function indexingLink(book: LibraryBook) {
    return book.isOwner && !canRead(book) && book.ingestionJobId
        ? '/upload?job=' + encodeURIComponent(book.ingestionJobId) : undefined;
}
