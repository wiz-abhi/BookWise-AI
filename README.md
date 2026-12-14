# BookBuddy — Next-gen AI Book Companion

A production-ready RAG-based web application that allows users to upload books and have context-aware, citation-backed conversations with an AI assistant powered by Gemini.

## 🚀 Features

- **Multi-format Support**: Upload PDF, EPUB, and TXT files
- **Smart Ingestion**: Extract text from PDF, EPUB and TXT files. Run OCR on image-only PDFs before uploading
- **RAG-Powered Chat**: Context-aware conversations with accurate citations
- **User Memory**: Save quotes, preferences, and reading goals
- **Persona Modes**: Switch between Scholar, Friend, and Quizzer personalities
- **Vector Search**: Fast semantic search using PostgreSQL with pgvector

## 🛠️ Tech Stack

### Frontend
- **Next.js 16** with TypeScript and App Router
- **Tailwind CSS 4** for styling
- **Radix UI** for accessible components
- **Zustand** for state management
- **React Query** for data fetching

### Backend
- **Node.js/TypeScript** with Express
- **Neon DB** (Serverless PostgreSQL with pgvector)
- **Gemini** for chat and character analysis
- **Gemini embeddings** (existing books) or **multilingual E5-small** embeddings on the backend CPU for new uploads
- **Bull** for job queue (Redis)

### Storage
- Local filesystem (development)
- Backblaze B2 (S3-compatible, optional)

## 📋 Prerequisites

- Node.js 22.3+ and npm
- Neon DB account (free tier available)
- Gemini API key for chat generation and legacy Gemini indexes
- Docker and Docker Compose for Redis, or a reachable Redis instance

## 🏗️ Local Development Setup

### 1. Clone and Install Dependencies

```bash
# Install frontend dependencies
npm install

# Install backend dependencies
cd backend
npm install
cd ..
```

### 2. Set Up Environment Variables

For a new checkout, copy both templates. Do not overwrite existing configuration.

```bash
cp env.example .env
cp backend/.env.example backend/.env
```

- Frontend: set `NEXT_PUBLIC_API_URL` in the root `.env` (locally, `http://localhost:3001/api`). Keep credentials out of public variables.
- Backend: set `DATABASE_URL`, `REDIS_URL`, `GEMINI_API_KEY`, `FRONTEND_URL` and a stable random `JWT_SECRET` (at least 32 characters) in `backend/.env`. Use a secret manager for production. Changing the signing secret invalidates existing tokens.
- Use `STORAGE_TYPE=local` for development or configure a private B2 bucket for shared storage.

### 3. Create or upgrade the database

Use a dedicated PostgreSQL database with pgvector available, for example a [Neon](https://neon.tech) project. Set the backend's `DATABASE_URL` to the intended database, including TLS options for remote connections. **Back up existing databases before upgrading.** From the project root, after installing backend dependencies:

```bash
npm --prefix backend run migrate
```

Use the same command for new and existing installations. See [local embeddings and large-book indexing](docs/LOCAL_EMBEDDINGS.md) before enabling local embeddings. Running `schema.sql` alone omits character and reading-progress support. The migration runner converts legacy conversation IDs in place and records applied versions. See [migration and release notes](docs/DEPLOYMENT.md) for verification and recovery.

### 4. Start Docker Services

Start Redis (required for ingestion) unless using an external instance:

```bash
docker-compose up -d
```

### 5. Run the Application

```bash
# Terminal 1: Start backend
cd backend
npm run dev

# Terminal 2: Start frontend
npm run dev
```

The application will be available at:
- Frontend: http://localhost:3000
- Backend API: http://localhost:3001

## 📁 Project Structure

```
bookbuddy/
├── app/                    # Next.js app directory
│   ├── chat/              # Chat interface
│   ├── upload/            # File upload page
│   └── library/           # Book library
├── components/            # React components
│   ├── chat/             # Chat-related components
│   ├── upload/           # Upload components
│   └── quotes/           # Quotes panel
├── lib/                   # Utility functions
├── backend/              # Express backend
│   └── src/
│       ├── server.ts     # Main server file
│       ├── db/           # Database connection and schema
│       ├── routes/       # API routes
│       ├── services/     # Business logic
│       └── middleware/   # Express middleware
├── docker-compose.yml    # Docker services
└── env.example          # Environment variables template
```

## 🔧 Available Scripts

### Frontend
- `npm run dev` - Start development server
- `npm run build` - Build for production
- `npm start` - Start production server
- `npm run lint` - Run ESLint

### Backend
- `npm run dev` - Start development server with hot reload
- `npm run migrate` - Apply pending database migrations and validate the schema
- `npm run build` - Compile TypeScript
- `npm start` - Start production server
- `npm test` - Run tests

## 🌐 API Endpoints

For authenticated requests send `Authorization: Bearer <token>` using a token returned by `POST /api/auth/login`.

- `GET /health` - Process liveness
- `GET /ready` - Readiness, including the migrated database schema and Redis
- `POST /api/upload` - Upload a book
- `GET /api/ingest/status/:jobId` - Check ingestion status
- `POST /api/query` - Query with RAG
- `POST /api/chat/:convId/message` - Send chat message
- `GET /api/book/:id/file` - Get the original book file
- `GET /api/book/:id/pages/:page` - Read an EPUB chapter or TXT section
- `GET /api/book/:id/quotes` - Get the signed-in user’s saved quotes
- `POST /api/user/memory` - Save user preferences

## 🧪 Testing

```bash
# From the repository root after installing both dependency sets
npm test
```

The [offline regressions](tests/README.md) exercise real parser code and fixture-driven API and chat behavior without production services.

## 🚢 Deployment

Follow the [database migration and release checklist](docs/DEPLOYMENT.md). Building or starting the app does not apply database changes. For this release, see the [BookWise stability smoke checks](docs/STABILITY.md).

## 📝 Environment Variables

See `env.example` (frontend) and `backend/.env.example` (server).

## 🤝 Contributing

Contributions are welcome! Please read our contributing guidelines first.

## 📄 License

MIT License - see LICENSE file for details.

## 🙏 Acknowledgments

- Built with [Gemini AI](https://ai.google.dev/)
- Database powered by [Neon](https://neon.tech)
- Vector search with [pgvector](https://github.com/pgvector/pgvector)

---

**Note**: This project requires a Gemini API key. Get yours at [Google AI Studio](https://makersuite.google.com/app/apikey).
