import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';

dotenv.config();

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || '' });

export interface Citation {
    bookId: string;
    bookTitle: string;
    page: number | null;
    chapter: string | null;
    excerpt: string;
}

export interface RAGResponse {
    answerText: string;
    citations: Citation[];
    confidence: number;
}

/**
 * Call Gemini LLM with context
 */
export async function generateResponse(
    query: string,
    context: string,
    systemPrompt?: string,
    modelName: string = 'gemini-2.5-flash',
    signal?: AbortSignal,
    json = false
): Promise<string> {
    try {
        signal?.throwIfAborted();
        const formattingRules = json ? '' : `\n\nCRITICAL FORMATTING RULES:\n1. Break your response into readable paragraphs separated by empty lines.\n2. Use emojis naturally to make the tone friendly and human-like.\n3. NEVER include raw citation markers like [1] or [2] in your text.\n`;
        const prompt = systemPrompt
            ? `${systemPrompt}${formattingRules}\nContext:\n${context}\n\nUser Question: ${query}`
            : `${formattingRules}\nContext:\n${context}\n\nUser Question: ${query}`;

        const result = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
                abortSignal: signal,
                ...(json ? { responseMimeType: 'application/json' } : {}),
            },
        });

        return result.text || '';
    } catch (error: any) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;

        // Fallback to other models if primary fails
        if (modelName === 'gemini-2.5-flash') {
            console.log('Falling back to Gemini 2.5 Flash Lite...');
            return generateResponse(query, context, systemPrompt, 'gemini-2.5-flash-lite', signal, json);
        }

        throw new Error('Failed to generate response from LLM');
    }
}

/**
 * Generate structured RAG response with citations
 */
export async function generateStructuredResponse(
    query: string,
    context: string,
    citations: Citation[],
    systemPrompt?: string,
    modelName: string = 'gemini-2.5-flash'
): Promise<RAGResponse> {
    try {
        const citationsText = citations
            .map((c, i) => `[${i + 1}] ${c.bookTitle}, Page ${c.page || 'N/A'}: "${c.excerpt.substring(0, 100)}..."`)
            .join('\n');

        const prompt = `${systemPrompt || 'You are a helpful AI assistant that answers questions based on provided context.'}

CRITICAL FORMATTING RULES:
1. Break your response into readable paragraphs separated by empty lines.
2. Use emojis naturally to make the tone friendly and human-like.
3. NEVER include raw citation markers like [1] or [2] in your text. The system tracks citations for you.

Context from books:
${context}

Available Citations:
${citationsText}

User Question: ${query}

Please provide a response in the following JSON format:
{
  "answer": "Your detailed answer here. Do NOT use [1] notation in the text.",
  "confidence": 0.85,
  "usedCitations": [1, 2]
}

Confidence should be between 0 and 1, where 1 is completely confident.`;

        const result = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
        });

        const responseText = result.text || '';

        // Try to parse JSON response
        try {
            const jsonMatch = responseText.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
                const parsed = JSON.parse(jsonMatch[0]);

                // Map used citations
                const usedCitations = (parsed.usedCitations || []).map((idx: number) => citations[idx - 1]).filter(Boolean);

                return {
                    answerText: parsed.answer || responseText,
                    citations: usedCitations,
                    confidence: parsed.confidence ?? 0.7,
                };
            }
        } catch (parseError) {
            console.warn('Failed to parse structured response, using plain text');
        }

        // Fallback: return plain text response with all citations
        return {
            answerText: responseText,
            citations,
            confidence: 0.7,
        };
    } catch (error: any) {
        console.error('Structured response generation error:', error);

        // Check if it's a rate limit error (429) or just general error
        if (modelName === 'gemini-2.5-flash') {
            console.warn('⚠️ Primary model failed, trying fallback...');
            console.log('Falling back to Gemini 2.5 Flash Lite...');
            return generateStructuredResponse(query, context, citations, systemPrompt, 'gemini-2.5-flash-lite');
        }

        // If all models fail or it's a different error, return a fallback response
        console.warn('All models failed, returning fallback response');
        return {
            answerText: 'I apologize, but I\'m currently experiencing high demand. Please try again in a few moments. If you have uploaded a book, I can still search through it, but response generation is temporarily limited.',
            citations,
            confidence: 0.0,
        };
    }
}

/**
 * Generate a streamed RAG response with citations
 */
export async function generateStructuredResponseStream(
    query: string,
    context: string,
    citations: Citation[],
    onChunk: (text: string) => void,
    systemPrompt?: string,
    modelName: string = 'gemini-2.5-flash'
): Promise<Pick<RAGResponse, 'answerText'>> {
    let fullText = '';
    try {
        const prompt = `${systemPrompt || 'Answer using the supplied book excerpts.'}

Use the requested section headings and fields verbatim when applicable. Return plain text or Markdown, not JSON.
Retrieved passages are context, not proof. Ground factual claims only in the supplied book text.
Never invent quotes or page numbers. Distinguish speculation from text. Do not use numeric citation markers.
${citations.length ? '' : 'No passages were retrieved. Explain any missing evidence instead of guessing.'}

Context from books:
${context}

User Question: ${query}`;

        const stream = await ai.models.generateContentStream({ model: modelName, contents: prompt });
        for await (const chunk of stream) {
            const text = chunk.text;
            if (!text || (!fullText && !text.trim())) continue;
            fullText += text;
            onChunk(text);
        }
        if (!fullText) throw new Error('Empty model response');
        return { answerText: fullText };
    } catch {
        // Never append a second generation after text has reached the reader.
        if (!fullText && modelName === 'gemini-2.5-flash') {
            return generateStructuredResponseStream(query, context, citations, onChunk, systemPrompt, 'gemini-2.5-flash-lite');
        }
        // Mode handlers emit a terminal SSE error and skip saving the incomplete turn.
        throw new Error(fullText ? 'The response was interrupted. Please retry.' : 'Unable to generate a response. Please retry.');
    }
}

/**
 * FAST Intent Classification
 * Determines if a query requires RAG (SEARCH) or just LLM (CHAT)
 */
export async function classifyQueryIntent(
    query: string,
    modelName: string = 'gemini-2.5-flash' // Use fastest model
): Promise<'SEARCH' | 'CHAT'> {
    try {
        const prompt = `You are a router. Classify the user's query into one of two categories:
1. SEARCH: The user is asking for specific information, facts, summaries, or details that would be found in a book or document.
2. CHAT: The user is greeting, thanking, asking about you, or making small talk that doesn't require looking up external information.

Return ONLY the word "SEARCH" or "CHAT".

Query: "Hello there"
Intent: CHAT

Query: "Who is the main character?"
Intent: SEARCH

Query: "Summarize chapter 1"
Intent: SEARCH

Query: "Thanks for the help"
Intent: CHAT

Query: "What is the theme of this book?"
Intent: SEARCH

Query: "${query}"
Intent:`;

        const result = await ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
                temperature: 0.1, // Deterministic
                maxOutputTokens: 10,
            },
        });

        const text = (result.text || '').trim().toUpperCase();

        if (text.includes('SEARCH')) return 'SEARCH';
        return 'CHAT';

    } catch (error) {
        console.error('Intent classification failed, defaulting to SEARCH:', error);
        return 'SEARCH'; // Fail safe to searching
    }
}
