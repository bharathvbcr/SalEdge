import { HeldBill } from '../types.js';
import { normalizeSerial } from './serialNumbers.js';

const DRAFT_KEY = 'bsms_sale_draft';
export const HELD_BILLS_LOCAL_KEY = 'bsms_held_bills_offline';
export const HELD_BILL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface SaleDraft {
    savedAt: string;
    selectedFirmId: string;
    saleDate: string;
    customerId?: string;
    validUntil?: string;
    customerName: string;
    customerPhone: string;
    customerGst: string;
    billingAddress: string;
    shippingAddress?: string;
    transporterName?: string;
    lrNumber?: string;
    dispatchVehicleNumber?: string;
    vehicleNumber: string;
    vehicleModel: string;
    saleCategory: string;
    placeOfSupply: string;
    cart: unknown[];
    payments: unknown[];
    notes: string;
    wizardStep: number;
    overallDiscount?: { type: 'percentage' | 'fixed'; value: number };
    finalPriceOverride?: number | null;
    finalPriceLocked?: boolean;
    pricingMode?: 'final-drives' | 'discount-drives';
    clubBuybackWithDiscount?: boolean;
}

export interface HeldBillSerialConflict {
    serial: string;
    heldBillId: string;
    heldBillLabel: string;
    customerName: string;
    savedAt: string;
}

/**
 * Drafts are restored straight into form state; a stale-schema or corrupted
 * draft previously crashed the whole sales form (e.g. serialNumbers missing ->
 * `.some()` on undefined). Validate shape before adopting anything.
 */
export function isValidSaleDraft(draft: SaleDraft): boolean {
    if (!draft || typeof draft !== 'object') return false;
    if (!Array.isArray(draft.cart) || !Array.isArray(draft.payments)) return false;

    const isRecord = (v: unknown): v is Record<string, unknown> =>
        v !== null && typeof v === 'object' && !Array.isArray(v);
    const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

    const cartOk = draft.cart.every(rawItem => {
        if (!isRecord(rawItem)) return false;
        const { price, quantity, serialNumbers, discount } = rawItem;
        if (!isFiniteNumber(price)) return false;
        if (!isFiniteNumber(quantity) || quantity <= 0) return false;
        if (!Array.isArray(serialNumbers) || !serialNumbers.every(s => typeof s === 'string')) return false;
        if (!isRecord(discount)) return false;
        if (discount.type !== 'percentage' && discount.type !== 'fixed') return false;
        return isFiniteNumber(discount.value);
    });
    if (!cartOk) return false;

    return draft.payments.every(rawPayment => {
        if (!isRecord(rawPayment)) return false;
        const { method, amount } = rawPayment;
        if (typeof method !== 'string') return false;
        return isFiniteNumber(amount) && amount >= 0;
    });
}

export function isValidHeldBill(bill: unknown): bill is HeldBill {
    if (!bill || typeof bill !== 'object') return false;
    const candidate = bill as Partial<HeldBill>;
    if (typeof candidate.id !== 'string' || !candidate.id.trim()) return false;
    if (typeof candidate.savedAt !== 'string' || !candidate.savedAt.trim()) return false;
    if (typeof candidate.expiresAt !== 'string' || !candidate.expiresAt.trim()) return false;
    return isValidSaleDraft(candidate as SaleDraft);
}

export function isHeldBillExpired(
    bill: Pick<HeldBill, 'expiresAt' | 'savedAt'>,
    now: Date = new Date(),
): boolean {
    const expiryTime = Date.parse(bill.expiresAt);
    if (!Number.isNaN(expiryTime)) {
        return now.getTime() >= expiryTime;
    }
    const savedTime = Date.parse(bill.savedAt);
    if (!Number.isNaN(savedTime)) {
        return now.getTime() >= savedTime + HELD_BILL_TTL_MS;
    }
    return false;
}

export function pruneExpiredHeldBills(bills: HeldBill[], now: Date = new Date()): HeldBill[] {
    return bills.filter(bill => isValidHeldBill(bill) && !isHeldBillExpired(bill, now));
}

export function loadLocalHeldBills(now: Date = new Date()): HeldBill[] {
    if (typeof localStorage === 'undefined') return [];
    try {
        const raw = localStorage.getItem(HELD_BILLS_LOCAL_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return pruneExpiredHeldBills(parsed, now);
    } catch {
        return [];
    }
}

export function saveLocalHeldBills(bills: HeldBill[]): void {
    if (typeof localStorage === 'undefined') return;
    try {
        localStorage.setItem(HELD_BILLS_LOCAL_KEY, JSON.stringify(bills));
    } catch {
        /* ignore quota errors */
    }
}

/**
 * Merges server-synced and offline-local held bills by ID, keeping the newest
 * `savedAt` timestamp for any duplicate ID and dropping expired/invalid entries.
 */
export function mergeHeldBills(
    serverBills: HeldBill[],
    localBills: HeldBill[],
    now: Date = new Date(),
): HeldBill[] {
    const byId = new Map<string, HeldBill>();
    const addCandidate = (bill: HeldBill) => {
        if (!isValidHeldBill(bill) || isHeldBillExpired(bill, now)) return;
        const existing = byId.get(bill.id);
        if (!existing || Date.parse(bill.savedAt) > Date.parse(existing.savedAt)) {
            byId.set(bill.id, bill);
        }
    };
    serverBills.forEach(addCandidate);
    localBills.forEach(addCandidate);
    return Array.from(byId.values()).sort(
        (a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt)
    );
}

/** Extracts normalized non-empty serial numbers reserved inside a held bill's cart. */
export function extractHeldBillSerials(bill: Pick<HeldBill, 'cart'>): string[] {
    if (!Array.isArray(bill.cart)) return [];
    const serials: string[] = [];
    for (const rawItem of bill.cart) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as { isCustom?: boolean; isBuyback?: boolean; serialNumbers?: unknown };
        if (item.isCustom || item.isBuyback) continue;
        if (!Array.isArray(item.serialNumbers)) continue;
        for (const s of item.serialNumbers) {
            if (typeof s === 'string') {
                const normalized = normalizeSerial(s);
                if (normalized) serials.push(normalized);
            }
        }
    }
    return serials;
}

/**
 * Checks whether any of `serials` are already reserved in another active
 * (non-expired) held bill. Returns soft-warning conflict descriptors.
 */
export function findHeldBillSerialConflicts(
    serials: string[],
    heldBills: HeldBill[],
    excludeHeldBillId?: string,
    now: Date = new Date(),
): HeldBillSerialConflict[] {
    const lookup = new Map<string, string>(); // normalized lowercase -> original display
    for (const s of serials) {
        const normalized = normalizeSerial(s).toLowerCase();
        if (normalized && !lookup.has(normalized)) {
            lookup.set(normalized, s.trim());
        }
    }
    if (lookup.size === 0) return [];

    const conflicts: HeldBillSerialConflict[] = [];
    const seen = new Set<string>();

    for (const bill of heldBills) {
        if (excludeHeldBillId && bill.id === excludeHeldBillId) continue;
        if (!isValidHeldBill(bill) || isHeldBillExpired(bill, now)) continue;

        const billSerials = extractHeldBillSerials(bill);
        for (const reserved of billSerials) {
            const key = reserved.toLowerCase();
            const matchedDisplay = lookup.get(key);
            if (!matchedDisplay) continue;
            const dedupeKey = `${key}::${bill.id}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
            conflicts.push({
                serial: matchedDisplay,
                heldBillId: bill.id,
                heldBillLabel: bill.label || bill.customerName || `Held Bill ${bill.id.slice(-4)}`,
                customerName: bill.customerName || 'Walk-in / Unassigned',
                savedAt: bill.savedAt,
            });
        }
    }

    return conflicts;
}

// ---------------------------------------------------------------------------
// Legacy single-tab sessionStorage helpers (kept for graceful cleanup/migration)
// ---------------------------------------------------------------------------

export function saveSaleDraft(draft: SaleDraft) {
    if (typeof sessionStorage === 'undefined') return;
    try {
        sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
        /* ignore quota errors */
    }
}

export function loadSaleDraft(): SaleDraft | null {
    if (typeof sessionStorage === 'undefined') return null;
    try {
        const raw = sessionStorage.getItem(DRAFT_KEY);
        return raw ? JSON.parse(raw) as SaleDraft : null;
    } catch {
        return null;
    }
}

export function clearSaleDraft() {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(DRAFT_KEY);
}

export function hasSaleDraft(): boolean {
    const draft = loadSaleDraft();
    return !!draft && isValidSaleDraft(draft);
}

/** Returns the draft when it is safe to restore, null otherwise. */
export function loadValidatedSaleDraft(): SaleDraft | null {
    const draft = loadSaleDraft();
    if (!draft) return null;
    if (!isValidSaleDraft(draft)) {
        clearSaleDraft();
        return null;
    }
    return draft;
}
