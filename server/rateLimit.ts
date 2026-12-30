import { NextFunction, Request, Response } from 'express';

interface RateLimitEntry {
    count: number;
    resetAt: number;
}

interface RateLimitStore {
    [key: string]: RateLimitEntry;
}

export interface RateLimitOptions {
    /** Sliding window length in milliseconds. */
    windowMs: number;
    /** Maximum requests allowed per window per key. */
    max: number;
    /** Builds the bucket key; defaults to client IP. */
    keyExtractor?: (req: Request) => string;
}

/**
 * Minimal fixed-window rate limiter (no external dependency).
 * Each call creates its own isolated in-memory store so separate Express apps
 * and tests never share bucket state.
 * Emits 429 with a Retry-After header once `max` requests are exceeded.
 */
export function rateLimit(options: RateLimitOptions) {
    const { windowMs, max, keyExtractor } = options;
    const store: RateLimitStore = {};

    const timer = setInterval(() => {
        const now = Date.now();
        for (const key of Object.keys(store)) {
            if (store[key].resetAt <= now) delete store[key];
        }
    }, Math.min(windowMs, 60_000));
    timer.unref();

    return (req: Request, res: Response, next: NextFunction): void => {
        const key = `${keyExtractor ? keyExtractor(req) : req.ip ?? 'unknown'}`;
        const now = Date.now();
        const entry = store[key];

        if (!entry || entry.resetAt <= now) {
            store[key] = { count: 1, resetAt: now + windowMs };
            next();
            return;
        }

        if (entry.count >= max) {
            const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
            res.setHeader('Retry-After', retryAfterSec);
            res.status(429).json({ error: 'Too many requests. Please try again later.' });
            return;
        }

        entry.count += 1;
        next();
    };
}
