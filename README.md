<div align="center">

<img src="docs/bookwise.svg" width="72" height="72" alt="BookWise open book logo">

# BookWise

**Ask about a scene, hear each character’s side, and find the passages behind the answer.**

[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](#license)
[![Node.js 22.3+](https://img.shields.io/badge/Node.js-22.3%2B-339933?logo=nodedotjs&logoColor=white)](backend/package.json)
[![Next.js 16](https://img.shields.io/badge/Next.js-16-111111?logo=nextdotjs)](package.json)
[![Gemini](https://img.shields.io/badge/AI-Gemini-6366F1?logo=googlegemini&logoColor=white)](https://ai.google.dev/)

[Features](#features) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Documentation](#documentation)

</div>

BookWise is a web reader for PDF, EPUB and TXT books. Upload a story, open it
in your library and ask a question as you read. Companion uses your reading
progress to limit which passages it brings into the conversation.

> [!NOTE]
> Completed books are shared with everyone signed in to the same BookWise
> instance. Only upload books you can share with that group.

## Why

Why did the narrator hide the letter? You might remember a clue from an
earlier chapter but want to avoid a plot summary that gives away the ending.
Ask Companion, check the passages it found, then try the same scene from
the perspective of the person who sent the letter.

## Features

- **Resumable indexing.** Track saved passages from your library. If processing
  fails and the job can be retried, choose **Check indexing → Resume indexing**
  to reuse completed batches without uploading the book again.
- **Companion.** Ask about events up to your current page and review the
  passages retrieved for your question.
- **Character Voice.** Talk to a character in the story. Each character has a
  separate conversation.
- **Motive.** Explore what might have led a character to make a decision.
- **Multi-POV.** Compare how different characters might interpret the same scene.
- **What-If.** Change a decision and explore how the story might unfold.
- **Reading progress.** Pick up where you left off and save quotes to revisit later.

## Quick start

You need Node.js 22.3 or newer, npm, PostgreSQL with pgvector
(such as [Neon](https://neon.tech)), Redis and a
[Gemini API key](https://aistudio.google.com/apikey). The included Docker
Compose file can run Redis locally.

1. Clone the repository and install both sets of dependencies.

   ```sh
   git clone https://github.com/wiz-abhi/BookWise-AI.git
   cd BookWise-AI
   npm ci
   npm --prefix backend ci
   ```

2. Copy the configuration templates on a fresh checkout.

   ```sh
   cp env.example .env
   cp backend/.env.example backend/.env
   ```

   In `.env`, set `NEXT_PUBLIC_API_URL=http://localhost:3001/api`.
   In `backend/.env`, set `DATABASE_URL`, `REDIS_URL`, `GEMINI_API_KEY`
   and a stable, random `JWT_SECRET` of at least 32 characters. Use
   `FRONTEND_URL=http://localhost:3000` and `STORAGE_TYPE=local` for development.

3. Start Redis and apply the database migrations. Skip the Docker command
   if you already have Redis running. Back up any existing database before
   [upgrading](docs/DEPLOYMENT.md).

   ```sh
   docker compose up -d redis
   npm --prefix backend run migrate
   ```

4. Start the API from the repository root.

   ```sh
   npm --prefix backend run dev
   ```

   In a second terminal at the repository root, start the reader.

   ```sh
   npm run dev
   ```

5. Open [BookWise](http://localhost:3000), create an account and upload a
   short book. Once processing finishes, open it from your library and ask
   Companion about the first page.

## How it works

The Next.js reader sends uploads to an Express API. A Bull worker uses
Redis to manage indexing jobs. It extracts text, splits it into passages
and stores Gemini embeddings in PostgreSQL with pgvector. Original files
can live on disk or in a private Backblaze B2 bucket.

For each question, BookWise searches for relevant passages and sends them
to Gemini with the question. The passage cards let you check the model’s
interpretation against the text. They do not guarantee every claim is correct.

PDF citations use page numbers. Run OCR on scanned PDFs before uploading.
The reader displays EPUB chapters as plain text and divides TXT files into
500-word sections.

## Documentation

| Topic | Guide |
| --- | --- |
| Configuration | [Frontend](env.example) and [backend](backend/.env.example) |
| Large books, retries and Gemini rate limits | [Indexing guide](docs/BOOK_INDEXING.md) |
| Authentication and endpoints | [API reference](docs/API.md) |
| Database upgrades and releases | [Deployment guide](docs/DEPLOYMENT.md) |
| Reader checks and known limits | [Stability notes](docs/STABILITY.md) |
| Offline regression tests | [Test guide](tests/README.md) |

## Contributing

Run the checks from the repository root before opening a pull request.

```sh
npm run lint
npm test
npm --prefix backend run build
npm run build
```

For changes to uploads, reading progress or chat, include the
[smoke checks](docs/STABILITY.md) you ran with a real book.

## License

BookWise is released under the MIT License.
