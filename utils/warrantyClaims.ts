import {
    InventoryItem,
    InventoryLog,
    UserRole,
    WarrantyClaim,
    WarrantyLog,
} from '../types.ts';
import { clampSerialStock, isSerialTrackedItem, normalizeSerial } from './serialNumbers.ts';

export interface DuplicateClaimCheck {
    allowed: boolean;
    reason?: string;
    existingClaimId?: string;
    replacedBySerialNumber?: string;
}

/**
 * Checks whether a new RMA claim may be initiated for a given WarrantyLog.
 * Blocks duplicate claims if the serial already has an active claim, has been replaced,
 * or has been voided.
 */
export function canStartWarrantyClaim(
    log: WarrantyLog,
    claims: WarrantyClaim[]
): DuplicateClaimCheck {
    const existingClaim = claims.find(
        c =>
            c.warrantyLogId === log.id &&
            c.status !== 'Closed' &&
            c.status !== 'OEM Rejected'
    ) ?? (log.activeClaimId ? claims.find(c => c.id === log.activeClaimId) : undefined);

    if (log.claimStatus === 'Replaced' || log.replacedBySerialNumber) {
        return {
            allowed: false,
            reason: log.replacedBySerialNumber
                ? `Serial ${log.serialNumber} was already replaced by ${log.replacedBySerialNumber}.`
                : `Serial ${log.serialNumber} has already been replaced under a prior claim.`,
            existingClaimId: existingClaim?.id ?? log.activeClaimId,
            replacedBySerialNumber: log.replacedBySerialNumber,
        };
    }

    if (log.claimStatus === 'Voided') {
        return {
            allowed: false,
            reason: `Warranty for serial ${log.serialNumber} has been voided.`,
            existingClaimId: existingClaim?.id ?? log.activeClaimId,
        };
    }

    if (log.claimStatus === 'Active' || existingClaim) {
        return {
            allowed: false,
            reason: `Serial ${log.serialNumber} already has an active claim (${existingClaim?.id ?? log.activeClaimId}).`,
            existingClaimId: existingClaim?.id ?? log.activeClaimId,
        };
    }

    return { allowed: true };
}

export interface CounterSwapParams {
    claim: WarrantyClaim;
    replacementInventoryId: string;
    inventory: InventoryItem[];
    warrantyLogs: WarrantyLog[];
    getProductName: (productTypeId: string) => string;
    userRole: UserRole;
    overrideExpiry?: {
        guaranteeEndDate: string;
        warrantyEndDate: string;
    };
    nowIso?: string;
}

export type CounterSwapResult =
    | {
          ok: true;
          idempotent: boolean;
          updatedClaim: WarrantyClaim;
          updatedInventory: InventoryItem[];
          inventoryLog?: Omit<InventoryLog, 'id' | 'date'>;
          updatedWarrantyLogs: WarrantyLog[];
          replacementWarrantyLog?: WarrantyLog;
      }
    | {
          ok: false;
          error: string;
      };

/**
 * Pure, idempotent state transition for an atomic counter-swap:
 * - Guards against duplicate execution (returns idempotent=true if claim already swapped).
 * - Deducts replacement serial stock (1 -> 0) and produces an InventoryLog entry.
 * - Marks original WarrantyLog as Replaced with replacedBySerialNumber.
 * - Creates a carried-over WarrantyLog preserving original guaranteeEndDate and warrantyEndDate
 *   unless an admin explicitly supplies overrideExpiry.
 */
export function applyCounterSwapTransition(params: CounterSwapParams): CounterSwapResult {
    const {
        claim,
        replacementInventoryId,
        inventory,
        warrantyLogs,
        getProductName,
        userRole,
        overrideExpiry,
        nowIso = new Date().toISOString(),
    } = params;

    // Idempotency guard: if this claim already completed a swap, do not deduct stock again.
    if (claim.proRata?.transactionId) {
        return { ok: false, error: `Claim ${claim.id} was already billed on invoice ${claim.proRata.transactionId}.` };
    }
    if (claim.replacementSerialNumber) {
        const existingCarriedLog = warrantyLogs.find(w => w.id === claim.replacementWarrantyLogId);
        return {
            ok: true,
            idempotent: true,
            updatedClaim: claim,
            updatedInventory: inventory,
            updatedWarrantyLogs: warrantyLogs,
            replacementWarrantyLog: existingCarriedLog,
        };
    }

    const originalLog = warrantyLogs.find(w => w.id === claim.warrantyLogId);
    if (!originalLog) {
        return { ok: false, error: 'Original warranty record not found.' };
    }

    if (originalLog.claimStatus === 'Replaced' && originalLog.activeClaimId && originalLog.activeClaimId !== claim.id) {
        return { ok: false, error: `Serial ${originalLog.serialNumber} was already replaced by another claim.` };
    }

    const replacementItem = inventory.find(i => i.id === replacementInventoryId);
    if (!replacementItem) {
        return { ok: false, error: 'Selected replacement battery not found in inventory.' };
    }
    if (replacementItem.stock <= 0) {
        return { ok: false, error: `Replacement serial "${replacementItem.serialNumber}" is out of stock.` };
    }

    const replacementSerial = normalizeSerial(replacementItem.serialNumber);
    if (!replacementSerial) {
        return { ok: false, error: 'Replacement inventory item must have a valid serial number.' };
    }
    if (replacementSerial.toLowerCase() === originalLog.serialNumber.toLowerCase()) {
        return { ok: false, error: 'Replacement serial cannot be the same as the failed serial.' };
    }

    // Only admins may explicitly override expiry dates on a guarantee replacement.
    const canOverride = userRole === 'admin' && Boolean(overrideExpiry?.guaranteeEndDate && overrideExpiry?.warrantyEndDate);
    const guaranteeEndDate = canOverride ? overrideExpiry!.guaranteeEndDate : originalLog.guaranteeEndDate;
    const warrantyEndDate = canOverride ? overrideExpiry!.warrantyEndDate : originalLog.warrantyEndDate;

    const newStock = isSerialTrackedItem(replacementItem)
        ? clampSerialStock(replacementItem.stock - 1)
        : Math.max(0, replacementItem.stock - 1);

    const updatedInventory = inventory.map(item =>
        item.id === replacementItem.id ? { ...item, stock: newStock } : item
    );

    const inventoryLog: Omit<InventoryLog, 'id' | 'date'> = {
        inventoryItemId: replacementItem.id,
        productName: getProductName(replacementItem.productTypeId),
        change: newStock - replacementItem.stock,
        newQuantity: newStock,
        reason: `Warranty Counter Swap (${claim.id})`,
        referenceId: claim.id,
    };

    const replacementWarrantyLog: WarrantyLog = {
        id: `WTY-SWAP-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        transactionId: originalLog.transactionId,
        inventoryId: replacementItem.id,
        productName: getProductName(replacementItem.productTypeId),
        serialNumber: replacementSerial,
        customerName: originalLog.customerName,
        customerPhone: originalLog.customerPhone,
        saleDate: originalLog.saleDate,
        saleCategory: originalLog.saleCategory,
        vehicleNumber: originalLog.vehicleNumber,
        vehicleModel: originalLog.vehicleModel,
        guaranteePeriodMonths: originalLog.guaranteePeriodMonths,
        guaranteeEndDate,
        warrantyPeriodMonths: originalLog.warrantyPeriodMonths,
        warrantyEndDate,
        claimStatus: 'None',
        parentWarrantyLogId: originalLog.id,
    };

    const updatedWarrantyLogs = [
        ...warrantyLogs.map(w =>
            w.id === originalLog.id
                ? {
                      ...w,
                      claimStatus: 'Replaced' as const,
                      activeClaimId: claim.id,
                      replacedBySerialNumber: replacementSerial,
                  }
                : w
        ),
        replacementWarrantyLog,
    ];

    const updatedClaim: WarrantyClaim = {
        ...claim,
        status: claim.sentDate ? 'Dispatched to OEM' : 'Swapped',
        updatedAt: nowIso,
        replacementInventoryId: replacementItem.id,
        replacementSerialNumber: replacementSerial,
        replacementWarrantyLogId: replacementWarrantyLog.id,
    };

    return {
        ok: true,
        idempotent: false,
        updatedClaim,
        updatedInventory,
        inventoryLog,
        updatedWarrantyLogs,
        replacementWarrantyLog,
    };
}

export interface ProRataSaleCompletionParams {
    claim: WarrantyClaim;
    transactionId: string;
    replacementInventoryId?: string;
    replacementSerialNumber?: string;
    warrantyLogs: WarrantyLog[];
    userRole: UserRole;
    overrideExpiry?: {
        guaranteeEndDate: string;
        warrantyEndDate: string;
    };
    nowIso?: string;
}

/**
 * Pure transition that links a finalized pro-rata replacement POS transaction
 * back to the WarrantyClaim, marks the failed WarrantyLog as Replaced, and ensures
 * the replacement WarrantyLog carries over the original expiry dates (unless admin overrode).
 */
export function applyProRataSaleCompletion(params: ProRataSaleCompletionParams): {
    updatedClaim: WarrantyClaim;
    updatedWarrantyLogs: WarrantyLog[];
} {
    const {
        claim,
        transactionId,
        replacementInventoryId,
        replacementSerialNumber,
        warrantyLogs,
        userRole,
        overrideExpiry,
        nowIso = new Date().toISOString(),
    } = params;

    const originalLog = warrantyLogs.find(w => w.id === claim.warrantyLogId);
    const normalizedReplacementSerial = replacementSerialNumber ? normalizeSerial(replacementSerialNumber) : undefined;

    const canOverride = userRole === 'admin' && Boolean(overrideExpiry?.guaranteeEndDate && overrideExpiry?.warrantyEndDate);
    let replacementWarrantyLogId = claim.replacementWarrantyLogId;

    let updatedWarrantyLogs = warrantyLogs.map(w => {
        if (w.id === claim.warrantyLogId) {
            return {
                ...w,
                claimStatus: 'Replaced' as const,
                activeClaimId: claim.id,
                replacedBySerialNumber: normalizedReplacementSerial ?? w.replacedBySerialNumber,
            };
        }
        if (
            originalLog &&
            normalizedReplacementSerial &&
            w.transactionId === transactionId &&
            w.serialNumber.toLowerCase() === normalizedReplacementSerial.toLowerCase()
        ) {
            replacementWarrantyLogId = w.id;
            return {
                ...w,
                guaranteePeriodMonths: originalLog.guaranteePeriodMonths,
                guaranteeEndDate: canOverride ? overrideExpiry!.guaranteeEndDate : originalLog.guaranteeEndDate,
                warrantyPeriodMonths: originalLog.warrantyPeriodMonths,
                warrantyEndDate: canOverride ? overrideExpiry!.warrantyEndDate : originalLog.warrantyEndDate,
                parentWarrantyLogId: originalLog.id,
                claimStatus: 'None' as const,
            };
        }
        return w;
    });

    // If the POS sale didn't auto-create a warranty log for the replacement serial, create one now.
    if (originalLog && normalizedReplacementSerial && !replacementWarrantyLogId) {
        const carriedLog: WarrantyLog = {
            // Deterministic so re-running the transition cannot mint a second record.
            id: `WTY-PRORATA-${claim.id}-${transactionId}`,
            transactionId,
            inventoryId: replacementInventoryId || originalLog.inventoryId,
            productName: claim.productName,
            serialNumber: normalizedReplacementSerial,
            customerName: originalLog.customerName,
            customerPhone: originalLog.customerPhone,
            saleDate: originalLog.saleDate,
            saleCategory: originalLog.saleCategory,
            vehicleNumber: originalLog.vehicleNumber,
            vehicleModel: originalLog.vehicleModel,
            guaranteePeriodMonths: originalLog.guaranteePeriodMonths,
            guaranteeEndDate: canOverride ? overrideExpiry!.guaranteeEndDate : originalLog.guaranteeEndDate,
            warrantyPeriodMonths: originalLog.warrantyPeriodMonths,
            warrantyEndDate: canOverride ? overrideExpiry!.warrantyEndDate : originalLog.warrantyEndDate,
            claimStatus: 'None',
            parentWarrantyLogId: originalLog.id,
        };
        replacementWarrantyLogId = carriedLog.id;
        updatedWarrantyLogs = [...updatedWarrantyLogs, carriedLog];
    }

    const updatedClaim: WarrantyClaim = {
        ...claim,
        status: claim.sentDate ? 'Dispatched to OEM' : 'Swapped',
        updatedAt: nowIso,
        replacementInventoryId: replacementInventoryId ?? claim.replacementInventoryId,
        replacementSerialNumber: normalizedReplacementSerial ?? claim.replacementSerialNumber,
        replacementWarrantyLogId,
        proRata: claim.proRata
            ? { ...claim.proRata, transactionId }
            : undefined,
    };

    return { updatedClaim, updatedWarrantyLogs };
}

/** Reopen claims billed on a pro-rata invoice that is being deleted. */
export function revertClaimsForDeletedTransaction(claims: WarrantyClaim[], transactionId: string, nowIso: string): WarrantyClaim[] {
    return claims.map(claim => claim.proRata?.transactionId === transactionId
        ? {
              ...claim,
              status: claim.status === 'Swapped' ? 'Open' as const : claim.status,
              updatedAt: nowIso,
              replacementInventoryId: undefined,
              replacementSerialNumber: undefined,
              replacementWarrantyLogId: undefined,
              proRata: { ...claim.proRata, transactionId: undefined },
          }
        : claim);
}

/** Drop the deleted invoice's warranty records and restore cover on any unit it had replaced. */
export function revertWarrantyLogsForDeletedTransaction(
    logs: WarrantyLog[],
    claims: WarrantyClaim[],
    transactionId: string
): WarrantyLog[] {
    const billedClaims = claims.filter(claim => claim.proRata?.transactionId === transactionId);
    return logs
        .filter(log => log.transactionId !== transactionId)
        .map(log => {
            const claim = billedClaims.find(c => c.warrantyLogId === log.id);
            if (!claim) return log;
            const stillOpen = claim.status !== 'Closed' && claim.status !== 'OEM Rejected';
            return {
                ...log,
                claimStatus: stillOpen ? 'Active' as const : 'None' as const,
                activeClaimId: stillOpen ? claim.id : undefined,
                replacedBySerialNumber: undefined,
            };
        });
}
