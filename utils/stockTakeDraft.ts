import { createFormDraftStore } from './formDraft.ts';

const STOCK_TAKE_DRAFT_KEY = 'bsms_stock_take_draft';

export interface StockTakeDraft {
    savedAt: string;
    counts: Record<string, string>;
    /** Stock on hand when each row was counted. */
    stockAtCount?: Record<string, number>;
    search?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function isValidStockTakeDraft(draft: unknown): draft is StockTakeDraft {
    if (!isRecord(draft)) return false;
    if (typeof draft.savedAt !== 'string') return false;
    if (!isRecord(draft.counts)) return false;
    const entries = Object.entries(draft.counts);
    if (entries.length === 0) return false;
    return entries.every(([k, v]) => typeof k === 'string' && typeof v === 'string');
}

const store = createFormDraftStore<StockTakeDraft>(STOCK_TAKE_DRAFT_KEY, isValidStockTakeDraft);

export const saveStockTakeDraft = store.save;
export const loadStockTakeDraft = store.load;
export const clearStockTakeDraft = store.clear;
export const hasStockTakeDraft = store.has;
export const loadValidatedStockTakeDraft = store.loadValidated;
