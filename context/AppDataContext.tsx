

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { api } from '../utils/api.ts';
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
import { applyTransactionInventoryDelta, applyUpdatedTransactionInventoryDelta, buildBuybackScrapItems } from '../utils/quotationLifecycle.ts';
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
    addTransaction: (newTransaction: Omit<Transaction, 'id'>) => Transaction;
    convertQuotationToSale: (quotation: Transaction, saleData: Omit<Transaction, 'id'>) => Transaction;
    updateTransaction: (originalTransaction: Transaction, updatedTransaction: Omit<Transaction, 'id'>) => void;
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
    const isAdmin = userRole === 'admin';
    const staffOpsOpts = useMemo(() => ({ disableAutoPut: !isAdmin }), [isAdmin]);
    const adminOnlyOpts = useMemo(() => ({ disableAutoPut: !isAdmin, skipRemote: !isAdmin }), [isAdmin]);

    const [inventory, setInventory, invLoading, inventoryCtrl] = useApiStorage<InventoryItem[]>('inventory', normalizeInventoryFirmIds(INITIAL_INVENTORY), staffOpsOpts);
    const [scrapInventory, setScrapInventory, scrapLoading, scrapCtrl] = useApiStorage<ScrapItem[]>('scrapInventory', [], staffOpsOpts);
    const [serviceJobs, setServiceJobs, jobsLoading, serviceJobsCtrl] = useApiStorage<ServiceJob[]>('serviceJobs', INITIAL_SERVICE_JOBS, staffOpsOpts);
    const [transactions, setTransactions, txLoading, transactionsCtrl] = useApiStorage<Transaction[]>('transactions', INITIAL_TRANSACTIONS.map(t => ({ ...t, type: t.type || 'Sale' })), staffOpsOpts);
    const [warrantyLogs, setWarrantyLogs, wtyLoading, warrantyCtrl] = useApiStorage<WarrantyLog[]>('warrantyLogs', [], staffOpsOpts);
    const [expenses, setExpenses, expLoading] = useApiStorage<Expense[]>('expenses', isAdmin ? INITIAL_EXPENSES : [], adminOnlyOpts);
    const [inventoryLogs, setInventoryLogs, logsLoading, inventoryLogsCtrl] = useApiStorage<InventoryLog[]>('inventoryLogs', [], staffOpsOpts);
    const [purchases, setPurchases, purLoading] = useApiStorage<Purchase[]>('purchases', [], adminOnlyOpts);
    const [purchaseInvoiceQueue, setPurchaseInvoiceQueue, piqLoading] = useApiStorage<PurchaseInvoiceUpload[]>('purchaseInvoiceQueue', [], adminOnlyOpts);
    const [paymentVouchers, setPaymentVouchers, vchLoading] = useApiStorage<PaymentVoucher[]>('paymentVouchers', [], adminOnlyOpts);
    const [dailyCloses, setDailyCloses, dcLoading] = useApiStorage<DailyClose[]>('dailyCloses', [], adminOnlyOpts);
    const [monthlyCloses, setMonthlyCloses, mcLoading] = useApiStorage<MonthlyClose[]>('monthlyCloses', [], adminOnlyOpts);
    const [yearlyCloses, setYearlyCloses, ycLoading] = useApiStorage<YearlyClose[]>('yearlyCloses', [], adminOnlyOpts);
    const [heldBills, setHeldBills, heldBillsLoading, heldBillsCtrl] = useApiStorage<HeldBill[]>('heldBills', loadLocalHeldBills(), staffOpsOpts);

    const adoptOpsResponse = useCallback((
        collections: {
            transactions?: Transaction[];
            inventory?: InventoryItem[];
            inventoryLogs?: InventoryLog[];
            warrantyLogs?: WarrantyLog[];
            scrapInventory?: ScrapItem[];
            serviceJobs?: ServiceJob[];
            heldBills?: HeldBill[];
        },
        versions: Record<string, number>,
    ) => {
        if (collections.transactions && versions.transactions !== undefined) {
            transactionsCtrl.adoptServerValue(collections.transactions, versions.transactions, true);
        }
        if (collections.inventory && versions.inventory !== undefined) {
            inventoryCtrl.adoptServerValue(collections.inventory, versions.inventory, true);
        }
        if (collections.inventoryLogs && versions.inventoryLogs !== undefined) {
            inventoryLogsCtrl.adoptServerValue(collections.inventoryLogs, versions.inventoryLogs, true);
        }
        if (collections.warrantyLogs && versions.warrantyLogs !== undefined) {
            warrantyCtrl.adoptServerValue(collections.warrantyLogs, versions.warrantyLogs, true);
        }
        if (collections.scrapInventory && versions.scrapInventory !== undefined) {
            scrapCtrl.adoptServerValue(collections.scrapInventory, versions.scrapInventory, true);
        }
        if (collections.serviceJobs && versions.serviceJobs !== undefined) {
            serviceJobsCtrl.adoptServerValue(collections.serviceJobs, versions.serviceJobs, true);
        }
        if (collections.heldBills && versions.heldBills !== undefined) {
            heldBillsCtrl.adoptServerValue(collections.heldBills, versions.heldBills, true);
            saveLocalHeldBills(collections.heldBills);
        }
    }, [transactionsCtrl, inventoryCtrl, inventoryLogsCtrl, warrantyCtrl, scrapCtrl, serviceJobsCtrl, heldBillsCtrl]);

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
            if (!isAdmin) {
                void api.opsPruneHeldBills()
                    .then(res => adoptOpsResponse(res.collections, res.versions))
                    .catch(() => { /* local prune already applied */ });
            } else {
                setHeldBills(pruned);
            }
        }
    }, [heldBills, heldBillsLoading, isAdmin, setHeldBills, adoptOpsResponse]);

    // One-shot heal for legacy credit notes stored with NEGATIVE magnitudes,
    // followed by one-time idempotent backfill of per-line GST breakdowns on
    // legacy transactions (never mutating stored `total` or `taxAmount`).
    useEffect(() => {
        if (!isAdmin || txLoading) return;
        setTransactions(prev => {
            const normalized = hasLegacyNegativeReturns(prev)
                ? normalizeLegacyReturnSigns(prev)
                : prev;
            if (!needsTaxLineBackfill(normalized)) return normalized;
            return backfillTransactionsTaxLines(normalized, productTypes, config.firms);
        });
        // Functional update keeps this self-healing and strictly idempotent.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdmin, txLoading, setTransactions, productTypes, config.firms]);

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
        if (!isAdmin) return;
        const needsSharedFirm = inventory.some(item => item.firmId !== SHARED_INVENTORY_FIRM_ID);
        if (needsSharedFirm) {
            setInventory(prev => normalizeInventoryFirmIds(prev));
        }
    }, [isAdmin]);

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

        if (!isAdmin) {
            void api.opsAdjustStock(inventoryItemId, newQuantity, reason)
                .then(res => {
                    adoptOpsResponse(res.collections, res.versions);
                    addToast('Stock quantity adjusted!', 'info');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Stock adjustment failed.', 'error');
                    void inventoryCtrl.refresh();
                });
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
    }, [isAdmin, inventory, setInventory, addInventoryLog, getProductName, addToast, adoptOpsResponse, inventoryCtrl]);

    const performStockTake = useCallback((adjustments: StockTakeAdjustment[]) => {
        if (!isAdmin) {
            void api.opsStockTake(adjustments)
                .then(res => {
                    if (res.adjustedCount === 0) {
                        addToast('Stock take complete: no variances found.', 'info');
                        return;
                    }
                    adoptOpsResponse(res.collections, res.versions);
                    addToast(`Stock take complete: ${res.adjustedCount} batch(es) adjusted.`, 'success');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Stock take failed.', 'error');
                    void inventoryCtrl.refresh();
                });
            return;
        }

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
    }, [isAdmin, inventory, setInventory, addInventoryLog, getProductName, addToast, adoptOpsResponse, inventoryCtrl]);

    const addScrapItem = useCallback((item: Omit<ScrapItem, 'id'>) => {
        const newItem: ScrapItem = { ...item, id: `SCRAP${Date.now()}-${Math.random().toString(36).slice(2, 6)}` };
        setScrapInventory(prev => [...prev, newItem]);
        if (!isAdmin) {
            void api.opsCreateScrap(newItem)
                .then(res => adoptOpsResponse(res.collections, res.versions))
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to save scrap item.', 'error');
                    void scrapCtrl.refresh();
                });
        }
    }, [isAdmin, setScrapInventory, adoptOpsResponse, scrapCtrl, addToast]);

    const markScrapSold = useCallback((id: string) => {
        setScrapInventory(prev => prev.map(item => item.id === id ? { ...item, status: 'Sold' } : item));
        if (!isAdmin) {
            void api.opsUpdateScrap(id, 'Sold')
                .then(res => adoptOpsResponse(res.collections, res.versions))
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to update scrap status.', 'error');
                    void scrapCtrl.refresh();
                });
        }
    }, [isAdmin, setScrapInventory, adoptOpsResponse, scrapCtrl, addToast]);

    const addServiceJob = useCallback((newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>) => {
        const job: ServiceJob = {
            ...newJob, id: `JOB${Date.now()}`,
            status: ServiceJobStatus.PENDING,
            receivedDate: new Date().toISOString(),
        };
        setServiceJobs(prev => [job, ...prev]);
        if (!isAdmin) {
            void api.opsCreateServiceJob(job)
                .then(res => {
                    adoptOpsResponse(res.collections, res.versions);
                    addToast('New service job added!', 'success');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to create service job.', 'error');
                    void serviceJobsCtrl.refresh();
                });
            return;
        }
        addToast('New service job added!', 'success');
    }, [isAdmin, setServiceJobs, addToast, adoptOpsResponse, serviceJobsCtrl]);

    const updateServiceJob = useCallback((updatedJob: ServiceJob) => {
        setServiceJobs(prev => prev.map(job => (job.id === updatedJob.id ? updatedJob : job)));
        if (!isAdmin) {
            void api.opsUpdateServiceJob(updatedJob)
                .then(res => {
                    adoptOpsResponse(res.collections, res.versions);
                    addToast(`Job ${updatedJob.id} updated!`, 'info');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to update service job.', 'error');
                    void serviceJobsCtrl.refresh();
                });
            return;
        }
        addToast(`Job ${updatedJob.id} updated!`, 'info');
    }, [isAdmin, setServiceJobs, addToast, adoptOpsResponse, serviceJobsCtrl]);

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

    const addTransaction = useCallback((newTransactionData: Omit<Transaction, 'id'>): Transaction => {
        const newTransaction: Transaction = { ...newTransactionData, id: `TRN${Date.now()}` };
        const isReturn = newTransaction.type === 'Return';

        if (!isAdmin) {
            setTransactions(prev => [newTransaction, ...prev]);
            void api.opsCreateTransaction(newTransaction)
                .then(res => {
                    adoptOpsResponse(res.collections, res.versions);
                    if (isNonSaleStatus(newTransaction.status)) {
                        addToast('Quotation saved successfully!', 'success');
                    } else {
                        addToast(isReturn ? 'Return processed successfully!' : 'Sale recorded successfully!', 'success');
                    }
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to save transaction.', 'error');
                    void transactionsCtrl.refresh();
                    void inventoryCtrl.refresh();
                    void inventoryLogsCtrl.refresh();
                    void warrantyCtrl.refresh();
                    void scrapCtrl.refresh();
                });
            return newTransaction;
        }

        if (!isNonSaleStatus(newTransaction.status)) {
            // Compute stock changes from the current array OUTSIDE setState so
            // the accompanying inventory logs are emitted exactly once.
            const { updatedInventory, pendingLogs } = applyTransactionInventoryDelta(
                inventory,
                newTransaction,
                getProductName,
            );
            if (pendingLogs.length > 0) {
                setInventory(updatedInventory);
                pendingLogs.forEach(addInventoryLog);
            }

            if (isReturn && newTransaction.originalTransactionId) {
                const returnedSerials = new Set(
                    newTransaction.items.flatMap(item => parseTransactionSerials(item.serialNumbers))
                );
                if (returnedSerials.size > 0) {
                    setWarrantyLogs(prev => prev.filter(log =>
                        !(log.transactionId === newTransaction.originalTransactionId &&
                            returnedSerials.has(log.serialNumber))
                    ));
                }
            }

            buildBuybackScrapItems(newTransaction).forEach(addScrapItem);

            if (!isReturn) manageWarrantyLogs(newTransaction);
            addToast(isReturn ? 'Return processed successfully!' : 'Sale recorded successfully!', 'success');
        } else {
            addToast('Quotation saved successfully!', 'success');
        }
        setTransactions(prev => [newTransaction, ...prev]);
        return newTransaction;
    }, [isAdmin, inventory, setInventory, setTransactions, setWarrantyLogs, addInventoryLog, addScrapItem, manageWarrantyLogs, getProductName, addToast, adoptOpsResponse, transactionsCtrl, inventoryCtrl, inventoryLogsCtrl, warrantyCtrl, scrapCtrl]);

    const convertQuotationToSale = useCallback((quotation: Transaction, saleData: Omit<Transaction, 'id'>): Transaction => {
        const newInvoice: Transaction = {
            ...saleData,
            id: `TRN${Date.now()}`,
            type: 'Sale',
            status: isFinalizedSaleStatus(saleData.status) ? saleData.status : 'Paid',
            validUntil: undefined,
        };

        if (!isAdmin) {
            setTransactions(prev => [
                newInvoice,
                ...prev.map(t =>
                    t.id === quotation.id
                        ? { ...t, status: 'Converted' as const, convertedToTransactionId: newInvoice.id }
                        : t
                ),
            ]);
            void api.opsConvertQuotation(quotation.id, newInvoice)
                .then(res => {
                    adoptOpsResponse(res.collections, res.versions);
                    addToast(`Quotation ${quotation.invoiceNumber || quotation.id} converted to invoice ${newInvoice.invoiceNumber || newInvoice.id}!`, 'success');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to convert quotation.', 'error');
                    void transactionsCtrl.refresh();
                    void inventoryCtrl.refresh();
                    void inventoryLogsCtrl.refresh();
                    void warrantyCtrl.refresh();
                    void scrapCtrl.refresh();
                });
            return newInvoice;
        }

        const { updatedInventory, pendingLogs } = applyTransactionInventoryDelta(
            inventory,
            newInvoice,
            getProductName,
            'Sale from Quotation',
        );
        if (pendingLogs.length > 0) {
            setInventory(updatedInventory);
            pendingLogs.forEach(addInventoryLog);
        }

        buildBuybackScrapItems(newInvoice).forEach(addScrapItem);
        manageWarrantyLogs(newInvoice);

        setTransactions(prev => [
            newInvoice,
            ...prev.map(t =>
                t.id === quotation.id
                    ? { ...t, status: 'Converted' as const, convertedToTransactionId: newInvoice.id }
                    : t
            ),
        ]);

        addToast(`Quotation ${quotation.invoiceNumber || quotation.id} converted to invoice ${newInvoice.invoiceNumber || newInvoice.id}!`, 'success');
        return newInvoice;
    }, [isAdmin, inventory, setInventory, setTransactions, addInventoryLog, addScrapItem, manageWarrantyLogs, getProductName, addToast, adoptOpsResponse, transactionsCtrl, inventoryCtrl, inventoryLogsCtrl, warrantyCtrl, scrapCtrl]);

    const updateTransaction = useCallback((originalTransaction: Transaction, updatedTransactionData: Omit<Transaction, 'id'>) => {
        if (!isAdmin) {
            void api.opsUpdateTransaction(originalTransaction.id, updatedTransactionData)
                .then(res => {
                    adoptOpsResponse(res.collections, res.versions);
                    addToast(`Transaction ${originalTransaction.id} updated!`, 'success');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to update transaction.', 'error');
                    void transactionsCtrl.refresh();
                    void inventoryCtrl.refresh();
                    void inventoryLogsCtrl.refresh();
                    void warrantyCtrl.refresh();
                });
            return;
        }

        const wasQuotation = isNonSaleStatus(originalTransaction.status);
        const isNowSale = isFinalizedSaleStatus(updatedTransactionData.status);

        const { updatedInventory, pendingLogs } = applyUpdatedTransactionInventoryDelta(
            inventory,
            originalTransaction,
            updatedTransactionData,
            getProductName,
        );
        if (pendingLogs.length > 0) {
            setInventory(updatedInventory);
            pendingLogs.forEach(addInventoryLog);
        }

        const updatedTransaction: Transaction = { ...updatedTransactionData, id: originalTransaction.id };
        setTransactions(prev => prev.map(t => t.id === originalTransaction.id ? updatedTransaction : t));

        if (wasQuotation && isNowSale) {
            buildBuybackScrapItems(updatedTransaction).forEach(addScrapItem);
        }

        setWarrantyLogs(prev => prev.filter(log => log.transactionId !== originalTransaction.id));
        if (isNowSale && updatedTransaction.type !== 'Return') manageWarrantyLogs(updatedTransaction);

        addToast(`Transaction ${originalTransaction.id} updated!`, 'success');
    }, [isAdmin, inventory, setInventory, setTransactions, setWarrantyLogs, addInventoryLog, addScrapItem, manageWarrantyLogs, getProductName, addToast, adoptOpsResponse, transactionsCtrl, inventoryCtrl, inventoryLogsCtrl, warrantyCtrl]);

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

    const deleteTransaction = useCallback((transactionId: string, role: UserRole, skipConfirm = false): boolean => {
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

        reverseTransactionStock(transaction);
        setWarrantyLogs(prev => prev.filter(log => log.transactionId !== transactionId));
        setTransactions(prev => prev.filter(t => t.id !== transactionId));

        addAuditLog({
            action: 'DELETE',
            entityType: 'Transaction',
            entityId: transactionId,
            userRole: role,
            details: `Deleted ${transaction.type} ${transaction.invoiceNumber || transactionId} for ${transaction.customerName}`,
            snapshot: JSON.stringify(transaction),
        });

        addToast('Transaction deleted.', 'warning');
        return true;
    }, [isAdmin, transactions, setWarrantyLogs, setTransactions, reverseTransactionStock, addAuditLog, addToast]);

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

        purchase.items.forEach(item => {
            const stockOptions = { referenceId: purchase.id, reason: `Purchase ${purchase.supplierInvoiceNumber || purchase.id}` };

            const serials = (item.serialNumbers ?? []).map(normalizeSerial).filter(Boolean);
            serials.forEach(sn => {
                addStock({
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
            });
        });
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
        if (!isAdmin) {
            void api.opsUpsertHeldBill(held)
                .then(res => adoptOpsResponse(res.collections, res.versions))
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to sync held bill.', 'error');
                    void heldBillsCtrl.refresh();
                });
        }
        addToast(`Bill parked for ${held.label}.`, 'info');
        return held;
    }, [isAdmin, setHeldBills, userRole, addToast, adoptOpsResponse, heldBillsCtrl]);

    const removeHeldBill = useCallback((id: string) => {
        setHeldBills(prev => {
            const next = prev.filter(b => b.id !== id);
            saveLocalHeldBills(next);
            return next;
        });
        if (!isAdmin) {
            void api.opsDeleteHeldBill(id)
                .then(res => adoptOpsResponse(res.collections, res.versions))
                .catch(() => { void heldBillsCtrl.refresh(); });
        }
    }, [isAdmin, setHeldBills, adoptOpsResponse, heldBillsCtrl]);

    const clearExpiredHeldBills = useCallback((): number => {
        const now = new Date();
        const expiredCount = heldBills.filter(b => isHeldBillExpired(b, now)).length;
        if (expiredCount === 0) return 0;
        setHeldBills(prev => {
            const next = pruneExpiredHeldBills(prev, now);
            saveLocalHeldBills(next);
            return next;
        });
        if (!isAdmin) {
            void api.opsPruneHeldBills()
                .then(res => adoptOpsResponse(res.collections, res.versions))
                .catch(() => { void heldBillsCtrl.refresh(); });
        }
        addToast(`Cleared ${expiredCount} expired held bill${expiredCount === 1 ? '' : 's'}.`, 'info');
        return expiredCount;
    }, [isAdmin, heldBills, setHeldBills, addToast, adoptOpsResponse, heldBillsCtrl]);

    const clearAllHeldBills = useCallback(() => {
        setHeldBills([]);
        saveLocalHeldBills([]);
        if (!isAdmin) {
            void api.opsClearHeldBills()
                .then(res => adoptOpsResponse(res.collections, res.versions))
                .catch(() => { void heldBillsCtrl.refresh(); });
        }
        addToast('All held bills cleared.', 'warning');
    }, [isAdmin, setHeldBills, addToast, adoptOpsResponse, heldBillsCtrl]);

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
