

import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo } from 'react';
import useApiStorage, { isStorageHydrated } from '../hooks/useApiStorage.tsx';
import { api } from '../utils/api.ts';
import { InventoryItem, ServiceJob, Transaction, ServiceJobStatus, WarrantyLog, WarrantyClaim, WarrantyClaimStatus, WarrantyClaimType, OemApprovalOutcome, WarrantyProRataDetails, Expense, InventoryLog, ScrapItem, Purchase, PurchaseItem, PaymentVoucher, PaymentMethod, StockTakeAdjustment, AuditLog, UserRole, PurchaseInvoiceUpload, DailyClose, MonthlyClose, YearlyClose, StandbyBattery, StandbyBatteryStatus, StandbyBatteryCondition, StandbyLoanerAssignment, HeldBill, ReminderLog } from '../types.ts';
import { appendReminderLog, pruneReminderLogs } from '../utils/reminderLogs.ts';
import { hasLegacyNegativeReturns, normalizeLegacyReturnSigns } from '../utils/canonicalReturns.ts';
import { backfillTransactionsTaxLines, needsTaxLineBackfill } from '../utils/gstBackfill.ts';
import { useToast } from './ToastContext.tsx';
import { useMasterData } from './MasterDataContext.tsx';
import { useConfig } from './ConfigContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { isSerialInInventory, normalizeSerial, isSerialTrackedItem, clampSerialStock, parseTransactionSerials, findSerialInventoryRecord } from '../utils/serialNumbers.ts';
import {
    normalizeInventoryRecords,
    validateAndCanonicalizeSaleItems,
    applySaleToInventory,
    applyStockAdjustments,
    computeStockAdjustments,
    computeTransactionUpdateStockPlan,
    applyPurchaseStockToInventory,
    applyPurchasesBatchToInventory,
    PendingInventoryLog,
} from '../utils/inventoryMutations.ts';
import { SHARED_INVENTORY_FIRM_ID, normalizeInventoryFirmIds, sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { computeWarrantyEnds } from '../utils/warrantyDates.ts';
import { reconcileTransactionWarrantyLogs } from '../utils/warrantyLookup.ts';
import {
    formatStandbyLabel,
    getAvailableStandbyBatteries,
    isStandbyDepositVoucher,
    isStandbySerialDuplicate,
} from '../utils/standbyPool.ts';
import { needsLoanerReturn } from '../utils/serviceJobGuards.ts';
import {
    mergeServiceJobUpdate,
    ServiceDeliveryConfirmation,
    settleServiceDelivery,
    settleStandbyLoaner,
    syncServiceJobWithInvoice,
    unlinkDeletedServiceInvoice,
} from '../utils/serviceDelivery.ts';
import { canStartWarrantyClaim, applyCounterSwapTransition, applyProRataSaleCompletion, revertClaimsForDeletedTransaction, revertWarrantyLogsForDeletedTransaction } from '../utils/warrantyClaims.ts';
import {
    parseAuditSnapshot,
    validateExpenseRestore,
    validatePaymentVoucherRestore,
    validatePurchaseRestore,
    validateTransactionRestore,
    toAuditLog,
} from '../utils/auditRestore.ts';
import { isFinalizedSaleStatus, isNonSaleStatus, isQuotationStatus } from '../utils/transactionStatus.ts';
import { buildBuybackScrapItems } from '../utils/quotationLifecycle.ts';
import { migrateCustomerData } from '../utils/customerMigration.ts';
import { HELD_BILL_TTL_MS, isHeldBillExpired, loadLocalHeldBills, pruneExpiredHeldBills, saveLocalHeldBills } from '../utils/saleDraft.ts';

export interface StandbyCheckoutInput {
    standbyBatteryId: string;
    expectedReturnDate: string;
    depositAmount: number;
    depositPaymentMethod: PaymentMethod;
    dailyRentalRate: number;
}

export interface StandbyReturnInput {
    jobId: string;
    returnCondition: StandbyBatteryCondition;
    postReturnPoolStatus: 'Available' | 'Maintenance' | 'Retired';
    rentalFeeCharged: number;
    damageDeduction: number;
    applyDepositToService: boolean;
    forfeitDeposit: boolean;
    refundPaymentMethod: PaymentMethod;
    /** How rental/damage beyond the deposit is collected (default Cash). */
    balancePaymentMethod?: 'Cash' | 'Card' | 'UPI' | 'Due';
    forfeitureReason?: string;
}

// Unbounded growth directly inflates every debounced whole-collection save,
// so rolling logs are hard-capped.
const MAX_INVENTORY_LOGS = 1000;
const MAX_AUDIT_LOGS_DISPLAYED = 200;
const UNDO_TOAST_DURATION_MS = 10_000;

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

    standbyBatteries: StandbyBattery[];
    addStandbyBattery: (unit: Omit<StandbyBattery, 'id' | 'addedDate' | 'status' | 'currentJobId' | 'retiredDate'> & { status?: StandbyBatteryStatus }) => boolean;
    updateStandbyBattery: (unitId: string, updates: Partial<Omit<StandbyBattery, 'id' | 'addedDate'>>) => boolean;
    retireStandbyBattery: (unitId: string) => boolean;

    serviceJobs: ServiceJob[];
    addServiceJob: (newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>, standbyCheckout?: StandbyCheckoutInput) => ServiceJob | null;
    updateServiceJob: (updatedJob: ServiceJob) => void;
    /** Takes the job itself: callers assign right after saving edits to it. */
    assignStandbyToJob: (job: ServiceJob, standbyCheckout: StandbyCheckoutInput) => ServiceJob | null;
    /** Closes out the loaner and its deposit. Never delivers the job: billing goes through deliverServiceJob. */
    settleStandbyReturn: (input: StandbyReturnInput) => ServiceJob | null;
    /** The only path to Delivered: bills the job at most once and consumes any deposit held for it. */
    deliverServiceJob: (jobId: string, confirmation: ServiceDeliveryConfirmation) => ServiceJob | null;
    transactions: Transaction[];
    addTransaction: (newTransaction: Omit<Transaction, 'id'>) => Transaction | null;
    convertQuotationToSale: (quotation: Transaction, saleData: Omit<Transaction, 'id'>) => Transaction | null;
    updateTransaction: (originalTransaction: Transaction, updatedTransaction: Omit<Transaction, 'id'>) => boolean;
    cancelTransaction: (transactionId: string, reason: string, userRole: UserRole, username?: string) => boolean;
    deleteTransaction: (transactionId: string, userRole: UserRole, skipConfirm?: boolean) => boolean;
    getTransactionDeleteWarnings: (transactionId: string) => { ok: boolean; warnings: string[] } | null;
    updateTransactionCompliance: (
        transactionId: string,
        updates: Partial<Transaction>,
        options?: { auditDetails?: string; userRole?: UserRole; skipAudit?: boolean }
    ) => void;
    heldBills: HeldBill[];
    holdBill: (bill: Omit<HeldBill, 'id' | 'savedAt' | 'expiresAt'> & { id?: string; expiresAt?: string }) => HeldBill;
    removeHeldBill: (id: string) => void;
    clearExpiredHeldBills: () => number;
    clearAllHeldBills: () => void;
    warrantyLogs: WarrantyLog[];
    warrantyClaims: WarrantyClaim[];
    createWarrantyClaim: (input: {
        warrantyLogId: string;
        claimType: WarrantyClaimType;
        status?: WarrantyClaimStatus;
        approvalOutcome?: OemApprovalOutcome;
        supplierId?: string;
        companyName?: string;
        oemTicketNumber?: string;
        sentDate?: string;
        receivedDate?: string;
        oemRemarks?: string;
        linkedServiceJobId?: string;
        proRata?: WarrantyProRataDetails;
        notes?: string;
    }) => { ok: true; claim: WarrantyClaim } | { ok: false; error: string; existingClaimId?: string };
    updateWarrantyClaim: (updatedClaim: WarrantyClaim) => void;
    /** Takes the claim itself: callers swap right after saving it, before state has settled. */
    executeCounterSwap: (params: {
        claim: WarrantyClaim;
        replacementInventoryId: string;
        overrideExpiry?: { guaranteeEndDate: string; warrantyEndDate: string };
    }) => { ok: true; idempotent: boolean; claim: WarrantyClaim } | { ok: false; error: string };
    completeProRataClaimSale: (params: {
        claimId: string;
        transactionId: string;
        replacementInventoryId?: string;
        replacementSerialNumber?: string;
        overrideExpiry?: { guaranteeEndDate: string; warrantyEndDate: string };
    }) => boolean;
    reconcileOemReplacementStock: (params: {
        claimId: string;
        incomingSerialNumber: string;
        productTypeId: string;
        supplierId?: string;
        purchasePrice: number;
        mrp: number;
        receivedDate: string;
        oemRemarks?: string;
        referenceNumber?: string;
    }) => { ok: true; claim: WarrantyClaim } | { ok: false; error: string };
    reconcileOemCreditNote: (params: {
        claimId: string;
        amount: number;
        creditNoteNumber: string;
        supplierId?: string;
        supplierName: string;
        method: PaymentVoucher['method'];
        receivedDate: string;
        oemRemarks?: string;
        firmId?: string;
    }) => { ok: true; claim: WarrantyClaim; voucher: PaymentVoucher } | { ok: false; error: string };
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
    addPaymentVoucher: (voucher: Omit<PaymentVoucher, 'id'>) => PaymentVoucher;
    deletePaymentVoucher: (id: string) => void;
    auditLogs: AuditLog[];
    restoreFromAuditSnapshot: (entry: AuditLog, snapshotJson: string) => { ok: boolean; error?: string };
    dailyCloses: DailyClose[];
    saveDailyClose: (close: Omit<DailyClose, 'id' | 'closedAt'>) => DailyClose;
    reopenDailyClose: (date: string, firmId?: string) => void;
    monthlyCloses: MonthlyClose[];
    saveMonthlyClose: (close: Omit<MonthlyClose, 'id' | 'closedAt'>) => MonthlyClose;
    reopenMonthlyClose: (year: number, month: number) => void;
    yearlyCloses: YearlyClose[];
    saveYearlyClose: (close: Omit<YearlyClose, 'id' | 'closedAt'>) => YearlyClose;
    reopenYearlyClose: (year: number) => void;
    reminderLogs: ReminderLog[];
    logReminder: (entry: Omit<ReminderLog, 'id' | 'sentAt' | 'sentByRole'> & { sentByRole?: UserRole }) => ReminderLog;
}

const AppDataContext = createContext<AppDataContextType | undefined>(undefined);

export const AppDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const { productTypes, customerRecords, customerProfiles, replaceCustomers, isLoading: masterLoading } = useMasterData();
    const { config } = useConfig();
    const { user, userRole } = useAuth();

    const [inventory, setInventory, invLoading] = useApiStorage<InventoryItem[]>('inventory', []);
    const [scrapInventory, setScrapInventory, scrapLoading] = useApiStorage<ScrapItem[]>('scrapInventory', []);
    const [standbyBatteries, setStandbyBatteries, standbyLoading] = useApiStorage<StandbyBattery[]>('standbyBatteries', []);
    const [serviceJobs, setServiceJobs, jobsLoading] = useApiStorage<ServiceJob[]>('serviceJobs', []);
    const [transactions, setTransactions, txLoading] = useApiStorage<Transaction[]>('transactions', []);
    const [warrantyLogs, setWarrantyLogs, wtyLoading] = useApiStorage<WarrantyLog[]>('warrantyLogs', []);
    const [warrantyClaims, setWarrantyClaims, wtyClaimsLoading] = useApiStorage<WarrantyClaim[]>('warrantyClaims', []);
    const [expenses, setExpenses, expLoading] = useApiStorage<Expense[]>('expenses', []);
    const [inventoryLogs, setInventoryLogs, logsLoading] = useApiStorage<InventoryLog[]>('inventoryLogs', []);
    const [purchases, setPurchases, purLoading] = useApiStorage<Purchase[]>('purchases', []);
    const [purchaseInvoiceQueue, setPurchaseInvoiceQueue, piqLoading] = useApiStorage<PurchaseInvoiceUpload[]>('purchaseInvoiceQueue', []);
    const [paymentVouchers, setPaymentVouchers, vchLoading] = useApiStorage<PaymentVoucher[]>('paymentVouchers', []);
    const [dailyCloses, setDailyCloses, dcLoading] = useApiStorage<DailyClose[]>('dailyCloses', []);
    const [monthlyCloses, setMonthlyCloses, mcLoading] = useApiStorage<MonthlyClose[]>('monthlyCloses', []);
    const [yearlyCloses, setYearlyCloses, ycLoading] = useApiStorage<YearlyClose[]>('yearlyCloses', []);
    const [reminderLogs, setReminderLogs, remLoading] = useApiStorage<ReminderLog[]>('reminderLogs', []);
    const [heldBills, setHeldBills, heldBillsLoading] = useApiStorage<HeldBill[]>('heldBills', loadLocalHeldBills());

    // Audit trail lives server-side in an append-only table (tamper-proof,
    // survives Reset App). Local state is a display cache hydrated from it.
    const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
    useEffect(() => {
        if (userRole !== 'admin') {
            setAuditLogs([]);
            return;
        }
        let cancelled = false;
        api.getAuditLogs({ limit: MAX_AUDIT_LOGS_DISPLAYED, offset: 0 })
            .then(({ entries }) => {
                if (cancelled) return;
                setAuditLogs(entries.map(toAuditLog));
            })
            .catch(() => { /* viewer falls back to "no entries" */ });
        return () => { cancelled = true; };
    }, [userRole]);

    const isLoading = invLoading || scrapLoading || standbyLoading || jobsLoading || txLoading || wtyLoading || wtyClaimsLoading || expLoading || logsLoading || purLoading || piqLoading || vchLoading || dcLoading || mcLoading || ycLoading || heldBillsLoading || remLoading;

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

    // One-shot idempotent backfill linking legacy transactions, service jobs,
    // warranty logs, and customer vouchers to stable CustomerMaster IDs while
    // preserving historical invoice display snapshots.
    const customerMigrationRanRef = React.useRef(false);
    useEffect(() => {
        if (masterLoading || isLoading || customerMigrationRanRef.current) return;
        // Fallback data after a failed load must never be backfilled and saved.
        if (!isStorageHydrated()) return;
        customerMigrationRanRef.current = true;
        const result = migrateCustomerData({
            customers: customerRecords,
            customerProfiles,
            transactions,
            serviceJobs,
            warrantyLogs,
            paymentVouchers,
        });
        if (!result.changed) return;
        if (result.customersChanged) replaceCustomers(result.customers);
        // Copy only the link onto the latest rows: other start-up repairs may have
        // queued updates to these collections in the same commit.
        const relink = <T extends { id: string }, K extends keyof T>(migrated: T[], field: K) => {
            const links = new Map(migrated.map(row => [row.id, row[field]]));
            return (prev: T[]) => prev.map(row => {
                const link = links.get(row.id);
                return link === undefined || link === row[field] ? row : { ...row, [field]: link };
            });
        };
        if (result.transactionsChanged) setTransactions(relink(result.transactions, 'customerId'));
        if (result.serviceJobsChanged) setServiceJobs(relink(result.serviceJobs, 'customerId'));
        if (result.warrantyLogsChanged) setWarrantyLogs(relink(result.warrantyLogs, 'customerId'));
        if (result.paymentVouchersChanged) setPaymentVouchers(relink(result.paymentVouchers, 'partyId'));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [masterLoading, isLoading]);

    const addAuditLog = useCallback((log: Omit<AuditLog, 'id' | 'date'>) => {
        const tempId = `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const entry: AuditLog = {
            id: tempId,
            date: new Date().toISOString(),
            ...log,
            username: log.username ?? user?.username,
            hasSnapshot: Boolean(log.snapshot),
        };
        setAuditLogs(prev => [entry, ...prev].slice(0, MAX_AUDIT_LOGS_DISPLAYED));
        void api.postAuditLog({
            action: entry.action,
            entityType: entry.entityType,
            entityId: entry.entityId,
            userRole: entry.userRole,
            details: entry.details,
            snapshot: entry.snapshot,
        }).then(res => {
            if (res && typeof res.id === 'number') {
                const serverId = `SRV-${res.id}`;
                setAuditLogs(prev => prev.map(item =>
                    item.id === tempId ? { ...item, id: serverId } : item
                ));
            }
        });
    }, [user?.username]);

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

    /**
     * Side-effect-free logging helper: appends through a functional update only
     * (never call this from inside another setState updater — StrictMode
     * double-invocation would duplicate entries).
     */
    const addInventoryLogs = useCallback((logs: PendingInventoryLog[]) => {
        if (logs.length === 0) return;
        const now = Date.now();
        const timestamp = new Date(now).toISOString();
        const created: InventoryLog[] = logs.map((logData, idx) => ({
            id: `LOG-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
            date: timestamp,
            ...logData,
        }));
        setInventoryLogs(prev => [...created.reverse(), ...prev].slice(0, MAX_INVENTORY_LOGS));
    }, [setInventoryLogs]);

    const addInventoryLog = useCallback((logData: Omit<InventoryLog, 'id' | 'date'>) => {
        addInventoryLogs([logData]);
    }, [addInventoryLogs]);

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

    const addStandbyBattery = useCallback((
        unit: Omit<StandbyBattery, 'id' | 'addedDate' | 'status' | 'currentJobId' | 'retiredDate'> & { status?: StandbyBatteryStatus }
    ): boolean => {
        const serialNumber = normalizeSerial(unit.serialNumber);
        if (!serialNumber) {
            addToast('Serial number is required for standby batteries.', 'error');
            return false;
        }
        if (isStandbySerialDuplicate(serialNumber, standbyBatteries)) {
            addToast(`Standby serial "${serialNumber}" already exists in the pool.`, 'error');
            return false;
        }
        const status: StandbyBatteryStatus = unit.status && unit.status !== 'Checked Out' ? unit.status : 'Available';
        const newUnit: StandbyBattery = {
            id: `SBY-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            serialNumber,
            label: unit.label.trim(),
            capacity: unit.capacity.trim(),
            status,
            condition: unit.condition || 'Good',
            defaultDeposit: Math.max(0, Number(unit.defaultDeposit) || 0),
            defaultDailyRentalRate: Math.max(0, Number(unit.defaultDailyRentalRate) || 0),
            addedDate: new Date().toISOString(),
            retiredDate: status === 'Retired' ? new Date().toISOString() : undefined,
            notes: unit.notes?.trim() || undefined,
        };
        setStandbyBatteries(prev => [newUnit, ...prev]);
        addToast(`Standby unit ${serialNumber} added to pool.`, 'success');
        return true;
    }, [standbyBatteries, setStandbyBatteries, addToast]);

    const updateStandbyBattery = useCallback((
        unitId: string,
        updates: Partial<Omit<StandbyBattery, 'id' | 'addedDate'>>
    ): boolean => {
        const existing = standbyBatteries.find(u => u.id === unitId);
        if (!existing) {
            addToast('Standby battery not found.', 'error');
            return false;
        }
        let nextSerial = existing.serialNumber;
        if (updates.serialNumber !== undefined) {
            nextSerial = normalizeSerial(updates.serialNumber);
            if (!nextSerial) {
                addToast('Serial number cannot be empty.', 'error');
                return false;
            }
            if (isStandbySerialDuplicate(nextSerial, standbyBatteries, unitId)) {
                addToast(`Standby serial "${nextSerial}" already exists in the pool.`, 'error');
                return false;
            }
        }
        if (existing.status === 'Checked Out' && updates.status && updates.status !== 'Checked Out') {
            addToast('Return this standby battery from its active service job before changing its status.', 'error');
            return false;
        }
        if (existing.status !== 'Checked Out' && updates.status === 'Checked Out') {
            addToast('Assign this standby battery via a service job to check it out.', 'error');
            return false;
        }

        setStandbyBatteries(prev => prev.map(u => {
            if (u.id !== unitId) return u;
            const nextStatus = updates.status ?? u.status;
            return {
                ...u,
                ...updates,
                serialNumber: nextSerial,
                label: updates.label !== undefined ? updates.label.trim() : u.label,
                capacity: updates.capacity !== undefined ? updates.capacity.trim() : u.capacity,
                defaultDeposit: updates.defaultDeposit !== undefined ? Math.max(0, Number(updates.defaultDeposit) || 0) : u.defaultDeposit,
                defaultDailyRentalRate: updates.defaultDailyRentalRate !== undefined ? Math.max(0, Number(updates.defaultDailyRentalRate) || 0) : u.defaultDailyRentalRate,
                retiredDate: nextStatus === 'Retired' ? (u.retiredDate || new Date().toISOString()) : undefined,
            };
        }));
        addToast(`Standby unit ${nextSerial} updated.`, 'info');
        return true;
    }, [standbyBatteries, setStandbyBatteries, addToast]);

    const retireStandbyBattery = useCallback((unitId: string): boolean => {
        const existing = standbyBatteries.find(u => u.id === unitId);
        if (!existing) {
            addToast('Standby battery not found.', 'error');
            return false;
        }
        if (existing.status === 'Checked Out') {
            addToast('Cannot retire a standby battery that is currently checked out.', 'error');
            return false;
        }
        setStandbyBatteries(prev => prev.map(u =>
            u.id === unitId
                ? { ...u, status: 'Retired', currentJobId: undefined, retiredDate: new Date().toISOString() }
                : u
        ));
        addToast(`Standby unit ${existing.serialNumber} marked as Retired.`, 'warning');
        return true;
    }, [standbyBatteries, setStandbyBatteries, addToast]);

    const addServiceJob = useCallback((
        newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>,
        standbyCheckout?: StandbyCheckoutInput
    ): ServiceJob | null => {
        const nowIso = new Date().toISOString();
        const jobId = `JOB${Date.now()}`;
        let standbyLoaner: StandbyLoanerAssignment | undefined;
        let loanerItemDetails = newJob.loanerItemDetails;
        let loanerStatus = newJob.loanerStatus;
        let depositVoucher: PaymentVoucher | null = null;

        if (standbyCheckout) {
            const available = getAvailableStandbyBatteries(standbyBatteries, serviceJobs);
            const unit = available.find(u => u.id === standbyCheckout.standbyBatteryId);
            if (!unit) {
                addToast('Selected standby battery is no longer available.', 'error');
                return null;
            }

            const depositAmount = Math.max(0, Number(standbyCheckout.depositAmount) || 0);
            const dailyRentalRate = Math.max(0, Number(standbyCheckout.dailyRentalRate) || 0);
            let depositReceiptVoucherId: string | undefined;

            if (depositAmount > 0) {
                depositReceiptVoucherId = `VCH${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
                const firmId = config.preferences.defaultFirmId || config.firms[0]?.id || 'FIRM001';
                const customerPartyId = `${newJob.customerName.toLowerCase().trim()}|${newJob.customerPhone.trim()}`;
                depositVoucher = {
                    id: depositReceiptVoucherId,
                    date: nowIso,
                    type: 'Receipt',
                    firmId,
                    partyType: 'Customer',
                    partyId: customerPartyId,
                    partyName: newJob.customerName,
                    amount: depositAmount,
                    method: standbyCheckout.depositPaymentMethod,
                    referenceNumber: `${jobId} / ${unit.serialNumber}`,
                    notes: `Standby security deposit (${unit.label} — SN: ${unit.serialNumber})`,
                    serviceJobId: jobId,
                    voucherCategory: 'StandbyDeposit',
                };
            }

            standbyLoaner = {
                standbyBatteryId: unit.id,
                serialNumber: unit.serialNumber,
                label: unit.label,
                capacity: unit.capacity,
                checkoutDate: nowIso,
                expectedReturnDate: standbyCheckout.expectedReturnDate || newJob.estimatedCompletionDate || nowIso.split('T')[0],
                depositAmount,
                depositPaymentMethod: standbyCheckout.depositPaymentMethod,
                dailyRentalRate,
                depositStatus: 'Held',
                depositReceiptVoucherId,
            };
            loanerItemDetails = formatStandbyLabel(unit);
            loanerStatus = 'Given';

            setStandbyBatteries(prev => prev.map(u =>
                u.id === unit.id ? { ...u, status: 'Checked Out', currentJobId: jobId } : u
            ));
        }

        const job: ServiceJob = {
            ...newJob,
            id: jobId,
            status: ServiceJobStatus.PENDING,
            receivedDate: nowIso,
            loanerItemDetails,
            loanerStatus,
            standbyLoaner,
        };

        if (depositVoucher) {
            setPaymentVouchers(prev => [depositVoucher!, ...prev]);
        }
        setServiceJobs(prev => [job, ...prev]);
        addToast(
            depositVoucher
                ? `Service job added & ₹${depositVoucher.amount.toLocaleString('en-IN')} standby deposit recorded!`
                : 'New service job added!',
            'success'
        );
        return job;
    }, [standbyBatteries, serviceJobs, config, setStandbyBatteries, setPaymentVouchers, setServiceJobs, addToast]);

    const assignStandbyToJob = useCallback((job: ServiceJob, standbyCheckout: StandbyCheckoutInput): ServiceJob | null => {
        const stored = serviceJobs.find(j => j.id === job.id);
        if (!stored) {
            addToast('Service job not found.', 'error');
            return null;
        }
        if (stored.standbyLoaner || stored.status === ServiceJobStatus.DELIVERED) {
            addToast('This job cannot take another standby battery.', 'error');
            return null;
        }
        const available = getAvailableStandbyBatteries(standbyBatteries, serviceJobs, job.id);
        const unit = available.find(u => u.id === standbyCheckout.standbyBatteryId);
        if (!unit) {
            addToast('Selected standby battery is no longer available.', 'error');
            return null;
        }

        const nowIso = new Date().toISOString();
        const depositAmount = Math.max(0, Number(standbyCheckout.depositAmount) || 0);
        const dailyRentalRate = Math.max(0, Number(standbyCheckout.dailyRentalRate) || 0);
        let depositReceiptVoucherId: string | undefined;

        if (depositAmount > 0) {
            depositReceiptVoucherId = `VCH${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
            const firmId = config.preferences.defaultFirmId || config.firms[0]?.id || 'FIRM001';
            const customerPartyId = `${job.customerName.toLowerCase().trim()}|${job.customerPhone.trim()}`;
            const depositVoucher: PaymentVoucher = {
                id: depositReceiptVoucherId,
                date: nowIso,
                type: 'Receipt',
                firmId,
                partyType: 'Customer',
                partyId: customerPartyId,
                partyName: job.customerName,
                amount: depositAmount,
                method: standbyCheckout.depositPaymentMethod,
                referenceNumber: `${job.id} / ${unit.serialNumber}`,
                notes: `Standby security deposit (${unit.label} — SN: ${unit.serialNumber})`,
                serviceJobId: job.id,
                voucherCategory: 'StandbyDeposit',
            };
            setPaymentVouchers(prev => [depositVoucher, ...prev]);
        }

        const loanerFields: Pick<ServiceJob, 'loanerItemDetails' | 'loanerStatus' | 'standbyLoaner'> = {
            loanerItemDetails: formatStandbyLabel(unit),
            loanerStatus: 'Given',
            standbyLoaner: {
                standbyBatteryId: unit.id,
                serialNumber: unit.serialNumber,
                label: unit.label,
                capacity: unit.capacity,
                checkoutDate: nowIso,
                expectedReturnDate: standbyCheckout.expectedReturnDate || job.estimatedCompletionDate || nowIso.split('T')[0],
                depositAmount,
                depositPaymentMethod: standbyCheckout.depositPaymentMethod,
                dailyRentalRate,
                depositStatus: 'Held',
                depositReceiptVoucherId,
            },
        };

        setStandbyBatteries(prev => prev.map(u =>
            u.id === unit.id ? { ...u, status: 'Checked Out', currentJobId: job.id } : u
        ));
        setServiceJobs(prev => prev.map(j => j.id === job.id ? { ...j, ...loanerFields } : j));
        addToast(`Assigned standby ${unit.serialNumber} to ${job.id}.`, 'success');
        return { ...job, ...loanerFields };
    }, [serviceJobs, standbyBatteries, config, setPaymentVouchers, setStandbyBatteries, setServiceJobs, addToast]);

    const updateServiceJob = useCallback((updatedJob: ServiceJob) => {
        setServiceJobs(prev => prev.map(job => (job.id === updatedJob.id ? mergeServiceJobUpdate(job, updatedJob) : job)));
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
                        serialNumber: serial,
                        customerId: transaction.customerId,
                        customerName: transaction.customerName, customerPhone: transaction.customerPhone || '',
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

    const addTransaction = useCallback((newTransactionData: Omit<Transaction, 'id'>): Transaction | null => {
        const isQuotation = isNonSaleStatus(newTransactionData.status);
        const isReturn = newTransactionData.type === 'Return';

        const validation = validateAndCanonicalizeSaleItems(newTransactionData.items, inventory, {
            isQuotation,
            isReturn,
        });
        if (validation.ok === false) {
            addToast(validation.error, 'error');
            return null;
        }

        const newTransaction: Transaction = {
            ...newTransactionData,
            items: validation.items,
            id: `TRN${Date.now()}`,
        };

        if (!isQuotation) {
            // Compute stock changes from the current array OUTSIDE setState so
            // the accompanying inventory logs are emitted exactly once.
            const { inventory: updatedInventory, logs: pendingLogs } = applySaleToInventory(
                newTransaction,
                inventory,
                getProductName,
            );
            if (pendingLogs.length > 0) {
                setInventory(updatedInventory);
                addInventoryLogs(pendingLogs);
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
    }, [inventory, setInventory, setTransactions, setWarrantyLogs, addInventoryLogs, addScrapItem, manageWarrantyLogs, getProductName, addToast]);

    const convertQuotationToSale = useCallback((quotation: Transaction, saleData: Omit<Transaction, 'id'>): Transaction | null => {
        const validation = validateAndCanonicalizeSaleItems(saleData.items, inventory, {
            isQuotation: false,
            isReturn: false,
        });
        if (validation.ok === false) {
            addToast(validation.error, 'error');
            return null;
        }

        const newInvoice: Transaction = {
            ...saleData,
            items: validation.items,
            id: `TRN${Date.now()}`,
            type: 'Sale',
            status: isFinalizedSaleStatus(saleData.status) ? saleData.status : 'Paid',
            validUntil: undefined,
        };

        const { inventory: updatedInventory, logs: pendingLogs } = applySaleToInventory(
            newInvoice,
            inventory,
            getProductName,
            'Sale from Quotation',
        );
        if (pendingLogs.length > 0) {
            setInventory(updatedInventory);
            addInventoryLogs(pendingLogs);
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
    }, [inventory, setInventory, setTransactions, addInventoryLogs, addScrapItem, manageWarrantyLogs, getProductName, addToast]);

    const updateTransaction = useCallback((originalTransaction: Transaction, updatedTransactionData: Omit<Transaction, 'id'>): boolean => {
        if (originalTransaction.status === 'Cancelled') {
            addToast('Cancelled invoices are read-only.', 'error');
            return false;
        }
        const wasQuotation = isNonSaleStatus(originalTransaction.status);
        const isNowSale = isFinalizedSaleStatus(updatedTransactionData.status);
        const plan = computeTransactionUpdateStockPlan(
            originalTransaction,
            updatedTransactionData,
            inventory,
            getProductName,
        );
        if (plan.ok === false) {
            addToast(plan.error, 'error');
            return false;
        }

        if (plan.hasStockChanges) {
            setInventory(plan.inventory);
            addInventoryLogs(plan.logs);
        }

        const updatedTransaction: Transaction = {
            ...updatedTransactionData,
            items: plan.items,
            id: originalTransaction.id,
        };
        setTransactions(prev => prev.map(t => t.id === originalTransaction.id ? updatedTransaction : t));

        if (wasQuotation && isNowSale) {
            buildBuybackScrapItems(updatedTransaction).forEach(addScrapItem);
        }

        setWarrantyLogs(prev => reconcileTransactionWarrantyLogs(prev, updatedTransaction));
        if (serviceJobs.some(j => j.transactionId === updatedTransaction.id)) {
            setServiceJobs(prev => prev.map(j => syncServiceJobWithInvoice(j, updatedTransaction)));
        }

        addToast(`Transaction ${originalTransaction.id} updated!`, 'success');
        return true;
    }, [inventory, serviceJobs, setInventory, setTransactions, setWarrantyLogs, setServiceJobs, addInventoryLogs, addScrapItem, getProductName, addToast]);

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

    /** Undoes every side effect of a finalized bill: stock, buyback scrap, warranty cover and claims, and service billing. */
    const reverseTransactionEffects = useCallback((transaction: Transaction, reasonPrefix: string) => {
        if (isNonSaleStatus(transaction.status)) return;
        const { inventory: updatedInventory, logs } = applyStockAdjustments(
            inventory,
            computeStockAdjustments(transaction, { status: 'Cancelled', items: [] }),
            getProductName,
            `${reasonPrefix}: ${transaction.invoiceNumber || transaction.id}`,
            transaction.id,
        );
        if (logs.length > 0) {
            setInventory(updatedInventory);
            addInventoryLogs(logs);
        }
        // Scrap already sold on is real income and stays; unsold scrap goes back to the customer.
        setScrapInventory(prev => prev.filter(s => s.sourceTransactionId !== transaction.id || s.status === 'Sold'));
        const original = transaction.type === 'Return'
            ? transactions.find(t => t.id === transaction.originalTransactionId && isFinalizedSaleStatus(t.status))
            : undefined;
        const returned = new Set(transaction.items.flatMap(i => parseTransactionSerials(i.serialNumbers)));
        setWarrantyLogs(prev => revertWarrantyLogsForDeletedTransaction(prev, warrantyClaims, transaction.id).filter(log =>
            !(original && log.transactionId === original.id && returned.has(log.serialNumber))));
        if (warrantyClaims.some(c => c.proRata?.transactionId === transaction.id)) {
            const nowIso = new Date().toISOString();
            setWarrantyClaims(prev => revertClaimsForDeletedTransaction(prev, transaction.id, nowIso));
        }
        if (serviceJobs.some(j => j.transactionId === transaction.id)) {
            setServiceJobs(prev => prev.map(j => unlinkDeletedServiceInvoice(j, transaction.id)));
            setPaymentVouchers(prev => prev.filter(v => v.appliedToTransactionId !== transaction.id));
        }
        if (original) {
            manageWarrantyLogs({
                ...original,
                items: original.items.map(i => ({
                    ...i,
                    serialNumbers: parseTransactionSerials(i.serialNumbers).filter(sn => returned.has(sn)).join(', '),
                })),
            });
        }
    }, [transactions, inventory, warrantyClaims, serviceJobs, setInventory, setScrapInventory, setWarrantyLogs, setWarrantyClaims, setServiceJobs, setPaymentVouchers, addInventoryLogs, manageWarrantyLogs, getProductName]);

    /** A bill with a live credit note cannot be voided: its goods and tax were already reversed there. */
    const findLiveReturnFor = useCallback((transactionId: string) => transactions.find(t =>
        t.type === 'Return' && t.originalTransactionId === transactionId && isFinalizedSaleStatus(t.status)
    ), [transactions]);

    const getTransactionDeleteWarnings = useCallback((transactionId: string): { ok: boolean; warnings: string[] } | null => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) return null;
        return checkStockReversalForDelete(transaction);
    }, [transactions, checkStockReversalForDelete]);

    const cancelTransaction = useCallback((
        transactionId: string,
        reason: string,
        role: UserRole,
        username?: string
    ): boolean => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) {
            addToast('Transaction not found.', 'error');
            return false;
        }
        if (transaction.status === 'Cancelled') {
            addToast('Transaction is already cancelled.', 'info');
            return false;
        }
        if (isQuotationStatus(transaction.status)) {
            addToast('Quotations can be deleted directly rather than cancelled.', 'warning');
            return false;
        }
        const trimmedReason = reason.trim();
        if (!trimmedReason) {
            addToast('Please provide a cancellation reason.', 'error');
            return false;
        }

        const linkedReturn = findLiveReturnFor(transactionId);
        if (linkedReturn) {
            addToast(`Cancel credit note ${linkedReturn.invoiceNumber || linkedReturn.id} before cancelling this invoice.`, 'error');
            return false;
        }

        if (serviceJobs.some(j => j.standbyLoaner?.chargesTransactionId === transactionId)) {
            addToast('This invoice records a settled standby deposit and cannot be cancelled. Edit it instead.', 'error');
            return false;
        }

        reverseTransactionEffects(transaction, 'Cancel reversal');

        const cancelledAt = new Date().toISOString();
        const cancelledBy = username || user?.username || role;
        const cancelledTx: Transaction = {
            ...transaction,
            status: 'Cancelled',
            cancelledAt,
            cancelReason: trimmedReason,
            cancelledBy,
        };

        setTransactions(prev => prev.map(t => t.id === transactionId ? cancelledTx : t));

        addAuditLog({
            action: 'CANCEL',
            entityType: 'Transaction',
            entityId: transactionId,
            userRole: role,
            details: `Cancelled ${transaction.type} ${transaction.invoiceNumber || transactionId} for ${transaction.customerName}. Reason: ${trimmedReason}`,
            snapshot: JSON.stringify(transaction),
        });

        addToast(`${transaction.type === 'Return' ? 'Credit note' : 'Invoice'} ${transaction.invoiceNumber || transactionId} cancelled. Stock reversed and GST number preserved.`, 'warning');
        return true;
    }, [transactions, serviceJobs, user?.username, findLiveReturnFor, reverseTransactionEffects, setTransactions, addAuditLog, addToast]);

    const deleteTransaction = useCallback((transactionId: string, role: UserRole, skipConfirm = false): boolean => {
        const transaction = transactions.find(t => t.id === transactionId);
        if (!transaction) {
            addToast('Transaction not found.', 'error');
            return false;
        }

        if (serviceJobs.some(j => j.standbyLoaner?.chargesTransactionId === transactionId)) {
            addToast('This invoice records a settled standby deposit and cannot be deleted. Edit it instead.', 'error');
            return false;
        }

        if (!skipConfirm) return false;

        const linkedReturn = findLiveReturnFor(transactionId);
        if (linkedReturn) {
            addToast(`Delete credit note ${linkedReturn.invoiceNumber || linkedReturn.id} before deleting this invoice.`, 'error');
            return false;
        }

        reverseTransactionEffects(transaction, 'Delete reversal');
        setTransactions(prev => prev.filter(t => t.id !== transactionId));

        addAuditLog({
            action: 'DELETE',
            entityType: 'Transaction',
            entityId: transactionId,
            userRole: role,
            details: `Deleted ${isQuotationStatus(transaction.status) ? 'Quotation' : transaction.type} ${transaction.invoiceNumber || transactionId} for ${transaction.customerName}`,
            snapshot: JSON.stringify(transaction),
        });

        if (isQuotationStatus(transaction.status)) {
            addToast(`Quotation ${transaction.invoiceNumber || transaction.id} deleted.`, 'warning', {
                durationMs: UNDO_TOAST_DURATION_MS,
                action: {
                    label: 'Undo',
                    onClick: () => {
                        setTransactions(prev => {
                            if (prev.some(t => t.id === transaction.id)) return prev;
                            return [transaction, ...prev];
                        });
                        addAuditLog({
                            action: 'RESTORE',
                            entityType: 'Transaction',
                            entityId: transaction.id,
                            userRole: role,
                            details: `Undid deletion of Quotation ${transaction.invoiceNumber || transaction.id} for ${transaction.customerName}`,
                        });
                        addToast(`Quotation ${transaction.invoiceNumber || transaction.id} restored.`, 'success');
                    },
                },
            });
        } else {
            addToast('Transaction deleted.', 'warning');
        }
        return true;
    }, [transactions, serviceJobs, setTransactions, findLiveReturnFor, reverseTransactionEffects, addAuditLog, addToast]);

    /** Books a standby deposit release: which firm holds the deposit, and how to post against it. */
    const standbyPosting = useCallback((job: ServiceJob, nowIso: string) => {
        const receipt = paymentVouchers.find(v => v.id === job.standbyLoaner?.depositReceiptVoucherId);
        return {
            depositFirmId: receipt?.firmId ?? config.preferences.defaultFirmId ?? config.firms[0]?.id ?? 'FIRM001',
            nowIso,
            newVoucherId: () => `VCH${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            postTransaction: (transaction: Omit<Transaction, 'id'>) => {
                const posted = addTransaction(transaction);
                if (!posted) throw new Error('The service invoice could not be posted.');
                return posted.id;
            },
        };
    }, [paymentVouchers, config, addTransaction]);

    const settleStandbyReturn = useCallback((input: StandbyReturnInput): ServiceJob | null => {
        const job = serviceJobs.find(j => j.id === input.jobId);
        if (!job?.standbyLoaner) {
            addToast('Standby loaner record not found for this job.', 'error');
            return null;
        }
        if (job.standbyLoaner.returnedDate) {
            addToast(`The standby deposit for ${job.id} was already settled.`, 'info');
            return null;
        }
        const nowIso = new Date().toISOString();
        const posting = standbyPosting(job, nowIso);
        const firm = config.firms.find(f => f.id === posting.depositFirmId) ?? config.firms[0];
        if (!firm) {
            addToast('No billing firm configured.', 'error');
            return null;
        }

        let settled: ReturnType<typeof settleStandbyLoaner>;
        try {
            settled = settleStandbyLoaner({ job, loaner: job.standbyLoaner, firm, request: input, ...posting });
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Could not settle the standby deposit.', 'error');
            return null;
        }
        const { loaner, vouchers } = settled;
        const loanerFields: Pick<ServiceJob, 'loanerStatus' | 'standbyLoaner'> = { loanerStatus: 'Returned', standbyLoaner: loaner };

        if (vouchers.length > 0) setPaymentVouchers(prev => [...vouchers, ...prev]);
        setStandbyBatteries(prev => prev.map(u => u.id !== loaner.standbyBatteryId ? u : {
            ...u,
            status: input.postReturnPoolStatus,
            condition: input.returnCondition,
            currentJobId: undefined,
            retiredDate: input.postReturnPoolStatus === 'Retired' ? nowIso : undefined,
        }));
        setServiceJobs(prev => prev.map(j => j.id === job.id ? { ...j, ...loanerFields } : j));

        const refunded = loaner.depositRefundedAmount ?? 0;
        if (input.forfeitDeposit) {
            addToast(`Standby deposit forfeited for ${job.id}. Unit marked ${input.postReturnPoolStatus}.`, 'warning');
        } else if (refunded > 0) {
            addToast(`Standby returned & ₹${refunded.toLocaleString('en-IN')} deposit refunded!`, 'success');
        } else {
            addToast(`Standby returned & deposit settled for ${job.id}.`, 'success');
        }
        return { ...job, ...loanerFields };
    }, [serviceJobs, config, standbyPosting, setPaymentVouchers, setStandbyBatteries, setServiceJobs, addToast]);

    const deliverServiceJob = useCallback((jobId: string, confirmation: ServiceDeliveryConfirmation): ServiceJob | null => {
        const job = serviceJobs.find(j => j.id === jobId);
        if (!job) {
            addToast('Service job not found.', 'error');
            return null;
        }
        // A pool unit must be settled first; only a legacy free-text loaner can be waved through.
        if (needsLoanerReturn(job) && (job.standbyLoaner || !confirmation.loanerReturned)) {
            addToast('Settle the standby battery return before delivering this job.', 'error');
            return null;
        }
        const firm = config.firms.find(f => f.id === confirmation.firmId) ?? config.firms[0];
        if (!firm) {
            addToast('No billing firm configured.', 'error');
            return null;
        }

        let settled: ReturnType<typeof settleServiceDelivery>;
        try {
            settled = settleServiceDelivery({
                job, firm, confirmation, ...standbyPosting(job, new Date().toISOString()),
            });
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Could not bill this delivery.', 'error');
            return null;
        }
        const { job: delivered, vouchers } = settled;
        if (vouchers.length > 0) setPaymentVouchers(prev => [...vouchers, ...prev]);
        setServiceJobs(prev => prev.map(j => j.id === jobId ? delivered : j));
        addToast(`Job ${jobId} delivered!`, 'success');
        return delivered;
    }, [serviceJobs, config, standbyPosting, setPaymentVouchers, setServiceJobs, addToast]);

    const updateTransactionCompliance = useCallback((
        transactionId: string,
        updates: Partial<Transaction>,
        options?: { auditDetails?: string; userRole?: UserRole; skipAudit?: boolean }
    ) => {
        setTransactions(prev => prev.map(t =>
            t.id === transactionId ? { ...t, ...updates } : t
        ));

        if (options?.skipAudit) return;

        const hasMeaningfulStatus =
            (updates.eInvoiceStatus && updates.eInvoiceStatus !== 'Pending') ||
            (updates.eWayBillStatus && updates.eWayBillStatus !== 'Pending');
        if (!hasMeaningfulStatus) return;

        const parts: string[] = [];
        if (updates.eInvoiceStatus) {
            parts.push(`E-Invoice: ${updates.eInvoiceStatus}${updates.eInvoiceIrn ? ` (IRN ${updates.eInvoiceIrn.slice(0, 12)}…)` : ''}`);
        }
        if (updates.eWayBillStatus) {
            parts.push(`E-Way Bill: ${updates.eWayBillStatus}${updates.eWayBillNo ? ` (#${updates.eWayBillNo})` : ''}`);
        }

        addAuditLog({
            action: 'EINVOICE',
            entityType: 'Transaction',
            entityId: transactionId,
            userRole: options?.userRole ?? userRole ?? 'staff',
            details: options?.auditDetails ?? `Updated compliance status — ${parts.join(', ')}`,
        });
    }, [setTransactions, addAuditLog, userRole]);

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
        const expense = expenses.find(exp => exp.id === expenseId);
        if (!expense) {
            addToast('Expense not found.', 'error');
            return;
        }
        const role: UserRole = userRole || 'staff';
        setExpenses(prev => prev.filter(exp => exp.id !== expenseId));
        addAuditLog({
            action: 'DELETE',
            entityType: 'Expense',
            entityId: expense.id,
            userRole: role,
            details: `Deleted expense "${expense.description}" (${expense.category}) of ₹${expense.amount.toFixed(2)}`,
            snapshot: JSON.stringify(expense),
        });
        addToast(`Expense "${expense.description}" deleted.`, 'warning', {
            durationMs: UNDO_TOAST_DURATION_MS,
            action: {
                label: 'Undo',
                onClick: () => {
                    setExpenses(prev => {
                        if (prev.some(e => e.id === expense.id)) return prev;
                        return [expense, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
                    });
                    addAuditLog({
                        action: 'RESTORE',
                        entityType: 'Expense',
                        entityId: expense.id,
                        userRole: role,
                        details: `Undid deletion of expense "${expense.description}" of ₹${expense.amount.toFixed(2)}`,
                    });
                    addToast(`Expense "${expense.description}" restored.`, 'success');
                },
            },
        });
    }, [expenses, userRole, setExpenses, addAuditLog, addToast]);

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

    const applyPurchaseStock = useCallback((purchase: Purchase, baseInventory?: InventoryItem[]): InventoryItem[] => {
        const sourceInventory = baseInventory ?? inventory;
        if (purchase.status !== 'Received') return sourceInventory;

        const { inventory: updatedInventory, logs, duplicateSerials } = applyPurchaseStockToInventory(
            purchase,
            sourceInventory,
            getProductName,
        );
        if (duplicateSerials.length > 0) {
            addToast(`Skipped duplicate serial(s) already in stock: ${duplicateSerials.join(', ')}`, 'error');
        }
        if (logs.length > 0) {
            setInventory(updatedInventory);
            addInventoryLogs(logs);
        }
        return updatedInventory;
    }, [inventory, setInventory, addInventoryLogs, getProductName, addToast]);

    const revertPurchaseStock = useCallback((purchase: Purchase): { ok: boolean; inventory: InventoryItem[] } => {
        if (purchase.status !== 'Received') return { ok: true, inventory };

        const purchaseLogs = inventoryLogs.filter(l => l.referenceId === purchase.id);

        if (purchaseLogs.length > 0) {
            for (const log of purchaseLogs) {
                const invItem = inventory.find(i => i.id === log.inventoryItemId);
                if (!invItem || invItem.stock < log.change) {
                    addToast('Cannot update purchase: stock from this bill has been partially sold or transferred.', 'error');
                    return { ok: false, inventory };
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
            const nextInventory = working.filter(i => i.stock > 0 || !i.serialNumber);
            setInventory(nextInventory);
            addInventoryLogs(pendingLogs);
            return { ok: true, inventory: nextInventory };
        }

        for (const item of purchase.items) {
            const batches = findBatchesForPurchaseItem(purchase, item, inventory);
            const qtyToRevert = item.serialNumbers?.length || item.quantity;
            const available = batches.reduce((sum, b) => sum + b.stock, 0);
            if (available < qtyToRevert) {
                addToast('Cannot update purchase: matching stock is no longer available.', 'error');
                return { ok: false, inventory };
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
        const nextInventory = working.filter(i => i.stock > 0 || !i.serialNumber);
        setInventory(nextInventory);
        addInventoryLogs(pendingLogs);
        return { ok: true, inventory: nextInventory };
    }, [inventory, inventoryLogs, setInventory, addInventoryLogs, getProductName, addToast]);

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

        const { inventory: updatedInventory, logs, duplicateSerials } = applyPurchasesBatchToInventory(
            imported,
            inventory,
            getProductName,
        );
        if (duplicateSerials.length > 0) {
            addToast(`Skipped duplicate serial(s) already in stock: ${duplicateSerials.join(', ')}`, 'error');
        }
        if (logs.length > 0) {
            setInventory(updatedInventory);
            addInventoryLogs(logs);
        }

        addToast(`Imported ${imported.length} purchase bill${imported.length === 1 ? '' : 's'}.`, 'success');
        return imported.length;
    }, [inventory, setInventory, setPurchases, addInventoryLogs, getProductName, addToast]);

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
        let workingInventory = inventory;

        if (original.status === 'Received' && stockAffecting) {
            const reverted = revertPurchaseStock(original);
            if (!reverted.ok) return;
            workingInventory = reverted.inventory;
        }

        setPurchases(prev => prev.map(p => p.id === updatedPurchase.id ? updatedPurchase : p));

        if (updatedPurchase.status === 'Received' && (stockAffecting || original.status !== 'Received')) {
            applyPurchaseStock(updatedPurchase, workingInventory);
        }

        addToast('Purchase details updated', 'info');
    }, [inventory, purchases, setPurchases, revertPurchaseStock, applyPurchaseStock, addToast]);

    const deletePurchase = useCallback((purchaseId: string, userRole: UserRole, skipConfirm = false): boolean => {
        const purchase = purchases.find(p => p.id === purchaseId);
        if (!purchase) {
            addToast('Purchase not found.', 'error');
            return false;
        }

        let workingInventory = inventory;
        if (purchase.status === 'Received') {
            const reverted = revertPurchaseStock(purchase);
            if (!reverted.ok) return false;
            workingInventory = reverted.inventory;
        }

        if (!skipConfirm) {
            if (purchase.status === 'Received') {
                applyPurchaseStock(purchase, workingInventory);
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
    }, [inventory, purchases, setPurchases, revertPurchaseStock, applyPurchaseStock, addAuditLog, addToast]);

    const addPaymentVoucher = useCallback((voucher: Omit<PaymentVoucher, 'id'>): PaymentVoucher => {
        const newVoucher: PaymentVoucher = { ...voucher, id: `VCH${Date.now()}` };
        setPaymentVouchers(prev => [newVoucher, ...prev]);
        addToast(voucher.type === 'Receipt' ? 'Payment received!' : 'Payment made!', 'success');
        return newVoucher;
    }, [setPaymentVouchers, addToast]);

    const createWarrantyClaim = useCallback((input: {
        warrantyLogId: string;
        claimType: WarrantyClaimType;
        status?: WarrantyClaimStatus;
        approvalOutcome?: OemApprovalOutcome;
        supplierId?: string;
        companyName?: string;
        oemTicketNumber?: string;
        sentDate?: string;
        receivedDate?: string;
        oemRemarks?: string;
        linkedServiceJobId?: string;
        proRata?: WarrantyProRataDetails;
        notes?: string;
    }): { ok: true; claim: WarrantyClaim } | { ok: false; error: string; existingClaimId?: string } => {
        const log = warrantyLogs.find(w => w.id === input.warrantyLogId);
        if (!log) {
            addToast('Warranty record not found.', 'error');
            return { ok: false, error: 'Warranty record not found.' };
        }
        const check = canStartWarrantyClaim(log, warrantyClaims);
        if (!check.allowed) {
            addToast(check.reason || 'A claim already exists for this serial.', 'warning');
            return { ok: false, error: check.reason || 'Duplicate claim blocked.', existingClaimId: check.existingClaimId };
        }

        const invItem = inventory.find(i => i.id === log.inventoryId);
        const now = new Date().toISOString();
        const claim: WarrantyClaim = {
            id: `RMA-${Date.now()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`,
            createdAt: now,
            updatedAt: now,
            status: input.status && input.status !== 'Open' ? input.status : input.sentDate ? 'Dispatched to OEM' : (input.linkedServiceJobId ? 'Testing' : 'Open'),
            claimType: input.claimType,
            warrantyLogId: log.id,
            originalSerialNumber: log.serialNumber,
            productName: log.productName,
            productTypeId: invItem?.productTypeId,
            customerName: log.customerName,
            customerPhone: log.customerPhone,
            originalTransactionId: log.transactionId,
            vehicleNumber: log.vehicleNumber,
            vehicleModel: log.vehicleModel,
            saleCategory: log.saleCategory,
            linkedServiceJobId: input.linkedServiceJobId,
            supplierId: input.supplierId ?? invItem?.supplierId,
            companyName: input.companyName,
            oemTicketNumber: input.oemTicketNumber,
            sentDate: input.sentDate,
            receivedDate: input.receivedDate,
            approvalOutcome: input.approvalOutcome ?? 'Pending',
            oemRemarks: input.oemRemarks,
            proRata: input.proRata,
            notes: input.notes,
        };

        setWarrantyClaims(prev => [claim, ...prev]);
        setWarrantyLogs(prev => prev.map(w =>
            w.id === log.id ? { ...w, claimStatus: 'Active', activeClaimId: claim.id } : w
        ));
        if (input.linkedServiceJobId) {
            setServiceJobs(prev => prev.map(job =>
                job.id === input.linkedServiceJobId
                    ? {
                          ...job,
                          warrantyClaim: {
                              ...job.warrantyClaim,
                              isClaim: true,
                              claimId: claim.id,
                              warrantyLogId: log.id,
                              claimType: claim.claimType,
                              companyName: claim.companyName ?? job.warrantyClaim?.companyName,
                              supplierId: claim.supplierId ?? job.warrantyClaim?.supplierId,
                              ticketNumber: claim.oemTicketNumber ?? job.warrantyClaim?.ticketNumber,
                              sentDate: claim.sentDate ?? job.warrantyClaim?.sentDate,
                              receivedDate: claim.receivedDate ?? job.warrantyClaim?.receivedDate,
                              companyRemarks: claim.oemRemarks ?? job.warrantyClaim?.companyRemarks,
                              oemApprovalStatus: claim.approvalOutcome ?? job.warrantyClaim?.oemApprovalStatus,
                          },
                      }
                    : job
            ));
        }

        addToast(`Warranty claim ${claim.id} created.`, 'success');
        return { ok: true, claim };
    }, [warrantyLogs, warrantyClaims, inventory, setWarrantyClaims, setWarrantyLogs, setServiceJobs, addToast]);

    const updateWarrantyClaim = useCallback((updatedClaim: WarrantyClaim) => {
        const stamped: WarrantyClaim = { ...updatedClaim, updatedAt: new Date().toISOString() };
        setWarrantyClaims(prev => prev.map(c => (c.id === stamped.id ? stamped : c)));

        if (stamped.status === 'Closed' || stamped.status === 'OEM Rejected') {
            setWarrantyLogs(prev => prev.map(w => {
                if (w.id !== stamped.warrantyLogId) return w;
                if (w.claimStatus === 'Replaced' || w.replacedBySerialNumber) return w;
                return { ...w, claimStatus: 'None', activeClaimId: undefined };
            }));
        }

        if (stamped.linkedServiceJobId) {
            setServiceJobs(prev => prev.map(job =>
                job.id === stamped.linkedServiceJobId
                    ? {
                          ...job,
                          warrantyClaim: {
                              ...job.warrantyClaim,
                              isClaim: true,
                              claimId: stamped.id,
                              warrantyLogId: stamped.warrantyLogId,
                              claimType: stamped.claimType,
                              companyName: stamped.companyName,
                              supplierId: stamped.supplierId,
                              ticketNumber: stamped.oemTicketNumber,
                              sentDate: stamped.sentDate,
                              receivedDate: stamped.receivedDate,
                              oemApprovalStatus: stamped.approvalOutcome,
                              replacementSerialNumber: stamped.replacementSerialNumber,
                              creditNoteReference: stamped.settlementReference,
                              proRataAmount: stamped.proRata?.customerPayable,
                              companyRemarks: stamped.oemRemarks,
                              claimDocumentGeneratedAt: stamped.claimDocumentGeneratedAt ?? job.warrantyClaim?.claimDocumentGeneratedAt,
                          },
                      }
                    : job
            ));
        }

        addToast(`Claim ${stamped.id} updated.`, 'info');
    }, [setWarrantyClaims, setWarrantyLogs, setServiceJobs, addToast]);

    const executeCounterSwap = useCallback((params: {
        claim: WarrantyClaim;
        replacementInventoryId: string;
        overrideExpiry?: { guaranteeEndDate: string; warrantyEndDate: string };
    }): { ok: true; idempotent: boolean; claim: WarrantyClaim } | { ok: false; error: string } => {
        const stored = warrantyClaims.find(c => c.id === params.claim.id);
        const claim = stored?.replacementSerialNumber || stored?.proRata?.transactionId ? stored : params.claim;
        const role: UserRole = userRole ?? 'staff';
        const result = applyCounterSwapTransition({
            claim,
            replacementInventoryId: params.replacementInventoryId,
            inventory,
            warrantyLogs,
            getProductName,
            userRole: role,
            overrideExpiry: params.overrideExpiry,
        });

        if (result.ok === false) {
            addToast(result.error, 'error');
            return { ok: false, error: result.error };
        }

        if (result.idempotent) {
            addToast('Counter swap already completed for this claim.', 'info');
            return { ok: true, idempotent: true, claim: result.updatedClaim };
        }

        setInventory(normalizeInventoryRecords(result.updatedInventory));
        if (result.inventoryLog) {
            addInventoryLog(result.inventoryLog);
        }
        setWarrantyLogs(result.updatedWarrantyLogs);
        setWarrantyClaims(prev => prev.map(c => (c.id === result.updatedClaim.id ? result.updatedClaim : c)));

        if (result.updatedClaim.linkedServiceJobId) {
            setServiceJobs(prev => prev.map(job =>
                job.id === result.updatedClaim.linkedServiceJobId
                    ? {
                          ...job,
                          warrantyClaim: {
                              ...job.warrantyClaim,
                              isClaim: true,
                              claimId: result.updatedClaim.id,
                              replacementSerialNumber: result.updatedClaim.replacementSerialNumber,
                          },
                      }
                    : job
            ));
        }

        addAuditLog({
            action: 'UPDATE',
            entityType: 'WarrantyClaim',
            entityId: result.updatedClaim.id,
            userRole: role,
            details: `Counter swap completed: ${claim.originalSerialNumber} -> ${result.updatedClaim.replacementSerialNumber}`,
        });

        addToast(`Swapped ${claim.originalSerialNumber} -> ${result.updatedClaim.replacementSerialNumber}. Warranty dates carried over.`, 'success');
        return { ok: true, idempotent: false, claim: result.updatedClaim };
    }, [
        warrantyClaims, userRole, inventory, warrantyLogs, getProductName,
        setInventory, normalizeInventoryRecords, addInventoryLog, setWarrantyLogs,
        setWarrantyClaims, setServiceJobs, addAuditLog, addToast,
    ]);

    const completeProRataClaimSale = useCallback((params: {
        claimId: string;
        transactionId: string;
        replacementInventoryId?: string;
        replacementSerialNumber?: string;
        overrideExpiry?: { guaranteeEndDate: string; warrantyEndDate: string };
    }): boolean => {
        const claim = warrantyClaims.find(c => c.id === params.claimId);
        if (!claim) return false;
        if (claim.replacementSerialNumber || (claim.proRata?.transactionId && claim.proRata.transactionId !== params.transactionId)) {
            addToast(`Claim ${claim.id} was already completed; invoice ${params.transactionId} was not linked to it.`, 'error');
            return false;
        }

        const complete = (logs: WarrantyLog[]) => applyProRataSaleCompletion({
            claim,
            transactionId: params.transactionId,
            replacementInventoryId: params.replacementInventoryId,
            replacementSerialNumber: params.replacementSerialNumber,
            warrantyLogs: logs,
            userRole: userRole ?? 'staff',
            overrideExpiry: params.overrideExpiry,
        });
        // The invoice's own warranty record is still queued, so its id is unknown
        // here; it links back through parentWarrantyLogId instead.
        const updatedClaim: WarrantyClaim = { ...complete(warrantyLogs).updatedClaim, replacementWarrantyLogId: undefined };
        setWarrantyLogs(prevLogs => complete(prevLogs).updatedWarrantyLogs);
        setWarrantyClaims(prev => prev.map(c => (c.id === updatedClaim.id ? updatedClaim : c)));

        addToast(`Pro-rata claim ${claim.id} linked to invoice ${params.transactionId}.`, 'success');
        return true;
    }, [warrantyClaims, warrantyLogs, userRole, setWarrantyLogs, setWarrantyClaims, addToast]);

    const reconcileOemReplacementStock = useCallback((params: {
        claimId: string;
        incomingSerialNumber: string;
        productTypeId: string;
        supplierId?: string;
        purchasePrice: number;
        mrp: number;
        receivedDate: string;
        oemRemarks?: string;
        referenceNumber?: string;
    }): { ok: true; claim: WarrantyClaim } | { ok: false; error: string } => {
        if (userRole !== 'admin') {
            addToast('Only administrators can reconcile OEM stock settlements.', 'error');
            return { ok: false, error: 'Admin role required for OEM reconciliation.' };
        }
        const claim = warrantyClaims.find(c => c.id === params.claimId);
        if (!claim) {
            addToast('Warranty claim not found.', 'error');
            return { ok: false, error: 'Warranty claim not found.' };
        }
        if (claim.settlement) {
            addToast('This OEM claim has already been settled.', 'info');
            return { ok: true, claim };
        }

        const normalizedIncoming = normalizeSerial(params.incomingSerialNumber);
        if (!normalizedIncoming) {
            addToast('Incoming replacement serial number is required.', 'error');
            return { ok: false, error: 'Incoming serial number is required.' };
        }

        const added = addStock({
            firmId: sharedInventoryFirmId(),
            productTypeId: params.productTypeId,
            supplierId: params.supplierId ?? claim.supplierId,
            type: 'New',
            serialNumber: normalizedIncoming,
            purchaseDate: params.receivedDate,
            purchasePrice: params.purchasePrice,
            mrp: params.mrp,
            stock: 1,
        }, {
            reason: `OEM Warranty Replacement (${claim.id})`,
            referenceId: claim.id,
        });

        if (!added) {
            return { ok: false, error: `Could not restock serial "${normalizedIncoming}".` };
        }

        const now = new Date().toISOString();
        const settlementRef = params.referenceNumber?.trim() || `OEM-STK-${normalizedIncoming}`;
        const updatedClaim: WarrantyClaim = {
            ...claim,
            status: 'Settled',
            updatedAt: now,
            receivedDate: params.receivedDate,
            approvalOutcome: 'Approved - Replacement',
            oemRemarks: params.oemRemarks ?? claim.oemRemarks,
            settlementReference: settlementRef,
            settlement: {
                type: 'OEM Stock Replacement',
                date: params.receivedDate,
                referenceNumber: settlementRef,
                restockedSerialNumber: normalizedIncoming,
                notes: params.oemRemarks,
            },
        };

        setWarrantyClaims(prev => prev.map(c => (c.id === updatedClaim.id ? updatedClaim : c)));
        addAuditLog({
            action: 'UPDATE',
            entityType: 'WarrantyClaim',
            entityId: updatedClaim.id,
            userRole: 'admin',
            details: `OEM replacement battery ${normalizedIncoming} restocked to settle ${updatedClaim.id}`,
        });
        addToast(`Restocked OEM replacement ${normalizedIncoming} and settled ${updatedClaim.id}.`, 'success');
        return { ok: true, claim: updatedClaim };
    }, [userRole, warrantyClaims, addStock, setWarrantyClaims, addAuditLog, addToast]);

    const reconcileOemCreditNote = useCallback((params: {
        claimId: string;
        amount: number;
        creditNoteNumber: string;
        supplierId?: string;
        supplierName: string;
        method: PaymentVoucher['method'];
        receivedDate: string;
        oemRemarks?: string;
        firmId?: string;
    }): { ok: true; claim: WarrantyClaim; voucher: PaymentVoucher } | { ok: false; error: string } => {
        if (userRole !== 'admin') {
            addToast('Only administrators can record OEM supplier credit notes.', 'error');
            return { ok: false, error: 'Admin role required for OEM reconciliation.' };
        }
        const claim = warrantyClaims.find(c => c.id === params.claimId);
        if (!claim) {
            addToast('Warranty claim not found.', 'error');
            return { ok: false, error: 'Warranty claim not found.' };
        }
        if (claim.settlement) {
            addToast('This OEM claim has already been settled.', 'info');
            const existingVoucher = paymentVouchers.find(v => v.id === claim.settlement?.voucherId);
            if (existingVoucher) return { ok: true, claim, voucher: existingVoucher };
            return { ok: false, error: 'Claim already settled.' };
        }
        if (!(params.amount > 0)) {
            addToast('Credit note amount must be greater than zero.', 'error');
            return { ok: false, error: 'Credit note amount must be greater than zero.' };
        }

        const firmId = params.firmId || config.preferences.defaultFirmId || config.firms[0]?.id || 'default';
        const voucher = addPaymentVoucher({
            date: params.receivedDate,
            type: 'Receipt',
            firmId,
            partyType: 'Supplier',
            partyId: params.supplierId ?? claim.supplierId,
            partyName: params.supplierName,
            amount: params.amount,
            method: params.method,
            referenceNumber: params.creditNoteNumber.trim() || claim.oemTicketNumber || claim.id,
            notes: `OEM Warranty Credit Note for ${claim.id} (SN: ${claim.originalSerialNumber})${params.oemRemarks ? ` — ${params.oemRemarks}` : ''}`,
        });

        const now = new Date().toISOString();
        const settlementRef = `${params.creditNoteNumber.trim() || 'CN'} (${voucher.id})`;
        const updatedClaim: WarrantyClaim = {
            ...claim,
            status: 'Settled',
            updatedAt: now,
            receivedDate: params.receivedDate,
            approvalOutcome: 'Approved - Credit Note',
            oemRemarks: params.oemRemarks ?? claim.oemRemarks,
            settlementReference: settlementRef,
            settlement: {
                type: 'Supplier Credit Note',
                date: params.receivedDate,
                referenceNumber: params.creditNoteNumber.trim() || voucher.id,
                amount: params.amount,
                voucherId: voucher.id,
                notes: params.oemRemarks,
            },
        };

        setWarrantyClaims(prev => prev.map(c => (c.id === updatedClaim.id ? updatedClaim : c)));
        addAuditLog({
            action: 'UPDATE',
            entityType: 'WarrantyClaim',
            entityId: updatedClaim.id,
            userRole: 'admin',
            details: `OEM supplier credit note ${settlementRef} (₹${params.amount}) settled ${updatedClaim.id}`,
        });
        addToast(`OEM credit note logged (${voucher.id}) and claim ${updatedClaim.id} settled.`, 'success');
        return { ok: true, claim: updatedClaim, voucher };
    }, [userRole, warrantyClaims, paymentVouchers, config, addPaymentVoucher, setWarrantyClaims, addAuditLog, addToast]);

    const deletePaymentVoucher = useCallback((id: string) => {
        const voucher = paymentVouchers.find(v => v.id === id);
        if (!voucher) {
            addToast('Voucher not found.', 'error');
            return;
        }
        if (isStandbyDepositVoucher(voucher)) {
            addToast('Standby deposit vouchers are managed from the service job and cannot be deleted here.', 'error');
            return;
        }
        const role: UserRole = userRole || 'staff';
        setPaymentVouchers(prev => prev.filter(v => v.id !== id));
        addAuditLog({
            action: 'DELETE',
            entityType: 'PaymentVoucher',
            entityId: voucher.id,
            userRole: role,
            details: `Deleted ${voucher.type} voucher for ${voucher.partyName} of ₹${voucher.amount.toFixed(2)}`,
            snapshot: JSON.stringify(voucher),
        });
        addToast(`${voucher.type} voucher for ${voucher.partyName} deleted.`, 'warning', {
            durationMs: UNDO_TOAST_DURATION_MS,
            action: {
                label: 'Undo',
                onClick: () => {
                    setPaymentVouchers(prev => {
                        if (prev.some(v => v.id === voucher.id)) return prev;
                        return [voucher, ...prev];
                    });
                    addAuditLog({
                        action: 'RESTORE',
                        entityType: 'PaymentVoucher',
                        entityId: voucher.id,
                        userRole: role,
                        details: `Undid deletion of ${voucher.type} voucher for ${voucher.partyName} of ₹${voucher.amount.toFixed(2)}`,
                    });
                    addToast(`${voucher.type} voucher restored.`, 'success');
                },
            },
        });
    }, [paymentVouchers, userRole, setPaymentVouchers, addAuditLog, addToast]);

    const restoreFromAuditSnapshot = useCallback((entry: AuditLog, snapshotJson: string): { ok: boolean; error?: string } => {
        if (userRole !== 'admin') {
            const error = 'Only administrators can restore records from audit snapshots.';
            addToast(error, 'error');
            return { ok: false, error };
        }

        const parsed = parseAuditSnapshot(snapshotJson);
        if (!parsed.ok) {
            const parseError = (parsed as { ok: false; error: string }).error;
            addToast(parseError, 'error');
            return { ok: false, error: parseError };
        }

        if (entry.entityType === 'Transaction') {
            const tx = parsed.data as unknown as Transaction;
            const check = validateTransactionRestore(tx, transactions, inventory);
            if (!check.ok) {
                addToast(check.error || 'Cannot restore transaction.', 'error');
                return check;
            }

            if (!isNonSaleStatus(tx.status)) {
                const isReturn = tx.type === 'Return';
                const { inventory: updatedInventory, logs } = applySaleToInventory(
                    tx, inventory, getProductName, `Restored from audit: ${tx.invoiceNumber || tx.id}`,
                );
                if (logs.length > 0) {
                    setInventory(updatedInventory);
                    addInventoryLogs(logs);
                }
                if (isReturn && tx.originalTransactionId) {
                    const returned = new Set(tx.items.flatMap(i => parseTransactionSerials(i.serialNumbers)));
                    setWarrantyLogs(prev => prev.filter(log =>
                        !(log.transactionId === tx.originalTransactionId && returned.has(log.serialNumber))));
                }
                const soldScrap = scrapInventory.filter(sc => sc.sourceTransactionId === tx.id).length;
                if (soldScrap === 0) buildBuybackScrapItems(tx).forEach(addScrapItem);
                if (!isReturn) {
                    manageWarrantyLogs(tx);
                }
            }

            setTransactions(prev => [tx, ...prev]);
            addAuditLog({
                action: 'RESTORE',
                entityType: 'Transaction',
                entityId: tx.id,
                userRole: 'admin',
                details: `Restored ${isQuotationStatus(tx.status) ? 'Quotation' : tx.type} ${tx.invoiceNumber || tx.id} for ${tx.customerName} from audit log ${entry.id}`,
            });
            addToast(`Transaction ${tx.invoiceNumber || tx.id} restored from audit snapshot.`, 'success');
            return { ok: true };
        }

        if (entry.entityType === 'Purchase') {
            const purchase = parsed.data as unknown as Purchase;
            const check = validatePurchaseRestore(purchase, purchases, inventory);
            if (!check.ok) {
                addToast(check.error || 'Cannot restore purchase.', 'error');
                return check;
            }
            setPurchases(prev => [purchase, ...prev]);
            if (purchase.status === 'Received') {
                applyPurchaseStock(purchase);
            }
            addAuditLog({
                action: 'RESTORE',
                entityType: 'Purchase',
                entityId: purchase.id,
                userRole: 'admin',
                details: `Restored purchase ${purchase.supplierInvoiceNumber || purchase.id} from audit log ${entry.id}`,
            });
            addToast(`Purchase ${purchase.supplierInvoiceNumber || purchase.id} restored from audit snapshot.`, 'success');
            return { ok: true };
        }

        if (entry.entityType === 'Expense') {
            const expense = parsed.data as unknown as Expense;
            const check = validateExpenseRestore(expense, expenses);
            if (!check.ok) {
                addToast(check.error || 'Cannot restore expense.', 'error');
                return check;
            }
            setExpenses(prev => [expense, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
            addAuditLog({
                action: 'RESTORE',
                entityType: 'Expense',
                entityId: expense.id,
                userRole: 'admin',
                details: `Restored expense "${expense.description}" of ₹${expense.amount.toFixed(2)} from audit log ${entry.id}`,
            });
            addToast(`Expense "${expense.description}" restored from audit snapshot.`, 'success');
            return { ok: true };
        }

        if (entry.entityType === 'PaymentVoucher') {
            const voucher = parsed.data as unknown as PaymentVoucher;
            const check = validatePaymentVoucherRestore(voucher, paymentVouchers);
            if (!check.ok) {
                addToast(check.error || 'Cannot restore payment voucher.', 'error');
                return check;
            }
            setPaymentVouchers(prev => [voucher, ...prev]);
            addAuditLog({
                action: 'RESTORE',
                entityType: 'PaymentVoucher',
                entityId: voucher.id,
                userRole: 'admin',
                details: `Restored ${voucher.type} voucher for ${voucher.partyName} of ₹${voucher.amount.toFixed(2)} from audit log ${entry.id}`,
            });
            addToast(`${voucher.type} voucher restored from audit snapshot.`, 'success');
            return { ok: true };
        }

        const error = `Restoring entity type "${entry.entityType}" is not supported.`;
        addToast(error, 'error');
        return { ok: false, error };
    }, [
        userRole, transactions, purchases, expenses, paymentVouchers, inventory,
        setTransactions, setPurchases, setExpenses, setPaymentVouchers, setInventory,
        scrapInventory, setWarrantyLogs, addScrapItem, addInventoryLogs, manageWarrantyLogs, applyPurchaseStock,
        addAuditLog, addToast, getProductName,
    ]);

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

    const logReminder = useCallback((
        entry: Omit<ReminderLog, 'id' | 'sentAt' | 'sentByRole'> & { sentByRole?: UserRole }
    ): ReminderLog => {
        const record: ReminderLog = {
            id: `REM-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            customerId: entry.customerId,
            transactionId: entry.transactionId,
            sentAt: new Date().toISOString(),
            amountDue: entry.amountDue,
            channel: entry.channel,
            sentByRole: entry.sentByRole ?? userRole ?? 'staff',
        };
        setReminderLogs(prev => appendReminderLog(prev, record));
        return record;
    }, [setReminderLogs, userRole]);

    // Prune stale reminder logs once loaded to keep the JSON blob bounded.
    useEffect(() => {
        if (remLoading) return;
        setReminderLogs(prev => {
            const pruned = pruneReminderLogs(prev);
            return pruned.length === prev.length ? prev : pruned;
        });
    }, [remLoading, setReminderLogs]);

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
        standbyBatteries, addStandbyBattery, updateStandbyBattery, retireStandbyBattery,
        serviceJobs, addServiceJob, updateServiceJob, assignStandbyToJob, settleStandbyReturn, deliverServiceJob,
        transactions, addTransaction, convertQuotationToSale, updateTransaction, cancelTransaction, deleteTransaction, getTransactionDeleteWarnings, updateTransactionCompliance,
        heldBills, holdBill, removeHeldBill, clearExpiredHeldBills, clearAllHeldBills,
        warrantyLogs,
        warrantyClaims, createWarrantyClaim, updateWarrantyClaim, executeCounterSwap, completeProRataClaimSale, reconcileOemReplacementStock, reconcileOemCreditNote,
        expenses, addExpense, updateExpense, deleteExpense,
        inventoryLogs,
        purchases, addPurchase, importPurchases, updatePurchase, deletePurchase,
        purchaseInvoiceQueue, addPurchaseInvoiceUpload, removePurchaseInvoiceUpload,
        paymentVouchers, addPaymentVoucher, deletePaymentVoucher,
        auditLogs, restoreFromAuditSnapshot,
        dailyCloses, saveDailyClose, reopenDailyClose,
        monthlyCloses, saveMonthlyClose, reopenMonthlyClose,
        yearlyCloses, saveYearlyClose, reopenYearlyClose,
        reminderLogs, logReminder,
    }), [
        isLoading,
        inventory, addStock, updateStockQuantity, updateBatchDetails, deleteBatch, adjustStock, performStockTake,
        scrapInventory, addScrapItem, markScrapSold,
        standbyBatteries, addStandbyBattery, updateStandbyBattery, retireStandbyBattery,
        serviceJobs, addServiceJob, updateServiceJob, assignStandbyToJob, settleStandbyReturn, deliverServiceJob,
        transactions, addTransaction, convertQuotationToSale, updateTransaction, cancelTransaction, deleteTransaction, getTransactionDeleteWarnings, updateTransactionCompliance,
        heldBills, holdBill, removeHeldBill, clearExpiredHeldBills, clearAllHeldBills,
        warrantyLogs,
        warrantyClaims, createWarrantyClaim, updateWarrantyClaim, executeCounterSwap, completeProRataClaimSale, reconcileOemReplacementStock, reconcileOemCreditNote,
        expenses, addExpense, updateExpense, deleteExpense,
        inventoryLogs,
        purchases, addPurchase, importPurchases, updatePurchase, deletePurchase,
        purchaseInvoiceQueue, addPurchaseInvoiceUpload, removePurchaseInvoiceUpload,
        paymentVouchers, addPaymentVoucher, deletePaymentVoucher,
        auditLogs, restoreFromAuditSnapshot,
        dailyCloses, saveDailyClose, reopenDailyClose,
        monthlyCloses, saveMonthlyClose, reopenMonthlyClose,
        yearlyCloses, saveYearlyClose, reopenYearlyClose,
        reminderLogs, logReminder,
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
