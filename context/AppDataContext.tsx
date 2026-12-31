import React, { createContext, useContext, ReactNode, useEffect, useState, useCallback, useMemo, useRef } from 'react';
import useApiStorage, { ApiStorageHandle, isStorageHydrated, reportStorageConflict } from '../hooks/useApiStorage.tsx';
import { api, ApiError, CommandResult, PERIOD_LOCKED_EVENT } from '../utils/api.ts';
import { subscribeDataVersionEvents } from '../utils/dataEvents.ts';
import { findClientPeriodLock, formatPeriodLockMessage, normalizeFirmScope } from '../utils/periodLocks.ts';
import type { EntityPatchOp } from '../utils/dataPatchTypes.ts';
import { InventoryItem, ServiceJob, Transaction, WarrantyLog, WarrantyClaim, WarrantyClaimStatus, WarrantyClaimType, OemApprovalOutcome, WarrantyProRataDetails, Expense, InventoryLog, ScrapItem, Purchase, PaymentVoucher, PaymentMethod, StockTakeAdjustment, AuditLog, UserRole, PurchaseInvoiceUpload, DailyClose, MonthlyClose, YearlyClose, StandbyBattery, StandbyBatteryStatus, StandbyBatteryCondition, HeldBill, ReminderLog } from '../types.ts';
import { hasLegacyNegativeReturns, normalizeLegacyReturnSigns } from '../utils/canonicalReturns.ts';
import { backfillTransactionsTaxLines, needsTaxLineBackfill } from '../utils/gstBackfill.ts';
import { useToast } from './ToastContext.tsx';
import { useMasterData } from './MasterDataContext.tsx';
import { useConfig } from './ConfigContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { isSerialInInventory, normalizeSerial } from '../utils/serialNumbers.ts';
import { SHARED_INVENTORY_FIRM_ID, normalizeInventoryFirmIds } from '../utils/sharedInventory.ts';
import { isStandbyDepositVoucher } from '../utils/standbyPool.ts';
import type { ServiceDeliveryConfirmation } from '../utils/serviceDelivery.ts';
import { toAuditLog } from '../utils/auditRestore.ts';
import { isFinalizedSaleStatus, isNonSaleStatus, isQuotationStatus } from '../utils/transactionStatus.ts';
import { checkTransactionDeleteReversal, validatePurchaseRevert } from '../utils/domainCommands.ts';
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

// Rolling display cap for server-hydrated audit entries.
const MAX_AUDIT_LOGS_DISPLAYED = 200;
const UNDO_TOAST_DURATION_MS = 10_000;

/** What a workflow answered, or why the server refused it (the user has already been told). */
type WorkflowOutcome<T> = ({ ok: true } & T) | { ok: false; error: string };

const refused = (error: string): { ok: false; error: string } => ({ ok: false, error });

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
    addScrapItem: (item: Omit<ScrapItem, 'id'>) => Promise<boolean>;
    markScrapSold: (id: string) => Promise<boolean>;

    standbyBatteries: StandbyBattery[];
    addStandbyBattery: (unit: Omit<StandbyBattery, 'id' | 'addedDate' | 'status' | 'currentJobId' | 'retiredDate'> & { status?: StandbyBatteryStatus }) => Promise<boolean>;
    updateStandbyBattery: (unitId: string, updates: Partial<Omit<StandbyBattery, 'id' | 'addedDate'>>) => Promise<boolean>;
    retireStandbyBattery: (unitId: string) => Promise<boolean>;

    serviceJobs: ServiceJob[];
    addServiceJob: (newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>, standbyCheckout?: StandbyCheckoutInput) => Promise<ServiceJob | null>;
    updateServiceJob: (updatedJob: ServiceJob) => Promise<boolean>;
    assignStandbyToJob: (jobId: string, standbyCheckout: StandbyCheckoutInput) => Promise<ServiceJob | null>;
    /** Closes out the loaner and its deposit. Never delivers the job: billing goes through deliverServiceJob. */
    settleStandbyReturn: (input: StandbyReturnInput) => Promise<ServiceJob | null>;
    /** The only path to Delivered: bills the job at most once and consumes any deposit held for it. */
    deliverServiceJob: (jobId: string, confirmation: ServiceDeliveryConfirmation) => Promise<ServiceJob | null>;
    transactions: Transaction[];
    addTransaction: (newTransaction: Omit<Transaction, 'id'>) => Promise<Transaction | null>;
    convertQuotationToSale: (quotation: Transaction, saleData: Omit<Transaction, 'id'>) => Promise<Transaction | null>;
    updateTransaction: (originalTransaction: Transaction, updatedTransaction: Omit<Transaction, 'id'>) => Promise<Transaction | null>;
    cancelTransaction: (transactionId: string, reason: string) => Promise<boolean>;
    deleteTransaction: (transactionId: string, userRole: UserRole, skipConfirm?: boolean) => Promise<boolean>;
    getTransactionDeleteWarnings: (transactionId: string) => { ok: boolean; warnings: string[] } | null;
    updateTransactionCompliance: (
        transactionId: string,
        updates: Partial<Transaction>,
        options?: { auditDetails?: string; skipAudit?: boolean }
    ) => Promise<boolean>;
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
    }) => Promise<WorkflowOutcome<{ claim: WarrantyClaim }>>;
    updateWarrantyClaim: (updatedClaim: WarrantyClaim) => Promise<WorkflowOutcome<{ claim: WarrantyClaim }>>;
    executeCounterSwap: (params: {
        claimId: string;
        replacementInventoryId: string;
        overrideExpiry?: { guaranteeEndDate: string; warrantyEndDate: string };
    }) => Promise<WorkflowOutcome<{ idempotent: boolean; claim: WarrantyClaim }>>;
    completeProRataClaimSale: (params: {
        claimId: string;
        transactionId: string;
        replacementInventoryId?: string;
        replacementSerialNumber?: string;
        overrideExpiry?: { guaranteeEndDate: string; warrantyEndDate: string };
    }) => Promise<boolean>;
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
    }) => Promise<WorkflowOutcome<{ claim: WarrantyClaim }>>;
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
    }) => Promise<WorkflowOutcome<{ claim: WarrantyClaim; voucher: PaymentVoucher }>>;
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
    addPaymentVoucher: (voucher: Omit<PaymentVoucher, 'id'>) => PaymentVoucher | null;
    deletePaymentVoucher: (id: string) => boolean;
    auditLogs: AuditLog[];
    restoreFromAuditSnapshot: (entry: AuditLog) => Promise<{ ok: boolean; error?: string }>;
    dailyCloses: DailyClose[];
    saveDailyClose: (close: Omit<DailyClose, 'id' | 'closedAt'>) => Promise<DailyClose | null>;
    reopenDailyClose: (date: string, firmId?: string, reason?: string) => Promise<boolean>;
    monthlyCloses: MonthlyClose[];
    saveMonthlyClose: (close: Omit<MonthlyClose, 'id' | 'closedAt'>) => Promise<MonthlyClose | null>;
    reopenMonthlyClose: (year: number, month: number, firmId?: string, reason?: string) => Promise<boolean>;
    yearlyCloses: YearlyClose[];
    saveYearlyClose: (close: Omit<YearlyClose, 'id' | 'closedAt'>) => Promise<YearlyClose | null>;
    reopenYearlyClose: (year: number, firmId?: string, reason?: string) => Promise<boolean>;
    reminderLogs: ReminderLog[];
    logReminder: (entry: Omit<ReminderLog, 'id' | 'sentAt' | 'sentByRole'>) => Promise<ReminderLog | null>;
}

/** Collections only ever changed by server commands. */
const SERVER_WRITTEN = { disableAutoPut: true };

const AppDataContext = createContext<AppDataContextType | undefined>(undefined);

export const AppDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const { productTypes, customerRecords, customerProfiles, replaceCustomers, isLoading: masterLoading } = useMasterData();
    const { config } = useConfig();
    const { user, userRole } = useAuth();

    const isAdmin = userRole === 'admin';
    const staffOpts = useMemo(() => ({ disableAutoPut: !isAdmin }), [isAdmin]);
    const adminOnlyOpts = useMemo(() => ({ disableAutoPut: !isAdmin, skipRemote: !isAdmin }), [isAdmin]);

    const [inventory, setInventory, invLoading, inventoryHandle] = useApiStorage<InventoryItem[]>('inventory', [], staffOpts);
    const [scrapInventory, , scrapLoading, scrapHandle] = useApiStorage<ScrapItem[]>('scrapInventory', [], SERVER_WRITTEN);
    const [standbyBatteries, , standbyLoading, standbyHandle] = useApiStorage<StandbyBattery[]>('standbyBatteries', [], SERVER_WRITTEN);
    const [serviceJobs, setServiceJobs, jobsLoading, serviceJobsHandle] = useApiStorage<ServiceJob[]>('serviceJobs', [], staffOpts);
    const [transactions, setTransactions, txLoading, transactionsHandle] = useApiStorage<Transaction[]>('transactions', [], staffOpts);
    const [warrantyLogs, setWarrantyLogs, wtyLoading, warrantyHandle] = useApiStorage<WarrantyLog[]>('warrantyLogs', [], staffOpts);
    const [warrantyClaims, , wtyClaimsLoading, claimsHandle] = useApiStorage<WarrantyClaim[]>('warrantyClaims', [], SERVER_WRITTEN);
    const [reminderLogs, , remLoading, remindersHandle] = useApiStorage<ReminderLog[]>('reminderLogs', [], SERVER_WRITTEN);
    const [expenses, setExpenses, expLoading, expensesHandle] = useApiStorage<Expense[]>('expenses', [], adminOnlyOpts);
    const [inventoryLogs, , logsLoading, inventoryLogsHandle] = useApiStorage<InventoryLog[]>('inventoryLogs', [], SERVER_WRITTEN);
    const [purchases, , purLoading, purchasesHandle] = useApiStorage<Purchase[]>('purchases', [], adminOnlyOpts);
    const [purchaseInvoiceQueue, setPurchaseInvoiceQueue, piqLoading] = useApiStorage<PurchaseInvoiceUpload[]>('purchaseInvoiceQueue', [], adminOnlyOpts);
    const [paymentVouchers, setPaymentVouchers, vchLoading, vouchersHandle] = useApiStorage<PaymentVoucher[]>('paymentVouchers', [], adminOnlyOpts);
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
        if (userRole !== 'admin') {
            setAuditLogs([]);
            return;
        }
        try {
            const { entries } = await api.getAuditLogs({ limit: MAX_AUDIT_LOGS_DISPLAYED, offset: 0 });
            setAuditLogs(entries.map(toAuditLog));
        } catch { /* viewer falls back to "no entries" */ }
    }, [userRole]);

    useEffect(() => {
        void refreshAuditLogs();
    }, [refreshAuditLogs]);

    const isLoading = invLoading || scrapLoading || standbyLoading || jobsLoading || txLoading || wtyLoading || wtyClaimsLoading || remLoading || expLoading || logsLoading || purLoading || piqLoading || vchLoading || closesLoading || heldBillsLoading;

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
        if (!isAdmin || txLoading || closesLoading || !isStorageHydrated()) return;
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
        if (!isAdmin || invLoading) return;
        setInventory(prev => (prev.some(item => item.firmId !== SHARED_INVENTORY_FIRM_ID) ? normalizeInventoryFirmIds(prev) : prev));
    }, [isAdmin, invLoading, setInventory]);

    // One-shot idempotent backfill linking legacy transactions, service jobs,
    // warranty logs, and customer vouchers to stable CustomerMaster IDs while
    // preserving historical invoice display snapshots.
    const customerMigrationRanRef = useRef(false);
    useEffect(() => {
        // Staff cannot rewrite whole collections; the next admin session links them.
        if (!isAdmin || masterLoading || isLoading || customerMigrationRanRef.current) return;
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
        const relink = <T extends { id: string }, K extends keyof T>(
            migrated: T[],
            field: K,
            // The server refuses any change to a closed period, a link included.
            isLocked: (row: T) => boolean = () => false,
        ) => {
            const links = new Map(migrated.map(row => [row.id, row[field]]));
            return (prev: T[]) => {
                let changed = false;
                const next = prev.map(row => {
                    const link = links.get(row.id);
                    if (link === undefined || link === row[field] || isLocked(row)) return row;
                    changed = true;
                    return { ...row, [field]: link };
                });
                return changed ? next : prev;
            };
        };
        const inClosedPeriod = (row: { date: string; firmId?: string }) =>
            findClientPeriodLock(row.date, row.firmId, { dailyCloses, monthlyCloses, yearlyCloses }) !== null;
        if (result.transactionsChanged) setTransactions(relink(result.transactions, 'customerId', inClosedPeriod));
        if (result.serviceJobsChanged) setServiceJobs(relink(result.serviceJobs, 'customerId'));
        if (result.warrantyLogsChanged) setWarrantyLogs(relink(result.warrantyLogs, 'customerId'));
        if (result.paymentVouchersChanged) setPaymentVouchers(relink(result.paymentVouchers, 'partyId', inClosedPeriod));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAdmin, masterLoading, isLoading]);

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
        adopt('standbyBatteries', standbyHandle);
        adopt('warrantyClaims', claimsHandle);
        adopt('reminderLogs', remindersHandle);
        adopt('expenses', expensesHandle);
        adopt('paymentVouchers', vouchersHandle);
    }, [
        inventoryHandle, inventoryLogsHandle, transactionsHandle, warrantyHandle, scrapHandle, purchasesHandle, serviceJobsHandle,
        heldBillsHandle, standbyHandle, claimsHandle, remindersHandle, expensesHandle, vouchersHandle,
    ]);

    /**
     * Let edits this window saves by itself reach the server before a command:
     * the collections a command returns replace the local ones.
     */
    const settleLocalEdits = useCallback(
        () => Promise.all([
            inventoryHandle, transactionsHandle, warrantyHandle, serviceJobsHandle, expensesHandle, vouchersHandle,
        ].map(handle => handle.settle())),
        [inventoryHandle, transactionsHandle, warrantyHandle, serviceJobsHandle, expensesHandle, vouchersHandle],
    );

    /**
     * Staff may not overwrite whole collections, so their change to held bills is
     * sent as a single operation. Admin edits are saved by useApiStorage instead.
     */
    const sendStaffChange = useCallback((
        send: () => Promise<{ collections: Record<string, unknown>; versions: Record<string, number> }>,
        handle: { reload: () => Promise<void> },
        failureMessage: string,
    ) => {
        if (isAdmin) return;
        send()
            .then(res => adoptCommandCollections(res.collections, res.versions, true))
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
            await settleLocalEdits();
            const result = await send();
            adoptCommandCollections(result.collections, result.versions, true);
            const { auditEntry } = result;
            if (auditEntry && isAdmin) setAuditLogs(prev => [toAuditLog(auditEntry), ...prev].slice(0, MAX_AUDIT_LOGS_DISPLAYED));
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
    }, [isAdmin, adoptCommandCollections, settleLocalEdits]);

    /** Run one named shop workflow. A refusal is shown as a toast and changes nothing. */
    const runWorkflow = useCallback(async <T extends object>(name: string, input: object): Promise<WorkflowOutcome<T>> => {
        try {
            await settleLocalEdits();
            const result = await api.commands.workflow<T>(name, input);
            adoptCommandCollections(result.collections, result.versions, true);
            if (result.auditId !== undefined) void refreshAuditLogs();
            return { ...result, ok: true };
        } catch (err) {
            if (err instanceof ApiError && err.status === 423) window.dispatchEvent(new CustomEvent(PERIOD_LOCKED_EVENT));
            const message = err instanceof Error ? err.message : 'The change could not be saved.';
            addToast(message, 'error');
            return refused(message);
        }
    }, [adoptCommandCollections, settleLocalEdits, refreshAuditLogs, addToast]);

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

    const addScrapItem = useCallback(async (item: Omit<ScrapItem, 'id'>): Promise<boolean> =>
        (await runCommand(() => api.opsCreateScrap(item), 'Could Not Save Scrap Item')) !== null,
    [runCommand]);

    const markScrapSold = useCallback(async (id: string): Promise<boolean> =>
        (await runCommand(() => api.opsUpdateScrap(id, 'Sold'), 'Could Not Update Scrap Item')) !== null,
    [runCommand]);

    const addStandbyBattery = useCallback(async (
        unit: Omit<StandbyBattery, 'id' | 'addedDate' | 'status' | 'currentJobId' | 'retiredDate'> & { status?: StandbyBatteryStatus }
    ): Promise<boolean> => {
        const result = await runWorkflow<{ unit: StandbyBattery }>('add-standby-battery', { unit });
        if (!result.ok) return false;
        addToast(`Standby unit ${result.unit.serialNumber} added to pool.`, 'success');
        return true;
    }, [runWorkflow, addToast]);

    const updateStandbyBattery = useCallback(async (
        unitId: string,
        updates: Partial<Omit<StandbyBattery, 'id' | 'addedDate'>>
    ): Promise<boolean> => {
        const result = await runWorkflow<{ unit: StandbyBattery }>('update-standby-battery', { unitId, updates });
        if (!result.ok) return false;
        addToast(`Standby unit ${result.unit.serialNumber} updated.`, 'info');
        return true;
    }, [runWorkflow, addToast]);

    const retireStandbyBattery = useCallback(async (unitId: string): Promise<boolean> => {
        const result = await runWorkflow<{ unit: StandbyBattery }>('update-standby-battery', { unitId, updates: { status: 'Retired' } });
        if (!result.ok) return false;
        addToast(`Standby unit ${result.unit.serialNumber} marked as Retired.`, 'warning');
        return true;
    }, [runWorkflow, addToast]);

    const addServiceJob = useCallback(async (
        newJob: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>,
        standbyCheckout?: StandbyCheckoutInput
    ): Promise<ServiceJob | null> => {
        const result = await runWorkflow<{ serviceJob: ServiceJob; depositAmount: number }>('add-service-job', { job: newJob, standbyCheckout });
        if (!result.ok) return null;
        addToast(
            result.depositAmount > 0
                ? `Service job added & ₹${result.depositAmount.toLocaleString('en-IN')} standby deposit recorded!`
                : 'New service job added!',
            'success'
        );
        return result.serviceJob;
    }, [runWorkflow, addToast]);

    const assignStandbyToJob = useCallback(async (jobId: string, standbyCheckout: StandbyCheckoutInput): Promise<ServiceJob | null> => {
        const result = await runWorkflow<{ serviceJob: ServiceJob }>('assign-standby', { jobId, standbyCheckout });
        if (!result.ok) return null;
        addToast(`Assigned standby ${result.serviceJob.standbyLoaner?.serialNumber} to ${jobId}.`, 'success');
        return result.serviceJob;
    }, [runWorkflow, addToast]);

    const updateServiceJob = useCallback(async (updatedJob: ServiceJob): Promise<boolean> => {
        const result = await runCommand(() => api.opsUpdateServiceJob(updatedJob), 'Could Not Update Service Job');
        if (!result) return false;
        addToast(`Job ${updatedJob.id} updated!`, 'info');
        return true;
    }, [runCommand, addToast]);

    const settleStandbyReturn = useCallback(async (input: StandbyReturnInput): Promise<ServiceJob | null> => {
        const result = await runWorkflow<{ serviceJob: ServiceJob }>('settle-standby', input);
        if (!result.ok) return null;
        const refunded = result.serviceJob.standbyLoaner?.depositRefundedAmount ?? 0;
        if (input.forfeitDeposit) {
            addToast(`Standby deposit forfeited for ${input.jobId}. Unit marked ${input.postReturnPoolStatus}.`, 'warning');
        } else if (refunded > 0) {
            addToast(`Standby returned & ₹${refunded.toLocaleString('en-IN')} deposit refunded!`, 'success');
        } else {
            addToast(`Standby returned & deposit settled for ${input.jobId}.`, 'success');
        }
        return result.serviceJob;
    }, [runWorkflow, addToast]);

    const deliverServiceJob = useCallback(async (jobId: string, confirmation: ServiceDeliveryConfirmation): Promise<ServiceJob | null> => {
        const result = await runWorkflow<{ serviceJob: ServiceJob }>('deliver-service-job', { jobId, confirmation });
        if (!result.ok) return null;
        addToast(`Job ${jobId} delivered!`, 'success');
        return result.serviceJob;
    }, [runWorkflow, addToast]);

    // A response can be lost after the server already recorded the bill, so the
    // same bill submitted again must reuse the id of the unanswered attempt.
    const unansweredCheckout = useRef<{ id: string; fingerprint: string } | null>(null);

    const recordNewDocument = useCallback(async (
        transaction: Omit<Transaction, 'id'>,
        errorTitle: string,
        convertFromQuotationId?: string,
    ): Promise<Transaction | null> => {
        const fingerprint = JSON.stringify([convertFromQuotationId, { ...transaction, date: undefined, customerId: undefined }]);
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

    const cancelTransaction = useCallback(async (transactionId: string, reason: string): Promise<boolean> => {
        const result = await runWorkflow<{ transaction: Transaction }>('cancel-transaction', { transactionId, reason });
        if (!result.ok) return false;
        const { type, invoiceNumber } = result.transaction;
        addToast(`${type === 'Return' ? 'Credit note' : 'Invoice'} ${invoiceNumber || transactionId} cancelled. Stock reversed and GST number preserved.`, 'warning');
        return true;
    }, [runWorkflow, addToast]);

    /** Restores the record deleted under this audit entry; the server reads its own copy of it. */
    const restoreFromAuditSnapshot = useCallback(async (entry: Pick<AuditLog, 'id'>): Promise<{ ok: boolean; error?: string }> => {
        if (!isAdmin) {
            const error = 'Only administrators can restore records from audit snapshots.';
            addToast(error, 'error');
            return { ok: false, error };
        }
        const result = await runWorkflow<{ label: string }>('restore-snapshot', { auditId: entry.id });
        if (!result.ok) return result;
        addToast(`Restored ${result.label}.`, 'success');
        return { ok: true };
    }, [isAdmin, runWorkflow, addToast]);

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
        const { auditEntry } = result;
        if (auditEntry && isQuotationStatus(transaction.status)) {
            addToast(`Quotation ${transaction.invoiceNumber || transaction.id} deleted.`, 'warning', {
                durationMs: UNDO_TOAST_DURATION_MS,
                action: { label: 'Undo', onClick: () => void restoreFromAuditSnapshot(auditEntry) },
            });
        } else {
            addToast('Transaction deleted.', 'warning');
        }
        return true;
    }, [isAdmin, transactions, runCommand, restoreFromAuditSnapshot, addToast]);

    const updateTransactionCompliance = useCallback(async (
        transactionId: string,
        updates: Partial<Transaction>,
        options?: { auditDetails?: string; skipAudit?: boolean }
    ): Promise<boolean> => {
        const existing = transactions.find(t => t.id === transactionId);
        if (!existing || !assertPeriodOpen(existing.date, existing.firmId, 'update e-invoice details')) return false;
        const saved = await patchCollection('transactions', transactionsHandle, [{
            op: 'upsert',
            id: transactionId,
            value: updates as unknown as Record<string, unknown>,
            merge: true,
            precondition: { exists: true },
        }], 'Could Not Save Compliance Details');
        if (!saved || options?.skipAudit) return saved;

        const hasMeaningfulStatus =
            (updates.eInvoiceStatus && updates.eInvoiceStatus !== 'Pending') ||
            (updates.eWayBillStatus && updates.eWayBillStatus !== 'Pending');
        if (!hasMeaningfulStatus) return true;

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
            userRole: userRole ?? 'staff',
            details: options?.auditDetails ?? `Updated compliance status — ${parts.join(', ')}`,
        });
        return true;
    }, [assertPeriodOpen, transactions, transactionsHandle, patchCollection, addAuditLog, userRole]);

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
        const expense = expenses.find(exp => exp.id === expenseId);
        if (!expense) {
            addToast('Expense not found.', 'error');
            return false;
        }
        if (!assertPeriodOpen(expense.date, undefined, 'delete expense')) return false;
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
        return true;
    }, [assertPeriodOpen, expenses, userRole, setExpenses, addAuditLog, addToast]);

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

    const addPaymentVoucher = useCallback((voucher: Omit<PaymentVoucher, 'id'>): PaymentVoucher | null => {
        if (!isAdmin) {
            addToast('Only administrators can record payment vouchers.', 'error');
            return null;
        }
        if (!assertPeriodOpen(voucher.date, voucher.firmId, 'record payment voucher')) return null;
        const newVoucher: PaymentVoucher = { ...voucher, id: `VCH${Date.now()}-${Math.random().toString(36).slice(2, 6)}` };
        setPaymentVouchers(prev => [newVoucher, ...prev]);
        addToast(voucher.type === 'Receipt' ? 'Payment received!' : 'Payment made!', 'success');
        return newVoucher;
    }, [isAdmin, assertPeriodOpen, setPaymentVouchers, addToast]);

    const createWarrantyClaim = useCallback<AppDataContextType['createWarrantyClaim']>(async input => {
        const result = await runWorkflow<{ claim: WarrantyClaim }>('create-warranty-claim', input);
        if (result.ok) addToast(`Warranty claim ${result.claim.id} created.`, 'success');
        return result;
    }, [runWorkflow, addToast]);

    const updateWarrantyClaim = useCallback<AppDataContextType['updateWarrantyClaim']>(async claim => {
        const result = await runWorkflow<{ claim: WarrantyClaim }>('update-warranty-claim', { claim });
        if (result.ok) addToast(`Claim ${claim.id} updated.`, 'info');
        return result;
    }, [runWorkflow, addToast]);

    const executeCounterSwap = useCallback<AppDataContextType['executeCounterSwap']>(async params => {
        const result = await runWorkflow<{ idempotent: boolean; claim: WarrantyClaim }>('counter-swap', params);
        if (!result.ok) return result;
        if (result.idempotent) {
            addToast('Counter swap already completed for this claim.', 'info');
        } else {
            const { originalSerialNumber, replacementSerialNumber } = result.claim;
            addToast(`Swapped ${originalSerialNumber} -> ${replacementSerialNumber}. Warranty dates carried over.`, 'success');
        }
        return result;
    }, [runWorkflow, addToast]);

    const completeProRataClaimSale = useCallback<AppDataContextType['completeProRataClaimSale']>(async params => {
        const result = await runWorkflow<{ claim: WarrantyClaim }>('complete-pro-rata-sale', params);
        if (!result.ok) return false;
        addToast(`Pro-rata claim ${params.claimId} linked to invoice ${params.transactionId}.`, 'success');
        return true;
    }, [runWorkflow, addToast]);

    const reconcileOemReplacementStock = useCallback<AppDataContextType['reconcileOemReplacementStock']>(async params => {
        const result = await runWorkflow<{ claim: WarrantyClaim }>('reconcile-oem-stock', params);
        if (result.ok) {
            addToast(`Restocked OEM replacement ${result.claim.settlement?.restockedSerialNumber} and settled ${params.claimId}.`, 'success');
        }
        return result;
    }, [runWorkflow, addToast]);

    const reconcileOemCreditNote = useCallback<AppDataContextType['reconcileOemCreditNote']>(async params => {
        const result = await runWorkflow<{ claim: WarrantyClaim; voucher: PaymentVoucher }>('reconcile-oem-credit', params);
        if (result.ok) addToast(`OEM credit note logged (${result.voucher.id}) and claim ${params.claimId} settled.`, 'success');
        return result;
    }, [runWorkflow, addToast]);

    const deletePaymentVoucher = useCallback((id: string): boolean => {
        const voucher = paymentVouchers.find(v => v.id === id);
        if (!voucher) {
            addToast('Voucher not found.', 'error');
            return false;
        }
        if (isStandbyDepositVoucher(voucher)) {
            addToast('Standby deposit vouchers are managed from the service job and cannot be deleted here.', 'error');
            return false;
        }
        if (!assertPeriodOpen(voucher.date, voucher.firmId, 'delete payment voucher')) return false;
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
        return true;
    }, [assertPeriodOpen, paymentVouchers, userRole, setPaymentVouchers, addAuditLog, addToast]);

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

    const logReminder = useCallback(async (
        entry: Omit<ReminderLog, 'id' | 'sentAt' | 'sentByRole'>
    ): Promise<ReminderLog | null> => {
        const result = await runWorkflow<{ reminder: ReminderLog }>('log-reminder', entry);
        return result.ok ? result.reminder : null;
    }, [runWorkflow]);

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
