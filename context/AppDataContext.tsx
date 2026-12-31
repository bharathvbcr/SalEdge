

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import useApiStorage, { ApiStorageHandle, reportStorageConflict } from '../hooks/useApiStorage.tsx';
import { api, ApiError, AuditLogEntry, CommandResult } from '../utils/api.ts';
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
    addPurchase: (newPurchase: Omit<Purchase, 'id'>) => Promise<Purchase | null>;
    importPurchases: (drafts: Omit<Purchase, 'id'>[]) => Promise<number>;
    updatePurchase: (updatedPurchase: Purchase) => Promise<boolean>;
    deletePurchase: (purchaseId: string, userRole: UserRole, skipConfirm?: boolean) => Promise<boolean>;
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

    const [inventory, setInventory, invLoading, inventoryHandle] = useApiStorage<InventoryItem[]>('inventory', normalizeInventoryFirmIds(INITIAL_INVENTORY));
    const [scrapInventory, setScrapInventory, scrapLoading, scrapHandle] = useApiStorage<ScrapItem[]>('scrapInventory', []);
    const [serviceJobs, setServiceJobs, jobsLoading] = useApiStorage<ServiceJob[]>('serviceJobs', INITIAL_SERVICE_JOBS);
    const [transactions, setTransactions, txLoading, transactionsHandle] = useApiStorage<Transaction[]>('transactions', INITIAL_TRANSACTIONS.map(t => ({ ...t, type: t.type || 'Sale' })));
    const [warrantyLogs, , wtyLoading, warrantyHandle] = useApiStorage<WarrantyLog[]>('warrantyLogs', []);
    const [expenses, setExpenses, expLoading] = useApiStorage<Expense[]>('expenses', INITIAL_EXPENSES);
    const [inventoryLogs, , logsLoading, inventoryLogsHandle] = useApiStorage<InventoryLog[]>('inventoryLogs', []);
    const [purchases, , purLoading, purchasesHandle] = useApiStorage<Purchase[]>('purchases', []);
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

    useEffect(() => {
        const needsSharedFirm = inventory.some(item => item.firmId !== SHARED_INVENTORY_FIRM_ID);
        if (needsSharedFirm) {
            setInventory(prev => normalizeInventoryFirmIds(prev));
        }
    }, []);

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
    }, [inventoryHandle, inventoryLogsHandle, transactionsHandle, warrantyHandle, scrapHandle, purchasesHandle]);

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

    const deleteTransaction = useCallback(async (transactionId: string, _userRole: UserRole, skipConfirm = false): Promise<boolean> => {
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
    }, [transactions, runCommand, addToast]);

    const updateTransactionCompliance = useCallback((transactionId: string, updates: Partial<Transaction>) => {
        void patchCollection('transactions', transactionsHandle, [{
            op: 'upsert',
            id: transactionId,
            value: updates as unknown as Record<string, unknown>,
            merge: true,
            precondition: { exists: true },
        }], 'Could Not Save Compliance Details');
    }, [transactionsHandle, patchCollection]);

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
