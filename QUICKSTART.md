# BookBuddy - Quick Start Guide

## Prerequisites Checklist

Before you begin, make sure you have:

- ✅ Node.js 22.3+ installed
- ✅ Docker and Docker Compose installed
- ✅ Neon DB account created
- ✅ Gemini API key (from Google AI Studio)

## Step-by-Step Setup

### 1. Set Up Neon DB

1. Go to [neon.tech](https://neon.tech) and create a free account
2. Create a new project called "bookbuddy"
3. Copy your connection string (it looks like: `postgresql://user:pass@host.neon.tech/dbname?sslmode=require`)
4. Save it in the backend configuration below. Wait until dependencies are installed before running migrations.

### 2. Get Gemini API Key

1. Go to [Google AI Studio](https://makersuite.google.com/app/apikey)
2. Create a new API key
3. Copy the key (starts with `AIza...`)

### 3. Configure Environment Variables

For a fresh checkout, run these commands at the project root. Keep existing configurations if upgrading.

```bash
cp env.example .env
cp backend/.env.example backend/.env
```

In the root `.env`, use `NEXT_PUBLIC_API_URL=http://localhost:3001/api`. In `backend/.env`, set:

- `DATABASE_URL` to your Neon connection string including TLS options.
- `GEMINI_API_KEY` to your API key.
- `JWT_SECRET` to a stable, random secret of at least 32 characters. Never expose it to the frontend.
- For local development: `REDIS_URL=redis://localhost:6379`, `STORAGE_TYPE=local`, `FRONTEND_URL=http://localhost:3000` and `PORT=3001`.

### 4. Install Dependencies and Migrate

```bash
# Install frontend dependencies
npm install

# Install backend dependencies
cd backend
npm install
cd ..
```

Confirm that `DATABASE_URL` targets the right database. Back up existing data first, then run this from the project root for both fresh installs and upgrades:

```bash
npm --prefix backend run migrate
```

Do not run `schema.sql` alone. Check [migration notes](docs/DEPLOYMENT.md) if you see a schema or history error.

### 5. Start Docker Services

Start Redis (required for job queue):

```bash
docker-compose up -d
```

Verify services are running:

```bash
docker-compose ps
```

You should see:
- `redis` - Running on port 6379

### 6. Start the Application

Open two terminal windows:

**Terminal 1 - Backend:**
```bash
cd backend
npm run dev
```

You should see:
```
✅ Connected to Neon DB (PostgreSQL)
📁 Local storage initialized at: ./uploads
🚀 BookBuddy API server running on port 3001
```

**Terminal 2 - Frontend:**
```bash
npm run dev
```

You should see:
```
  ▲ Next.js 16.0.4
  - Local:        http://localhost:3000
```

### 7. Test the Setup

1. Open your browser to [http://localhost:3000](http://localhost:3000)
2. Check [process liveness](http://localhost:3001/health), then [readiness](http://localhost:3001/ready) for the migrated schema and Redis.

## Testing File Upload

Sign in and upload a text-based PDF, TXT or EPUB in the browser. For curl, set `TOKEN` locally to the token returned by `POST /api/auth/login`. Do not share it.

```bash
curl -X POST http://localhost:3001/api/upload \
  -F "file=@/path/to/your/book.pdf" \
  -H "Authorization: Bearer $TOKEN" \
  -F "title=My Test Book" \
  -F "author=Test Author"
```

Replace `JOB_ID_HERE` with `ingestionJobId` from the upload response. Use the same account:

```bash
curl -H "Authorization: Bearer $TOKEN" http://localhost:3001/api/ingest/status/JOB_ID_HERE
```

Image-only PDFs require OCR before upload. If the queue is unavailable, check Redis before retrying.

## Troubleshooting

### Database Connection Issues

- Make sure your Neon DB connection string is correct
- Check that the database has the pgvector extension enabled
- Re-run `npm --prefix backend run migrate` from the repository root; a completed database reports that it is up to date.

### Redis Connection Issues

- Make sure Docker is running: `docker ps`
- Restart Redis: `docker-compose restart redis`

### Gemini API Issues

- Verify your API key is correct
- Check you have quota remaining (free tier has limits)
- Make sure there are no extra spaces in the `.env` file

### Port Already in Use

If port 3000 or 3001 is already in use:

```bash
# Find and kill the process
# Windows:
netstat -ano | findstr :3000
taskkill /PID <PID> /F

# Or change the port in .env
PORT=3002
```

## Next Steps

Once everything is running:

1. **Upload a book** - Try uploading a PDF, EPUB, or TXT file
2. **Monitor ingestion** - Watch the backend console for ingestion progress
3. **Check the database** - Verify chunks are being stored in Neon DB
4. **Verify chat** - Ask about an ingested book and check that citations refer to that book.

## Useful Commands

```bash
# View Docker logs
docker-compose logs -f redis

# Stop Docker services
docker-compose down

# Restart backend
cd backend && npm run dev

# Build for production
npm run build
cd backend && npm run build
```

## Support

If you encounter issues:

1. Check the console logs for error messages
2. Verify all environment variables are set correctly
3. Make sure all services (Neon DB, Redis) are accessible
4. Review the README.md for additional documentation

---

**You're all set!** 🎉 The backend is now ready to accept book uploads and process them through the ingestion pipeline.
