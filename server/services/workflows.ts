import type { AuditEntryInput, DbStore } from '../db.js';
import type {
    AppConfig,
    Expense,
    InventoryItem,
    InventoryLog,
    PaymentMethod,
    PaymentVoucher,
    ProductType,
    Purchase,
    ReminderLog,
    ScrapItem,
    ServiceJob,
    StandbyBattery,
    StandbyBatteryStatus,
    StandbyLoanerAssignment,
    Transaction,
    UserRole,
    VoucherAllocation,
    WarrantyClaim,
    WarrantyLog,
} from '../../types.js';
import { ServiceJobStatus } from '../../types.js';
import { roundPaise } from '../../indianGST.js';
import {
    parseAuditSnapshot,
    validateExpenseRestore,
    validatePaymentVoucherRestore,
    validatePurchaseRestore,
    validateTransactionRestore,
    type RestoreValidationResult,
} from '../../utils/auditRestore.js';
import {
    DomainValidationError,
    applyAddPurchase,
    applyAddStock,
    applyAddTransaction,
    applyCancelTransaction,
    getProductName,
    prependInventoryLogs,
    uniqueSuffix,
    type TransactionState,
} from '../../utils/domainCommands.js';
import { appendReminderLog } from '../../utils/reminderLogs.js';
import { normalizeSerial } from '../../utils/serialNumbers.js';
import {
    settleServiceDelivery,
    settleStandbyLoaner,
    type ServiceDeliveryConfirmation,
    type StandbySettlementRequest,
} from '../../utils/serviceDelivery.js';
import { needsLoanerReturn } from '../../utils/serviceJobGuards.js';
import { sharedInventoryFirmId } from '../../utils/sharedInventory.js';
import {
    formatStandbyLabel,
    getAvailableStandbyBatteries,
    isStandbyDepositVoucher,
    isStandbySerialDuplicate,
} from '../../utils/standbyPool.js';
import { isQuotationStatus } from '../../utils/transactionStatus.js';
import {
    computePurchaseRemainingBalance,
    computeSaleRemainingBalance,
    derivePurchasePaymentStatus,
    deriveSaleStatus,
    formatVoucherAllocationSummary,
} from '../../utils/voucherAllocations.js';
import {
    applyCounterSwapTransition,
    applyProRataSaleCompletion,
    canStartWarrantyClaim,
} from '../../utils/warrantyClaims.js';
import { recordDocument, type CheckoutActor } from './checkout.js';
import { assertPeriodOpen } from './periodLocks.js';

/**
 * Shop workflows that change several collections at once. Each one runs inside
 * a single SQLite transaction, reads the books it changes there, and is open to
 * staff unless marked `admin`.
 */

interface Collections {
    expenses: Expense;
    inventory: InventoryItem;
    inventoryLogs: InventoryLog;
    paymentVouchers: PaymentVoucher;
    productTypes: ProductType;
    purchases: Purchase;
    reminderLogs: ReminderLog;
    scrapInventory: ScrapItem;
    serviceJobs: ServiceJob;
    standbyBatteries: StandbyBattery;
    transactions: Transaction;
    warrantyClaims: WarrantyClaim;
    warrantyLogs: WarrantyLog;
}
type CollectionKey = keyof Collections;

export interface WorkflowResult {
    ok: true;
    collections: Record<string, unknown>;
    versions: Record<string, number>;
    auditId?: number;
    [extra: string]: unknown;
}

/** The books as seen by one workflow, remembering what it changed. */
class Books {
    readonly touched = new Set<string>();
    auditId: number | undefined;
    readonly nowIso = new Date().toISOString();
    readonly db: DbStore;
    readonly actor: CheckoutActor;

    constructor(db: DbStore, actor: CheckoutActor) {
        this.db = db;
        this.actor = actor;
    }

    get role(): UserRole {
        return this.actor.role === 'admin' ? 'admin' : 'staff';
    }

    get<K extends CollectionKey>(key: K): Collections[K][] {
        const stored = this.db.getData<Collections[K][]>(key)?.value;
        return Array.isArray(stored) ? stored : [];
    }

    set<K extends CollectionKey>(key: K, next: Collections[K][]): void {
        assertPeriodOpen(this.db, key, this.get(key), next);
        this.db.setData(key, next);
        this.touched.add(key);
    }

    /**
     * Updates derived settlement statuses (`Transaction.status` / `Purchase.paymentStatus`)
     * caused by an open-period payment voucher without blocking settlement of
     * historical credit bills from closed prior periods.
     */
    setSettlementStatuses<K extends 'transactions' | 'purchases'>(key: K, next: Collections[K][]): void {
        this.db.setData(key, next);
        this.touched.add(key);
    }

    update<K extends CollectionKey>(key: K, id: string, change: (item: Collections[K]) => Collections[K]): void {
        this.set(key, this.get(key).map(item => (item.id === id ? change(item) : item)));
    }

    apply(mutated: Partial<{ [K in CollectionKey]: Collections[K][] }>): void {
        for (const key of Object.keys(mutated) as CollectionKey[]) {
            const next = mutated[key];
            if (next !== undefined) this.set(key, next as never);
        }
    }

    transactionState(): TransactionState {
        return {
            transactions: this.get('transactions'),
            inventory: this.get('inventory'),
            inventoryLogs: this.get('inventoryLogs'),
            warrantyLogs: this.get('warrantyLogs'),
            scrapInventory: this.get('scrapInventory'),
            productTypes: this.get('productTypes'),
            warrantyClaims: this.get('warrantyClaims'),
            serviceJobs: this.get('serviceJobs'),
            paymentVouchers: this.get('paymentVouchers'),
        };
    }

    config(): Partial<AppConfig> {
        return this.db.getData<Partial<AppConfig>>('config')?.value ?? {};
    }

    defaultFirmId(): string {
        const config = this.config();
        return config.preferences?.defaultFirmId || config.firms?.[0]?.id || 'FIRM001';
    }

    /** Bills a service document through the same path as the counter. */
    postTransaction(transaction: Omit<Transaction, 'id'>): string {
        const { transaction: posted, collections } = recordDocument(this.db, { transaction }, this.actor);
        for (const [key, value] of Object.entries(collections)) {
            if (value !== undefined) this.touched.add(key);
        }
        return posted.id;
    }

    audit(entry: Pick<AuditEntryInput, 'action' | 'entityType' | 'entityId' | 'details' | 'snapshot'>): void {
        this.auditId = this.db.appendAuditLog({
            source: 'server',
            userId: this.actor.userId,
            username: this.actor.username,
            role: this.actor.role,
            ...entry,
        });
    }
}

function fail(message: string, code?: string): never {
    throw new DomainValidationError(message, undefined, code);
}

type Input = Record<string, unknown>;

function record<T>(value: unknown, message: string): T {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(message);
    return value as T;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function money(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function find<K extends CollectionKey>(books: Books, key: K, id: unknown, label: string): Collections[K] {
    return books.get(key).find(item => item.id === id) ?? fail(`${label} not found.`, 'not_found');
}

const newVoucherId = () => `VCH${uniqueSuffix()}`;

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

function cancelTransaction(books: Books, input: Input) {
    const { original, transaction, mutated } = applyCancelTransaction(
        books.transactionState(), text(input.transactionId), text(input.reason), books.actor.username, books.nowIso,
    );
    books.apply(mutated);
    books.audit({
        action: 'CANCEL',
        entityType: 'Transaction',
        entityId: original.id,
        details: `Cancelled ${original.type} ${original.invoiceNumber || original.id} for ${original.customerName}. Reason: ${transaction.cancelReason}`,
        snapshot: JSON.stringify(original),
    });
    return { transaction };
}

function assertRestorable(check: RestoreValidationResult): void {
    if (!check.ok) fail(check.error ?? 'Cannot restore this record.', 'not_restorable');
}

/** Restores a deleted record from the snapshot in its own audit entry. */
function restoreSnapshot(books: Books, input: Input) {
    const auditId = Number(String(input.auditId ?? '').replace(/^SRV-/, ''));
    const entry = Number.isInteger(auditId) && auditId > 0 ? books.db.getAuditLogById(auditId) : undefined;
    if (!entry) fail('Audit entry not found.', 'not_found');
    // Any signed-in user can post client audit entries, so theirs are not evidence of a deleted record.
    if (entry.source !== 'server' && entry.role !== 'admin') {
        fail('This audit entry was not recorded by an administrator and cannot be restored.', 'not_restorable');
    }
    const parsed = parseAuditSnapshot(entry.snapshot);
    if (parsed.ok === false) fail(parsed.error, 'not_restorable');

    let label: string;
    switch (entry.entity_type) {
        case 'Transaction': {
            const tx = parsed.data as unknown as Transaction;
            const state = books.transactionState();
            assertRestorable(validateTransactionRestore(tx, state.transactions, state.inventory));
            const { mutated } = applyAddTransaction(
                state, tx, tx.id, books.nowIso, `Restored from audit: ${tx.invoiceNumber || tx.id}`,
            );
            // Scrap that was sold on survived the deletion; adding it again would double it.
            if (state.scrapInventory.some(s => s.sourceTransactionId === tx.id)) delete mutated.scrapInventory;
            books.apply(mutated);
            label = `${isQuotationStatus(tx.status) ? 'Quotation' : tx.type} ${tx.invoiceNumber || tx.id} for ${tx.customerName}`;
            break;
        }
        case 'Purchase': {
            const purchase = parsed.data as unknown as Purchase;
            const purchases = books.get('purchases');
            assertRestorable(validatePurchaseRestore(purchase, purchases, books.get('inventory')));
            books.apply(applyAddPurchase({
                purchases,
                inventory: books.get('inventory'),
                inventoryLogs: books.get('inventoryLogs'),
                productTypes: books.get('productTypes'),
            }, purchase, purchase.id).mutated);
            label = `purchase ${purchase.supplierInvoiceNumber || purchase.id}`;
            break;
        }
        case 'Expense': {
            const expense = parsed.data as unknown as Expense;
            const expenses = books.get('expenses');
            assertRestorable(validateExpenseRestore(expense, expenses));
            books.set('expenses', [expense, ...expenses]
                .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
            label = `expense "${expense.description}" of ₹${expense.amount.toFixed(2)}`;
            break;
        }
        case 'PaymentVoucher': {
            const voucher = parsed.data as unknown as PaymentVoucher;
            const vouchers = books.get('paymentVouchers');
            assertRestorable(validatePaymentVoucherRestore(voucher, vouchers));
            const { affectedSaleIds, affectedPurchaseIds } = validateVoucherAllocations(
                voucher,
                voucher.allocations,
                books.get('transactions'),
                books.get('purchases'),
                vouchers,
            );
            const nextVouchers = [voucher, ...vouchers];
            books.set('paymentVouchers', nextVouchers);
            reconcileAllocatedBillStatuses(books, affectedSaleIds, affectedPurchaseIds, nextVouchers);
            label = `${voucher.type} voucher for ${voucher.partyName} of ₹${voucher.amount.toFixed(2)}`;
            break;
        }
        default:
            fail(`Restoring entity type "${entry.entity_type}" is not supported.`, 'not_restorable');
    }
    books.audit({
        action: 'RESTORE',
        entityType: entry.entity_type ?? undefined,
        entityId: String(parsed.data.id),
        details: `Restored ${label} from audit log SRV-${auditId}`,
    });
    return { label };
}

// ---------------------------------------------------------------------------
// Service jobs and standby batteries
// ---------------------------------------------------------------------------

interface StandbyCheckout {
    standbyBatteryId: string;
    expectedReturnDate: string;
    depositAmount: number;
    depositPaymentMethod: PaymentMethod;
    dailyRentalRate: number;
}

type LoanerFields = Pick<ServiceJob, 'loanerItemDetails' | 'loanerStatus' | 'standbyLoaner'>;

/** Hands a pool battery to a job's customer and books the deposit taken for it. */
function checkOutStandby(books: Books, job: ServiceJob, checkout: StandbyCheckout): LoanerFields & { depositAmount: number } {
    const unit = getAvailableStandbyBatteries(books.get('standbyBatteries'), books.get('serviceJobs'), job.id)
        .find(u => u.id === checkout.standbyBatteryId)
        ?? fail('Selected standby battery is no longer available.', 'standby_unavailable');
    const depositAmount = money(checkout.depositAmount);
    const standbyLoaner: StandbyLoanerAssignment = {
        standbyBatteryId: unit.id,
        serialNumber: unit.serialNumber,
        label: unit.label,
        capacity: unit.capacity,
        checkoutDate: books.nowIso,
        expectedReturnDate: checkout.expectedReturnDate || job.estimatedCompletionDate || books.nowIso.split('T')[0],
        depositAmount,
        depositPaymentMethod: checkout.depositPaymentMethod,
        dailyRentalRate: money(checkout.dailyRentalRate),
        depositStatus: 'Held',
    };
    if (depositAmount > 0) {
        const voucher: PaymentVoucher = {
            id: newVoucherId(),
            date: books.nowIso,
            type: 'Receipt',
            firmId: books.defaultFirmId(),
            partyType: 'Customer',
            partyId: job.customerId || `${job.customerName.toLowerCase().trim()}|${job.customerPhone.trim()}`,
            partyName: job.customerName,
            amount: depositAmount,
            method: checkout.depositPaymentMethod,
            referenceNumber: `${job.id} / ${unit.serialNumber}`,
            notes: `Standby security deposit (${unit.label} — SN: ${unit.serialNumber})`,
            serviceJobId: job.id,
            voucherCategory: 'StandbyDeposit',
        };
        standbyLoaner.depositReceiptVoucherId = voucher.id;
        books.set('paymentVouchers', [voucher, ...books.get('paymentVouchers')]);
    }
    books.update('standbyBatteries', unit.id, u => ({ ...u, status: 'Checked Out', currentJobId: job.id }));
    return { loanerItemDetails: formatStandbyLabel(unit), loanerStatus: 'Given', standbyLoaner, depositAmount };
}

function addServiceJob(books: Books, input: Input) {
    const draft = record<Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>>(input.job, 'Service job details are required.');
    if (!text(draft.customerName)) fail('Customer name is required.');
    if (!text(draft.issueDescription)) fail('Issue description is required.');
    let job: ServiceJob = {
        ...draft,
        customerPhone: draft.customerPhone ?? '',
        id: `JOB${uniqueSuffix()}`,
        status: ServiceJobStatus.PENDING,
        receivedDate: books.nowIso,
        // Billing and loaner state only ever come from the workflows below.
        standbyLoaner: undefined,
        transactionId: undefined,
        deliveredDate: undefined,
        paymentMethod: undefined,
        paymentStatus: undefined,
    };
    let depositAmount = 0;
    if (input.standbyCheckout) {
        const { depositAmount: taken, ...loaner } = checkOutStandby(
            books, job, record<StandbyCheckout>(input.standbyCheckout, 'Invalid standby checkout.'),
        );
        depositAmount = taken;
        job = { ...job, ...loaner };
    }
    books.set('serviceJobs', [job, ...books.get('serviceJobs')]);
    return { serviceJob: job, depositAmount };
}

function assignStandby(books: Books, input: Input) {
    const job = find(books, 'serviceJobs', input.jobId, 'Service job');
    if (job.standbyLoaner || job.status === ServiceJobStatus.DELIVERED) {
        fail('This job cannot take another standby battery.');
    }
    const { depositAmount, ...loaner } = checkOutStandby(
        books, job, record<StandbyCheckout>(input.standbyCheckout, 'Invalid standby checkout.'),
    );
    const updated: ServiceJob = { ...job, ...loaner };
    books.update('serviceJobs', job.id, () => updated);
    return { serviceJob: updated, depositAmount };
}

/** Which firm holds a job's deposit, and how to post against it. */
function standbyPosting(books: Books, job: ServiceJob) {
    const receipt = books.get('paymentVouchers').find(v => v.id === job.standbyLoaner?.depositReceiptVoucherId);
    return {
        depositFirmId: receipt?.firmId ?? books.defaultFirmId(),
        nowIso: books.nowIso,
        newVoucherId,
        postTransaction: (transaction: Omit<Transaction, 'id'>) => books.postTransaction(transaction),
    };
}

function billingFirm(books: Books, firmId: string) {
    const firms = books.config().firms ?? [];
    return firms.find(f => f.id === firmId) ?? firms[0] ?? fail('No billing firm configured.');
}

function settleStandby(books: Books, input: Input) {
    const request = input as unknown as StandbySettlementRequest & { postReturnPoolStatus: StandbyBatteryStatus };
    const poolStatus = request.postReturnPoolStatus;
    if (poolStatus !== 'Available' && poolStatus !== 'Maintenance' && poolStatus !== 'Retired') {
        fail('Choose what happens to the returned unit.');
    }
    const job = find(books, 'serviceJobs', input.jobId, 'Service job');
    if (!job.standbyLoaner) fail('Standby loaner record not found for this job.');
    if (job.standbyLoaner.returnedDate) fail(`The standby deposit for ${job.id} was already settled.`, 'already_settled');
    const posting = standbyPosting(books, job);
    const { loaner, vouchers } = settleStandbyLoaner({
        job, loaner: job.standbyLoaner, firm: billingFirm(books, posting.depositFirmId), request, ...posting,
    });
    if (vouchers.length > 0) books.set('paymentVouchers', [...vouchers, ...books.get('paymentVouchers')]);
    books.update('standbyBatteries', loaner.standbyBatteryId, u => ({
        ...u,
        status: poolStatus,
        condition: request.returnCondition,
        currentJobId: undefined,
        retiredDate: poolStatus === 'Retired' ? books.nowIso : undefined,
    }));
    const updated: ServiceJob = { ...job, loanerStatus: 'Returned', standbyLoaner: loaner };
    books.update('serviceJobs', job.id, () => updated);
    return { serviceJob: updated };
}

function deliverServiceJob(books: Books, input: Input) {
    const job = find(books, 'serviceJobs', input.jobId, 'Service job');
    const confirmation = record<ServiceDeliveryConfirmation>(input.confirmation, 'Delivery details are required.');
    if (job.status === ServiceJobStatus.DELIVERED) fail(`Job ${job.id} was already delivered.`, 'already_delivered');
    // A pool unit must be settled first; only a legacy free-text loaner can be waved through.
    if (needsLoanerReturn(job) && (job.standbyLoaner || !confirmation.loanerReturned)) {
        fail('Settle the standby battery return before delivering this job.');
    }
    const { job: delivered, vouchers } = settleServiceDelivery({
        job, firm: billingFirm(books, confirmation.firmId), confirmation, ...standbyPosting(books, job),
    });
    if (vouchers.length > 0) books.set('paymentVouchers', [...vouchers, ...books.get('paymentVouchers')]);
    books.update('serviceJobs', job.id, () => delivered);
    return { serviceJob: delivered };
}

function addStandbyBattery(books: Books, input: Input) {
    const draft = record<Partial<StandbyBattery>>(input.unit, 'Standby battery details are required.');
    const units = books.get('standbyBatteries');
    const serialNumber = normalizeSerial(draft.serialNumber ?? '');
    if (!serialNumber) fail('Serial number is required for standby batteries.');
    if (isStandbySerialDuplicate(serialNumber, units)) {
        fail(`Standby serial "${serialNumber}" already exists in the pool.`, 'duplicate_serial');
    }
    const status: StandbyBatteryStatus = draft.status && draft.status !== 'Checked Out' ? draft.status : 'Available';
    const unit: StandbyBattery = {
        id: `SBY-${uniqueSuffix()}`,
        serialNumber,
        label: text(draft.label),
        capacity: text(draft.capacity),
        status,
        condition: draft.condition || 'Good',
        defaultDeposit: money(draft.defaultDeposit),
        defaultDailyRentalRate: money(draft.defaultDailyRentalRate),
        addedDate: books.nowIso,
        retiredDate: status === 'Retired' ? books.nowIso : undefined,
        notes: text(draft.notes) || undefined,
    };
    books.set('standbyBatteries', [unit, ...units]);
    return { unit };
}

function updateStandbyBattery(books: Books, input: Input) {
    const units = books.get('standbyBatteries');
    const existing = find(books, 'standbyBatteries', input.unitId, 'Standby battery');
    const updates = record<Partial<StandbyBattery>>(input.updates, 'No changes were supplied.');
    const serialNumber = updates.serialNumber === undefined ? existing.serialNumber : normalizeSerial(updates.serialNumber);
    if (!serialNumber) fail('Serial number cannot be empty.');
    if (isStandbySerialDuplicate(serialNumber, units, existing.id)) {
        fail(`Standby serial "${serialNumber}" already exists in the pool.`, 'duplicate_serial');
    }
    const status = updates.status ?? existing.status;
    if (existing.status === 'Checked Out' && status !== 'Checked Out') {
        fail('Return this standby battery from its active service job before changing its status.');
    }
    if (existing.status !== 'Checked Out' && status === 'Checked Out') {
        fail('Assign this standby battery via a service job to check it out.');
    }
    const unit: StandbyBattery = {
        ...existing,
        ...updates,
        id: existing.id,
        addedDate: existing.addedDate,
        currentJobId: existing.currentJobId,
        status,
        serialNumber,
        label: updates.label === undefined ? existing.label : text(updates.label),
        capacity: updates.capacity === undefined ? existing.capacity : text(updates.capacity),
        defaultDeposit: updates.defaultDeposit === undefined ? existing.defaultDeposit : money(updates.defaultDeposit),
        defaultDailyRentalRate: updates.defaultDailyRentalRate === undefined
            ? existing.defaultDailyRentalRate
            : money(updates.defaultDailyRentalRate),
        retiredDate: status === 'Retired' ? existing.retiredDate || books.nowIso : undefined,
    };
    books.update('standbyBatteries', existing.id, () => unit);
    return { unit };
}

// ---------------------------------------------------------------------------
// Warranty claims
// ---------------------------------------------------------------------------

type JobClaim = NonNullable<ServiceJob['warrantyClaim']>;

/** Mirrors claim details onto the service job it was raised from. */
function syncJobClaim(books: Books, jobId: string | undefined, fields: (current: JobClaim | undefined) => Partial<JobClaim>): void {
    if (!jobId) return;
    books.update('serviceJobs', jobId, job => ({
        ...job,
        warrantyClaim: { ...job.warrantyClaim, isClaim: true, ...fields(job.warrantyClaim) },
    }));
}

function createWarrantyClaim(books: Books, input: Input) {
    const draft = input as Partial<WarrantyClaim>;
    const log = find(books, 'warrantyLogs', draft.warrantyLogId, 'Warranty record');
    const claims = books.get('warrantyClaims');
    const check = canStartWarrantyClaim(log, claims);
    if (!check.allowed) fail(check.reason || 'A claim already exists for this serial.', 'claim_exists');
    if (!draft.claimType) fail('Claim type is required.');
    if (draft.status === 'Settled' && books.role !== 'admin') {
        fail('Only administrators can settle a claim with the manufacturer.');
    }

    const item = books.get('inventory').find(i => i.id === log.inventoryId);
    const claim: WarrantyClaim = {
        id: `RMA-${Date.now()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`,
        createdAt: books.nowIso,
        updatedAt: books.nowIso,
        status: draft.status && draft.status !== 'Open'
            ? draft.status
            : draft.sentDate ? 'Dispatched to OEM' : draft.linkedServiceJobId ? 'Testing' : 'Open',
        claimType: draft.claimType,
        warrantyLogId: log.id,
        originalSerialNumber: log.serialNumber,
        productName: log.productName,
        productTypeId: item?.productTypeId,
        customerName: log.customerName,
        customerPhone: log.customerPhone,
        originalTransactionId: log.transactionId,
        vehicleNumber: log.vehicleNumber,
        vehicleModel: log.vehicleModel,
        saleCategory: log.saleCategory,
        linkedServiceJobId: draft.linkedServiceJobId,
        supplierId: draft.supplierId ?? item?.supplierId,
        companyName: draft.companyName,
        oemTicketNumber: draft.oemTicketNumber,
        sentDate: draft.sentDate,
        receivedDate: draft.receivedDate,
        approvalOutcome: draft.approvalOutcome ?? 'Pending',
        oemRemarks: draft.oemRemarks,
        proRata: draft.proRata,
        notes: draft.notes,
    };
    books.set('warrantyClaims', [claim, ...claims]);
    books.update('warrantyLogs', log.id, w => ({ ...w, claimStatus: 'Active', activeClaimId: claim.id }));
    syncJobClaim(books, claim.linkedServiceJobId, current => ({
        claimId: claim.id,
        warrantyLogId: log.id,
        claimType: claim.claimType,
        companyName: claim.companyName ?? current?.companyName,
        supplierId: claim.supplierId ?? current?.supplierId,
        ticketNumber: claim.oemTicketNumber ?? current?.ticketNumber,
        sentDate: claim.sentDate ?? current?.sentDate,
        receivedDate: claim.receivedDate ?? current?.receivedDate,
        companyRemarks: claim.oemRemarks ?? current?.companyRemarks,
        oemApprovalStatus: claim.approvalOutcome ?? current?.oemApprovalStatus,
    }));
    return { claim };
}

function updateWarrantyClaim(books: Books, input: Input) {
    const edited = record<WarrantyClaim>(input.claim, 'Claim details are required.');
    const stored = find(books, 'warrantyClaims', edited.id, 'Warranty claim');
    if (edited.status === 'Settled' && stored.status !== 'Settled' && books.role !== 'admin') {
        fail('Only administrators can settle a claim with the manufacturer.');
    }
    const claim: WarrantyClaim = {
        ...edited,
        updatedAt: books.nowIso,
        // Set only by the swap, sale and settlement steps, so an older form cannot undo them.
        warrantyLogId: stored.warrantyLogId,
        replacementInventoryId: stored.replacementInventoryId,
        replacementSerialNumber: stored.replacementSerialNumber,
        replacementWarrantyLogId: stored.replacementWarrantyLogId,
        settlement: stored.settlement,
        proRata: stored.proRata?.transactionId ? stored.proRata : edited.proRata,
    };
    books.update('warrantyClaims', claim.id, () => claim);
    if (claim.status === 'Closed' || claim.status === 'OEM Rejected') {
        books.update('warrantyLogs', claim.warrantyLogId, log => (log.claimStatus === 'Replaced' || log.replacedBySerialNumber
            ? log
            : { ...log, claimStatus: 'None', activeClaimId: undefined }));
    }
    syncJobClaim(books, claim.linkedServiceJobId, current => ({
        claimId: claim.id,
        warrantyLogId: claim.warrantyLogId,
        claimType: claim.claimType,
        companyName: claim.companyName,
        supplierId: claim.supplierId,
        ticketNumber: claim.oemTicketNumber,
        sentDate: claim.sentDate,
        receivedDate: claim.receivedDate,
        oemApprovalStatus: claim.approvalOutcome,
        replacementSerialNumber: claim.replacementSerialNumber,
        creditNoteReference: claim.settlementReference,
        proRataAmount: claim.proRata?.customerPayable,
        companyRemarks: claim.oemRemarks,
        claimDocumentGeneratedAt: claim.claimDocumentGeneratedAt ?? current?.claimDocumentGeneratedAt,
    }));
    return { claim };
}

type ExpiryOverride = { guaranteeEndDate: string; warrantyEndDate: string } | undefined;

function counterSwap(books: Books, input: Input) {
    const claim = find(books, 'warrantyClaims', input.claimId, 'Warranty claim');
    const productTypes = books.get('productTypes');
    const result = applyCounterSwapTransition({
        claim,
        replacementInventoryId: text(input.replacementInventoryId),
        inventory: books.get('inventory'),
        warrantyLogs: books.get('warrantyLogs'),
        getProductName: id => getProductName(productTypes, id),
        userRole: books.role,
        overrideExpiry: input.overrideExpiry as ExpiryOverride,
        nowIso: books.nowIso,
    });
    if (result.ok === false) fail(result.error);
    if (result.idempotent) return { claim: result.updatedClaim, idempotent: true };

    books.set('inventory', result.updatedInventory);
    if (result.inventoryLog) {
        books.set('inventoryLogs', prependInventoryLogs(books.get('inventoryLogs'), [result.inventoryLog], books.nowIso));
    }
    books.set('warrantyLogs', result.updatedWarrantyLogs);
    books.update('warrantyClaims', claim.id, () => result.updatedClaim);
    syncJobClaim(books, claim.linkedServiceJobId, () => ({
        claimId: claim.id,
        replacementSerialNumber: result.updatedClaim.replacementSerialNumber,
    }));
    books.audit({
        action: 'UPDATE',
        entityType: 'WarrantyClaim',
        entityId: claim.id,
        details: `Counter swap completed: ${claim.originalSerialNumber} -> ${result.updatedClaim.replacementSerialNumber}`,
    });
    return { claim: result.updatedClaim, idempotent: false };
}

function completeProRataSale(books: Books, input: Input) {
    const claim = find(books, 'warrantyClaims', input.claimId, 'Warranty claim');
    const transaction = find(books, 'transactions', input.transactionId, 'Invoice');
    if (claim.replacementSerialNumber || (claim.proRata?.transactionId && claim.proRata.transactionId !== transaction.id)) {
        fail(`Claim ${claim.id} was already completed; invoice ${transaction.id} was not linked to it.`, 'already_completed');
    }
    const { updatedClaim, updatedWarrantyLogs } = applyProRataSaleCompletion({
        claim,
        transactionId: transaction.id,
        replacementInventoryId: text(input.replacementInventoryId) || undefined,
        replacementSerialNumber: text(input.replacementSerialNumber) || undefined,
        warrantyLogs: books.get('warrantyLogs'),
        userRole: books.role,
        overrideExpiry: input.overrideExpiry as ExpiryOverride,
        nowIso: books.nowIso,
    });
    books.set('warrantyLogs', updatedWarrantyLogs);
    books.update('warrantyClaims', claim.id, () => updatedClaim);
    return { claim: updatedClaim };
}

/** The claim an OEM settlement belongs to; a settled one can never be settled twice. */
function openOemClaim(books: Books, claimId: unknown): WarrantyClaim {
    const claim = find(books, 'warrantyClaims', claimId, 'Warranty claim');
    if (claim.settlement) fail('This OEM claim has already been settled.', 'already_settled');
    return claim;
}

function reconcileOemStock(books: Books, input: Input) {
    const claim = openOemClaim(books, input.claimId);
    const serial = normalizeSerial(text(input.incomingSerialNumber));
    if (!serial) fail('Incoming replacement serial number is required.');
    const receivedDate = text(input.receivedDate) || books.nowIso;
    const { inventory, inventoryLogs } = applyAddStock({
        inventory: books.get('inventory'),
        inventoryLogs: books.get('inventoryLogs'),
        productTypes: books.get('productTypes'),
    }, {
        firmId: sharedInventoryFirmId(),
        productTypeId: text(input.productTypeId),
        supplierId: text(input.supplierId) || claim.supplierId,
        type: 'New',
        serialNumber: serial,
        purchaseDate: receivedDate,
        purchasePrice: input.purchasePrice as number,
        mrp: input.mrp as number,
        stock: 1,
    }, { reason: `OEM Warranty Replacement (${claim.id})`, referenceId: claim.id }, books.nowIso);
    books.apply({ inventory, inventoryLogs });

    const reference = text(input.referenceNumber) || `OEM-STK-${serial}`;
    const remarks = text(input.oemRemarks) || undefined;
    const updated: WarrantyClaim = {
        ...claim,
        status: 'Settled',
        updatedAt: books.nowIso,
        receivedDate,
        approvalOutcome: 'Approved - Replacement',
        oemRemarks: remarks ?? claim.oemRemarks,
        settlementReference: reference,
        settlement: {
            type: 'OEM Stock Replacement',
            date: receivedDate,
            referenceNumber: reference,
            restockedSerialNumber: serial,
            notes: remarks,
        },
    };
    books.update('warrantyClaims', claim.id, () => updated);
    books.audit({
        action: 'UPDATE',
        entityType: 'WarrantyClaim',
        entityId: claim.id,
        details: `OEM replacement battery ${serial} restocked to settle ${claim.id}`,
    });
    return { claim: updated };
}

function reconcileOemCredit(books: Books, input: Input) {
    const claim = openOemClaim(books, input.claimId);
    const amount = money(input.amount);
    if (!(amount > 0)) fail('Credit note amount must be greater than zero.');
    const receivedDate = text(input.receivedDate) || books.nowIso;
    const creditNote = text(input.creditNoteNumber);
    const remarks = text(input.oemRemarks) || undefined;
    const voucher: PaymentVoucher = {
        id: newVoucherId(),
        date: receivedDate,
        type: 'Receipt',
        firmId: text(input.firmId) || books.defaultFirmId(),
        partyType: 'Supplier',
        partyId: text(input.supplierId) || claim.supplierId,
        partyName: text(input.supplierName),
        amount,
        method: input.method as PaymentVoucher['method'],
        referenceNumber: creditNote || claim.oemTicketNumber || claim.id,
        notes: `OEM Warranty Credit Note for ${claim.id} (SN: ${claim.originalSerialNumber})${remarks ? ` — ${remarks}` : ''}`,
    };
    books.set('paymentVouchers', [voucher, ...books.get('paymentVouchers')]);

    const reference = `${creditNote || 'CN'} (${voucher.id})`;
    const updated: WarrantyClaim = {
        ...claim,
        status: 'Settled',
        updatedAt: books.nowIso,
        receivedDate,
        approvalOutcome: 'Approved - Credit Note',
        oemRemarks: remarks ?? claim.oemRemarks,
        settlementReference: reference,
        settlement: {
            type: 'Supplier Credit Note',
            date: receivedDate,
            referenceNumber: creditNote || voucher.id,
            amount,
            voucherId: voucher.id,
            notes: remarks,
        },
    };
    books.update('warrantyClaims', claim.id, () => updated);
    books.audit({
        action: 'UPDATE',
        entityType: 'WarrantyClaim',
        entityId: claim.id,
        details: `OEM supplier credit note ${reference} (₹${amount}) settled ${claim.id}`,
    });
    return { claim: updated, voucher };
}

const VALID_VOUCHER_TYPES = new Set<PaymentVoucher['type']>(['Receipt', 'Payment', 'Contra']);
const VALID_PAYMENT_METHODS = new Set<PaymentVoucher['method']>(['Cash', 'Card', 'UPI', 'Bank Transfer', 'Cheque']);
const VALID_ALLOCATION_TYPES = new Set<VoucherAllocation['type']>(['Against Bill', 'Advance', 'On Account']);

function validateVoucherAllocations(
    voucher: Pick<PaymentVoucher, 'type' | 'amount'>,
    rawAllocations: unknown,
    transactions: readonly Transaction[],
    purchases: readonly Purchase[],
    existingVouchers: readonly PaymentVoucher[],
    excludeVoucherId?: string,
): {
    allocations?: VoucherAllocation[];
    affectedSaleIds: Set<string>;
    affectedPurchaseIds: Set<string>;
} {
    const affectedSaleIds = new Set<string>();
    const affectedPurchaseIds = new Set<string>();

    if (rawAllocations === undefined || rawAllocations === null) {
        return { allocations: undefined, affectedSaleIds, affectedPurchaseIds };
    }
    if (!Array.isArray(rawAllocations)) {
        fail('Voucher allocations must be an array.');
    }
    if (rawAllocations.length === 0) {
        return { allocations: undefined, affectedSaleIds, affectedPurchaseIds };
    }

    const normalized: VoucherAllocation[] = [];
    const claimedByBill = new Map<string, number>();
    let totalAllocated = 0;

    for (const item of rawAllocations) {
        const alloc = record<Record<string, unknown>>(item, 'Invalid voucher allocation entry.');
        const allocType = text(alloc.type) as VoucherAllocation['type'];
        if (!VALID_ALLOCATION_TYPES.has(allocType)) {
            fail(`Invalid allocation type "${String(alloc.type)}".`);
        }
        const amount = roundPaise(Number(alloc.amount));
        if (!Number.isFinite(amount) || amount <= 0) {
            fail('Allocation amount must be greater than zero.');
        }
        totalAllocated = roundPaise(totalAllocated + amount);

        if (allocType === 'Against Bill') {
            if (voucher.type === 'Contra') {
                fail('Contra vouchers cannot be allocated against bills.');
            }
            const expectedBillType: 'Sale' | 'Purchase' = voucher.type === 'Receipt' ? 'Sale' : 'Purchase';
            const rawBillType = text(alloc.billType);
            if (rawBillType && rawBillType !== expectedBillType) {
                fail(`${voucher.type} vouchers can only be allocated against ${expectedBillType} bills.`);
            }
            const billId = text(alloc.billId);
            if (!billId) {
                fail('Bill ID is required for Against Bill allocations.');
            }

            if (expectedBillType === 'Sale') {
                const tx = transactions.find(t => t.id === billId);
                if (!tx) fail(`Invoice "${billId}" not found.`, 'not_found');
                if ((tx.status !== 'Paid' && tx.status !== 'Due') || tx.type === 'Return') {
                    fail(`Invoice ${tx.invoiceNumber || tx.id} cannot be settled with a receipt.`);
                }
                const remaining = computeSaleRemainingBalance(tx, existingVouchers, excludeVoucherId);
                const billKey = `Sale:${tx.id}`;
                const nextClaimed = roundPaise((claimedByBill.get(billKey) ?? 0) + amount);
                if (nextClaimed > remaining + 0.005) {
                    fail(
                        `Allocation of ₹${nextClaimed.toFixed(2)} exceeds remaining balance of ₹${remaining.toFixed(2)} on invoice ${tx.invoiceNumber || tx.id}.`
                    );
                }
                claimedByBill.set(billKey, nextClaimed);
                affectedSaleIds.add(tx.id);
                normalized.push({
                    type: 'Against Bill',
                    billType: 'Sale',
                    billId: tx.id,
                    billNumber: text(alloc.billNumber) || tx.invoiceNumber || tx.id,
                    amount,
                });
            } else {
                const purchase = purchases.find(p => p.id === billId);
                if (!purchase) fail(`Purchase bill "${billId}" not found.`, 'not_found');
                const remaining = computePurchaseRemainingBalance(purchase, existingVouchers, excludeVoucherId);
                const billKey = `Purchase:${purchase.id}`;
                const nextClaimed = roundPaise((claimedByBill.get(billKey) ?? 0) + amount);
                if (nextClaimed > remaining + 0.005) {
                    fail(
                        `Allocation of ₹${nextClaimed.toFixed(2)} exceeds remaining balance of ₹${remaining.toFixed(2)} on purchase ${purchase.supplierInvoiceNumber || purchase.id}.`
                    );
                }
                claimedByBill.set(billKey, nextClaimed);
                affectedPurchaseIds.add(purchase.id);
                normalized.push({
                    type: 'Against Bill',
                    billType: 'Purchase',
                    billId: purchase.id,
                    billNumber: text(alloc.billNumber) || purchase.supplierInvoiceNumber || purchase.id,
                    amount,
                });
            }
        } else {
            normalized.push({
                type: allocType,
                amount,
            });
        }
    }

    if (totalAllocated > roundPaise(voucher.amount) + 0.005) {
        fail(
            `Total allocated amount (₹${totalAllocated.toFixed(2)}) cannot exceed voucher amount (₹${roundPaise(voucher.amount).toFixed(2)}).`
        );
    }

    return { allocations: normalized, affectedSaleIds, affectedPurchaseIds };
}

function reconcileAllocatedBillStatuses(
    books: Books,
    affectedSaleIds: ReadonlySet<string>,
    affectedPurchaseIds: ReadonlySet<string>,
    nextVouchers: readonly PaymentVoucher[],
): void {
    if (affectedSaleIds.size > 0) {
        const currentTransactions = books.get('transactions');
        let txChanged = false;
        const nextTransactions = currentTransactions.map(tx => {
            if (!affectedSaleIds.has(tx.id)) return tx;
            const nextStatus = deriveSaleStatus(tx, nextVouchers);
            if (nextStatus === tx.status) return tx;
            txChanged = true;
            return { ...tx, status: nextStatus };
        });
        if (txChanged) {
            books.setSettlementStatuses('transactions', nextTransactions);
        }
    }

    if (affectedPurchaseIds.size > 0) {
        const currentPurchases = books.get('purchases');
        let purchaseChanged = false;
        const nextPurchases = currentPurchases.map(p => {
            if (!affectedPurchaseIds.has(p.id)) return p;
            const nextStatus = derivePurchasePaymentStatus(p, nextVouchers);
            if (nextStatus === p.paymentStatus) return p;
            purchaseChanged = true;
            return { ...p, paymentStatus: nextStatus };
        });
        if (purchaseChanged) {
            books.setSettlementStatuses('purchases', nextPurchases);
        }
    }
}

function recordPaymentVoucher(books: Books, input: Input) {
    const raw = record<Record<string, unknown>>(input.voucher ?? input, 'Voucher payload is required.');
    const type = text(raw.type) as PaymentVoucher['type'];
    if (!VALID_VOUCHER_TYPES.has(type)) {
        fail('Voucher type must be Receipt, Payment, or Contra.');
    }
    const amount = roundPaise(Number(raw.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
        fail('Voucher amount must be greater than zero.');
    }
    const date = text(raw.date);
    if (!date) fail('Voucher date is required.');
    const method = (text(raw.method) || 'Cash') as PaymentVoucher['method'];
    if (!VALID_PAYMENT_METHODS.has(method)) {
        fail(`Unsupported payment method "${String(raw.method)}".`);
    }
    const partyName = text(raw.partyName);
    if (!partyName && type !== 'Contra') {
        fail('Party name is required.');
    }

    const existingVouchers = books.get('paymentVouchers');
    const transactions = books.get('transactions');
    const purchases = books.get('purchases');

    const { allocations, affectedSaleIds, affectedPurchaseIds } = validateVoucherAllocations(
        { type, amount },
        raw.allocations,
        transactions,
        purchases,
        existingVouchers,
    );

    const partyTypeRaw = text(raw.partyType);
    const partyType: PaymentVoucher['partyType'] =
        partyTypeRaw === 'Customer' || partyTypeRaw === 'Supplier'
            ? partyTypeRaw
            : undefined;

    const voucher: PaymentVoucher = {
        id: newVoucherId(),
        date,
        type,
        firmId: text(raw.firmId) || books.defaultFirmId(),
        ...(partyType ? { partyType } : {}),
        ...(text(raw.partyId) ? { partyId: text(raw.partyId) } : {}),
        partyName: partyName || 'Internal Transfer',
        amount,
        method,
        ...(text(raw.referenceNumber) ? { referenceNumber: text(raw.referenceNumber) } : {}),
        ...(text(raw.notes) ? { notes: text(raw.notes) } : {}),
        ...(allocations ? { allocations } : {}),
    };

    const nextVouchers = [voucher, ...existingVouchers];
    books.set('paymentVouchers', nextVouchers);
    reconcileAllocatedBillStatuses(books, affectedSaleIds, affectedPurchaseIds, nextVouchers);

    const allocSummary = allocations ? ` [${formatVoucherAllocationSummary(voucher)}]` : '';
    books.audit({
        action: 'CREATE',
        entityType: 'PaymentVoucher',
        entityId: voucher.id,
        details: `Recorded ${voucher.type} voucher ${voucher.id} for ${voucher.partyName} of ₹${voucher.amount.toFixed(2)} via ${voucher.method}${allocSummary}`,
    });

    return { voucher };
}

function deletePaymentVoucher(books: Books, input: Input) {
    const voucherId = text(input.voucherId ?? input.id);
    if (!voucherId) fail('Voucher ID is required.');
    const existingVouchers = books.get('paymentVouchers');
    const voucher = existingVouchers.find(v => v.id === voucherId);
    if (!voucher) fail('Payment voucher not found.', 'not_found');
    if (isStandbyDepositVoucher(voucher)) {
        fail('Standby deposit vouchers are managed from the service job and cannot be deleted here.');
    }

    const nextVouchers = existingVouchers.filter(v => v.id !== voucherId);
    books.set('paymentVouchers', nextVouchers);

    const affectedSaleIds = new Set<string>();
    const affectedPurchaseIds = new Set<string>();
    for (const alloc of voucher.allocations ?? []) {
        if (alloc.type !== 'Against Bill' || !alloc.billId) continue;
        if (alloc.billType === 'Sale') affectedSaleIds.add(alloc.billId);
        else if (alloc.billType === 'Purchase') affectedPurchaseIds.add(alloc.billId);
    }
    reconcileAllocatedBillStatuses(books, affectedSaleIds, affectedPurchaseIds, nextVouchers);

    books.audit({
        action: 'DELETE',
        entityType: 'PaymentVoucher',
        entityId: voucher.id,
        details: `Deleted ${voucher.type} voucher ${voucher.id} for ${voucher.partyName} of ₹${voucher.amount.toFixed(2)}`,
        snapshot: JSON.stringify(voucher),
    });

    return { deletedId: voucher.id, voucher };
}

function logReminder(books: Books, input: Input) {
    const customerId = text(input.customerId);
    if (!customerId) fail('Customer is required.');
    const reminder: ReminderLog = {
        id: `REM-${uniqueSuffix()}`,
        customerId,
        transactionId: text(input.transactionId) || undefined,
        sentAt: books.nowIso,
        amountDue: money(input.amountDue),
        channel: input.channel === 'web_share' ? 'web_share' : 'whatsapp',
        sentByRole: books.role,
    };
    books.set('reminderLogs', appendReminderLog(books.get('reminderLogs'), reminder));
    return { reminder };
}

interface Workflow {
    run: (books: Books, input: Input) => Record<string, unknown>;
    admin?: boolean;
}

const WORKFLOWS = new Map<string, Workflow>(Object.entries({
    'cancel-transaction': { run: cancelTransaction },
    'restore-snapshot': { run: restoreSnapshot, admin: true },
    'add-service-job': { run: addServiceJob },
    'assign-standby': { run: assignStandby },
    'settle-standby': { run: settleStandby },
    'deliver-service-job': { run: deliverServiceJob },
    'add-standby-battery': { run: addStandbyBattery },
    'update-standby-battery': { run: updateStandbyBattery },
    'create-warranty-claim': { run: createWarrantyClaim },
    'update-warranty-claim': { run: updateWarrantyClaim },
    'counter-swap': { run: counterSwap },
    'complete-pro-rata-sale': { run: completeProRataSale },
    'reconcile-oem-stock': { run: reconcileOemStock, admin: true },
    'reconcile-oem-credit': { run: reconcileOemCredit, admin: true },
    'record-payment-voucher': { run: recordPaymentVoucher, admin: true },
    'delete-payment-voucher': { run: deletePaymentVoucher, admin: true },
    'log-reminder': { run: logReminder },
} satisfies Record<string, Workflow>));

export function getWorkflow(name: string): Workflow | undefined {
    return WORKFLOWS.get(name);
}

export function runWorkflow(db: DbStore, workflow: Workflow, input: Input, actor: CheckoutActor): WorkflowResult {
    return db.runImmediateTransaction(() => {
        const books = new Books(db, actor);
        const extra = workflow.run(books, input);
        const collections: Record<string, unknown> = {};
        const versions: Record<string, number> = {};
        for (const key of books.touched) {
            const stored = db.getData(key);
            if (!stored) continue;
            collections[key] = stored.value;
            versions[key] = stored.version;
        }
        return { ok: true, ...extra, collections, versions, auditId: books.auditId };
    });
}
