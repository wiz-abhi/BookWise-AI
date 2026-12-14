import './env'; // Must be first
import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
// dotenv loaded in ./env
import path from 'path';
import { initializeStorage } from './services/storage.service';
import { assertIngestionReady } from './services/ingestion.service';
import pool from './db';
import uploadRoutes from './routes/upload';
import queryRoutes from './routes/query';
import userRoutes from './routes/user';
import authRoutes from './routes/auth';
import modeRoutes from './routes/mode';
import progressRoutes from './routes/progress';

const app: Express = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(helmet()); // Security headers
app.use(cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:3000',
    credentials: true
}));
app.use(express.json({ limit: '50mb' })); // Parse JSON bodies
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(morgan('dev')); // Logging

// Health check endpoint
app.get('/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Keep the liveness probe cheap; readiness checks dependencies needed to ingest.
let readinessProbe: Promise<void> | undefined;
function checkReadiness(): Promise<void> {
    if (readinessProbe) return readinessProbe;
    readinessProbe = (async () => {
        // node-postgres supports a per-call timeout; its QueryConfig type omits it.
        const check = {
            text: `SELECT to_regclass('public.ingestion_jobs') IS NOT NULL
                       AND to_regclass('public.reading_progress') IS NOT NULL
                       AND to_regclass('public.characters') IS NOT NULL
                       AND to_regclass('public.ingestion_chunk_checkpoints') IS NOT NULL
                       AND EXISTS (
                           SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'public' AND table_name = 'books'
                              AND column_name = 'embedding_model'
                       )
                       AND EXISTS (
                           SELECT 1 FROM information_schema.columns
                            WHERE table_schema = 'public' AND table_name = 'chunks'
                              AND column_name = 'embedding_local'
                       )
                       AND (SELECT count(*) FROM information_schema.columns
                             WHERE table_schema = 'public' AND table_name = 'ingestion_jobs'
                               AND column_name IN ('run_id', 'attempt', 'checkpoint_key', 'retryable')) = 4 AS schema_ready`,
            query_timeout: 2_500,
        };
        const result = await pool.query<{ schema_ready: boolean }>(check);
        if (!result.rows[0]?.schema_ready) throw new Error('Database schema is incomplete.');
        await assertIngestionReady();
    })().finally(() => { readinessProbe = undefined; });
    return readinessProbe;
}

app.get('/ready', async (_req: Request, res: Response) => {
    try {
        await checkReadiness();
        res.json({ status: 'ready' });
    } catch {
        res.status(503).json({ status: 'not_ready' });
    }
});

// API Routes
app.get('/api', (req: Request, res: Response) => {
    res.json({ message: 'BookWise API Server' });
});

// Auth routes
app.use('/api/auth', authRoutes);

// Upload routes
app.use('/api/upload', uploadRoutes);
app.use('/api/ingest', uploadRoutes);

// Query routes (legacy — kept for backward compatibility)
app.use('/api/query', queryRoutes);
app.use('/api/chat', queryRoutes);

// Mode routes (new — character exploration modes)
app.use('/api/mode', modeRoutes);

// Progress routes (reading progress tracking)
app.use('/api/progress', progressRoutes);

// User routes
app.use('/api/user', userRoutes);
app.use('/api/book', userRoutes);

// Error handling middleware
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
    console.error('Error:', err);
    res.status(500).json({
        error: 'Internal server error',
        message: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
});

// 404 handler
app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'Route not found' });
});

// Initialize storage and start server
async function startServer() {
    try {
        // Initialize storage (create directories/buckets)
        await initializeStorage();

        // Start server
        app.listen(PORT, () => {
            console.log(`🚀 BookBuddy API server running on port ${PORT}`);
            console.log(`📚 Environment: ${process.env.NODE_ENV || 'development'}`);
            console.log(`🔗 Health check: http://localhost:${PORT}/health`);
        });
    } catch (error) {
        console.error('Failed to start server:', error);
        process.exit(1);
    }
}

startServer();

export default app;
