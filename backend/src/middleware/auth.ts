import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';

// Extend Express Request type to include user
declare global {
    namespace Express {
        interface Request {
            user?: {
                userId: string;
                email: string;
            };
        }
    }
}

const configuredSecret = process.env.JWT_SECRET;
if (process.env.NODE_ENV === 'production' && (!configuredSecret || configuredSecret.length < 32 || /your-secret-key|change-this|replace-me/i.test(configuredSecret))) {
    throw new Error('Set a JWT_SECRET with at least 32 characters before starting production.');
}
// A missing local secret must not make sessions predictable or valid between restarts.
const JWT_SECRET = configuredSecret || randomBytes(48).toString('hex');

function bearerToken(req: Request): string | undefined {
    return /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
}

function verifiedUser(token: string): NonNullable<Request['user']> {
    const parsed = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    if (typeof parsed !== 'object' || typeof parsed.userId !== 'string'
        || typeof parsed.email !== 'string'
        || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parsed.userId)) {
        throw new Error('Invalid session claims.');
    }
    return { userId: parsed.userId, email: parsed.email };
}

/**
 * Middleware to verify JWT token
 */
export const authenticateToken = (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req);

    if (!token) {
        return res.status(401).json({ error: 'Access token required' });
    }

    try {
        req.user = verifiedUser(token);
        next();
    } catch (error) {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
};

/**
 * Optional authentication - doesn't fail if no token provided
 */
export const optionalAuth = (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req);

    if (token) {
        try {
            req.user = verifiedUser(token);
        } catch (error) {
            // Token invalid, but we don't fail - just continue without user
            console.warn('Invalid token provided, continuing without authentication');
        }
    }

    next();
};

/**
 * Generate JWT token
 */
export const generateToken = (userId: string, email: string): string => {
    return jwt.sign(
        { userId, email },
        JWT_SECRET,
        { expiresIn: '7d', algorithm: 'HS256' } // Token expires in 7 days
    );
};
