/**
 * Pure sessionStorage-backed modal draft persistence utilities.
 *
 * Drafts are scoped by firm ID, modal identifier, entity ID, and schema version,
 * expire automatically, detect stale server records before restoration, and fail
 * gracefully under QuotaExceededError or disabled storage environments.
 */

export const DEFAULT_MODAL_DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_MODAL_DRAFT_DEBOUNCE_MS = 300;
const DRAFT_KEY_PREFIX = 'bsms_modal_draft';

export interface ModalDraftEnvelope<T> {
    schemaVersion: number;
    savedAt: string;
    expiresAt: number;
    recordVersion?: string | number;
    data: T;
}

export interface LoadedModalDraft<T> {
    data: T;
    savedAt: string;
    expiresAt: number;
    recordVersion?: string | number;
    isStale: boolean;
    staleReason?: string;
}

export interface ModalDraftKeyParts {
    firmId?: string | null;
    modalId: string;
    entityId?: string | number | null;
    schemaVersion?: number;
}

export interface SaveModalDraftOptions {
    schemaVersion?: number;
    ttlMs?: number;
    recordVersion?: string | number;
    now?: number;
    storage?: Storage | null;
}

export interface LoadModalDraftOptions<T> {
    schemaVersion?: number;
    currentRecordVersion?: string | number;
    currentRecordUpdatedAt?: string | number;
    validate?: (data: unknown) => data is T;
    now?: number;
    storage?: Storage | null;
}

function normalizeSegment(value: string | number | null | undefined, fallback: string): string {
    if (value === null || value === undefined) return fallback;
    const trimmed = String(value).trim();
    return trimmed.length > 0 ? trimmed.replace(/[^a-zA-Z0-9._-]/g, '_') : fallback;
}

export function buildModalDraftKey(parts: ModalDraftKeyParts): string {
    const version = parts.schemaVersion ?? 1;
    const firm = normalizeSegment(parts.firmId, 'default');
    const modal = normalizeSegment(parts.modalId, 'modal');
    const entity = normalizeSegment(parts.entityId, 'new');
    return `${DRAFT_KEY_PREFIX}:v${version}:${firm}:${modal}:${entity}`;
}

export function getSessionStorageSafe(explicit?: Storage | null): Storage | null {
    if (explicit !== undefined) return explicit;
    try {
        if (typeof sessionStorage === 'undefined') return null;
        return sessionStorage;
    } catch {
        return null;
    }
}

function isBinaryObject(value: unknown): boolean {
    if (typeof File !== 'undefined' && value instanceof File) return true;
    if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
    return false;
}

/**
 * Strips non-serializable values (File, Blob, functions, symbols) so draft
 * serialization never throws or leaks binary handles into sessionStorage.
 */
export function sanitizeDraftValue(value: unknown): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'function' || typeof value === 'symbol') return undefined;
    if (isBinaryObject(value)) return undefined;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value
            .map(item => sanitizeDraftValue(item))
            .filter(item => item !== undefined);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const cleaned = sanitizeDraftValue(v);
        if (cleaned !== undefined) {
            out[k] = cleaned;
        }
    }
    return out;
}

/**
 * Computes a deterministic string fingerprint for a server record's editable
 * baseline so stale drafts can be detected if the server record changed.
 */
export function computeRecordVersion(value: unknown): string {
    try {
        return JSON.stringify(sanitizeDraftValue(value)) ?? '';
    } catch {
        return '';
    }
}

export function saveModalDraft<T>(
    key: string,
    data: T,
    options: SaveModalDraftOptions = {}
): boolean {
    const storage = getSessionStorageSafe(options.storage);
    if (!storage) return false;

    const now = options.now ?? Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_MODAL_DRAFT_TTL_MS;
    const envelope: ModalDraftEnvelope<unknown> = {
        schemaVersion: options.schemaVersion ?? 1,
        savedAt: new Date(now).toISOString(),
        expiresAt: now + ttlMs,
        ...(options.recordVersion !== undefined ? { recordVersion: options.recordVersion } : {}),
        data: sanitizeDraftValue(data),
    };

    try {
        storage.setItem(key, JSON.stringify(envelope));
        return true;
    } catch {
        // Gracefully ignore QuotaExceededError, SecurityError, or private-mode restrictions.
        return false;
    }
}

export function clearModalDraft(key: string, storage?: Storage | null): void {
    const target = getSessionStorageSafe(storage);
    if (!target) return;
    try {
        target.removeItem(key);
    } catch {
        // Ignore disabled storage errors.
    }
}

function parseTimestampMs(value: string | number | undefined): number | null {
    if (value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

export function loadModalDraft<T>(
    key: string,
    options: LoadModalDraftOptions<T> = {}
): LoadedModalDraft<T> | null {
    const storage = getSessionStorageSafe(options.storage);
    if (!storage) return null;

    let raw: string | null = null;
    try {
        raw = storage.getItem(key);
    } catch {
        return null;
    }
    if (!raw) return null;

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        clearModalDraft(key, storage);
        return null;
    }

    if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
    ) {
        clearModalDraft(key, storage);
        return null;
    }

    const envelope = parsed as Partial<ModalDraftEnvelope<T>>;
    const expectedVersion = options.schemaVersion ?? 1;
    if (
        envelope.schemaVersion !== expectedVersion ||
        typeof envelope.savedAt !== 'string' ||
        typeof envelope.expiresAt !== 'number' ||
        !Number.isFinite(envelope.expiresAt) ||
        envelope.data === undefined
    ) {
        clearModalDraft(key, storage);
        return null;
    }

    const now = options.now ?? Date.now();
    if (now > envelope.expiresAt) {
        clearModalDraft(key, storage);
        return null;
    }

    if (options.validate && !options.validate(envelope.data)) {
        clearModalDraft(key, storage);
        return null;
    }

    let isStale = false;
    let staleReason: string | undefined;

    if (
        options.currentRecordVersion !== undefined &&
        envelope.recordVersion !== undefined &&
        String(envelope.recordVersion) !== String(options.currentRecordVersion)
    ) {
        isStale = true;
        staleReason = 'This record has changed since the draft was saved. Restoring will overwrite newer values.';
    } else if (options.currentRecordUpdatedAt !== undefined) {
        const recordTs = parseTimestampMs(options.currentRecordUpdatedAt);
        const draftTs = parseTimestampMs(envelope.savedAt);
        if (recordTs !== null && draftTs !== null && recordTs > draftTs) {
            isStale = true;
            staleReason = 'A newer version of this record was saved after this draft. Restoring may overwrite recent changes.';
        }
    }

    return {
        data: envelope.data,
        savedAt: envelope.savedAt,
        expiresAt: envelope.expiresAt,
        recordVersion: envelope.recordVersion,
        isStale,
        staleReason,
    };
}

export interface DebouncedDraftWriter {
    schedule: (fn: () => void) => void;
    flush: () => void;
    cancel: () => void;
    isPending: () => boolean;
}

export function createDebouncedDraftWriter(
    delayMs: number = DEFAULT_MODAL_DRAFT_DEBOUNCE_MS
): DebouncedDraftWriter {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pendingFn: (() => void) | null = null;

    const cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        pendingFn = null;
    };

    const flush = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        if (pendingFn) {
            const fn = pendingFn;
            pendingFn = null;
            fn();
        }
    };

    const schedule = (fn: () => void) => {
        pendingFn = fn;
        if (timer !== null) {
            clearTimeout(timer);
        }
        timer = setTimeout(() => {
            timer = null;
            const run = pendingFn;
            pendingFn = null;
            run?.();
        }, delayMs);
    };

    return {
        schedule,
        flush,
        cancel,
        isPending: () => pendingFn !== null,
    };
}
