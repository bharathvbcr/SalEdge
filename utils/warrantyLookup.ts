import { Transaction, WarrantyLog } from '../types.ts';
import { calendarDaysUntil, computeWarrantyEnds, isOnOrBeforeDay } from './warrantyDates.ts';

export interface WarrantyStatus {
    text: 'In Guarantee' | 'In Warranty' | 'Expired' | 'Not Sold' | 'Replaced' | 'Voided';
    className: string;
    daysRemaining: number | null;
    phase: 'guarantee' | 'warranty' | 'expired' | 'none' | 'replaced';
}

export function getWarrantyStatus(log: WarrantyLog): WarrantyStatus {
    if (log.claimStatus === 'Replaced' || log.replacedBySerialNumber) {
        return {
            text: 'Replaced',
            className: 'bg-purple-100 dark:bg-purple-900/30 text-purple-800 dark:text-purple-200',
            daysRemaining: 0,
            phase: 'replaced',
        };
    }
    if (log.claimStatus === 'Voided') {
        return {
            text: 'Voided',
            className: 'bg-status-red-bg text-status-red-text',
            daysRemaining: 0,
            phase: 'expired',
        };
    }

    // Compare on LOCAL CALENDAR DAYS so coverage doesn't lapse mid-morning of
    // the expiry day for IST users (ends were stored as UTC instants).
    const now = new Date();
    const guaranteeEnd = new Date(log.guaranteeEndDate);
    const warrantyEnd = new Date(log.warrantyEndDate);

    if (isOnOrBeforeDay(now, guaranteeEnd)) {
        return {
            text: 'In Guarantee',
            className: 'bg-status-green-bg text-status-green-text',
            daysRemaining: Math.max(0, calendarDaysUntil(guaranteeEnd, now)),
            phase: 'guarantee',
        };
    }
    if (isOnOrBeforeDay(now, warrantyEnd)) {
        return {
            text: 'In Warranty',
            className: 'bg-status-yellow-bg text-status-yellow-text',
            daysRemaining: Math.max(0, calendarDaysUntil(warrantyEnd, now)),
            phase: 'warranty',
        };
    }
    return {
        text: 'Expired',
        className: 'bg-status-red-bg text-status-red-text',
        daysRemaining: 0,
        phase: 'expired',
    };
}

export function lookupWarrantyBySerial(serial: string, logs: WarrantyLog[]): WarrantyLog | null {
    const q = serial.trim().toLowerCase();
    if (!q) return null;
    return logs.find(l => l.serialNumber.toLowerCase() === q) ?? null;
}

export function searchWarrantyLogs(query: string, logs: WarrantyLog[], limit?: number): WarrantyLog[] {
    const q = query.trim().toLowerCase();
    const sorted = [...logs].sort((a, b) => new Date(b.saleDate).getTime() - new Date(a.saleDate).getTime());
    if (!q) {
        return limit == null ? sorted : sorted.slice(0, limit);
    }
    const matched = sorted.filter(l =>
        l.serialNumber.toLowerCase().includes(q) ||
        l.customerName.toLowerCase().includes(q) ||
        l.customerPhone.includes(q) ||
        l.productName.toLowerCase().includes(q) ||
        (l.saleCategory?.toLowerCase().includes(q) ?? false) ||
        (l.vehicleNumber?.toLowerCase().includes(q) ?? false) ||
        (l.vehicleModel?.toLowerCase().includes(q) ?? false)
    );
    return limit == null ? matched : matched.slice(0, limit);
}

export function formatWarrantyVehicleDetails(
    log: Pick<WarrantyLog, 'transactionId' | 'saleCategory' | 'vehicleModel' | 'vehicleNumber'>,
    transactions?: Transaction[]
): string {
    const linkedTx = transactions?.find(t => t.id === log.transactionId);
    const saleCategory = log.saleCategory?.trim() || linkedTx?.saleCategory?.trim() || '';
    const vehicleModel = log.vehicleModel?.trim() || linkedTx?.vehicleModel?.trim() || '';
    const vehicleNumber = log.vehicleNumber?.trim() || linkedTx?.vehicleNumber?.trim() || '';

    const parts = [
        saleCategory ? `[${saleCategory}]` : '',
        vehicleModel,
        vehicleNumber,
    ].filter(Boolean);

    return parts.join(' ');
}

export function getExpiringSoonWarranties(
    logs: WarrantyLog[],
    now: Date = new Date(),
    maxDays: number = 30,
    limit?: number
): WarrantyLog[] {
    const expiring = logs
        .filter(log => {
            const daysRemaining = calendarDaysUntil(new Date(log.warrantyEndDate), now);
            return daysRemaining >= 0 && daysRemaining <= maxDays;
        })
        .sort((a, b) => new Date(a.warrantyEndDate).getTime() - new Date(b.warrantyEndDate).getTime());

    return limit == null ? expiring : expiring.slice(0, limit);
}

export function reconcileTransactionWarrantyLogs(
    existingLogs: WarrantyLog[],
    transaction: Transaction,
    idFactory: (index: number) => string = (index) => `WTY-${Date.now()}-${index}`
): WarrantyLog[] {
    const otherLogs: WarrantyLog[] = [];
    const existingForTx: WarrantyLog[] = [];

    for (const log of existingLogs) {
        if (log.transactionId === transaction.id) {
            existingForTx.push(log);
        } else {
            otherLogs.push(log);
        }
    }

    const isQualifyingSale =
        (transaction.status === 'Paid' || transaction.status === 'Due') &&
        transaction.type !== 'Return';

    if (!isQualifyingSale) {
        return otherLogs;
    }

    const desiredEntries: Omit<WarrantyLog, 'id'>[] = [];
    transaction.items.forEach(item => {
        if (item.serialNumbers && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
            const serials = item.serialNumbers.split(',').map(s => s.trim()).filter(Boolean);
            serials.forEach(serial => {
                const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                    transaction.date,
                    item.guaranteePeriodMonths || 0,
                    item.warrantyPeriodMonths || 0
                );
                desiredEntries.push({
                    transactionId: transaction.id,
                    inventoryId: item.id,
                    productName: item.name,
                    serialNumber: serial,
                    customerName: transaction.customerName,
                    customerPhone: transaction.customerPhone || '',
                    saleDate: transaction.date,
                    saleCategory: transaction.saleCategory,
                    vehicleNumber: transaction.vehicleNumber,
                    vehicleModel: transaction.vehicleModel,
                    guaranteePeriodMonths: item.guaranteePeriodMonths || 0,
                    guaranteeEndDate,
                    warrantyPeriodMonths: item.warrantyPeriodMonths || 0,
                    warrantyEndDate,
                });
            });
        }
    });

    const usedExisting = new Set<number>();
    const matchedIds: Array<string | undefined> = new Array(desiredEntries.length);

    // Pass 1: exact match on (inventoryId, normalized serialNumber)
    desiredEntries.forEach((desired, idx) => {
        const normSerial = desired.serialNumber.trim().toLowerCase();
        const matchIdx = existingForTx.findIndex((existing, eIdx) =>
            !usedExisting.has(eIdx) &&
            existing.inventoryId === desired.inventoryId &&
            existing.serialNumber.trim().toLowerCase() === normSerial
        );
        if (matchIdx !== -1) {
            usedExisting.add(matchIdx);
            matchedIds[idx] = existingForTx[matchIdx].id;
        }
    });

    // Pass 2: fallback match on normalized serialNumber within the same transaction
    desiredEntries.forEach((desired, idx) => {
        if (matchedIds[idx]) return;
        const normSerial = desired.serialNumber.trim().toLowerCase();
        const matchIdx = existingForTx.findIndex((existing, eIdx) =>
            !usedExisting.has(eIdx) &&
            existing.serialNumber.trim().toLowerCase() === normSerial
        );
        if (matchIdx !== -1) {
            usedExisting.add(matchIdx);
            matchedIds[idx] = existingForTx[matchIdx].id;
        }
    });

    // Pass 3: materialize reconciled logs, minting new IDs only for unmatched serials
    let mintedIndex = 0;
    const reconciledForTx: WarrantyLog[] = desiredEntries.map((desired, idx) => ({
        ...desired,
        id: matchedIds[idx] ?? idFactory(mintedIndex++),
    }));

    return [...otherLogs, ...reconciledForTx];
}

