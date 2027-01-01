import type { AuditLog, AuditLogEntry, Expense, InventoryItem, PaymentVoucher, Purchase, Transaction } from '../types.js';
import { findSerialInventoryRecord, isSerialInInventory, isSerialTrackedItem, normalizeSerial, parseTransactionSerials } from './serialNumbers.js';
import { isNonSaleStatus } from './transactionStatus.js';

export type RestorableEntityType = 'Transaction' | 'Purchase' | 'Expense' | 'PaymentVoucher';

export const RESTORABLE_ENTITY_TYPES: readonly RestorableEntityType[] = [
    'Transaction',
    'Purchase',
    'Expense',
    'PaymentVoucher',
] as const;

export function isRestorableEntityType(entityType: AuditLog['entityType']): entityType is RestorableEntityType {
    return (RESTORABLE_ENTITY_TYPES as readonly string[]).includes(entityType);
}

export type SnapshotParseResult<T = Record<string, unknown>> =
    | { ok: true; data: T }
    | { ok: false; error: string };

export function parseAuditSnapshot<T = Record<string, unknown>>(snapshotJson: string | null | undefined): SnapshotParseResult<T> {
    if (!snapshotJson || typeof snapshotJson !== 'string' || !snapshotJson.trim()) {
        return { ok: false, error: 'No snapshot payload is stored for this audit entry.' };
    }
    try {
        const parsed = JSON.parse(snapshotJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, error: 'Snapshot JSON is malformed (expected an object).' };
        }
        if (typeof (parsed as { id?: unknown }).id !== 'string' || !(parsed as { id: string }).id.trim()) {
            return { ok: false, error: 'Snapshot JSON is missing a valid record ID.' };
        }
        return { ok: true, data: parsed as T };
    } catch {
        return {
            ok: false,
            error: 'Snapshot JSON is malformed or was truncated when stored and cannot be safely restored.',
        };
    }
}

export interface RestoreValidationResult {
    ok: boolean;
    error?: string;
}

export function validateTransactionRestore(
    tx: Transaction,
    existingTransactions: Transaction[],
    inventory: InventoryItem[]
): RestoreValidationResult {
    if (existingTransactions.some(t => t.id === tx.id)) {
        return {
            ok: false,
            error: `Transaction ${tx.invoiceNumber || tx.id} already exists and cannot be restored twice.`,
        };
    }

    // GST numbers are unique per firm, so a number reissued since the deletion blocks the restore.
    if (tx.invoiceNumber && existingTransactions.some(t => t.firmId === tx.firmId && t.type === tx.type && t.invoiceNumber === tx.invoiceNumber)) {
        return { ok: false, error: `Number ${tx.invoiceNumber} is already used by another transaction.` };
    }

    if (!Array.isArray(tx.items)) {
        return { ok: false, error: 'Transaction snapshot is missing line items.' };
    }

    // Quotations and Cancelled transactions do not modify live stock.
    if (isNonSaleStatus(tx.status)) {
        return { ok: true };
    }

    const isReturn = tx.type === 'Return';
    const conflicts: string[] = [];
    const neededById = new Map<string, number>();

    for (const item of tx.items) {
        if (item.isCustom || item.isBuyback) continue;

        const serials = parseTransactionSerials(item.serialNumbers);
        if (serials.length > 0) {
            for (const sn of serials) {
                const normalized = normalizeSerial(sn);
                if (!normalized) continue;
                const invRecord = findSerialInventoryRecord(normalized, inventory);
                if (!isReturn) {
                    // Restoring a Sale needs the serialized unit to currently be in stock.
                    if (!invRecord || invRecord.stock < 1) {
                        conflicts.push(`Serial ${normalized} (${item.name}) is no longer in stock (already sold or removed).`);
                    }
                } else {
                    // Restoring a Return puts the serialized unit back in stock, so it must not already be in stock.
                    if (invRecord && invRecord.stock > 0) {
                        conflicts.push(`Serial ${normalized} (${item.name}) is already in stock.`);
                    }
                }
            }
            continue;
        }

        const invItem = inventory.find(i => i.id === item.id);
        const needed = (neededById.get(item.id) ?? 0) + item.quantity;
        neededById.set(item.id, needed);
        if (!isReturn) {
            if (!invItem) {
                conflicts.push(`${item.name}: inventory record no longer exists.`);
            } else if (invItem.stock < needed) {
                conflicts.push(`${item.name}: insufficient stock (${invItem.stock} available, need ${needed}).`);
            }
        } else if (invItem && isSerialTrackedItem(invItem) && invItem.stock > 0) {
            conflicts.push(`${item.name}: unit is already in stock.`);
        }
    }

    if (conflicts.length > 0) {
        return {
            ok: false,
            error: `Cannot restore transaction due to inventory conflict: ${conflicts.join(' ')}`,
        };
    }

    return { ok: true };
}

export function validatePurchaseRestore(
    purchase: Purchase,
    existingPurchases: Purchase[],
    inventory: InventoryItem[]
): RestoreValidationResult {
    if (existingPurchases.some(p => p.id === purchase.id)) {
        return {
            ok: false,
            error: `Purchase ${purchase.supplierInvoiceNumber || purchase.id} already exists and cannot be restored twice.`,
        };
    }

    if (!Array.isArray(purchase.items)) {
        return { ok: false, error: 'Purchase snapshot is missing line items.' };
    }

    if (purchase.status !== 'Received') {
        return { ok: true };
    }

    const conflicts: string[] = [];
    for (const item of purchase.items) {
        const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
        for (const sn of serials) {
            if (isSerialInInventory(sn, inventory)) {
                conflicts.push(`Serial ${sn} is already in stock.`);
            }
        }
    }

    if (conflicts.length > 0) {
        return {
            ok: false,
            error: `Cannot restore purchase because serial number(s) already exist in inventory: ${conflicts.join(' ')}`,
        };
    }

    return { ok: true };
}

export function validateExpenseRestore(
    expense: Expense,
    existingExpenses: Expense[]
): RestoreValidationResult {
    if (existingExpenses.some(e => e.id === expense.id)) {
        return {
            ok: false,
            error: `Expense ${expense.id} already exists and cannot be restored twice.`,
        };
    }
    if (typeof expense.amount !== 'number' || !Number.isFinite(expense.amount) || typeof expense.description !== 'string') {
        return { ok: false, error: 'Expense snapshot is missing required fields.' };
    }
    if (expense.items !== undefined) {
        if (!Array.isArray(expense.items) || expense.items.length === 0) {
            return { ok: false, error: 'Expense snapshot has invalid line items.' };
        }
        for (const item of expense.items) {
            if (
                !item
                || typeof item !== 'object'
                || typeof item.category !== 'string'
                || typeof item.taxableValue !== 'number'
                || !Number.isFinite(item.taxableValue)
                || typeof item.gstRate !== 'number'
                || !Number.isFinite(item.gstRate)
                || typeof item.lineTotal !== 'number'
                || !Number.isFinite(item.lineTotal)
            ) {
                return { ok: false, error: 'Expense snapshot contains a malformed line item.' };
            }
        }
    }
    if (expense.receipt !== undefined) {
        const r = expense.receipt;
        if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.filename !== 'string' || typeof r.mimeType !== 'string') {
            return { ok: false, error: 'Expense snapshot contains invalid receipt metadata.' };
        }
    }
    return { ok: true };
}

export function validatePaymentVoucherRestore(
    voucher: PaymentVoucher,
    existingVouchers: PaymentVoucher[]
): RestoreValidationResult {
    if (existingVouchers.some(v => v.id === voucher.id)) {
        return {
            ok: false,
            error: `Payment voucher ${voucher.id} already exists and cannot be restored twice.`,
        };
    }
    if (typeof voucher.amount !== 'number' || typeof voucher.partyName !== 'string') {
        return { ok: false, error: 'Payment voucher snapshot is missing required fields.' };
    }
    return { ok: true };
}

/** Fills the gaps older audit rows can have, so every viewer works on the same shape. */
export function toAuditLog(e: AuditLogEntry): AuditLog {
    return {
        id: e.id,
        date: e.date,
        action: e.action,
        source: e.source ?? 'server',
        entityType: e.entityType || 'AppData',
        entityId: e.entityId || '',
        userRole: e.userRole || 'staff',
        username: e.username,
        details: e.details || '',
        prevHash: e.prevHash,
        entryHash: e.entryHash,
        hasSnapshot: Boolean(e.hasSnapshot),
    };
}
