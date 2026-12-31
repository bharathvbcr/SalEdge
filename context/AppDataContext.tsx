

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import useApiStorage, { ApiStorageHandle, reportStorageConflict } from '../hooks/useApiStorage.tsx';
import { api, ApiError, AuditLogEntry, CommandResult, PERIOD_LOCKED_EVENT } from '../utils/api.ts';
import { subscribeDataVersionEvents } from '../utils/dataEvents.ts';
import { findClientPeriodLock, formatPeriodLockMessage, normalizeFirmScope } from '../utils/periodLocks.ts';
import type { EntityPatchOp } from '../utils/dataPatchTypes.ts';
import { InventoryItem, ServiceJob, Transaction, ServiceJobStatus, WarrantyLog, Expense, InventoryLog, ScrapItem, Purchase, PaymentVoucher, StockTakeAdjustment, AuditLog, UserRole, PurchaseInvoiceUpload, DailyClose, MonthlyClose, YearlyClose, HeldBill } from '../types.ts';
import { INITIAL_INVENTORY, INITIAL_SERVICE_JOBS, INITIAL_TRANSACTIONS, INITIAL_EXPENSES } from '../constants.ts';
import { hasLegacyNegativeReturns, normalizeLegacyReturnSigns } from '../utils/canonicalReturns.ts';
import { backfillTransactionsTaxLines, needsTaxLineBackfill } from '../utils/gstBackfill.ts';
import { useToast } from './ToastContext.tsx';
import { useMasterData } from './MasterDataContext.tsx';
import { useConfig } from './ConfigContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { isSerialInInventory, normalizeSerial } from '../utils/serialNumbers.ts';
import { SHARED_INVENTORY_FIRM_ID, normalizeInventoryFirmIds } from '../utils/sharedInventory.ts';
import { isFinalizedSaleStatus, isNonSaleStatus } from '../utils/transactionStatus.ts';
import { checkTransactionDeleteReversal, validatePurchaseRevert } from '../utils/domainCommands.ts';
import { HELD_BILL_TTL_MS, isHeldBillExpired, loadLocalHeldBills, pruneExpiredHeldBills, saveLocalHeldBills } from '../utils/saleDraft.ts';

// Rolling display cap for server-hydrated audit entries.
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
    updateTransaction: (originalTransaction: Transaction, updatedTransaction: Omit<Transaction, 'id'>) => Promise<Transaction | null>;
    deleteTransaction: (transactionId: string, userRole: UserRole, skipConfirm?: boolean) => Promise<boolean>;
    getTransactionDeleteWarnings: (transactionId: string) => { ok: boolean; warnings: string[] } | null;
    updateTransactionCompliance: (transactionId: string, updates: Partial<Transaction>) => Promise<boolean>;
    heldBills: HeldBill[];
    holdBill: (bill: Omit<HeldBill, 'id' | 'savedAt' | 'expiresAt'> & { id?: string; expiresAt?: string }) => HeldBill;
    removeHeldBill: (id: string) => void;
    clearExpiredHeldBills: () => number;
    clearAllHeldBills: () => void;
    warrantyLogs: WarrantyLog[];
    expenses: Expense[];
    addExpense: (newExpense: Omit<Expense, 'id'>) => boolean;
    updateExpense: (updatedExpense: Expense) => boolean;
    deleteExpense: (expenseId: string) => boolean;
    inventoryLogs: InventoryLog[];
    purchases: Purchase[];
    addPurchase: (newPurchase: Omit<Purchase, 'id'>) => Promise<Purchase | null>;
    importPurchases: (drafts: Omit<Purchase, 'id'>[]) => Promise<number>;
    updatePurchase: (updatedPurchase: Purchase) => Promise<boolean>;
    deletePurchase: (purchaseId: string, userRole: UserRole, skipConfirm?: boolean) => Promise<boolean>;
    purchaseInvoiceQueue: PurchaseInvoiceUpload[];
    addPurchaseInvoiceUpload: (upload: Omit<PurchaseInvoiceUpload, 'id' | 'capturedAt'>) => string;
    removePurchaseInvoiceUpload: (uploadId: string) => void;
    paymentVouchers: PaymentVoucher[];
    addPaymentVoucher: (voucher: Omit<PaymentVoucher, 'id'>) => boolean;
    deletePaymentVoucher: (id: string) => boolean;
    auditLogs: AuditLog[];
    dailyCloses: DailyClose[];
    saveDailyClose: (close: Omit<DailyClose, 'id' | 'closedAt'>) => Promise<DailyClose | null>;
    reopenDailyClose: (date: string, firmId?: string, reason?: string) => Promise<boolean>;
    monthlyCloses: MonthlyClose[];
    saveMonthlyClose: (close: Omit<MonthlyClose, 'id' | 'closedAt'>) => Promise<MonthlyClose | null>;
    reopenMonthlyClose: (year: number, month: number, firmId?: string, reason?: string) => Promise<boolean>;
    yearlyCloses: YearlyClose[];
    saveYearlyClose: (close: Omit<YearlyClose, 'id' | 'closedAt'>) => Promise<YearlyClose | null>;
    reopenYearlyClose: (year: number, firmId?: string, reason?: string) => Promise<boolean>;
}

const AppDataContext = createContext<AppDataContextType | undefined>(undefined);

export const AppDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const { productTypes } = useMasterData();
    const { config } = useConfig();
    const { userRole } = useAuth();

    const isAdmin = userRole === 'admin';
    const staffOpts = useMemo(() => ({ disableAutoPut: !isAdmin }), [isAdmin]);
    const adminOnlyOpts = useMemo(() => ({ disableAutoPut: !isAdmin, skipRemote: !isAdmin }), [isAdmin]);

    const [inventory, setInventory, invLoading, inventoryHandle] = useApiStorage<InventoryItem[]>('inventory', normalizeInventoryFirmIds(INITIAL_INVENTORY), staffOpts);
    const [scrapInventory, setScrapInventory, scrapLoading, scrapHandle] = useApiStorage<ScrapItem[]>('scrapInventory', [], staffOpts);
    const [serviceJobs, setServiceJobs, jobsLoading, serviceJobsHandle] = useApiStorage<ServiceJob[]>('serviceJobs', INITIAL_SERVICE_JOBS, staffOpts);
    const [transactions, setTransactions, txLoading, transactionsHandle] = useApiStorage<Transaction[]>('transactions', INITIAL_TRANSACTIONS.map(t => ({ ...t, type: t.type || 'Sale' })), staffOpts);
    const [warrantyLogs, , wtyLoading, warrantyHandle] = useApiStorage<WarrantyLog[]>('warrantyLogs', [], staffOpts);
    const [expenses, setExpenses, expLoading] = useApiStorage<Expense[]>('expenses', isAdmin ? INITIAL_EXPENSES : [], adminOnlyOpts);
    const [inventoryLogs, , logsLoading, inventoryLogsHandle] = useApiStorage<InventoryLog[]>('inventoryLogs', [], staffOpts);
    const [purchases, , purLoading, purchasesHandle] = useApiStorage<Purchase[]>('purchases', [], adminOnlyOpts);
    const [purchaseInvoiceQueue, setPurchaseInvoiceQueue, piqLoading] = useApiStorage<PurchaseInvoiceUpload[]>('purchaseInvoiceQueue', [], adminOnlyOpts);
    const [paymentVouchers, setPaymentVouchers, vchLoading] = useApiStorage<PaymentVoucher[]>('paymentVouchers', [], adminOnlyOpts);
    const [dailyCloses, setDailyCloses] = useState<DailyClose[]>([]);
    const [monthlyCloses, setMonthlyCloses] = useState<MonthlyClose[]>([]);
    const [yearlyCloses, setYearlyCloses] = useState<YearlyClose[]>([]);
    const [closesLoading, setClosesLoading] = useState(true);
    const [heldBills, setHeldBills, heldBillsLoading, heldBillsHandle] = useApiStorage<HeldBill[]>('heldBills', loadLocalHeldBills(), staffOpts);

    const refreshCloses = useCallback(async () => {
        try {
            const res = await api.listCloses();
            setDailyCloses(res.dailyCloses || []);
            setMonthlyCloses(res.monthlyCloses || []);
            setYearlyCloses(res.yearlyCloses || []);
        } catch (err) {
            console.error('Failed to load period closes:', err);
        } finally {
            setClosesLoading(false);
        }
    }, []);

    useEffect(() => {
        void refreshCloses();
    }, [refreshCloses]);

    useEffect(() => {
        if (typeof window === 'undefined') return;
        const onRefresh = () => void refreshCloses();
        window.addEventListener(PERIOD_LOCKED_EVENT, onRefresh);
        window.addEventListener('focus', onRefresh);
        const unsubscribe = subscribeDataVersionEvents(versions => {
            if (versions.periodCloses !== undefined) onRefresh();
        });
        return () => {
            unsubscribe();
            window.removeEventListener(PERIOD_LOCKED_EVENT, onRefresh);
            window.removeEventListener('focus', onRefresh);
        };
    }, [refreshCloses]);

    // Audit trail lives server-side in an append-only table (tamper-proof,
    // survives Reset App). Local state is a display cache hydrated from it.
    const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
    const refreshAuditLogs = useCallback(async () => {
        if (userRole !== 'admin') return;
        try {
            const { entries } = await api.getAuditLogs(MAX_AUDIT_LOGS_DISPLAYED);
            setAuditLogs(entries.map(e => ({
                id: e.id,
                date: e.date,
                action: e.action as AuditLog['action'],
                entityType: (e.entityType || 'AppData') as AuditLog['entityType'],
                entityId: e.entityId || '',
                userRole: (e.userRole || 'staff') as AuditLog['userRole'],
                details: e.details || '',
            })));
        } catch { /* viewer falls back to "no entries" */ }
    }, [userRole]);

    useEffect(() => {
        void refreshAuditLogs();
    }, [refreshAuditLogs]);

    const isLoading = invLoading || scrapLoading || jobsLoading || txLoading || wtyLoading || expLoading || logsLoading || purLoading || piqLoading || vchLoading || closesLoading || heldBillsLoading;

    const assertPeriodOpen = useCallback((date: string, firmId: string | undefined, actionLabel: string): boolean => {
        const lock = findClientPeriodLock(date, firmId, { dailyCloses, monthlyCloses, yearlyCloses });
        if (lock) {
            addToast(formatPeriodLockMessage(lock, actionLabel), 'error');
            return false;
        }
        return true;
    }, [dailyCloses, monthlyCloses, yearlyCloses, addToast]);

    // One-shot heal for legacy credit notes stored with NEGATIVE magnitudes,
    // followed by one-time idempotent backfill of per-line GST breakdowns on
    // legacy transactions (never mutating stored `total` or `taxAmount`).
    // Records inside a closed period are immutable, so they are left as stored:
    // including one would make the server reject the whole write.
    useEffect(() => {
        if (!isAdmin || txLoading || closesLoading) return;
        setTransactions(prev => {
            const isLocked = (t: Transaction) =>
                findClientPeriodLock(t.date, t.firmId, { dailyCloses, monthlyCloses, yearlyCloses }) !== null;
            const open = prev.filter(t => !isLocked(t));
            const normalized = hasLegacyNegativeReturns(open)
                ? normalizeLegacyReturnSigns(open)
                : open;
            const healed = needsTaxLineBackfill(normalized)
                ? backfillTransactionsTaxLines(normalized, productTypes, config.firms)
                : normalized;
            if (healed === open) return prev;
            const healedById = new Map(healed.map(t => [t.id, t]));
            return prev.map(t => healedById.get(t.id) ?? t);
        });
        // Functional update keeps this self-healing and strictly idempotent.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdmin, txLoading, closesLoading, setTransactions, productTypes, config.firms]);

    useEffect(() => {
        if (!isAdmin) return;
        const needsSharedFirm = inventory.some(item => item.firmId !== SHARED_INVENTORY_FIRM_ID);
        if (needsSharedFirm) {
            setInventory(prev => normalizeInventoryFirmIds(prev));
        }
    }, [isAdmin]);

    /** Adopt collections returned by a committed (or rejected) server command. */
    const adoptCommandCollections = useCallback((
        collections: Record<string, unknown> | undefined,
        versions: Record<string, number> | undefined,
        broadcast: boolean,
    ) => {
        if (!collections || !versions) return;
        const adopt = <T,>(key: string, handle: ApiStorageHandle<T>) => {
            if (key in collections && typeof versions[key] === 'number') {
                handle.adoptServerValue(collections[key] as T, versions[key], { broadcast });
            }
        };
        adopt('inventory', inventoryHandle);
        adopt('inventoryLogs', inventoryLogsHandle);
        adopt('transactions', transactionsHandle);
        adopt('warrantyLogs', warrantyHandle);
        adopt('scrapInventory', scrapHandle);
        adopt('purchases', purchasesHandle);
        adopt('serviceJobs', serviceJobsHandle);
        adopt('heldBills', heldBillsHandle);
    }, [inventoryHandle, inventoryLogsHandle, transactionsHandle, warrantyHandle, scrapHandle, purchasesHandle, serviceJobsHandle, heldBillsHandle]);

    /**
     * Staff may not overwrite whole collections, so their local change is sent
     * as a single operation. Admin edits are saved by useApiStorage instead.
     */
    const sendStaffChange = useCallback((
        send: () => Promise<{ collections: Record<string, unknown>; versions: Record<string, number> }>,
        handle: { reload: () => Promise<void> },
        failureMessage: string,
        successMessage?: string,
    ) => {
        if (isAdmin) {
            if (successMessage) addToast(successMessage, 'success');
            return;
        }
        send()
            .then(res => {
                adoptCommandCollections(res.collections, res.versions, true);
                if (successMessage) addToast(successMessage, 'success');
            })
            .catch(err => {
                addToast(err instanceof Error ? err.message : failureMessage, 'error');
                void handle.reload();
            });
    }, [isAdmin, adoptCommandCollections, addToast]);

    // Mirror held bills to localStorage for offline resilience and prune expired drafts on load.
    useEffect(() => {
        if (heldBillsLoading) return;
        const pruned = pruneExpiredHeldBills(heldBills);
        saveLocalHeldBills(pruned);
        if (pruned.length !== heldBills.length) {
            setHeldBills(pruned);
            sendStaffChange(() => api.opsPruneHeldBills(), heldBillsHandle, 'Failed to sync held bills.');
        }
    }, [heldBills, heldBillsLoading, setHeldBills, sendStaffChange, heldBillsHandle]);

    const adoptAuditEntry = useCallback((entry: AuditLogEntry | undefined) => {
        if (!entry) return;
        const mapped: AuditLog = {
            id: entry.id,
            date: entry.date,
            action: entry.action as AuditLog['action'],
            entityType: (entry.entityType || 'AppData') as AuditLog['entityType'],
            entityId: entry.entityId || '',
            userRole: (entry.userRole || 'staff') as AuditLog['userRole'],
            details: entry.details || '',
        };
        setAuditLogs(prev => [mapped, ...prev].slice(0, MAX_AUDIT_LOGS_DISPLAYED));
    }, []);

    /**
     * Run one server-side command. On success every touched collection is
     * adopted; on failure nothing was persisted, fresh data (if any) is
     * adopted and the user sees why. Resolves null when the command failed.
     */
    const runCommand = useCallback(async <R extends CommandResult>(
        send: () => Promise<R>,
        errorTitle: string,
        retry?: () => Promise<unknown>,
    ): Promise<R | null> => {
        try {
            const result = await send();
            adoptCommandCollections(result.collections, result.versions, true);
            adoptAuditEntry(result.auditEntry);
            return result;
        } catch (err) {
            const apiError = err instanceof ApiError ? err : undefined;
            adoptCommandCollections(apiError?.conflictCollections, apiError?.conflictVersions, false);
            // 4xx means the server rejected the request itself; repeating it
            // unchanged cannot succeed.
            if (apiError?.status === 423) window.dispatchEvent(new CustomEvent(PERIOD_LOCKED_EVENT));
            const isRejected = apiError !== undefined && apiError.status >= 400 && apiError.status < 500;
            reportStorageConflict({
                title: errorTitle,
                message: err instanceof Error ? err.message : 'The change could not be saved.',
                conflicts: apiError?.conflicts,
                isConflict: apiError?.status === 409,
                onRetry: retry && !isRejected ? async () => { await retry(); } : undefined,
            });
            return null;
        }
    }, [adoptCommandCollections, adoptAuditEntry]);

    /** Apply entity-level operations to one collection without rewriting the rest of it. */
    const patchCollection = useCallback(async <T,>(
        key: string,
        handle: ApiStorageHandle<T>,
        ops: EntityPatchOp[],
        errorTitle: string,
    ): Promise<boolean> => {
        try {
            const res = await api.patchData<T>(key, ops);
            handle.adoptServerValue(res.data, res.version, { broadcast: true });
            return true;
        } catch (err) {
            const apiError = err instanceof ApiError ? err : undefined;
            if (apiError?.conflictData !== undefined && typeof apiError.conflictVersion === 'number') {
                handle.adoptServerValue(apiError.conflictData as T, apiError.conflictVersion);
            }
            reportStorageConflict({
                title: errorTitle,
                message: err instanceof Error ? err.message : 'The change could not be saved.',
                conflicts: apiError?.conflicts,
                isConflict: apiError?.status === 409,
            });
            return false;
        }
    }, []);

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
        const result = await runCommand(
            () => api.commands.addStock({ item: newItem, options }),
            'Could Not Add Stock',
        );
        return result !== null;
    }, [inventory, runCommand, addToast]);

    const updateStockQuantity = useCallback(async (inventoryItemId: string, quantityToAdd: number): Promise<boolean> => {
        const result = await runCommand(
            () => api.commands.updateStockQuantity({ inventoryItemId, quantityToAdd }),
            'Could Not Update Stock',
        );
        return result !== null;
    }, [runCommand]);

    const updateBatchDetails = useCallback(async (
        inventoryItemId: string,
        updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>
    ): Promise<boolean> => {
        let details = { ...updatedDetails };
        if (details.serialNumber !== undefined) {
            const serial = normalizeSerial(details.serialNumber);
            if (serial && isSerialInInventory(serial, inventory, undefined, inventoryItemId)) {
                addToast(`Serial "${serial}" is already in stock.`, 'error');
                return false;
            }
            details = { ...details, serialNumber: serial };
        }
        const ok = await patchCollection('inventory', inventoryHandle, [{
            op: 'upsert',
            id: inventoryItemId,
            value: details as unknown as Record<string, unknown>,
            merge: true,
            precondition: { exists: true },
        }], 'Could Not Update Batch');
        if (ok) addToast('Batch details updated!', 'info');
        return ok;
    }, [inventory, inventoryHandle, patchCollection, addToast]);

    const deleteBatch = useCallback(async (inventoryItemId: string): Promise<boolean> => {
        const itemToDelete = inventory.find(i => i.id === inventoryItemId);
        if (itemToDelete && itemToDelete.stock > 0) {
            addToast('Cannot delete a batch that is not empty. Please adjust stock to 0 first.', 'error');
            return false;
        }
        const ok = await patchCollection('inventory', inventoryHandle, [{
            op: 'delete',
            id: inventoryItemId,
            precondition: { exists: true, fields: { stock: 0 } },
        }], 'Could Not Delete Batch');
        if (ok) addToast('Empty batch deleted!', 'warning');
        return ok;
    }, [inventory, inventoryHandle, patchCollection, addToast]);

    // Counts are absolute, so they are only valid against the stock the user
    // was looking at: send the inventory version as a precondition.
    const adjustStock = useCallback(async (inventoryItemId: string, newQuantity: number, reason: string): Promise<boolean> => {
        const result = await runCommand(
            () => api.commands.adjustStock({
                inventoryItemId, newQuantity, reason,
                versions: { inventory: inventoryHandle.getVersion() },
            }),
            'Could Not Adjust Stock',
        );
        if (!result) return false;
        addToast('Stock quantity adjusted!', 'info');
        return true;
    }, [inventoryHandle, runCommand, addToast]);

    const performStockTake = useCallback(async (adjustments: StockTakeAdjustment[]): Promise<boolean> => {
        const result = await runCommand(
            () => api.commands.performStockTake({
                adjustments,
                versions: { inventory: inventoryHandle.getVersion() },
            }),
            'Could Not Complete Stock Take',
        );
        if (!result) return false;
        if (result.changed) {
            addToast(`Stock take complete: ${result.adjustedCount} batch(es) adjusted.`, 'success');
        } else {
            addToast('Stock take complete: no variances found.', 'info');
        }
        return true;
    }, [inventoryHandle, runCommand, addToast]);

    const addScrapItem = useCallback((item: Omit<ScrapItem, 'id'>) => {
        const newItem: ScrapItem = { ...item, id: `SCRAP${Date.now()}-${Math.random().toString(36).slice(2, 6)}` };
        setScrapInventory(prev => [...prev, newItem]);
        sendStaffChange(() => api.opsCreateScrap(newItem), scrapHandle, 'Failed to save scrap item.');
    }, [setScrapInventory, sendStaffChange, scrapHandle]);

    const markScrapSold = useCallback((id: string) => {
        setScrapInventory(prev => prev.map(item => item.id === id ? { ...item, status: 'Sold' } : item));
        sendStaffChange(() => api.opsUpdateScrap(id, 'Sold'), scrapHandle, 'Failed to update scrap status.');
    }, [setScrapInventory, sendStaffChange, scrapHandle]);

    const addServiceJob = useCallback((newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>) => {
        const job: ServiceJob = {
            ...newJob, id: `JOB${Date.now()}`,
            status: ServiceJobStatus.PENDING,
            receivedDate: new Date().toISOString(),
        };
        setServiceJobs(prev => [job, ...prev]);
        sendStaffChange(() => api.opsCreateServiceJob(job), serviceJobsHandle, 'Failed to create service job.', 'New service job added!');
    }, [setServiceJobs, sendStaffChange, serviceJobsHandle]);

    const updateServiceJob = useCallback((updatedJob: ServiceJob) => {
        setServiceJobs(prev => prev.map(job => (job.id === updatedJob.id ? updatedJob : job)));
        sendStaffChange(() => api.opsUpdateServiceJob(updatedJob), serviceJobsHandle, 'Failed to update service job.', `Job ${updatedJob.id} updated!`);
    }, [setServiceJobs, sendStaffChange, serviceJobsHandle]);

    // A response can be lost after the server already recorded the bill, so the
    // same bill submitted again must reuse the id of the unanswered attempt.
    const unansweredCheckout = useRef<{ id: string; fingerprint: string } | null>(null);

    const recordNewDocument = useCallback(async (
        transaction: Omit<Transaction, 'id'>,
        errorTitle: string,
        convertFromQuotationId?: string,
    ): Promise<Transaction | null> => {
        const fingerprint = JSON.stringify([convertFromQuotationId, { ...transaction, date: undefined }]);
        const id = unansweredCheckout.current?.fingerprint === fingerprint
            ? unansweredCheckout.current.id
            : `TRN${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        unansweredCheckout.current = { id, fingerprint };
        const result = await runCommand(
            () => api.checkout({ transactionId: id, transaction, convertFromQuotationId }),
            errorTitle,
        );
        if (!result) return null;
        unansweredCheckout.current = null;
        return result.transaction;
    }, [runCommand]);

    const addTransaction = useCallback(async (newTransactionData: Omit<Transaction, 'id'>): Promise<Transaction | null> => {
        const isReturn = newTransactionData.type === 'Return';
        const committed = await recordNewDocument(newTransactionData, isReturn ? 'Could Not Process Return' : 'Could Not Save Transaction');
        if (!committed) return null;
        const label = isNonSaleStatus(committed.status) ? 'Quotation' : isReturn ? 'Credit Note' : 'Invoice';
        addToast(`${label} ${committed.invoiceNumber || committed.id} recorded successfully!`, 'success');
        return committed;
    }, [recordNewDocument, addToast]);

    const convertQuotationToSale = useCallback(async (
        quotation: Transaction,
        saleData: Omit<Transaction, 'id'>
    ): Promise<Transaction | null> => {
        const committed = await recordNewDocument(saleData, 'Could Not Convert Quotation', quotation.id);
        if (!committed) return null;
        addToast(`Quotation ${quotation.invoiceNumber || quotation.id} converted to Invoice ${committed.invoiceNumber || committed.id}!`, 'success');
        return committed;
    }, [recordNewDocument, addToast]);

    const updateTransaction = useCallback(async (
        originalTransaction: Transaction,
        updatedTransactionData: Omit<Transaction, 'id'>
    ): Promise<Transaction | null> => {
        const result = await runCommand(
            () => api.checkout({ existingTransactionId: originalTransaction.id, transaction: updatedTransactionData }),
            'Could Not Update Transaction',
        );
        if (!result) return null;
        const committed = result.transaction;
        const label = committed.invoiceNumber || committed.id;
        const converted = isNonSaleStatus(originalTransaction.status) && isFinalizedSaleStatus(committed.status);
        addToast(converted ? `Quotation converted to Invoice ${label}!` : `Transaction ${label} updated!`, 'success');
        return committed;
    }, [runCommand, addToast]);

    const getTransactionDeleteWarnings = useCallback((transactionId: string): { ok: boolean; warnings: string[] } | null => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) return null;
        return checkTransactionDeleteReversal(transaction, inventory);
    }, [transactions, inventory]);

    const deleteTransaction = useCallback(async (transactionId: string, role: UserRole, skipConfirm = false): Promise<boolean> => {
        if (!isAdmin || role !== 'admin') {
            addToast('Only administrators can delete transactions.', 'error');
            return false;
        }
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) {
            addToast('Transaction not found.', 'error');
            return false;
        }

        if (!skipConfirm) return false;

        const result = await runCommand(
            () => api.commands.deleteTransaction({ transactionId, confirmed: true }),
            'Could Not Delete Transaction',
        );
        if (!result) return false;
        addToast('Transaction deleted.', 'warning');
        return true;
    }, [isAdmin, transactions, runCommand, addToast]);

    const updateTransactionCompliance = useCallback(async (transactionId: string, updates: Partial<Transaction>): Promise<boolean> => {
        const existing = transactions.find(t => t.id === transactionId);
        if (!existing || !assertPeriodOpen(existing.date, existing.firmId, 'update e-invoice details')) return false;
        return patchCollection('transactions', transactionsHandle, [{
            op: 'upsert',
            id: transactionId,
            value: updates as unknown as Record<string, unknown>,
            merge: true,
            precondition: { exists: true },
        }], 'Could Not Save Compliance Details');
    }, [assertPeriodOpen, transactions, transactionsHandle, patchCollection]);

    const addExpense = useCallback((newExpenseData: Omit<Expense, 'id'>): boolean => {
        if (!assertPeriodOpen(newExpenseData.date, undefined, 'record expense')) {
            return false;
        }
        const newExpense: Expense = { id: `EXP${Date.now()}`, ...newExpenseData };
        setExpenses(prev => [newExpense, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
        addToast('Expense recorded successfully!', 'success');
        return true;
    }, [assertPeriodOpen, setExpenses, addToast]);

    const updateExpense = useCallback((updatedExpense: Expense): boolean => {
        const original = expenses.find(e => e.id === updatedExpense.id);
        if (original && !assertPeriodOpen(original.date, undefined, 'edit expense')) {
            return false;
        }
        if (!assertPeriodOpen(updatedExpense.date, undefined, 'edit expense')) {
            return false;
        }
        setExpenses(prev => prev.map(exp => exp.id === updatedExpense.id ? updatedExpense : exp));
        addToast(`Expense ${updatedExpense.id} updated!`, 'info');
        return true;
    }, [assertPeriodOpen, expenses, setExpenses, addToast]);

    const deleteExpense = useCallback((expenseId: string): boolean => {
        const original = expenses.find(e => e.id === expenseId);
        if (original && !assertPeriodOpen(original.date, undefined, 'delete expense')) {
            return false;
        }
        setExpenses(prev => prev.filter(exp => exp.id !== expenseId));
        addToast('Expense deleted!', 'warning');
        return true;
    }, [assertPeriodOpen, expenses, setExpenses, addToast]);

    const addPurchase = useCallback(async (newPurchase: Omit<Purchase, 'id'>): Promise<Purchase | null> => {
        const result = await runCommand(
            () => api.commands.addPurchase({ purchase: newPurchase }),
            'Could Not Save Purchase',
        );
        if (!result) return null;
        addToast('Purchase invoice recorded and stock added!', 'success');
        return result.purchase;
    }, [runCommand, addToast]);

    // All-or-nothing: one bad bill rejects the batch, so a corrected file can
    // be imported again without duplicating the bills that were fine.
    const importPurchases = useCallback(async (drafts: Omit<Purchase, 'id'>[]): Promise<number> => {
        if (drafts.length === 0) return 0;
        const result = await runCommand(
            () => api.commands.importPurchases({ drafts }),
            'Could Not Import Purchases',
        );
        if (!result) return 0;
        addToast(`Imported ${result.importedCount} purchase bill${result.importedCount === 1 ? '' : 's'}.`, 'success');
        return result.importedCount;
    }, [runCommand, addToast]);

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

    const updatePurchase = useCallback(async (updatedPurchase: Purchase): Promise<boolean> => {
        const result = await runCommand(
            () => api.commands.updatePurchase({
                purchase: updatedPurchase,
                versions: { purchases: purchasesHandle.getVersion() },
            }),
            'Could Not Update Purchase',
        );
        if (!result) return false;
        addToast('Purchase details updated', 'info');
        return true;
    }, [purchasesHandle, runCommand, addToast]);

    const deletePurchase = useCallback(async (purchaseId: string, _userRole: UserRole, skipConfirm = false): Promise<boolean> => {
        const purchase = purchases.find(p => p.id === purchaseId);
        if (!purchase) {
            addToast('Purchase not found.', 'error');
            return false;
        }

        if (!skipConfirm) {
            // Read-only check: never touches stored inventory.
            const check = validatePurchaseRevert(purchase, inventory, inventoryLogs);
            if (!check.ok && check.error) addToast(check.error, 'error');
            return false;
        }

        const result = await runCommand(
            () => api.commands.deletePurchase({ purchaseId, confirmed: true }),
            'Could Not Delete Purchase',
        );
        if (!result) return false;
        addToast('Purchase deleted.', 'warning');
        return true;
    }, [purchases, inventory, inventoryLogs, runCommand, addToast]);

    const addPaymentVoucher = useCallback((voucher: Omit<PaymentVoucher, 'id'>): boolean => {
        if (!assertPeriodOpen(voucher.date, voucher.firmId, 'record payment voucher')) {
            return false;
        }
        const newVoucher: PaymentVoucher = { ...voucher, id: `VCH${Date.now()}` };
        setPaymentVouchers(prev => [newVoucher, ...prev]);
        addToast(voucher.type === 'Receipt' ? 'Payment received!' : 'Payment made!', 'success');
        return true;
    }, [assertPeriodOpen, setPaymentVouchers, addToast]);

    const deletePaymentVoucher = useCallback((id: string): boolean => {
        const voucher = paymentVouchers.find(v => v.id === id);
        if (voucher && !assertPeriodOpen(voucher.date, voucher.firmId, 'delete payment voucher')) {
            return false;
        }
        setPaymentVouchers(prev => prev.filter(v => v.id !== id));
        addToast('Voucher deleted', 'warning');
        return true;
    }, [assertPeriodOpen, paymentVouchers, setPaymentVouchers, addToast]);

    const saveDailyClose = useCallback(async (close: Omit<DailyClose, 'id' | 'closedAt'>): Promise<DailyClose | null> => {
        try {
            const { close: saved } = await api.saveClose<DailyClose>({
                periodType: 'daily',
                date: close.date,
                firmId: close.firmId,
                expectedCash: close.expectedCash,
                countedCash: close.countedCash,
                countedUpi: close.countedUpi,
                countedCard: close.countedCard,
                variance: close.variance,
                notes: close.notes,
                snapshot: close.snapshot,
            });
            const targetScope = normalizeFirmScope(saved.firmId);
            setDailyCloses(prev => [
                saved,
                ...prev.filter(c => !(c.id === saved.id || (c.date === saved.date && normalizeFirmScope(c.firmId) === targetScope))),
            ]);
            void refreshAuditLogs();
            addToast(`Day closed for ${new Date(close.date).toLocaleDateString('en-IN')}`, 'success');
            return saved;
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to save daily close', 'error');
            return null;
        }
    }, [addToast, refreshAuditLogs]);

    const reopenDailyClose = useCallback(async (date: string, firmId?: string, reason?: string): Promise<boolean> => {
        const targetScope = normalizeFirmScope(firmId);
        const existing = dailyCloses.find(c => c.date === date && normalizeFirmScope(c.firmId) === targetScope);
        if (!existing) {
            addToast('Daily close record not found.', 'error');
            return false;
        }
        try {
            await api.deleteClose(existing.id, reason);
            setDailyCloses(prev => prev.filter(c => c.id !== existing.id));
            void refreshAuditLogs();
            addToast(`Reopened ${new Date(date).toLocaleDateString('en-IN')} for edits`, 'info');
            return true;
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to reopen daily close', 'error');
            return false;
        }
    }, [dailyCloses, addToast, refreshAuditLogs]);

    const saveMonthlyClose = useCallback(async (close: Omit<MonthlyClose, 'id' | 'closedAt'>): Promise<MonthlyClose | null> => {
        try {
            const { close: saved } = await api.saveClose<MonthlyClose>({
                periodType: 'monthly',
                year: close.year,
                month: close.month,
                firmId: close.firmId,
                snapshot: close.snapshot,
                notes: close.notes,
            });
            const targetScope = normalizeFirmScope(saved.firmId);
            setMonthlyCloses(prev => [
                saved,
                ...prev.filter(c => !(c.id === saved.id || (c.year === saved.year && c.month === saved.month && normalizeFirmScope(c.firmId) === targetScope))),
            ]);
            void refreshAuditLogs();
            addToast(`Month closed for ${close.month}/${close.year}`, 'success');
            return saved;
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to save monthly close', 'error');
            return null;
        }
    }, [addToast, refreshAuditLogs]);

    const reopenMonthlyClose = useCallback(async (year: number, month: number, firmId?: string, reason?: string): Promise<boolean> => {
        const targetScope = normalizeFirmScope(firmId);
        const existing = monthlyCloses.find(c => c.year === year && c.month === month && normalizeFirmScope(c.firmId) === targetScope);
        if (!existing) {
            addToast('Monthly close record not found.', 'error');
            return false;
        }
        try {
            await api.deleteClose(existing.id, reason);
            setMonthlyCloses(prev => prev.filter(c => c.id !== existing.id));
            void refreshAuditLogs();
            addToast(`Reopened ${month}/${year} for edits`, 'info');
            return true;
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to reopen monthly close', 'error');
            return false;
        }
    }, [monthlyCloses, addToast, refreshAuditLogs]);

    const saveYearlyClose = useCallback(async (close: Omit<YearlyClose, 'id' | 'closedAt'>): Promise<YearlyClose | null> => {
        try {
            const { close: saved } = await api.saveClose<YearlyClose>({
                periodType: 'yearly',
                year: close.year,
                firmId: close.firmId,
                snapshot: close.snapshot,
                monthlyBreakdown: close.monthlyBreakdown,
                notes: close.notes,
            });
            const targetScope = normalizeFirmScope(saved.firmId);
            setYearlyCloses(prev => [
                saved,
                ...prev.filter(c => !(c.id === saved.id || (c.year === saved.year && normalizeFirmScope(c.firmId) === targetScope))),
            ]);
            void refreshAuditLogs();
            addToast(`Year ${close.year} closed`, 'success');
            return saved;
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to save yearly close', 'error');
            return null;
        }
    }, [addToast, refreshAuditLogs]);

    const reopenYearlyClose = useCallback(async (year: number, firmId?: string, reason?: string): Promise<boolean> => {
        const targetScope = normalizeFirmScope(firmId);
        const existing = yearlyCloses.find(c => c.year === year && normalizeFirmScope(c.firmId) === targetScope);
        if (!existing) {
            addToast('Yearly close record not found.', 'error');
            return false;
        }
        try {
            await api.deleteClose(existing.id, reason);
            setYearlyCloses(prev => prev.filter(c => c.id !== existing.id));
            void refreshAuditLogs();
            addToast(`Reopened year ${year} for edits`, 'info');
            return true;
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to reopen yearly close', 'error');
            return false;
        }
    }, [yearlyCloses, addToast, refreshAuditLogs]);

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
        sendStaffChange(() => api.opsUpsertHeldBill(held), heldBillsHandle, 'Failed to sync held bill.');
        addToast(`Bill parked for ${held.label}.`, 'info');
        return held;
    }, [setHeldBills, userRole, addToast, sendStaffChange, heldBillsHandle]);

    const removeHeldBill = useCallback((id: string) => {
        setHeldBills(prev => {
            const next = prev.filter(b => b.id !== id);
            saveLocalHeldBills(next);
            return next;
        });
        sendStaffChange(() => api.opsDeleteHeldBill(id), heldBillsHandle, 'Failed to remove held bill.');
    }, [setHeldBills, sendStaffChange, heldBillsHandle]);

    const clearExpiredHeldBills = useCallback((): number => {
        const now = new Date();
        const expiredCount = heldBills.filter(b => isHeldBillExpired(b, now)).length;
        if (expiredCount === 0) return 0;
        setHeldBills(prev => {
            const next = pruneExpiredHeldBills(prev, now);
            saveLocalHeldBills(next);
            return next;
        });
        sendStaffChange(() => api.opsPruneHeldBills(), heldBillsHandle, 'Failed to sync held bills.');
        addToast(`Cleared ${expiredCount} expired held bill${expiredCount === 1 ? '' : 's'}.`, 'info');
        return expiredCount;
    }, [heldBills, setHeldBills, addToast, sendStaffChange, heldBillsHandle]);

    const clearAllHeldBills = useCallback(() => {
        setHeldBills([]);
        saveLocalHeldBills([]);
        sendStaffChange(() => api.opsClearHeldBills(), heldBillsHandle, 'Failed to clear held bills.');
        addToast('All held bills cleared.', 'warning');
    }, [setHeldBills, addToast, sendStaffChange, heldBillsHandle]);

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
