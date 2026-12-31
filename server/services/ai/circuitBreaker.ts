/**
 * Per-backend circuit breaker and shared request latency budget utilities
 * for the unified AI router.
 */

export type AiBackendId = 'semantic' | 'ollama';

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
    /** Consecutive failures/timeouts before opening the circuit. Default: 3. */
    failureThreshold?: number;
    /** Milliseconds to keep circuit open before allowing a half-open probe. Default: 30_000. */
    cooldownMs?: number;
    /** Clock function for deterministic testing. Default: Date.now. */
    now?: () => number;
}

export interface CircuitBreakerSnapshot {
    state: CircuitState;
    consecutiveFailures: number;
    openedAt: number | null;
    lastFailureReason?: string;
}

export class CircuitBreaker {
    private readonly failureThreshold: number;
    private readonly cooldownMs: number;
    private readonly now: () => number;

    private state: CircuitState = 'closed';
    private consecutiveFailures = 0;
    private openedAt: number | null = null;
    private probeInFlight = false;
    private lastFailureReason?: string;

    constructor(options: CircuitBreakerOptions = {}) {
        this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
        this.cooldownMs = Math.max(1, options.cooldownMs ?? 30_000);
        this.now = options.now ?? Date.now;
    }

    /**
     * Returns true if a request is allowed to attempt this backend.
     * When open and cooldown has elapsed, transitions to half-open and permits a single probe.
     */
    canRequest(): boolean {
        if (this.state === 'closed') {
            return true;
        }
        if (this.state === 'open') {
            const elapsed = this.openedAt === null ? this.cooldownMs : this.now() - this.openedAt;
            if (elapsed >= this.cooldownMs) {
                this.state = 'half-open';
                this.probeInFlight = true;
                return true;
            }
            return false;
        }
        // half-open: only allow one concurrent probe at a time
        if (!this.probeInFlight) {
            this.probeInFlight = true;
            return true;
        }
        return false;
    }

    recordSuccess(): void {
        this.state = 'closed';
        this.consecutiveFailures = 0;
        this.openedAt = null;
        this.probeInFlight = false;
        this.lastFailureReason = undefined;
    }

    recordFailure(reason?: string): void {
        this.consecutiveFailures += 1;
        this.probeInFlight = false;
        if (reason) {
            this.lastFailureReason = reason;
        }
        if (this.state === 'half-open' || this.consecutiveFailures >= this.failureThreshold) {
            this.state = 'open';
            this.openedAt = this.now();
        }
    }

    getSnapshot(): CircuitBreakerSnapshot {
        // Reflect logical state without mutating probeInFlight.
        let effectiveState = this.state;
        if (
            this.state === 'open'
            && this.openedAt !== null
            && this.now() - this.openedAt >= this.cooldownMs
        ) {
            effectiveState = 'half-open';
        }
        return {
            state: effectiveState,
            consecutiveFailures: this.consecutiveFailures,
            openedAt: this.openedAt,
            lastFailureReason: this.lastFailureReason,
        };
    }

    reset(): void {
        this.state = 'closed';
        this.consecutiveFailures = 0;
        this.openedAt = null;
        this.probeInFlight = false;
        this.lastFailureReason = undefined;
    }
}

export class CircuitBreakerRegistry {
    private readonly breakers = new Map<AiBackendId, CircuitBreaker>();
    private readonly defaultOptions: CircuitBreakerOptions;

    constructor(options: CircuitBreakerOptions = {}) {
        this.defaultOptions = options;
    }

    get(backend: AiBackendId): CircuitBreaker {
        let breaker = this.breakers.get(backend);
        if (!breaker) {
            breaker = new CircuitBreaker(this.defaultOptions);
            this.breakers.set(backend, breaker);
        }
        return breaker;
    }

    reset(backend?: AiBackendId): void {
        if (backend) {
            this.breakers.get(backend)?.reset();
            return;
        }
        for (const breaker of this.breakers.values()) {
            breaker.reset();
        }
    }
}

/** Shared default registry used across AI router requests. */
export const defaultCircuitBreakers = new CircuitBreakerRegistry({
    failureThreshold: 3,
    cooldownMs: 30_000,
});

/**
 * Tracks a single wall-clock deadline shared across all hops in an AI request,
 * reserving time for downstream fallbacks so one slow backend cannot exhaust
 * the entire request budget.
 */
export class RequestBudget {
    readonly totalMs: number;
    private readonly deadline: number;
    private readonly now: () => number;

    constructor(totalMs: number, now: () => number = Date.now) {
        this.totalMs = Math.max(1, totalMs);
        this.now = now;
        this.deadline = this.now() + this.totalMs;
    }

    remainingMs(): number {
        return Math.max(0, this.deadline - this.now());
    }

    isExhausted(): boolean {
        return this.remainingMs() <= 0;
    }

    /**
     * Allocate a bounded timeout for the current hop.
     * - If there are no remaining fallback hops, grants the full remaining budget.
     * - If fallback hops exist, caps this hop to `share` of remaining time (and optional `maxMs`)
     *   so downstream hops still have budget to execute.
     */
    allocateHopMs(options: { hasFallback: boolean; share?: number; maxMs?: number }): number {
        const remaining = this.remainingMs();
        if (remaining <= 0) return 0;

        if (!options.hasFallback) {
            return options.maxMs ? Math.min(remaining, options.maxMs) : remaining;
        }

        const share = options.share ?? 0.5;
        const budgeted = Math.max(1, Math.floor(remaining * share));
        return options.maxMs ? Math.min(budgeted, options.maxMs) : budgeted;
    }
}
