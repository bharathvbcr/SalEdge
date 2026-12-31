

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo } from 'react';
import useApiStorage, { reportStorageConflict } from '../hooks/useApiStorage.tsx';
import { api, ApiError } from '../utils/api.ts';
import type { EntityPatchOp, TransactionCollections } from '../utils/dataPatchTypes.ts';
import { InventoryItem, ServiceJob, Transaction, ServiceJobStatus, WarrantyLog, Expense, InventoryLog, ScrapItem, Purchase, PurchaseItem, PaymentVoucher, StockTakeAdjustment, AuditLog, UserRole, PurchaseInvoiceUpload, DailyClose, MonthlyClose, YearlyClose, HeldBill } from '../types.ts';
import { INITIAL_INVENTORY, INITIAL_SERVICE_JOBS, INITIAL_TRANSACTIONS, INITIAL_EXPENSES } from '../constants.ts';
import { hasLegacyNegativeReturns, normalizeLegacyReturnSigns } from '../utils/canonicalReturns.ts';
import { backfillTransactionsTaxLines, needsTaxLineBackfill } from '../utils/gstBackfill.ts';
import { useToast } from './ToastContext.tsx';
import { useMasterData } from './MasterDataContext.tsx';
import { useConfig } from './ConfigContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { isSerialInInventory, normalizeSerial, isSerialTrackedItem, clampSerialStock, parseTransactionSerials, findSerialInventoryRecord } from '../utils/serialNumbers.ts';
import { SHARED_INVENTORY_FIRM_ID, normalizeInventoryFirmIds, sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { computeWarrantyEnds } from '../utils/warrantyDates.ts';
import { isFinalizedSaleStatus, isNonSaleStatus } from '../utils/transactionStatus.ts';
import { HELD_BILL_TTL_MS, isHeldBillExpired, loadLocalHeldBills, pruneExpiredHeldBills, saveLocalHeldBills } from '../utils/saleDraft.ts';

// Unbounded growth directly inflates every debounced whole-collection save,
// so rolling logs are hard-capped.
const MAX_INVENTORY_LOGS = 1000;
const MAX_AUDIT_LOGS_DISPLAYED = 200;

interface AppDataContextType {
    isLoading: boolean;
    inventory: InventoryItem[];
    addStock: (newItem: Omit<InventoryItem, 'id'>, options?: { referenceId?: string; reason?: string }) => Promise<boolean>;
    updateStockQuantity: (inventoryItemId: string, quantityToAdd: number) => Promise<boolean>;
    updateBatchDetails: (inventoryItemId: string, updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>) => Promise<boolean>;
    deleteBatch: (inventoryItemId: string) => Promise<boolean>;
    adjustStock: (inventoryItemId: string, newQuantity: number, reason: string) => Promise<boolean>;
    performStockTake: (adjustments: StockTakeAdjustment[]) => Promise<boolean>;

    scrapInventory: ScrapItem[];
    addScrapItem: (item: Omit<ScrapItem, 'id'>) => void;
    markScrapSold: (id: string) => void;

    serviceJobs: ServiceJob[];
    addServiceJob: (newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>) => void;
    updateServiceJob: (updatedJob: ServiceJob) => void;
    transactions: Transaction[];
    addTransaction: (newTransaction: Omit<Transaction, 'id'>) => Promise<Transaction | null>;
    convertQuotationToSale: (quotation: Transaction, saleData: Omit<Transaction, 'id'>) => Promise<Transaction | null>;
    updateTransaction: (originalTransaction: Transaction, updatedTransaction: Omit<Transaction, 'id'>) => Promise<boolean>;
    deleteTransaction: (transactionId: string, userRole: UserRole, skipConfirm?: boolean) => boolean;
    getTransactionDeleteWarnings: (transactionId: string) => { ok: boolean; warnings: string[] } | null;
    updateTransactionCompliance: (transactionId: string, updates: Partial<Transaction>) => void;
    heldBills: HeldBill[];
    holdBill: (bill: Omit<HeldBill, 'id' | 'savedAt' | 'expiresAt'> & { id?: string; expiresAt?: string }) => HeldBill;
    removeHeldBill: (id: string) => void;
    clearExpiredHeldBills: () => number;
    clearAllHeldBills: () => void;
    warrantyLogs: WarrantyLog[];
    expenses: Expense[];
    addExpense: (newExpense: Omit<Expense, 'id'>) => void;
    updateExpense: (updatedExpense: Expense) => void;
    deleteExpense: (expenseId: string) => void;
    inventoryLogs: InventoryLog[];
    purchases: Purchase[];
    addPurchase: (newPurchase: Omit<Purchase, 'id'>) => void;
    importPurchases: (drafts: Omit<Purchase, 'id'>[]) => number;
    updatePurchase: (updatedPurchase: Purchase) => void;
    deletePurchase: (purchaseId: string, userRole: UserRole, skipConfirm?: boolean) => boolean;
    purchaseInvoiceQueue: PurchaseInvoiceUpload[];
    addPurchaseInvoiceUpload: (upload: Omit<PurchaseInvoiceUpload, 'id' | 'capturedAt'>) => string;
    removePurchaseInvoiceUpload: (uploadId: string) => void;
    paymentVouchers: PaymentVoucher[];
    addPaymentVoucher: (voucher: Omit<PaymentVoucher, 'id'>) => void;
    deletePaymentVoucher: (id: string) => void;
    auditLogs: AuditLog[];
    dailyCloses: DailyClose[];
    saveDailyClose: (close: Omit<DailyClose, 'id' | 'closedAt'>) => DailyClose;
    reopenDailyClose: (date: string, firmId?: string) => void;
    monthlyCloses: MonthlyClose[];
    saveMonthlyClose: (close: Omit<MonthlyClose, 'id' | 'closedAt'>) => MonthlyClose;
    reopenMonthlyClose: (year: number, month: number) => void;
    yearlyCloses: YearlyClose[];
    saveYearlyClose: (close: Omit<YearlyClose, 'id' | 'closedAt'>) => YearlyClose;
    reopenYearlyClose: (year: number) => void;
}

const AppDataContext = createContext<AppDataContextType | undefined>(undefined);

export const AppDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const { productTypes } = useMasterData();
    const { config } = useConfig();
    const { userRole } = useAuth();

    const [inventory, setInventory, invLoading, adoptInventory] = useApiStorage<InventoryItem[]>('inventory', normalizeInventoryFirmIds(INITIAL_INVENTORY));
    const [scrapInventory, setScrapInventory, scrapLoading, adoptScrapInventory] = useApiStorage<ScrapItem[]>('scrapInventory', []);
    const [serviceJobs, setServiceJobs, jobsLoading] = useApiStorage<ServiceJob[]>('serviceJobs', INITIAL_SERVICE_JOBS);
    const [transactions, setTransactions, txLoading, adoptTransactions] = useApiStorage<Transaction[]>('transactions', INITIAL_TRANSACTIONS.map(t => ({ ...t, type: t.type || 'Sale' })));
    const [warrantyLogs, setWarrantyLogs, wtyLoading, adoptWarrantyLogs] = useApiStorage<WarrantyLog[]>('warrantyLogs', []);
    const [expenses, setExpenses, expLoading] = useApiStorage<Expense[]>('expenses', INITIAL_EXPENSES);
    const [inventoryLogs, setInventoryLogs, logsLoading, adoptInventoryLogs] = useApiStorage<InventoryLog[]>('inventoryLogs', []);
    const [purchases, setPurchases, purLoading] = useApiStorage<Purchase[]>('purchases', []);
    const [purchaseInvoiceQueue, setPurchaseInvoiceQueue, piqLoading] = useApiStorage<PurchaseInvoiceUpload[]>('purchaseInvoiceQueue', []);
    const [paymentVouchers, setPaymentVouchers, vchLoading] = useApiStorage<PaymentVoucher[]>('paymentVouchers', []);
    const [dailyCloses, setDailyCloses, dcLoading] = useApiStorage<DailyClose[]>('dailyCloses', []);
    const [monthlyCloses, setMonthlyCloses, mcLoading] = useApiStorage<MonthlyClose[]>('monthlyCloses', []);
    const [yearlyCloses, setYearlyCloses, ycLoading] = useApiStorage<YearlyClose[]>('yearlyCloses', []);
    const [heldBills, setHeldBills, heldBillsLoading] = useApiStorage<HeldBill[]>('heldBills', loadLocalHeldBills());

    // Audit trail lives server-side in an append-only table (tamper-proof,
    // survives Reset App). Local state is a display cache hydrated from it.
    const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
    useEffect(() => {
        if (userRole !== 'admin') return;
        let cancelled = false;
        api.getAuditLogs(MAX_AUDIT_LOGS_DISPLAYED)
            .then(({ entries }) => {
                if (cancelled) return;
                setAuditLogs(entries.map(e => ({
                    id: e.id,
                    date: e.date,
                    action: e.action as AuditLog['action'],
                    entityType: (e.entityType || 'AppData') as AuditLog['entityType'],
                    entityId: e.entityId || '',
                    userRole: (e.userRole || 'staff') as AuditLog['userRole'],
                    details: e.details || '',
                })));
            })
            .catch(() => { /* viewer falls back to "no entries" */ });
        return () => { cancelled = true; };
    }, [userRole]);

    const isLoading = invLoading || scrapLoading || jobsLoading || txLoading || wtyLoading || expLoading || logsLoading || purLoading || piqLoading || vchLoading || dcLoading || mcLoading || ycLoading || heldBillsLoading;

    // Mirror held bills to localStorage for offline resilience and prune expired drafts on load.
    useEffect(() => {
        if (heldBillsLoading) return;
        const pruned = pruneExpiredHeldBills(heldBills);
        saveLocalHeldBills(pruned);
        if (pruned.length !== heldBills.length) {
            setHeldBills(pruned);
        }
    }, [heldBills, heldBillsLoading, setHeldBills]);

    // One-shot heal for legacy credit notes stored with NEGATIVE magnitudes,
    // followed by one-time idempotent backfill of per-line GST breakdowns on
    // legacy transactions (never mutating stored `total` or `taxAmount`).
    useEffect(() => {
        if (txLoading) return;
        setTransactions(prev => {
            const normalized = hasLegacyNegativeReturns(prev)
                ? normalizeLegacyReturnSigns(prev)
                : prev;
            if (!needsTaxLineBackfill(normalized)) return normalized;
            return backfillTransactionsTaxLines(normalized, productTypes, config.firms);
        });
        // Functional update keeps this self-healing and strictly idempotent.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [txLoading, setTransactions, productTypes, config.firms]);

    const addAuditLog = useCallback((log: Omit<AuditLog, 'id' | 'date'>) => {
        const entry: AuditLog = {
            id: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            date: new Date().toISOString(),
            ...log,
        };
        setAuditLogs(prev => [entry, ...prev].slice(0, MAX_AUDIT_LOGS_DISPLAYED));
        api.postAuditLog({
            action: entry.action,
            entityType: entry.entityType,
            entityId: entry.entityId,
            userRole: entry.userRole,
            details: entry.details,
            snapshot: entry.snapshot,
        });
    }, []);

    useEffect(() => {
        const needsSharedFirm = inventory.some(item => item.firmId !== SHARED_INVENTORY_FIRM_ID);
        if (needsSharedFirm) {
            setInventory(prev => normalizeInventoryFirmIds(prev));
        }
    }, []);

    const getProductName = useCallback((productTypeId: string) => {
        const product = productTypes.find(p => p.id === productTypeId);
        return product ? `${product.brandName} ${product.name}` : 'Unknown Product';
    }, [productTypes]);

    const normalizeInventoryRecords = useCallback((items: InventoryItem[]): InventoryItem[] =>
        items
            .map(item => isSerialTrackedItem(item) ? { ...item, stock: clampSerialStock(item.stock) } : item)
            .filter(item => item.stock > 0 || isSerialTrackedItem(item)), []);

    /**
     * Side-effect-free logging helper: appends through a functional update only
     * (never call this from inside another setState updater — StrictMode
     * double-invocation would duplicate entries).
     */
    const addInventoryLog = useCallback((logData: Omit<InventoryLog, 'id' | 'date'>) => {
        const newLog: InventoryLog = {
            id: `LOG-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            date: new Date().toISOString(),
            ...logData
        };
        setInventoryLogs(prev => [newLog, ...prev].slice(0, MAX_INVENTORY_LOGS));
    }, [setInventoryLogs]);

    const adoptTransactionCollections = useCallback((collections: TransactionCollections) => {
        if (collections.transactions.version > 0) {
            adoptTransactions(collections.transactions.data, collections.transactions.version);
        }
        if (collections.inventory.version > 0) {
            adoptInventory(collections.inventory.data, collections.inventory.version);
        }
        if (collections.inventoryLogs.version > 0) {
            adoptInventoryLogs(collections.inventoryLogs.data, collections.inventoryLogs.version);
        }
        if (collections.warrantyLogs.version > 0) {
            adoptWarrantyLogs(collections.warrantyLogs.data, collections.warrantyLogs.version);
        }
        if (collections.scrapInventory.version > 0) {
            adoptScrapInventory(collections.scrapInventory.data, collections.scrapInventory.version);
        }
    }, [adoptTransactions, adoptInventory, adoptInventoryLogs, adoptWarrantyLogs, adoptScrapInventory]);

    const patchInventoryLogs = useCallback(async (entries: Omit<InventoryLog, 'id' | 'date'>[]) => {
        if (entries.length === 0) return;
        const now = Date.now();
        const iso = new Date(now).toISOString();
        const ops: EntityPatchOp[] = entries.map((logData, idx) => {
            const log: InventoryLog = {
                id: `LOG-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
                date: iso,
                ...logData,
            };
            return {
                op: 'upsert',
                id: log.id,
                value: log as unknown as Record<string, unknown>,
                prepend: true,
            };
        });
        try {
            const res = await api.patchData<InventoryLog[]>('inventoryLogs', ops, { maxLength: MAX_INVENTORY_LOGS });
            adoptInventoryLogs(res.data, res.version);
        } catch {
            // Non-blocking fallback: inventory mutation already persisted.
        }
    }, [adoptInventoryLogs]);

    const handleInventoryPatchError = useCallback((
        err: unknown,
        title: string,
        retryAction?: () => Promise<void>
    ) => {
        if (err instanceof ApiError) {
            if (err.conflictData !== undefined && typeof err.conflictVersion === 'number') {
                adoptInventory(err.conflictData as InventoryItem[], err.conflictVersion);
            }
            const isConflict = err.status === 409;
            reportStorageConflict({
                title,
                message: err.message,
                conflicts: err.conflicts,
                isConflict,
                onRetry: !isConflict ? retryAction : undefined,
            });
            return;
        }
        const message = err instanceof Error ? err.message : 'Failed to save inventory changes.';
        reportStorageConflict({
            title,
            message,
            isConflict: false,
            onRetry: retryAction,
        });
    }, [adoptInventory]);

    const addStock = useCallback(async (
        newItem: Omit<InventoryItem, 'id'>,
        options?: { referenceId?: string; reason?: string }
    ): Promise<boolean> => {
        const serialNumber = normalizeSerial(newItem.serialNumber);
        if (!serialNumber) {
            addToast('Serial number is required for each battery.', 'error');
            return false;
        }
        if (isSerialInInventory(serialNumber, inventory)) {
            addToast(`Serial "${serialNumber}" is already in stock.`, 'error');
            return false;
        }

        const soldUnit = findSerialInventoryRecord(serialNumber, inventory);
        if (soldUnit && soldUnit.stock <= 0) {
            const unitId = soldUnit.id;
            const unitProductTypeId = soldUnit.productTypeId;
            const updatedRecord: InventoryItem = {
                ...soldUnit,
                ...newItem,
                id: unitId,
                firmId: sharedInventoryFirmId(),
                serialNumber,
                stock: 1,
                purchaseDate: newItem.purchaseDate || soldUnit.purchaseDate,
                purchasePrice: newItem.purchasePrice ?? soldUnit.purchasePrice,
                mrp: newItem.mrp ?? soldUnit.mrp,
            };
            try {
                const res = await api.patchData<InventoryItem[]>('inventory', [{
                    op: 'upsert',
                    id: unitId,
                    value: updatedRecord as unknown as Record<string, unknown>,
                    precondition: { exists: true, fields: { stock: 0 } },
                }]);
                adoptInventory(res.data, res.version);
                void patchInventoryLogs([{
                    inventoryItemId: unitId,
                    productName: getProductName(unitProductTypeId),
                    change: 1,
                    newQuantity: 1,
                    reason: options?.reason || 'Battery returned to inventory',
                    referenceId: options?.referenceId,
                }]);
                return true;
            } catch (err) {
                handleInventoryPatchError(err, 'Could Not Add Stock', async () => {
                    await addStock(newItem, options);
                });
                return false;
            }
        }

        const newStockItem: InventoryItem = {
            id: `INV${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            ...newItem,
            firmId: sharedInventoryFirmId(),
            serialNumber,
            stock: 1,
        };
        try {
            const res = await api.patchData<InventoryItem[]>('inventory', [{
                op: 'upsert',
                id: newStockItem.id,
                value: newStockItem as unknown as Record<string, unknown>,
                precondition: { exists: false },
            }]);
            adoptInventory(res.data, res.version);
            void patchInventoryLogs([{
                inventoryItemId: newStockItem.id,
                productName: getProductName(newStockItem.productTypeId),
                change: 1,
                newQuantity: 1,
                reason: options?.reason || 'Battery added to inventory',
                referenceId: options?.referenceId,
            }]);
            return true;
        } catch (err) {
            handleInventoryPatchError(err, 'Could Not Add Stock', async () => {
                await addStock(newItem, options);
            });
            return false;
        }
    }, [inventory, adoptInventory, patchInventoryLogs, handleInventoryPatchError, getProductName, addToast]);

    const updateStockQuantity = useCallback(async (inventoryItemId: string, quantityToAdd: number): Promise<boolean> => {
        const item = inventory.find(i => i.id === inventoryItemId);
        if (!item) {
            addToast('Inventory item not found', 'error');
            return false;
        }

        if (isSerialTrackedItem(item) && quantityToAdd > 0) {
            addToast('Add new batteries by scanning each serial number.', 'error');
            return false;
        }

        let expectedNewQuantity = item.stock + quantityToAdd;
        if (isSerialTrackedItem(item)) {
            expectedNewQuantity = Math.max(0, Math.min(1, expectedNewQuantity));
        }
        if (expectedNewQuantity < 0) {
            addToast(`Cannot reduce stock below 0. Current stock: ${item.stock}`, 'error');
            return false;
        }
        if (expectedNewQuantity === item.stock) return true;

        try {
            const res = await api.patchData<InventoryItem[]>('inventory', [{
                op: 'delta',
                id: inventoryItemId,
                field: 'stock',
                delta: quantityToAdd,
                min: 0,
                max: isSerialTrackedItem(item) ? 1 : undefined,
            }]);
            adoptInventory(res.data, res.version);
            const updatedItem = res.updatedRecords[0] as unknown as InventoryItem | undefined;
            const finalStock = updatedItem?.stock ?? expectedNewQuantity;
            void patchInventoryLogs([{
                inventoryItemId: item.id,
                productName: getProductName(item.productTypeId),
                change: quantityToAdd,
                newQuantity: finalStock,
                reason: quantityToAdd < 0 ? 'Stock Reduction/Transfer' : 'Stock Addition',
            }]);
            return true;
        } catch (err) {
            handleInventoryPatchError(err, 'Stock Update Conflict', async () => {
                await updateStockQuantity(inventoryItemId, quantityToAdd);
            });
            return false;
        }
    }, [inventory, adoptInventory, patchInventoryLogs, handleInventoryPatchError, getProductName, addToast]);

    const updateBatchDetails = useCallback(async (
        inventoryItemId: string,
        updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>
    ): Promise<boolean> => {
        let patchPayload = { ...updatedDetails };
        if (patchPayload.serialNumber !== undefined) {
            const serial = normalizeSerial(patchPayload.serialNumber);
            const item = inventory.find(i => i.id === inventoryItemId);
            if (serial && item && isSerialInInventory(serial, inventory, undefined, inventoryItemId)) {
                addToast(`Serial "${serial}" is already in stock.`, 'error');
                return false;
            }
            patchPayload = { ...patchPayload, serialNumber: serial };
        }
        try {
            const res = await api.patchData<InventoryItem[]>('inventory', [{
                op: 'upsert',
                id: inventoryItemId,
                value: patchPayload as unknown as Record<string, unknown>,
                merge: true,
                precondition: { exists: true },
            }]);
            adoptInventory(res.data, res.version);
            addToast('Batch details updated!', 'info');
            return true;
        } catch (err) {
            handleInventoryPatchError(err, 'Batch Update Conflict', async () => {
                await updateBatchDetails(inventoryItemId, updatedDetails);
            });
            return false;
        }
    }, [inventory, adoptInventory, handleInventoryPatchError, addToast]);

    const deleteBatch = useCallback(async (inventoryItemId: string): Promise<boolean> => {
        const itemToDelete = inventory.find(i => i.id === inventoryItemId);
        if (itemToDelete && itemToDelete.stock > 0) {
            addToast('Cannot delete a batch that is not empty. Please adjust stock to 0 first.', 'error');
            return false;
        }
        try {
            const res = await api.patchData<InventoryItem[]>('inventory', [{
                op: 'delete',
                id: inventoryItemId,
                precondition: { exists: true, fields: { stock: 0 } },
            }]);
            adoptInventory(res.data, res.version);
            addToast('Empty batch deleted!', 'warning');
            return true;
        } catch (err) {
            handleInventoryPatchError(err, 'Could Not Delete Batch', async () => {
                await deleteBatch(inventoryItemId);
            });
            return false;
        }
    }, [inventory, adoptInventory, handleInventoryPatchError, addToast]);

    const adjustStock = useCallback(async (inventoryItemId: string, newQuantity: number, reason: string): Promise<boolean> => {
        if (newQuantity < 0) {
            addToast('Stock quantity cannot be negative', 'error');
            return false;
        }

        const itemToAdjust = inventory.find(item => item.id === inventoryItemId);
        if (!itemToAdjust) return false;
        if (isSerialTrackedItem(itemToAdjust) && newQuantity > 1) {
            addToast('Serial-tracked batteries can only be in stock (1) or sold (0).', 'error');
            return false;
        }

        try {
            const res = await api.patchData<InventoryItem[]>('inventory', [{
                op: 'upsert',
                id: inventoryItemId,
                value: { stock: newQuantity },
                merge: true,
                precondition: { exists: true },
            }]);
            adoptInventory(res.data, res.version);
            void patchInventoryLogs([{
                inventoryItemId,
                productName: getProductName(itemToAdjust.productTypeId),
                change: newQuantity - itemToAdjust.stock,
                newQuantity,
                reason: `Stock Adjustment: ${reason}`,
            }]);
            addToast('Stock quantity adjusted!', 'info');
            return true;
        } catch (err) {
            handleInventoryPatchError(err, 'Stock Adjustment Conflict', async () => {
                await adjustStock(inventoryItemId, newQuantity, reason);
            });
            return false;
        }
    }, [inventory, adoptInventory, patchInventoryLogs, handleInventoryPatchError, getProductName, addToast]);

    const performStockTake = useCallback(async (adjustments: StockTakeAdjustment[]): Promise<boolean> => {
        const sessionId = `STK-${Date.now()}`;
        const ops: EntityPatchOp[] = [];
        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];

        for (const adj of adjustments) {
            const item = inventory.find(i => i.id === adj.inventoryItemId);
            if (!item || adj.countedQty === item.stock) continue;
            const countedQty = isSerialTrackedItem(item) ? clampSerialStock(adj.countedQty) : adj.countedQty;
            const change = countedQty - item.stock;
            ops.push({
                op: 'upsert',
                id: item.id,
                value: { stock: countedQty },
                merge: true,
                precondition: { exists: true },
            });
            pendingLogs.push({
                inventoryItemId: item.id,
                productName: getProductName(item.productTypeId),
                change,
                newQuantity: countedQty,
                reason: `Stock Take ${sessionId}`,
                referenceId: sessionId,
            });
        }

        if (ops.length === 0) {
            addToast('Stock take complete: no variances found.', 'info');
            return true;
        }

        try {
            const res = await api.patchData<InventoryItem[]>('inventory', ops);
            adoptInventory(res.data, res.version);
            void patchInventoryLogs(pendingLogs);
            addToast(`Stock take complete: ${pendingLogs.length} batch(es) adjusted.`, 'success');
            return true;
        } catch (err) {
            handleInventoryPatchError(err, 'Stock Take Conflict', async () => {
                await performStockTake(adjustments);
            });
            return false;
        }
    }, [inventory, adoptInventory, patchInventoryLogs, handleInventoryPatchError, getProductName, addToast]);

    const addScrapItem = useCallback((item: Omit<ScrapItem, 'id'>) => {
        const newItem: ScrapItem = { ...item, id: `SCRAP${Date.now()}-${Math.random().toString(36).slice(2, 6)}` };
        setScrapInventory(prev => [...prev, newItem]);
    }, [setScrapInventory]);

    const markScrapSold = useCallback((id: string) => {
        setScrapInventory(prev => prev.map(item => item.id === id ? { ...item, status: 'Sold' } : item));
    }, [setScrapInventory]);

    const addServiceJob = useCallback((newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>) => {
        const job: ServiceJob = {
            ...newJob, id: `JOB${Date.now()}`,
            status: ServiceJobStatus.PENDING,
            receivedDate: new Date().toISOString(),
        };
        setServiceJobs(prev => [job, ...prev]);
        addToast('New service job added!', 'success');
    }, [setServiceJobs, addToast]);

    const updateServiceJob = useCallback((updatedJob: ServiceJob) => {
        setServiceJobs(prev => prev.map(job => (job.id === updatedJob.id ? updatedJob : job)));
        addToast(`Job ${updatedJob.id} updated!`, 'info');
    }, [setServiceJobs, addToast]);

    const manageWarrantyLogs = useCallback((transaction: Transaction) => {
        const newLogs: Omit<WarrantyLog, 'id'>[] = [];
        transaction.items.forEach(item => {
            if (item.serialNumbers && (item.guaranteePeriodMonths || item.warrantyPeriodMonths)) {
                const serials = item.serialNumbers.split(',').map(s => s.trim()).filter(Boolean);
                serials.forEach(serial => {
                    // Month-end clamped math: Jan 31 + 1mo ends Feb 28/29,
                    // not Mar 3 (raw setMonth overflow).
                    const { guaranteeEndDate, warrantyEndDate } = computeWarrantyEnds(
                        transaction.date,
                        item.guaranteePeriodMonths || 0,
                        item.warrantyPeriodMonths || 0
                    );

                    newLogs.push({
                        transactionId: transaction.id, inventoryId: item.id, productName: item.name,
                        serialNumber: serial, customerName: transaction.customerName, customerPhone: transaction.customerPhone || '',
                        saleDate: transaction.date,
                        saleCategory: transaction.saleCategory,
                        vehicleNumber: transaction.vehicleNumber,
                        vehicleModel: transaction.vehicleModel,
                        guaranteePeriodMonths: item.guaranteePeriodMonths || 0, guaranteeEndDate,
                        warrantyPeriodMonths: item.warrantyPeriodMonths || 0, warrantyEndDate,
                    });
                });
            }
        });
        if (newLogs.length > 0) {
            setWarrantyLogs(prev => [...prev, ...newLogs.map((log, i) => ({ ...log, id: `WTY-${Date.now()}-${i}` }))]);
        }
    }, [setWarrantyLogs]);

    const buildProductNamesMap = useCallback((): Record<string, string> => {
        const map: Record<string, string> = {};
        for (const pt of productTypes) {
            map[pt.id] = `${pt.brandName} ${pt.name}`;
        }
        return map;
    }, [productTypes]);

    const addTransaction = useCallback(async (newTransactionData: Omit<Transaction, 'id'>): Promise<Transaction | null> => {
        const newTransaction: Transaction = {
            ...newTransactionData,
            id: `TRN${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        };
        const isReturn = newTransaction.type === 'Return';

        try {
            const result = await api.commitTransaction({
                mode: 'create',
                transaction: newTransaction,
                productNames: buildProductNamesMap(),
            });
            adoptTransactionCollections(result.collections);

            if (!isNonSaleStatus(newTransaction.status)) {
                addToast(isReturn ? 'Return processed successfully!' : 'Sale recorded successfully!', 'success');
            } else {
                addToast('Quotation saved successfully!', 'success');
            }
            return result.transaction;
        } catch (err) {
            if (err instanceof ApiError && err.conflictCollections) {
                adoptTransactionCollections(err.conflictCollections as TransactionCollections);
            }
            const isConflict = err instanceof ApiError && err.status === 409;
            const message = err instanceof Error ? err.message : 'Failed to commit transaction.';
            reportStorageConflict({
                title: isConflict
                    ? (isReturn ? 'Return Conflict' : 'Sale Conflict Detected')
                    : 'Could Not Save Transaction',
                message,
                conflicts: err instanceof ApiError ? err.conflicts : undefined,
                isConflict,
                onRetry: !isConflict ? async () => { await addTransaction(newTransactionData); } : undefined,
            });
            return null;
        }
    }, [buildProductNamesMap, adoptTransactionCollections, addToast]);

    const convertQuotationToSale = useCallback(async (
        quotation: Transaction,
        saleData: Omit<Transaction, 'id'>
    ): Promise<Transaction | null> => {
        const newInvoice: Transaction = {
            ...saleData,
            id: `TRN${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            type: 'Sale',
            status: isFinalizedSaleStatus(saleData.status) ? saleData.status : 'Paid',
            validUntil: undefined,
        };

        try {
            const result = await api.commitTransaction({
                mode: 'create',
                transaction: newInvoice,
                productNames: buildProductNamesMap(),
                convertedFromQuotationId: quotation.id,
            });
            adoptTransactionCollections(result.collections);
            addToast(`Quotation ${quotation.invoiceNumber || quotation.id} converted to invoice ${result.transaction.invoiceNumber || result.transaction.id}!`, 'success');
            return result.transaction;
        } catch (err) {
            if (err instanceof ApiError && err.conflictCollections) {
                adoptTransactionCollections(err.conflictCollections as TransactionCollections);
            }
            const isConflict = err instanceof ApiError && err.status === 409;
            const message = err instanceof Error ? err.message : 'Failed to convert quotation to sale.';
            reportStorageConflict({
                title: isConflict ? 'Quotation Conversion Conflict' : 'Could Not Convert Quotation',
                message,
                conflicts: err instanceof ApiError ? err.conflicts : undefined,
                isConflict,
                onRetry: !isConflict ? async () => { await convertQuotationToSale(quotation, saleData); } : undefined,
            });
            return null;
        }
    }, [buildProductNamesMap, adoptTransactionCollections, addToast]);

    const updateTransaction = useCallback(async (
        originalTransaction: Transaction,
        updatedTransactionData: Omit<Transaction, 'id'>
    ): Promise<boolean> => {
        const updatedTransaction: Transaction = { ...updatedTransactionData, id: originalTransaction.id };

        try {
            const result = await api.commitTransaction({
                mode: 'update',
                transaction: updatedTransaction,
                productNames: buildProductNamesMap(),
            });
            adoptTransactionCollections(result.collections);
            addToast(`Transaction ${originalTransaction.id} updated!`, 'success');
            return true;
        } catch (err) {
            if (err instanceof ApiError && err.conflictCollections) {
                adoptTransactionCollections(err.conflictCollections as TransactionCollections);
            }
            const isConflict = err instanceof ApiError && err.status === 409;
            const message = err instanceof Error ? err.message : 'Failed to update transaction.';
            reportStorageConflict({
                title: isConflict ? 'Transaction Update Conflict' : 'Could Not Update Transaction',
                message,
                conflicts: err instanceof ApiError ? err.conflicts : undefined,
                isConflict,
                onRetry: !isConflict ? async () => { await updateTransaction(originalTransaction, updatedTransactionData); } : undefined,
            });
            return false;
        }
    }, [buildProductNamesMap, adoptTransactionCollections, addToast]);

    const checkStockReversalForDelete = useCallback((transaction: Transaction): { ok: boolean; warnings: string[] } => {
        const warnings: string[] = [];
        if (isNonSaleStatus(transaction.status)) return { ok: true, warnings };

        const isReturn = transaction.type === 'Return';
        for (const item of transaction.items) {
            if (item.isCustom || item.isBuyback) continue;
            const invItem = inventory.find(i => i.id === item.id);
            if (!invItem) continue;
            const stockChange = isReturn ? -item.quantity : item.quantity;
            if (invItem.stock + stockChange < 0) {
                warnings.push(`${item.name}: would result in negative stock (${invItem.stock} available, need ${item.quantity})`);
            }
        }
        return { ok: warnings.length === 0, warnings };
    }, [inventory]);

    const reverseTransactionStock = useCallback((transaction: Transaction) => {
        if (isNonSaleStatus(transaction.status)) return;
        const isReturn = transaction.type === 'Return';

        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        const updatedInventory = normalizeInventoryRecords(inventory.map(invItem => {
            const itemInTx = transaction.items.find(i => i.id === invItem.id && !i.isCustom && !i.isBuyback);
            if (!itemInTx) return invItem;
            const quantityChange = isReturn ? -itemInTx.quantity : itemInTx.quantity;
            const newStock = isSerialTrackedItem(invItem)
                ? clampSerialStock(invItem.stock + quantityChange)
                : invItem.stock + quantityChange;
            pendingLogs.push({
                inventoryItemId: invItem.id,
                productName: getProductName(invItem.productTypeId),
                change: newStock - invItem.stock,
                newQuantity: newStock,
                reason: `Delete reversal: ${transaction.id}`,
                referenceId: transaction.id,
            });
            return { ...invItem, stock: newStock };
        }));

        if (pendingLogs.length > 0) {
            setInventory(updatedInventory);
            pendingLogs.forEach(addInventoryLog);
        }
    }, [inventory, setInventory, addInventoryLog, getProductName]);

    const getTransactionDeleteWarnings = useCallback((transactionId: string): { ok: boolean; warnings: string[] } | null => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) return null;
        return checkStockReversalForDelete(transaction);
    }, [transactions, checkStockReversalForDelete]);

    const deleteTransaction = useCallback((transactionId: string, userRole: UserRole, skipConfirm = false): boolean => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) {
            addToast('Transaction not found.', 'error');
            return false;
        }

        if (!skipConfirm) return false;

        reverseTransactionStock(transaction);
        setWarrantyLogs(prev => prev.filter(log => log.transactionId !== transactionId));
        setTransactions(prev => prev.filter(t => t.id !== transactionId));

        addAuditLog({
            action: 'DELETE',
            entityType: 'Transaction',
            entityId: transactionId,
            userRole,
            details: `Deleted ${transaction.type} ${transaction.invoiceNumber || transactionId} for ${transaction.customerName}`,
            snapshot: JSON.stringify(transaction),
        });

        addToast('Transaction deleted.', 'warning');
        return true;
    }, [transactions, setWarrantyLogs, setTransactions, reverseTransactionStock, addAuditLog, addToast]);

    const updateTransactionCompliance = useCallback((transactionId: string, updates: Partial<Transaction>) => {
        setTransactions(prev => prev.map(t =>
            t.id === transactionId ? { ...t, ...updates } : t
        ));
    }, [setTransactions]);

    const addExpense = useCallback((newExpenseData: Omit<Expense, 'id'>) => {
        const newExpense: Expense = { id: `EXP${Date.now()}`, ...newExpenseData };
        setExpenses(prev => [newExpense, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
        addToast('Expense recorded successfully!', 'success');
    }, [setExpenses, addToast]);

    const updateExpense = useCallback((updatedExpense: Expense) => {
        setExpenses(prev => prev.map(exp => exp.id === updatedExpense.id ? updatedExpense : exp));
        addToast(`Expense ${updatedExpense.id} updated!`, 'info');
    }, [setExpenses, addToast]);

    const deleteExpense = useCallback((expenseId: string) => {
        setExpenses(prev => prev.filter(exp => exp.id !== expenseId));
        addToast('Expense deleted!', 'warning');
    }, [setExpenses, addToast]);

    const findBatchesForPurchaseItem = (purchase: Purchase, item: PurchaseItem, currentInventory: InventoryItem[]): InventoryItem[] => {
        if (item.serialNumbers && item.serialNumbers.length > 0) {
            return currentInventory.filter(inv =>
                item.serialNumbers!.includes(inv.serialNumber)
            );
        }
        return currentInventory.filter(inv =>
            inv.productTypeId === item.productTypeId &&
            inv.purchaseDate === purchase.date &&
            inv.purchasePrice === item.unitPrice &&
            inv.mrp === item.mrp &&
            inv.type === item.type &&
            (inv.batchNumber?.toLowerCase() || '') === (item.batchNumber?.toLowerCase() || '') &&
            inv.supplierId === purchase.supplierId &&
            !inv.serialNumber
        );
    };

    const applyPurchaseStock = useCallback((purchase: Purchase) => {
        if (purchase.status !== 'Received') return;

        void (async () => {
            for (const item of purchase.items) {
                const stockOptions = { referenceId: purchase.id, reason: `Purchase ${purchase.supplierInvoiceNumber || purchase.id}` };

                const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
                for (const sn of serials) {
                    await addStock({
                        firmId: sharedInventoryFirmId(),
                        productTypeId: item.productTypeId,
                        type: item.type,
                        serialNumber: sn,
                        batchNumber: item.batchNumber,
                        purchaseDate: purchase.date,
                        purchasePrice: item.unitPrice,
                        mrp: item.mrp,
                        supplierId: purchase.supplierId,
                        stock: 1,
                    }, stockOptions);
                }
            }
        })();
    }, [addStock]);

    const revertPurchaseStock = useCallback((purchase: Purchase): boolean => {
        if (purchase.status !== 'Received') return true;

        const purchaseLogs = inventoryLogs.filter(l => l.referenceId === purchase.id);

        if (purchaseLogs.length > 0) {
            for (const log of purchaseLogs) {
                const invItem = inventory.find(i => i.id === log.inventoryItemId);
                if (!invItem || invItem.stock < log.change) {
                    addToast('Cannot update purchase: stock from this bill has been partially sold or transferred.', 'error');
                    return false;
                }
            }

            const working = [...inventory];
            const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
            for (const log of purchaseLogs) {
                const idx = working.findIndex(i => i.id === log.inventoryItemId);
                if (idx >= 0) {
                    const newStock = working[idx].stock - log.change;
                    pendingLogs.push({
                        inventoryItemId: log.inventoryItemId,
                        productName: log.productName,
                        change: -log.change,
                        newQuantity: newStock,
                        reason: `Purchase reversal ${purchase.supplierInvoiceNumber || purchase.id}`,
                        referenceId: purchase.id,
                    });
                    if (newStock <= 0 && working[idx].serialNumber) {
                        working.splice(idx, 1);
                    } else {
                        working[idx] = { ...working[idx], stock: Math.max(0, newStock) };
                    }
                }
            }
            setInventory(working.filter(i => i.stock > 0 || !i.serialNumber));
            pendingLogs.forEach(addInventoryLog);
            return true;
        }

        for (const item of purchase.items) {
            const batches = findBatchesForPurchaseItem(purchase, item, inventory);
            const qtyToRevert = item.serialNumbers?.length || item.quantity;
            const available = batches.reduce((sum, b) => sum + b.stock, 0);
            if (available < qtyToRevert) {
                addToast('Cannot update purchase: matching stock is no longer available.', 'error');
                return false;
            }
        }

        const working = [...inventory];
        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];
        purchase.items.forEach(item => {
            const batches = findBatchesForPurchaseItem(purchase, item, working);
            let remaining = item.serialNumbers?.length || item.quantity;
            for (const batch of batches) {
                if (remaining <= 0) break;
                const idx = working.findIndex(i => i.id === batch.id);
                if (idx < 0) continue;
                const reduction = Math.min(remaining, working[idx].stock);
                const newStock = working[idx].stock - reduction;
                pendingLogs.push({
                    inventoryItemId: batch.id,
                    productName: getProductName(batch.productTypeId),
                    change: -reduction,
                    newQuantity: newStock,
                    reason: `Purchase reversal ${purchase.supplierInvoiceNumber || purchase.id}`,
                    referenceId: purchase.id,
                });
                if (newStock <= 0 && working[idx].serialNumber) {
                    working.splice(idx, 1);
                } else {
                    working[idx] = { ...working[idx], stock: newStock };
                }
                remaining -= reduction;
            }
        });
        setInventory(working.filter(i => i.stock > 0 || !i.serialNumber));
        pendingLogs.forEach(addInventoryLog);
        return true;
    }, [inventory, inventoryLogs, setInventory, addInventoryLog, getProductName, addToast]);

    const purchaseItemsEqual = (a: PurchaseItem[], b: PurchaseItem[]) => JSON.stringify(a) === JSON.stringify(b);

    const isStockAffectingPurchaseChange = (original: Purchase, updated: Purchase) =>
        original.status !== updated.status ||
        original.date !== updated.date ||
        !purchaseItemsEqual(original.items, updated.items);

    const addPurchase = useCallback((newPurchase: Omit<Purchase, 'id'>) => {
        const purchase: Purchase = { ...newPurchase, id: `PUR${Date.now()}` };
        setPurchases(prev => [purchase, ...prev]);

        if (purchase.status === 'Received') {
            applyPurchaseStock(purchase);
        }
        addToast('Purchase invoice recorded and stock added!', 'success');
    }, [setPurchases, applyPurchaseStock, addToast]);

    const importPurchases = useCallback((drafts: Omit<Purchase, 'id'>[]) => {
        if (drafts.length === 0) return 0;
        const imported: Purchase[] = drafts.map((draft, idx) => ({
            ...draft,
            id: `PUR${Date.now()}-${idx}`,
        }));
        setPurchases(prev => [...imported, ...prev]);
        imported.filter(p => p.status === 'Received').forEach(applyPurchaseStock);
        addToast(`Imported ${imported.length} purchase bill${imported.length === 1 ? '' : 's'}.`, 'success');
        return imported.length;
    }, [setPurchases, applyPurchaseStock, addToast]);

    const addPurchaseInvoiceUpload = useCallback((upload: Omit<PurchaseInvoiceUpload, 'id' | 'capturedAt'>) => {
        const entry: PurchaseInvoiceUpload = {
            ...upload,
            id: `PIU${Date.now()}`,
            capturedAt: new Date().toISOString(),
        };
        setPurchaseInvoiceQueue(prev => [entry, ...prev]);
        addToast('Invoice photo uploaded.', 'success');
        return entry.id;
    }, [setPurchaseInvoiceQueue, addToast]);

    const removePurchaseInvoiceUpload = useCallback((uploadId: string) => {
        setPurchaseInvoiceQueue(prev => prev.filter(item => item.id !== uploadId));
    }, [setPurchaseInvoiceQueue]);

    const updatePurchase = useCallback((updatedPurchase: Purchase) => {
        const original = purchases.find(p => p.id === updatedPurchase.id);
        if (!original) {
            addToast('Purchase not found.', 'error');
            return;
        }

        const stockAffecting = isStockAffectingPurchaseChange(original, updatedPurchase);

        if (original.status === 'Received' && stockAffecting) {
            if (!revertPurchaseStock(original)) return;
        }

        setPurchases(prev => prev.map(p => p.id === updatedPurchase.id ? updatedPurchase : p));

        if (updatedPurchase.status === 'Received' && (stockAffecting || original.status !== 'Received')) {
            applyPurchaseStock(updatedPurchase);
        }

        addToast('Purchase details updated', 'info');
    }, [purchases, setPurchases, revertPurchaseStock, applyPurchaseStock, addToast]);

    const deletePurchase = useCallback((purchaseId: string, userRole: UserRole, skipConfirm = false): boolean => {
        const purchase = purchases.find(p => p.id === purchaseId);
        if (!purchase) {
            addToast('Purchase not found.', 'error');
            return false;
        }

        if (purchase.status === 'Received') {
            if (!revertPurchaseStock(purchase)) return false;
        }

        if (!skipConfirm) {
            if (purchase.status === 'Received') {
                applyPurchaseStock(purchase);
            }
            return false;
        }

        setPurchases(prev => prev.filter(p => p.id !== purchaseId));
        addAuditLog({
            action: 'DELETE',
            entityType: 'Purchase',
            entityId: purchaseId,
            userRole,
            details: `Deleted purchase ${purchase.supplierInvoiceNumber || purchaseId}`,
            snapshot: JSON.stringify(purchase),
        });
        addToast('Purchase deleted.', 'warning');
        return true;
    }, [purchases, setPurchases, revertPurchaseStock, applyPurchaseStock, addAuditLog, addToast]);

    const addPaymentVoucher = useCallback((voucher: Omit<PaymentVoucher, 'id'>) => {
        const newVoucher: PaymentVoucher = { ...voucher, id: `VCH${Date.now()}` };
        setPaymentVouchers(prev => [newVoucher, ...prev]);
        addToast(voucher.type === 'Receipt' ? 'Payment received!' : 'Payment made!', 'success');
    }, [setPaymentVouchers, addToast]);

    const deletePaymentVoucher = useCallback((id: string) => {
        setPaymentVouchers(prev => prev.filter(v => v.id !== id));
        addToast('Voucher deleted', 'warning');
    }, [setPaymentVouchers, addToast]);

    const saveDailyClose = useCallback((close: Omit<DailyClose, 'id' | 'closedAt'>): DailyClose => {
        const entry: DailyClose = {
            ...close,
            id: `DC-${Date.now()}`,
            closedAt: new Date().toISOString(),
        };
        setDailyCloses(prev => {
            const filtered = prev.filter(c => !(c.date === close.date && (c.firmId || 'all') === (close.firmId || 'all')));
            return [entry, ...filtered];
        });
        addToast(`Day closed for ${new Date(close.date).toLocaleDateString('en-IN')}`, 'success');
        return entry;
    }, [setDailyCloses, addToast]);

    const reopenDailyClose = useCallback((date: string, firmId?: string) => {
        setDailyCloses(prev => prev.filter(c => !(c.date === date && (c.firmId || 'all') === (firmId || 'all'))));
        addToast(`Reopened ${new Date(date).toLocaleDateString('en-IN')} for edits`, 'info');
    }, [setDailyCloses, addToast]);

    const saveMonthlyClose = useCallback((close: Omit<MonthlyClose, 'id' | 'closedAt'>): MonthlyClose => {
        const entry: MonthlyClose = {
            ...close,
            id: `MC-${Date.now()}`,
            closedAt: new Date().toISOString(),
        };
        setMonthlyCloses(prev => {
            const filtered = prev.filter(c => !(c.year === close.year && c.month === close.month));
            return [entry, ...filtered];
        });
        addToast(`Month closed for ${close.month}/${close.year}`, 'success');
        return entry;
    }, [setMonthlyCloses, addToast]);

    const reopenMonthlyClose = useCallback((year: number, month: number) => {
        setMonthlyCloses(prev => prev.filter(c => !(c.year === year && c.month === month)));
        addToast(`Reopened ${month}/${year} for edits`, 'info');
    }, [setMonthlyCloses, addToast]);

    const saveYearlyClose = useCallback((close: Omit<YearlyClose, 'id' | 'closedAt'>): YearlyClose => {
        const entry: YearlyClose = {
            ...close,
            id: `YC-${Date.now()}`,
            closedAt: new Date().toISOString(),
        };
        setYearlyCloses(prev => {
            const filtered = prev.filter(c => c.year !== close.year);
            return [entry, ...filtered];
        });
        addToast(`Year ${close.year} closed`, 'success');
        return entry;
    }, [setYearlyCloses, addToast]);

    const reopenYearlyClose = useCallback((year: number) => {
        setYearlyCloses(prev => prev.filter(c => c.year !== year));
        addToast(`Reopened year ${year} for edits`, 'info');
    }, [setYearlyCloses, addToast]);

    const holdBill = useCallback((billData: Omit<HeldBill, 'id' | 'savedAt' | 'expiresAt'> & { id?: string; expiresAt?: string }): HeldBill => {
        const now = new Date();
        const savedAt = now.toISOString();
        const expiresAt = billData.expiresAt || new Date(now.getTime() + HELD_BILL_TTL_MS).toISOString();
        const id = billData.id || `HOLD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const held: HeldBill = {
            ...billData,
            id,
            savedAt,
            expiresAt,
            heldBy: billData.heldBy || userRole || 'staff',
            label: billData.label?.trim() || billData.customerName?.trim() || `Counter Hold #${id.slice(-4)}`,
        };
        setHeldBills(prev => {
            const active = pruneExpiredHeldBills(prev, now).filter(b => b.id !== id);
            const next = [held, ...active];
            saveLocalHeldBills(next);
            return next;
        });
        addToast(`Bill parked for ${held.label}.`, 'info');
        return held;
    }, [setHeldBills, userRole, addToast]);

    const removeHeldBill = useCallback((id: string) => {
        setHeldBills(prev => {
            const next = prev.filter(b => b.id !== id);
            saveLocalHeldBills(next);
            return next;
        });
    }, [setHeldBills]);

    const clearExpiredHeldBills = useCallback((): number => {
        const now = new Date();
        const expiredCount = heldBills.filter(b => isHeldBillExpired(b, now)).length;
        if (expiredCount === 0) return 0;
        setHeldBills(prev => {
            const next = pruneExpiredHeldBills(prev, now);
            saveLocalHeldBills(next);
            return next;
        });
        addToast(`Cleared ${expiredCount} expired held bill${expiredCount === 1 ? '' : 's'}.`, 'info');
        return expiredCount;
    }, [heldBills, setHeldBills, addToast]);

    const clearAllHeldBills = useCallback(() => {
        setHeldBills([]);
        saveLocalHeldBills([]);
        addToast('All held bills cleared.', 'warning');
    }, [setHeldBills, addToast]);

    // Memoized context value: transient toasts or unrelated mutations no
    // longer recreate ~40 functions and re-render every consumer in the tree.
    const contextValue = useMemo(() => ({
        isLoading,
        inventory, addStock, updateStockQuantity, updateBatchDetails, deleteBatch, adjustStock, performStockTake,
        scrapInventory, addScrapItem, markScrapSold,
        serviceJobs, addServiceJob, updateServiceJob,
        transactions, addTransaction, convertQuotationToSale, updateTransaction, deleteTransaction, getTransactionDeleteWarnings, updateTransactionCompliance,
        heldBills, holdBill, removeHeldBill, clearExpiredHeldBills, clearAllHeldBills,
        warrantyLogs,
        expenses, addExpense, updateExpense, deleteExpense,
        inventoryLogs,
        purchases, addPurchase, importPurchases, updatePurchase, deletePurchase,
        purchaseInvoiceQueue, addPurchaseInvoiceUpload, removePurchaseInvoiceUpload,
        paymentVouchers, addPaymentVoucher, deletePaymentVoucher,
        auditLogs,
        dailyCloses, saveDailyClose, reopenDailyClose,
        monthlyCloses, saveMonthlyClose, reopenMonthlyClose,
        yearlyCloses, saveYearlyClose, reopenYearlyClose,
    }), [
        isLoading,
        inventory, addStock, updateStockQuantity, updateBatchDetails, deleteBatch, adjustStock, performStockTake,
        scrapInventory, addScrapItem, markScrapSold,
        serviceJobs, addServiceJob, updateServiceJob,
        transactions, addTransaction, convertQuotationToSale, updateTransaction, deleteTransaction, getTransactionDeleteWarnings, updateTransactionCompliance,
        heldBills, holdBill, removeHeldBill, clearExpiredHeldBills, clearAllHeldBills,
        warrantyLogs,
        expenses, addExpense, updateExpense, deleteExpense,
        inventoryLogs,
        purchases, addPurchase, importPurchases, updatePurchase, deletePurchase,
        purchaseInvoiceQueue, addPurchaseInvoiceUpload, removePurchaseInvoiceUpload,
        paymentVouchers, addPaymentVoucher, deletePaymentVoucher,
        auditLogs,
        dailyCloses, saveDailyClose, reopenDailyClose,
        monthlyCloses, saveMonthlyClose, reopenMonthlyClose,
        yearlyCloses, saveYearlyClose, reopenYearlyClose,
    ]);

    return (
        <AppDataContext.Provider value={contextValue}>
            {children}
        </AppDataContext.Provider>
    );
};

export const useAppData = () => {
    const context = useContext(AppDataContext);
    if (context === undefined) {
        throw new Error('useAppData must be used within an AppDataProvider');
    }
    return context;
};
