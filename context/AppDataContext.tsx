

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { api, DomainCollectionsResponse } from '../utils/api.ts';
import { InventoryItem, ServiceJob, Transaction, ServiceJobStatus, WarrantyLog, Expense, InventoryLog, ScrapItem, Purchase, PaymentVoucher, StockTakeAdjustment, AuditLog, UserRole, PurchaseInvoiceUpload, DailyClose, MonthlyClose, YearlyClose, HeldBill } from '../types.ts';
import { INITIAL_INVENTORY, INITIAL_SERVICE_JOBS, INITIAL_TRANSACTIONS, INITIAL_EXPENSES } from '../constants.ts';
import { hasLegacyNegativeReturns, normalizeLegacyReturnSigns } from '../utils/canonicalReturns.ts';
import { backfillTransactionsTaxLines, needsTaxLineBackfill } from '../utils/gstBackfill.ts';
import { useToast } from './ToastContext.tsx';
import { useMasterData } from './MasterDataContext.tsx';
import { useConfig } from './ConfigContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { isSerialInInventory, normalizeSerial, isSerialTrackedItem, clampSerialStock, findSerialInventoryRecord } from '../utils/serialNumbers.ts';
import { SHARED_INVENTORY_FIRM_ID, normalizeInventoryFirmIds, sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { getTransactionDeleteWarnings as computeTransactionDeleteWarnings, normalizeInventoryRecords as normalizeInventoryRecordsShared } from '../utils/domainMutations.ts';
import { isNonSaleStatus } from '../utils/transactionStatus.ts';
import { HELD_BILL_TTL_MS, isHeldBillExpired, loadLocalHeldBills, pruneExpiredHeldBills, saveLocalHeldBills } from '../utils/saleDraft.ts';

// Unbounded growth directly inflates every debounced whole-collection save,
// so rolling logs are hard-capped.
const MAX_INVENTORY_LOGS = 1000;
const MAX_AUDIT_LOGS_DISPLAYED = 200;

interface AppDataContextType {
    isLoading: boolean;
    inventory: InventoryItem[];
    addStock: (newItem: Omit<InventoryItem, 'id'>, options?: { referenceId?: string; reason?: string }) => boolean;
    updateStockQuantity: (inventoryItemId: string, quantityToAdd: number) => void;
    updateBatchDetails: (inventoryItemId: string, updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>) => void;
    deleteBatch: (inventoryItemId: string) => void;
    adjustStock: (inventoryItemId: string, newQuantity: number, reason: string) => void;
    performStockTake: (adjustments: StockTakeAdjustment[]) => void;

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

    const [inventory, setInventory, invLoading, adoptInventory] = useApiStorage<InventoryItem[]>('inventory', normalizeInventoryFirmIds(INITIAL_INVENTORY));
    const [scrapInventory, setScrapInventory, scrapLoading, adoptScrapInventory] = useApiStorage<ScrapItem[]>('scrapInventory', []);
    const [serviceJobs, setServiceJobs, jobsLoading] = useApiStorage<ServiceJob[]>('serviceJobs', INITIAL_SERVICE_JOBS);
    const [transactions, setTransactions, txLoading, adoptTransactions] = useApiStorage<Transaction[]>('transactions', INITIAL_TRANSACTIONS.map(t => ({ ...t, type: t.type || 'Sale' })));
    const [warrantyLogs, setWarrantyLogs, wtyLoading, adoptWarrantyLogs] = useApiStorage<WarrantyLog[]>('warrantyLogs', []);
    const [expenses, setExpenses, expLoading] = useApiStorage<Expense[]>('expenses', INITIAL_EXPENSES);
    const [inventoryLogs, setInventoryLogs, logsLoading, adoptInventoryLogs] = useApiStorage<InventoryLog[]>('inventoryLogs', []);
    const [purchases, setPurchases, purLoading, adoptPurchases] = useApiStorage<Purchase[]>('purchases', []);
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

    const refreshAuditLogs = useCallback(() => {
        if (userRole !== 'admin') return;
        api.getAuditLogs(MAX_AUDIT_LOGS_DISPLAYED)
            .then(({ entries }) => {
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
    }, [userRole]);

    const adoptDomainCollections = useCallback((collections: DomainCollectionsResponse) => {
        if (collections.inventory) {
            adoptInventory(collections.inventory.data as InventoryItem[], collections.inventory.version);
        }
        if (collections.inventoryLogs) {
            adoptInventoryLogs(collections.inventoryLogs.data as InventoryLog[], collections.inventoryLogs.version);
        }
        if (collections.warrantyLogs) {
            adoptWarrantyLogs(collections.warrantyLogs.data as WarrantyLog[], collections.warrantyLogs.version);
        }
        if (collections.scrapInventory) {
            adoptScrapInventory(collections.scrapInventory.data as ScrapItem[], collections.scrapInventory.version);
        }
        if (collections.transactions) {
            adoptTransactions(collections.transactions.data as Transaction[], collections.transactions.version);
        }
        if (collections.purchases) {
            adoptPurchases(collections.purchases.data as Purchase[], collections.purchases.version);
        }
    }, [adoptInventory, adoptInventoryLogs, adoptWarrantyLogs, adoptScrapInventory, adoptTransactions, adoptPurchases]);

    const normalizeInventoryRecords = useCallback((items: InventoryItem[]): InventoryItem[] =>
        normalizeInventoryRecordsShared(items), []);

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

    const addStock = useCallback((newItem: Omit<InventoryItem, 'id'>, options?: { referenceId?: string; reason?: string }): boolean => {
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
            setInventory(prev => normalizeInventoryRecords(
                prev.map(item =>
                    item.id === unitId
                        ? {
                            ...item,
                            ...newItem,
                            firmId: sharedInventoryFirmId(),
                            serialNumber,
                            stock: 1,
                            purchaseDate: newItem.purchaseDate || item.purchaseDate,
                            purchasePrice: newItem.purchasePrice ?? item.purchasePrice,
                            mrp: newItem.mrp ?? item.mrp,
                        }
                        : item
                )
            ));
            addInventoryLog({
                inventoryItemId: unitId,
                productName: getProductName(unitProductTypeId),
                change: 1,
                newQuantity: 1,
                reason: options?.reason || 'Battery returned to inventory',
                referenceId: options?.referenceId,
            });
            return true;
        }

        const newStockItem: InventoryItem = {
            id: `INV${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            ...newItem,
            firmId: sharedInventoryFirmId(),
            serialNumber,
            stock: 1,
        };
        setInventory(prev => [...prev, newStockItem]);
        addInventoryLog({
            inventoryItemId: newStockItem.id,
            productName: getProductName(newStockItem.productTypeId),
            change: 1,
            newQuantity: 1,
            reason: options?.reason || 'Battery added to inventory',
            referenceId: options?.referenceId,
        });
        return true;
    }, [inventory, setInventory, addInventoryLog, getProductName, addToast]);

    const updateStockQuantity = useCallback((inventoryItemId: string, quantityToAdd: number) => {
        const item = inventory.find(i => i.id === inventoryItemId);
        if (!item) {
            addToast('Inventory item not found', 'error');
            return;
        }

        if (isSerialTrackedItem(item) && quantityToAdd > 0) {
            addToast('Add new batteries by scanning each serial number.', 'error');
            return;
        }

        let newQuantity = item.stock + quantityToAdd;
        if (isSerialTrackedItem(item)) {
            newQuantity = Math.max(0, Math.min(1, newQuantity));
        }
        if (newQuantity < 0) {
            addToast(`Cannot reduce stock below 0. Current stock: ${item.stock}`, 'error');
            return;
        }
        if (newQuantity === item.stock) return;

        setInventory(prev => normalizeInventoryRecords(
            prev.map(invItem =>
                invItem.id === inventoryItemId
                    ? { ...invItem, stock: newQuantity }
                    : invItem
            )
        ));

        addInventoryLog({
            inventoryItemId: item.id,
            productName: getProductName(item.productTypeId),
            change: newQuantity - item.stock,
            newQuantity: newQuantity,
            reason: quantityToAdd < 0 ? 'Stock Reduction/Transfer' : 'Stock Addition'
        });
    }, [inventory, setInventory, addInventoryLog, getProductName, addToast]);

    const updateBatchDetails = useCallback((inventoryItemId: string, updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>) => {
        if (updatedDetails.serialNumber !== undefined) {
            const serial = normalizeSerial(updatedDetails.serialNumber);
            const item = inventory.find(i => i.id === inventoryItemId);
            if (serial && item && isSerialInInventory(serial, inventory, undefined, inventoryItemId)) {
                addToast(`Serial "${serial}" is already in stock.`, 'error');
                return;
            }
            updatedDetails = { ...updatedDetails, serialNumber: serial };
        }
        setInventory(prev => prev.map(item =>
            item.id === inventoryItemId
                ? { ...item, ...updatedDetails }
                : item
        ));
        addToast('Batch details updated!', 'info');
    }, [inventory, setInventory, addToast]);

    const deleteBatch = useCallback((inventoryItemId: string) => {
        const itemToDelete = inventory.find(i => i.id === inventoryItemId);
        if (itemToDelete && itemToDelete.stock > 0) {
            addToast('Cannot delete a batch that is not empty. Please adjust stock to 0 first.', 'error');
            return;
        }
        setInventory(prev => prev.filter(item => item.id !== inventoryItemId));
        addToast('Empty batch deleted!', 'warning');
    }, [inventory, setInventory, addToast]);

    const adjustStock = useCallback((inventoryItemId: string, newQuantity: number, reason: string) => {
        if (newQuantity < 0) {
            addToast('Stock quantity cannot be negative', 'error');
            return;
        }

        const itemToAdjust = inventory.find(item => item.id === inventoryItemId);
        if (!itemToAdjust) return;
        if (isSerialTrackedItem(itemToAdjust) && newQuantity > 1) {
            addToast('Serial-tracked batteries can only be in stock (1) or sold (0).', 'error');
            return;
        }

        setInventory(prev => normalizeInventoryRecords(
            prev.map(item => item.id === inventoryItemId ? { ...item, stock: newQuantity } : item)
        ));

        // Log computed from pre-update values outside the setState updater
        // (impure updaters duplicate side effects under StrictMode).
        addInventoryLog({
            inventoryItemId,
            productName: getProductName(itemToAdjust.productTypeId),
            change: newQuantity - itemToAdjust.stock,
            newQuantity,
            reason: `Stock Adjustment: ${reason}`
        });
        addToast('Stock quantity adjusted!', 'info');
    }, [inventory, setInventory, addInventoryLog, getProductName, addToast]);

    const performStockTake = useCallback((adjustments: StockTakeAdjustment[]) => {
        const sessionId = `STK-${Date.now()}`;
        const pendingLogs: Omit<InventoryLog, 'id' | 'date'>[] = [];

        const updated = inventory.map(item => {
            const adj = adjustments.find(a => a.inventoryItemId === item.id);
            if (!adj || adj.countedQty === item.stock) return item;

            const countedQty = isSerialTrackedItem(item) ? clampSerialStock(adj.countedQty) : adj.countedQty;
            const change = countedQty - item.stock;
            pendingLogs.push({
                inventoryItemId: item.id,
                productName: getProductName(item.productTypeId),
                change,
                newQuantity: countedQty,
                reason: `Stock Take ${sessionId}`,
                referenceId: sessionId,
            });
            return { ...item, stock: countedQty };
        });

        if (pendingLogs.length === 0) {
            addToast('Stock take complete: no variances found.', 'info');
            return;
        }

        setInventory(normalizeInventoryRecords(updated));
        pendingLogs.forEach(addInventoryLog);
        addToast(`Stock take complete: ${pendingLogs.length} batch(es) adjusted.`, 'success');
    }, [inventory, setInventory, addInventoryLog, getProductName, addToast]);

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

    const addTransaction = useCallback(async (newTransactionData: Omit<Transaction, 'id'>): Promise<Transaction | null> => {
        try {
            const result = await api.createTransaction(newTransactionData);
            adoptDomainCollections(result.collections);
            if (isNonSaleStatus(result.transaction.status)) {
                addToast('Quotation saved successfully!', 'success');
            } else {
                addToast(
                    result.transaction.type === 'Return' ? 'Return processed successfully!' : 'Sale recorded successfully!',
                    'success',
                );
            }
            return result.transaction;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to save transaction.';
            addToast(message, 'error');
            return null;
        }
    }, [adoptDomainCollections, addToast]);

    const convertQuotationToSale = useCallback(async (quotation: Transaction, saleData: Omit<Transaction, 'id'>): Promise<Transaction | null> => {
        try {
            const result = await api.convertQuotationToSale(quotation.id, saleData);
            adoptDomainCollections(result.collections);
            addToast(
                `Quotation ${quotation.invoiceNumber || quotation.id} converted to invoice ${result.transaction.invoiceNumber || result.transaction.id}!`,
                'success',
            );
            return result.transaction;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to convert quotation to sale.';
            addToast(message, 'error');
            return null;
        }
    }, [adoptDomainCollections, addToast]);

    const updateTransaction = useCallback(async (originalTransaction: Transaction, updatedTransactionData: Omit<Transaction, 'id'>): Promise<boolean> => {
        try {
            const result = await api.updateTransaction(originalTransaction.id, updatedTransactionData);
            adoptDomainCollections(result.collections);
            addToast(`Transaction ${originalTransaction.id} updated!`, 'success');
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to update transaction.';
            addToast(message, 'error');
            return false;
        }
    }, [adoptDomainCollections, addToast]);

    const getTransactionDeleteWarnings = useCallback((transactionId: string): { ok: boolean; warnings: string[] } | null => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) return null;
        return computeTransactionDeleteWarnings(transaction, inventory);
    }, [transactions, inventory]);

    const deleteTransaction = useCallback(async (transactionId: string, _userRole: UserRole, skipConfirm = false): Promise<boolean> => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) {
            addToast('Transaction not found.', 'error');
            return false;
        }

        if (!skipConfirm) return false;

        try {
            const result = await api.deleteTransaction(transactionId);
            adoptDomainCollections(result.collections);
            refreshAuditLogs();
            addToast('Transaction deleted.', 'warning');
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete transaction.';
            addToast(message, 'error');
            return false;
        }
    }, [transactions, adoptDomainCollections, refreshAuditLogs, addToast]);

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

    const addPurchase = useCallback(async (newPurchase: Omit<Purchase, 'id'>): Promise<Purchase | null> => {
        try {
            const result = await api.createPurchase(newPurchase);
            adoptDomainCollections(result.collections);
            addToast('Purchase invoice recorded and stock added!', 'success');
            return result.purchase;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to save purchase.';
            addToast(message, 'error');
            return null;
        }
    }, [adoptDomainCollections, addToast]);

    const importPurchases = useCallback(async (drafts: Omit<Purchase, 'id'>[]): Promise<number> => {
        if (drafts.length === 0) return 0;
        let importedCount = 0;
        let firstError: string | null = null;
        for (const draft of drafts) {
            try {
                const result = await api.createPurchase(draft);
                adoptDomainCollections(result.collections);
                importedCount += 1;
            } catch (err) {
                if (!firstError) {
                    firstError = err instanceof Error ? err.message : 'Failed to import purchase.';
                }
            }
        }
        if (importedCount > 0) {
            addToast(`Imported ${importedCount} purchase bill${importedCount === 1 ? '' : 's'}.`, 'success');
        }
        if (firstError) {
            addToast(firstError, 'error');
        }
        return importedCount;
    }, [adoptDomainCollections, addToast]);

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
        const { id, ...payload } = updatedPurchase;
        try {
            const result = await api.updatePurchase(id, payload);
            adoptDomainCollections(result.collections);
            addToast('Purchase details updated', 'info');
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to update purchase.';
            addToast(message, 'error');
            return false;
        }
    }, [adoptDomainCollections, addToast]);

    const deletePurchase = useCallback(async (purchaseId: string, _userRole: UserRole, skipConfirm = false): Promise<boolean> => {
        const purchase = purchases.find(p => p.id === purchaseId);
        if (!purchase) {
            addToast('Purchase not found.', 'error');
            return false;
        }

        if (!skipConfirm) return false;

        try {
            const result = await api.deletePurchase(purchaseId);
            adoptDomainCollections(result.collections);
            refreshAuditLogs();
            addToast('Purchase deleted.', 'warning');
            return true;
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete purchase.';
            addToast(message, 'error');
            return false;
        }
    }, [purchases, adoptDomainCollections, refreshAuditLogs, addToast]);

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
