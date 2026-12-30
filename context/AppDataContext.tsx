

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo } from 'react';
import useApiStorage, { notifyStorageConflict } from '../hooks/useApiStorage.tsx';
import { api, ApiError, AuditLogEntry } from '../utils/api.ts';
import { InventoryItem, ServiceJob, Transaction, ServiceJobStatus, WarrantyLog, Expense, InventoryLog, ScrapItem, Purchase, PaymentVoucher, StockTakeAdjustment, AuditLog, UserRole, PurchaseInvoiceUpload, DailyClose, MonthlyClose, YearlyClose, HeldBill } from '../types.ts';
import { INITIAL_INVENTORY, INITIAL_SERVICE_JOBS, INITIAL_TRANSACTIONS, INITIAL_EXPENSES } from '../constants.ts';
import { hasLegacyNegativeReturns, normalizeLegacyReturnSigns } from '../utils/canonicalReturns.ts';
import { useToast } from './ToastContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { isSerialInInventory, normalizeSerial } from '../utils/serialNumbers.ts';
import { SHARED_INVENTORY_FIRM_ID, normalizeInventoryFirmIds } from '../utils/sharedInventory.ts';
import { checkTransactionDeleteReversal, validatePurchaseRevert } from '../utils/domainCommands.ts';
import { isFinalizedSaleStatus, isNonSaleStatus } from '../utils/transactionStatus.ts';
import { HELD_BILL_TTL_MS, isHeldBillExpired, loadLocalHeldBills, pruneExpiredHeldBills, saveLocalHeldBills } from '../utils/saleDraft.ts';

// Rolling display cap for server-hydrated audit entries.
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

    // One-shot heal for legacy credit notes stored with NEGATIVE magnitudes.
    // SalesForm used to persist returns with negative total/tax/item prices,
    // while every report helper assumes positive values and flips direction
    // off `type === 'Return'` — a full refund inflated customer spend/dues and
    // drawer balances. Normalize once; the storage layer persists the fix.
    useEffect(() => {
        if (txLoading) return;
        setTransactions(prev => {
            if (!hasLegacyNegativeReturns(prev)) return prev;
            return normalizeLegacyReturnSigns(prev);
        });
        // Runs once per mount; functional update keeps it self-healing but
        // idempotent, so no loop is possible.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [txLoading, setTransactions]);

    const adoptCommandCollections = useCallback((
        collections: Record<string, unknown> | undefined,
        versions: Record<string, number> | undefined,
        broadcast: boolean,
    ) => {
        if (!collections || !versions) return;
        if ('inventory' in collections && typeof versions.inventory === 'number') {
            inventoryHandle.adoptServerValue(collections.inventory as InventoryItem[], versions.inventory, { broadcast });
        }
        if ('inventoryLogs' in collections && typeof versions.inventoryLogs === 'number') {
            inventoryLogsHandle.adoptServerValue(collections.inventoryLogs as InventoryLog[], versions.inventoryLogs, { broadcast });
        }
        if ('transactions' in collections && typeof versions.transactions === 'number') {
            transactionsHandle.adoptServerValue(collections.transactions as Transaction[], versions.transactions, { broadcast });
        }
        if ('warrantyLogs' in collections && typeof versions.warrantyLogs === 'number') {
            warrantyHandle.adoptServerValue(collections.warrantyLogs as WarrantyLog[], versions.warrantyLogs, { broadcast });
        }
        if ('scrapInventory' in collections && typeof versions.scrapInventory === 'number') {
            scrapHandle.adoptServerValue(collections.scrapInventory as ScrapItem[], versions.scrapInventory, { broadcast });
        }
        if ('purchases' in collections && typeof versions.purchases === 'number') {
            purchasesHandle.adoptServerValue(collections.purchases as Purchase[], versions.purchases, { broadcast });
        }
    }, [inventoryHandle, inventoryLogsHandle, transactionsHandle, warrantyHandle, scrapHandle, purchasesHandle]);

    const handleCommandError = useCallback((err: unknown, fallbackMessage: string) => {
        if (err instanceof ApiError && err.status === 409) {
            adoptCommandCollections(err.conflictCollections, err.conflictVersions, false);
            notifyStorageConflict(err.message || 'Another user saved changes. Reloading latest data…');
            return;
        }
        const message = err instanceof Error ? err.message : fallbackMessage;
        addToast(message || fallbackMessage, 'error');
    }, [adoptCommandCollections, addToast]);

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

    useEffect(() => {
        const needsSharedFirm = inventory.some(item => item.firmId !== SHARED_INVENTORY_FIRM_ID);
        if (needsSharedFirm) {
            setInventory(prev => normalizeInventoryFirmIds(prev));
        }
    }, []);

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

        void api.commands.addStock({
            item: newItem,
            options,
            versions: {
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
            })
            .catch(err => handleCommandError(err, 'Failed to add stock.'));

        return true;
    }, [inventory, inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError, addToast]);

    const updateStockQuantity = useCallback((inventoryItemId: string, quantityToAdd: number) => {
        void api.commands.updateStockQuantity({
            inventoryItemId,
            quantityToAdd,
            versions: {
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
            })
            .catch(err => handleCommandError(err, 'Failed to update stock quantity.'));
    }, [inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError]);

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
        void api.commands.adjustStock({
            inventoryItemId,
            newQuantity,
            reason,
            versions: {
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                addToast('Stock quantity adjusted!', 'info');
            })
            .catch(err => handleCommandError(err, 'Failed to adjust stock.'));
    }, [inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError, addToast]);

    const performStockTake = useCallback((adjustments: StockTakeAdjustment[]) => {
        void api.commands.performStockTake({
            adjustments,
            versions: {
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                if (!result.changed) {
                    addToast('Stock take complete: no variances found.', 'info');
                    return;
                }
                adoptCommandCollections(result.collections, result.versions, true);
                addToast(`Stock take complete: ${result.adjustedCount} batch(es) adjusted.`, 'success');
            })
            .catch(err => handleCommandError(err, 'Failed to complete stock take.'));
    }, [inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError, addToast]);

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

    const addTransaction = useCallback((newTransactionData: Omit<Transaction, 'id'>): Transaction => {
        const id = `TRN${Date.now()}`;
        const created: Transaction = { ...newTransactionData, id };
        const isReturn = created.type === 'Return';

        void api.commands.addTransaction({
            transaction: newTransactionData,
            id,
            versions: {
                transactions: transactionsHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
                warrantyLogs: warrantyHandle.getVersion(),
                scrapInventory: scrapHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                if (isNonSaleStatus(created.status)) {
                    addToast('Quotation saved successfully!', 'success');
                } else {
                    addToast(isReturn ? 'Return processed successfully!' : 'Sale recorded successfully!', 'success');
                }
            })
            .catch(err => handleCommandError(err, 'Failed to record transaction.'));

        return created;
    }, [transactionsHandle, inventoryHandle, inventoryLogsHandle, warrantyHandle, scrapHandle, adoptCommandCollections, handleCommandError, addToast]);

    const convertQuotationToSale = useCallback((quotation: Transaction, saleData: Omit<Transaction, 'id'>): Transaction => {
        const id = `TRN${Date.now()}`;
        const newInvoice: Transaction = {
            ...saleData,
            id,
            type: 'Sale',
            status: isFinalizedSaleStatus(saleData.status) ? saleData.status : 'Paid',
            validUntil: undefined,
        };

        void api.commands.convertQuotation({
            quotationId: quotation.id,
            sale: saleData,
            id,
            versions: {
                transactions: transactionsHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
                warrantyLogs: warrantyHandle.getVersion(),
                scrapInventory: scrapHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                addToast(`Quotation ${quotation.invoiceNumber || quotation.id} converted to invoice ${newInvoice.invoiceNumber || newInvoice.id}!`, 'success');
            })
            .catch(err => handleCommandError(err, 'Failed to convert quotation to sale.'));

        return newInvoice;
    }, [transactionsHandle, inventoryHandle, inventoryLogsHandle, warrantyHandle, scrapHandle, adoptCommandCollections, handleCommandError, addToast]);

    const updateTransaction = useCallback((originalTransaction: Transaction, updatedTransactionData: Omit<Transaction, 'id'>) => {
        void api.commands.updateTransaction({
            originalTransactionId: originalTransaction.id,
            updatedTransaction: updatedTransactionData,
            versions: {
                transactions: transactionsHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
                warrantyLogs: warrantyHandle.getVersion(),
                scrapInventory: scrapHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                addToast(`Transaction ${originalTransaction.id} updated!`, 'success');
            })
            .catch(err => handleCommandError(err, 'Failed to update transaction.'));
    }, [transactionsHandle, inventoryHandle, inventoryLogsHandle, warrantyHandle, scrapHandle, adoptCommandCollections, handleCommandError, addToast]);

    const getTransactionDeleteWarnings = useCallback((transactionId: string): { ok: boolean; warnings: string[] } | null => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) return null;
        return checkTransactionDeleteReversal(transaction, inventory);
    }, [transactions, inventory]);

    const deleteTransaction = useCallback((transactionId: string, _userRole: UserRole, skipConfirm = false): boolean => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) {
            addToast('Transaction not found.', 'error');
            return false;
        }

        if (!skipConfirm) return false;

        void api.commands.deleteTransaction({
            transactionId,
            confirmed: true,
            versions: {
                transactions: transactionsHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
                warrantyLogs: warrantyHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                adoptAuditEntry(result.auditEntry);
                addToast('Transaction deleted.', 'warning');
            })
            .catch(err => handleCommandError(err, 'Failed to delete transaction.'));

        return true;
    }, [transactions, transactionsHandle, inventoryHandle, inventoryLogsHandle, warrantyHandle, adoptCommandCollections, adoptAuditEntry, handleCommandError, addToast]);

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

    const addPurchase = useCallback((newPurchase: Omit<Purchase, 'id'>) => {
        void api.commands.addPurchase({
            purchase: newPurchase,
            versions: {
                purchases: purchasesHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                addToast('Purchase invoice recorded and stock added!', 'success');
            })
            .catch(err => handleCommandError(err, 'Failed to record purchase.'));
    }, [purchasesHandle, inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError, addToast]);

    const importPurchases = useCallback((drafts: Omit<Purchase, 'id'>[]) => {
        if (drafts.length === 0) return 0;
        void api.commands.importPurchases({
            drafts,
            versions: {
                purchases: purchasesHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                addToast(`Imported ${result.importedCount} purchase bill${result.importedCount === 1 ? '' : 's'}.`, 'success');
            })
            .catch(err => handleCommandError(err, 'Failed to import purchases.'));
        return drafts.length;
    }, [purchasesHandle, inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError, addToast]);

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
        void api.commands.updatePurchase({
            purchase: updatedPurchase,
            versions: {
                purchases: purchasesHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                addToast('Purchase details updated', 'info');
            })
            .catch(err => handleCommandError(err, 'Failed to update purchase.'));
    }, [purchasesHandle, inventoryHandle, inventoryLogsHandle, adoptCommandCollections, handleCommandError, addToast]);

    const deletePurchase = useCallback((purchaseId: string, _userRole: UserRole, skipConfirm = false): boolean => {
        const purchase = purchases.find(p => p.id === purchaseId);
        if (!purchase) {
            addToast('Purchase not found.', 'error');
            return false;
        }

        if (!skipConfirm) {
            // Read-only validation check — never mutates stored inventory.
            const check = validatePurchaseRevert(purchase, inventory, inventoryLogs);
            if (!check.ok && check.error) {
                addToast(check.error, 'error');
            }
            return false;
        }

        void api.commands.deletePurchase({
            purchaseId,
            confirmed: true,
            versions: {
                purchases: purchasesHandle.getVersion(),
                inventory: inventoryHandle.getVersion(),
                inventoryLogs: inventoryLogsHandle.getVersion(),
            },
        })
            .then(result => {
                adoptCommandCollections(result.collections, result.versions, true);
                adoptAuditEntry(result.auditEntry);
                addToast('Purchase deleted.', 'warning');
            })
            .catch(err => handleCommandError(err, 'Failed to delete purchase.'));

        return true;
    }, [purchases, inventory, inventoryLogs, purchasesHandle, inventoryHandle, inventoryLogsHandle, adoptCommandCollections, adoptAuditEntry, handleCommandError, addToast]);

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
