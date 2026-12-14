import pdfParse from 'pdf-parse';
import EPub from 'epub2';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

export interface ParsedDocument {
    text: string;
    pages: PageContent[];
    metadata: {
        title?: string;
        author?: string;
        totalPages: number;
        language?: string;
    };
}

export interface PageContent {
    pageNumber: number;
    text: string;
    chapter?: string;
}

function ensureReadable(doc: ParsedDocument, type: string): ParsedDocument {
    if (!doc.pages.some(page => page.text.trim())) {
        throw new Error(type === 'pdf'
            ? 'No readable text found in this PDF. For scanned pages, run OCR and upload a searchable PDF.'
            : 'No readable text found in this document.');
    }
    return doc;
}

// pdf-parse 1.x's typings only mention Buffer, but its bundled pdf.js needs
// Uint8Array.slice() copy semantics; Node Buffer.slice() returns a shared view.
const parseBytes = pdfParse as (bytes: Uint8Array, options: pdfParse.Options) => Promise<pdfParse.Result>;

export async function parsePDF(buffer: Buffer): Promise<ParsedDocument> {
    const pages = new Map<number, PageContent>();
    let data: pdfParse.Result;
    try {
        data = await parseBytes(new Uint8Array(buffer), {
            async pagerender(page) {
                const { items } = await page.getTextContent({ normalizeWhitespace: true });
                let previousY: number | undefined;
                let text = '';
                for (const item of items) {
                    const y = item.transform[5];
                    if (previousY !== undefined && previousY !== y) text += '\n';
                    text += item.str;
                    previousY = y;
                }
                text = text.replace(/\0/g, '').trim();
                pages.set(page.pageNumber, { pageNumber: page.pageNumber, text });
                return text;
            },
        });
    } catch {
        throw new Error('Failed to parse PDF. Upload a valid, unlocked PDF.');
    }

    // pdf-parse catches individual page errors silently. A missed callback
    // is different from a successfully extracted blank page.
    if (pages.size !== data.numpages) {
        throw new Error('Could not extract all PDF pages. Please re-export the PDF and try again.');
    }
    return ensureReadable({
        text: data.text,
        pages: Array.from(pages.values()).sort((a, b) => a.pageNumber - b.pageNumber),
        metadata: {
            title: data.info?.Title,
            author: data.info?.Author,
            totalPages: data.numpages,
        },
    }, 'pdf');
}

export async function parseEPUB(buffer: Buffer): Promise<ParsedDocument> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bookwise-'));
    const tempFilePath = path.join(dir, 'book.epub');
    const pages: PageContent[] = [];
    let metadata: ParsedDocument['metadata'];
    try {
        await fs.writeFile(tempFilePath, buffer);
        // Await chapter reads outside of the event handler so a rejection
        // fails the ingestion job and always reaches the cleanup below.
        const epub = await EPub.createAsync(tempFilePath);
        const getChapter = promisify(epub.getChapter.bind(epub));
        for (const chapter of epub.flow) {
            if (!chapter.id) continue;
            const html = await getChapter(chapter.id);
            const text = html?.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
            if (text) pages.push({ pageNumber: pages.length + 1, text, chapter: chapter.title });
        }
        metadata = {
            title: epub.metadata.title,
            author: epub.metadata.creator,
            totalPages: pages.length,
            language: epub.metadata.language,
        };
    } catch {
        throw new Error('Failed to read EPUB or one of its chapters.');
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
    return ensureReadable({ text: pages.map(page => page.text).join('\n\n'), pages, metadata }, 'epub');
}

/** TXT has no physical pages. Use stable 500-word sections for navigation. */
export async function parseTXT(buffer: Buffer): Promise<ParsedDocument> {
    const text = buffer.toString('utf-8').trim();
    const words = text.split(/\s+/);
    const pages: PageContent[] = [];
    for (let i = 0; i < words.length; i += 500) {
        pages.push({ pageNumber: pages.length + 1, text: words.slice(i, i + 500).join(' ') });
    }
    return ensureReadable({ text, pages, metadata: { totalPages: pages.length } }, 'txt');
}

export async function parseDocument(buffer: Buffer, fileType: string): Promise<ParsedDocument> {
    switch (fileType.toLowerCase()) {
        case 'pdf': return parsePDF(buffer);
        case 'epub': return parseEPUB(buffer);
        case 'txt': return parseTXT(buffer);
        default: throw new Error('Unsupported file type');
    }
}
