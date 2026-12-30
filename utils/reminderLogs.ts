import { Customer, ReminderLog, Transaction } from '../types.ts';
import { isNonSaleTransaction } from './transactionStatus.ts';

export const MAX_REMINDER_LOGS = 2000;
export const REMINDER_LOG_MAX_AGE_DAYS = 180;
export const REMINDER_COOLDOWN_HOURS = 24;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Canonical customer key matching CustomersPage (`name.toLowerCase().trim()|phone.trim()`).
 */
export function buildCustomerKey(name: string, phone?: string | null): string {
    return `${(name || '').toLowerCase().trim()}|${(phone || '').trim()}`;
}

/**
 * Prunes reminder logs older than `maxAgeDays` (default 180) and caps total
 * length at `maxRecords` (default 2,000), keeping newest entries first.
 */
export function pruneReminderLogs(
    logs: ReminderLog[],
    nowMs: number = Date.now(),
    maxAgeDays: number = REMINDER_LOG_MAX_AGE_DAYS,
    maxRecords: number = MAX_REMINDER_LOGS
): ReminderLog[] {
    const cutoff = nowMs - maxAgeDays * DAY_MS;
    return logs
        .filter(log => {
            const ts = Date.parse(log.sentAt);
            return Number.isFinite(ts) && ts >= cutoff;
        })
        .sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt))
        .slice(0, maxRecords);
}

export function appendReminderLog(
    logs: ReminderLog[],
    entry: ReminderLog,
    nowMs: number = Date.now()
): ReminderLog[] {
    return pruneReminderLogs([entry, ...logs], nowMs);
}

export function getLatestReminderForCustomer(
    logs: ReminderLog[],
    customerId: string
): ReminderLog | undefined {
    let latest: ReminderLog | undefined;
    let latestTs = -Infinity;
    for (const log of logs) {
        if (log.customerId !== customerId) continue;
        const ts = Date.parse(log.sentAt);
        if (Number.isFinite(ts) && ts > latestTs) {
            latestTs = ts;
            latest = log;
        }
    }
    return latest;
}

export function getLatestReminderForTransaction(
    logs: ReminderLog[],
    transactionId: string
): ReminderLog | undefined {
    let latest: ReminderLog | undefined;
    let latestTs = -Infinity;
    for (const log of logs) {
        if (log.transactionId !== transactionId) continue;
        const ts = Date.parse(log.sentAt);
        if (Number.isFinite(ts) && ts > latestTs) {
            latestTs = ts;
            latest = log;
        }
    }
    return latest;
}

export function isWithinCooldown(
    log: ReminderLog | undefined,
    nowMs: number = Date.now(),
    cooldownHours: number = REMINDER_COOLDOWN_HOURS
): boolean {
    if (!log) return false;
    const ts = Date.parse(log.sentAt);
    if (!Number.isFinite(ts)) return false;
    const diff = nowMs - ts;
    return diff >= 0 && diff < cooldownHours * HOUR_MS;
}

export function formatRelativeReminderTime(
    sentAt: string,
    nowMs: number = Date.now()
): string {
    const ts = Date.parse(sentAt);
    if (!Number.isFinite(ts)) return 'Unknown';
    const diffMs = Math.max(0, nowMs - ts);
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'Just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays === 1) return 'Yesterday';
    return `${diffDays}d ago`;
}

export interface CustomerOverdueMeta {
    overdueDays: number;
    oldestDueDate: string | null;
    oldestDueTransactionId?: string;
    oldestInvoiceNumber?: string;
    dueInvoiceCount: number;
}

export function computeTransactionBalanceDue(tx: Transaction): number {
    if (isNonSaleTransaction(tx) || tx.type === 'Return') return 0;
    const paid = tx.payments.reduce((sum, p) => sum + p.amount, 0);
    return Math.max(0, tx.total - paid);
}

/**
 * Computes overdue aging for a customer from their unpaid Sale transactions.
 */
export function computeCustomerOverdueMeta(
    customer: Pick<Customer, 'transactionIds' | 'totalDue'>,
    transactions: Transaction[],
    nowMs: number = Date.now()
): CustomerOverdueMeta {
    if (customer.totalDue <= 0) {
        return { overdueDays: 0, oldestDueDate: null, dueInvoiceCount: 0 };
    }

    const txIdSet = new Set(customer.transactionIds);
    const dueSales = transactions.filter(t => {
        if (!txIdSet.has(t.id)) return false;
        if (t.type !== 'Sale' || isNonSaleTransaction(t)) return false;
        return computeTransactionBalanceDue(t) > 0;
    });

    if (dueSales.length === 0) {
        return { overdueDays: 0, oldestDueDate: null, dueInvoiceCount: 0 };
    }

    let oldestTx = dueSales[0];
    let oldestTs = Date.parse(oldestTx.paymentDueDate || oldestTx.date);

    for (const t of dueSales.slice(1)) {
        const ts = Date.parse(t.paymentDueDate || t.date);
        if (Number.isFinite(ts) && (!Number.isFinite(oldestTs) || ts < oldestTs)) {
            oldestTs = ts;
            oldestTx = t;
        }
    }

    const overdueDays = Number.isFinite(oldestTs) && nowMs > oldestTs
        ? Math.floor((nowMs - oldestTs) / DAY_MS)
        : 0;

    return {
        overdueDays,
        oldestDueDate: oldestTx.paymentDueDate || oldestTx.date,
        oldestDueTransactionId: oldestTx.id,
        oldestInvoiceNumber: oldestTx.invoiceNumber || oldestTx.id,
        dueInvoiceCount: dueSales.length,
    };
}
