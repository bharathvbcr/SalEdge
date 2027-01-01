import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CustomerMaster, Firm, PaymentVoucher, Purchase, Supplier, Transaction } from '../types.js';
import {
    autoAllocateFifo,
    computePurchaseRemainingBalance,
    computeSaleRemainingBalance,
    derivePurchasePaymentStatus,
    deriveSaleStatus,
    formatVoucherAllocationSummary,
    getOpenBillsForParty,
} from '../utils/voucherAllocations.js';
import { computeTransactionBalanceDue } from '../utils/transactionStatus.js';
import { computePayablesAging, computeReceivablesAging } from '../utils/reports.js';
import { computeCustomerOverdueMeta } from '../utils/reminderLogs.js';
import { outstandingOpening } from '../utils/openingBalance.js';
import { computeCashMovements } from '../utils/cashLedger.js';
import { computeCustomerStatement, computeSupplierStatement } from '../utils/partyLedger.js';
import { buildPaymentReceiptWhatsAppMessage, DEFAULT_WHATSAPP_TEMPLATES } from '../utils/whatsappShare.js';
import { createPaymentReceiptPdf } from '../utils/documentPdf.js';
import { buildTallyPrimeXml } from '../server/services/exports/tallyXml.js';
import { getWorkflow, runWorkflow } from '../server/services/workflows.js';
import { PeriodLockedError } from '../server/services/periodLocks.js';
import { DomainValidationError } from '../utils/domainCommands.js';

function makeSale(overrides: Partial<Transaction> = {}): Transaction {
    return {
        id: 'TX-1',
        invoiceNumber: 'INV-101',
        firmId: 'FIRM001',
        date: '2026-03-01T10:00:00.000Z',
        paymentDueDate: '2026-03-05',
        type: 'Sale',
        customerId: 'CUST-1',
        customerName: 'Asha Traders',
        customerPhone: '9876543210',
        items: [],
        subtotal: 1000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 0,
        total: 1000,
        payments: [],
        status: 'Due',
        ...overrides,
    };
}

function makePurchase(overrides: Partial<Purchase> = {}): Purchase {
    return {
        id: 'PUR-1',
        firmId: 'FIRM001',
        supplierId: 'SUP-1',
        supplierInvoiceNumber: 'SUP-INV-01',
        date: '2026-03-01',
        entryDate: '2026-03-01',
        items: [],
        subtotal: 2000,
        totalTax: 0,
        totalAmount: 2000,
        status: 'Received',
        paymentStatus: 'Due',
        paidAmount: 0,
        ...overrides,
    };
}

const SAMPLE_FIRM: Firm = {
    id: 'FIRM001',
    shopDetails: {
        name: 'SalEdge Battery Hub',
        address: '12 MG Road, Pune',
        phone: '9876500000',
        email: 'billing@saledge.test',
        gstin: '27ABCDE1234F1Z5',
        stateCode: '27',
    },
    financials: {
        currencySymbol: '₹',
        gstRate: 28,
        taxRegime: 'Regular',
    },
};

describe('Bill-by-bill voucher allocation helpers', () => {
    it('lists open bills oldest-first and auto-allocates FIFO with Advance/On Account remainder', () => {
        const txNewer = makeSale({ id: 'TX-2', invoiceNumber: 'INV-102', date: '2026-03-10T10:00:00.000Z', total: 1500 });
        const txOlder = makeSale({ id: 'TX-1', invoiceNumber: 'INV-101', date: '2026-03-02T10:00:00.000Z', total: 1000, payments: [{ method: 'Cash', amount: 200 }] });
        const txPaid = makeSale({ id: 'TX-3', invoiceNumber: 'INV-103', date: '2026-03-01T10:00:00.000Z', total: 500, payments: [{ method: 'Cash', amount: 500 }], status: 'Paid' });

        const open = getOpenBillsForParty({
            partyType: 'Customer',
            partyId: 'CUST-1',
            transactions: [txNewer, txOlder, txPaid],
            purchases: [],
            paymentVouchers: [],
        });

        assert.equal(open.length, 2);
        assert.equal(open[0].billId, 'TX-1');
        assert.equal(open[0].remainingBalance, 800);
        assert.equal(open[1].billId, 'TX-2');
        assert.equal(open[1].remainingBalance, 1500);

        const fifo = autoAllocateFifo(2600, open, 'Advance');
        assert.deepEqual(fifo, [
            { type: 'Against Bill', billType: 'Sale', billId: 'TX-1', billNumber: 'INV-101', amount: 800 },
            { type: 'Against Bill', billType: 'Sale', billId: 'TX-2', billNumber: 'INV-102', amount: 1500 },
            { type: 'Advance', amount: 300 },
        ]);
    });

    it('subtracts allocated voucher amounts in balance, aging, overdue, and opening balance helpers', () => {
        const tx1 = makeSale({ id: 'TX-1', invoiceNumber: 'INV-101', total: 1000, payments: [{ method: 'Cash', amount: 200 }], status: 'Due' });
        const tx2 = makeSale({ id: 'TX-2', invoiceNumber: 'INV-102', total: 1500, payments: [], status: 'Due' });
        const pur1 = makePurchase({ id: 'PUR-1', totalAmount: 2000, paidAmount: 500, paymentStatus: 'Partial' });

        const customerVoucher: PaymentVoucher = {
            id: 'VCH-1',
            date: '2026-03-15',
            type: 'Receipt',
            firmId: 'FIRM001',
            partyType: 'Customer',
            partyId: 'CUST-1',
            partyName: 'Asha Traders',
            amount: 1400,
            method: 'UPI',
            allocations: [
                { type: 'Against Bill', billType: 'Sale', billId: 'TX-1', billNumber: 'INV-101', amount: 800 },
                { type: 'Against Bill', billType: 'Sale', billId: 'TX-2', billNumber: 'INV-102', amount: 500 },
                { type: 'On Account', amount: 100 },
            ],
        };
        const supplierVoucher: PaymentVoucher = {
            id: 'VCH-2',
            date: '2026-03-16',
            type: 'Payment',
            firmId: 'FIRM001',
            partyType: 'Supplier',
            partyId: 'SUP-1',
            partyName: 'Exide Distributors',
            amount: 700,
            method: 'Bank Transfer',
            allocations: [
                { type: 'Against Bill', billType: 'Purchase', billId: 'PUR-1', billNumber: 'SUP-INV-01', amount: 700 },
            ],
        };

        assert.equal(computeSaleRemainingBalance(tx1, [customerVoucher]), 0);
        assert.equal(computeSaleRemainingBalance(tx2, [customerVoucher]), 1000);
        assert.equal(computeTransactionBalanceDue(tx1, [customerVoucher]), 0);
        assert.equal(computeTransactionBalanceDue(tx2, [customerVoucher]), 1000);
        assert.equal(deriveSaleStatus(tx1, [customerVoucher]), 'Paid');
        assert.equal(deriveSaleStatus(tx2, [customerVoucher]), 'Due');

        assert.equal(computePurchaseRemainingBalance(pur1, [supplierVoucher]), 800);
        assert.equal(derivePurchasePaymentStatus(pur1, [supplierVoucher]), 'Partial');

        // Opening balance only reduced by the ₹100 On Account portion, not the ₹1300 allocated against bills
        const customerMaster: CustomerMaster = {
            id: 'CUST-1',
            name: 'Asha Traders',
            phone: '9876543210',
            createdAt: '2026-01-01',
            updatedAt: '2026-01-01',
            openingBalance: 500,
            openingBalanceDate: '2026-01-01',
        };
        assert.equal(outstandingOpening(customerMaster, 'Customer', [customerVoucher]), 400);

        const refDate = new Date('2026-03-20T00:00:00.000Z');
        const recvAging = computeReceivablesAging([tx1, tx2], [customerMaster], [customerVoucher], refDate);
        // tx1 = 0, tx2 = 1000, opening = 400 -> total 1400
        assert.equal(recvAging.aging.total.amount, 1400);

        const payAging = computePayablesAging(
            [pur1],
            [{ id: 'SUP-1', name: 'Exide Distributors' }],
            [supplierVoucher],
            refDate,
        );
        assert.equal(payAging.aging.total.amount, 800);

        const overdueMeta = computeCustomerOverdueMeta(
            { transactionIds: ['TX-1', 'TX-2'], totalDue: 1400 },
            [tx1, tx2],
            refDate.getTime(),
            [customerVoucher],
        );
        assert.equal(overdueMeta.dueInvoiceCount, 1);
        assert.equal(overdueMeta.oldestDueTransactionId, 'TX-2');
    });

    it('preserves exact cash/bank and party ledger balances with zero double-counting', () => {
        const tx = makeSale({
            id: 'TX-1',
            invoiceNumber: 'INV-101',
            total: 2000,
            payments: [{ method: 'Cash', amount: 500 }],
            status: 'Paid', // Settled by voucher below
        });
        const receipt: PaymentVoucher = {
            id: 'VCH-R1',
            date: '2026-03-10',
            type: 'Receipt',
            firmId: 'FIRM001',
            partyType: 'Customer',
            partyId: 'CUST-1',
            partyName: 'Asha Traders',
            amount: 1500,
            method: 'UPI',
            allocations: [{ type: 'Against Bill', billType: 'Sale', billId: 'TX-1', billNumber: 'INV-101', amount: 1500 }],
        };
        const purchase = makePurchase({
            id: 'PUR-1',
            totalAmount: 3000,
            paidAmount: 1000,
            paymentMethod: 'Cash',
            paymentStatus: 'Paid', // Settled by voucher below
        });
        const payment: PaymentVoucher = {
            id: 'VCH-P1',
            date: '2026-03-12',
            type: 'Payment',
            firmId: 'FIRM001',
            partyType: 'Supplier',
            partyId: 'SUP-1',
            partyName: 'Exide Distributors',
            amount: 2000,
            method: 'Bank Transfer',
            allocations: [{ type: 'Against Bill', billType: 'Purchase', billId: 'PUR-1', billNumber: 'SUP-INV-01', amount: 2000 }],
        };

        const cash = computeCashMovements([tx], [], [purchase], [receipt, payment]);
        // Cash: +500 (sale POS) - 1000 (purchase POP) = -500
        // Bank: +1500 (receipt UPI) - 2000 (payment Bank Transfer) = -500
        assert.equal(cash.cashBalance, -500);
        assert.equal(cash.bankBalance, -500);

        const custStmt = computeCustomerStatement({
            customerId: 'CUST-1',
            customerName: 'Asha Traders',
            transactions: [tx],
            paymentVouchers: [receipt],
        });
        assert.equal(custStmt.closingBalance, 0);

        const supplier: Supplier = {
            id: 'SUP-1',
            name: 'Exide Distributors',
            contactPerson: 'Vikram',
            phone: '9876543211',
            email: '',
            gstin: '',
            address: '',
        };
        const supStmt = computeSupplierStatement({
            supplier,
            purchases: [purchase],
            paymentVouchers: [payment],
        });
        assert.equal(supStmt.closingBalance, 0);
    });
});

describe('Atomic payment voucher workflows (SQLite integration)', () => {
    let tmpDir: string;
    let db: import('../server/db.js').DbStore;
    const adminActor = { userId: 1, username: 'owner', role: 'admin' as const };

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-vch-test-'));
        const { createDb } = await import('../server/db.js');
        db = createDb({ dataDir: tmpDir });
        db.init();
    });

    after(() => {
        db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('settles customer invoices atomically, rejects over-allocation, and reverts cleanly on delete & restore', () => {
        const tx1 = makeSale({ id: 'TX-A', invoiceNumber: 'INV-A', total: 1000, status: 'Due' });
        const tx2 = makeSale({ id: 'TX-B', invoiceNumber: 'INV-B', total: 1500, status: 'Due' });
        const txUnrelated = makeSale({ id: 'TX-C', invoiceNumber: 'INV-C', total: 700, status: 'Due' });
        db.setData('transactions', [tx1, tx2, txUnrelated]);
        db.setData('purchases', []);
        db.setData('paymentVouchers', []);

        const recordWf = getWorkflow('record-payment-voucher')!;
        const deleteWf = getWorkflow('delete-payment-voucher')!;
        const restoreWf = getWorkflow('restore-snapshot')!;
        assert.equal(recordWf.admin, true);
        assert.equal(deleteWf.admin, true);

        // Over-allocation must be rejected atomically
        assert.throws(() => {
            runWorkflow(db, recordWf, {
                voucher: {
                    date: '2026-03-20',
                    type: 'Receipt',
                    firmId: 'FIRM001',
                    partyType: 'Customer',
                    partyId: 'CUST-1',
                    partyName: 'Asha Traders',
                    amount: 1200,
                    method: 'UPI',
                    allocations: [
                        { type: 'Against Bill', billType: 'Sale', billId: 'TX-A', amount: 1200 },
                    ],
                },
            }, adminActor);
        }, DomainValidationError);

        // Record valid multi-bill receipt + Advance
        const recResult = runWorkflow(db, recordWf, {
            voucher: {
                date: '2026-03-20',
                type: 'Receipt',
                firmId: 'FIRM001',
                partyType: 'Customer',
                partyId: 'CUST-1',
                partyName: 'Asha Traders',
                amount: 2000,
                method: 'UPI',
                referenceNumber: 'UTR-100',
                allocations: [
                    { type: 'Against Bill', billType: 'Sale', billId: 'TX-A', amount: 1000 },
                    { type: 'Against Bill', billType: 'Sale', billId: 'TX-B', amount: 600 },
                    { type: 'Advance', amount: 400 },
                ],
            },
        }, adminActor);

        const savedVoucher = recResult.voucher as PaymentVoucher;
        assert.ok(savedVoucher.id.startsWith('VCH'));
        const afterTx = db.getData<Transaction[]>('transactions')!.value;
        assert.equal(afterTx.find(t => t.id === 'TX-A')!.status, 'Paid');
        assert.equal(afterTx.find(t => t.id === 'TX-A')!.payments.length, 0); // never mutated
        assert.equal(afterTx.find(t => t.id === 'TX-B')!.status, 'Due');
        assert.equal(afterTx.find(t => t.id === 'TX-C')!.status, 'Due');

        // Delete voucher atomically reverts TX-A back to Due
        const delResult = runWorkflow(db, deleteWf, { voucherId: savedVoucher.id }, adminActor);
        assert.ok(delResult.auditId);
        const revertedTx = db.getData<Transaction[]>('transactions')!.value;
        assert.equal(revertedTx.find(t => t.id === 'TX-A')!.status, 'Due');
        assert.equal(revertedTx.find(t => t.id === 'TX-B')!.status, 'Due');
        assert.equal(revertedTx.find(t => t.id === 'TX-C')!.status, 'Due');
        assert.equal(db.getData<PaymentVoucher[]>('paymentVouchers')!.value.length, 0);

        // Restore from audit snapshot re-applies bill status atomically
        runWorkflow(db, restoreWf, { auditId: delResult.auditId }, adminActor);
        const restoredTx = db.getData<Transaction[]>('transactions')!.value;
        assert.equal(restoredTx.find(t => t.id === 'TX-A')!.status, 'Paid');
        assert.equal(db.getData<PaymentVoucher[]>('paymentVouchers')!.value.length, 1);
    });

    it('settles supplier purchases atomically and enforces closed-period locks', () => {
        const purDue = makePurchase({ id: 'PUR-A', totalAmount: 1000, paidAmount: 0, paymentStatus: 'Due' });
        const purPartial = makePurchase({ id: 'PUR-B', totalAmount: 2000, paidAmount: 500, paymentStatus: 'Partial' });
        db.setData('transactions', []);
        db.setData('purchases', [purDue, purPartial]);
        db.setData('paymentVouchers', []);

        const recordWf = getWorkflow('record-payment-voucher')!;
        const deleteWf = getWorkflow('delete-payment-voucher')!;

        const res = runWorkflow(db, recordWf, {
            voucher: {
                date: '2026-04-05',
                type: 'Payment',
                firmId: 'FIRM001',
                partyType: 'Supplier',
                partyId: 'SUP-1',
                partyName: 'Exide Distributors',
                amount: 1800,
                method: 'Bank Transfer',
                allocations: [
                    { type: 'Against Bill', billType: 'Purchase', billId: 'PUR-A', amount: 1000 },
                    { type: 'Against Bill', billType: 'Purchase', billId: 'PUR-B', amount: 800 },
                ],
            },
        }, adminActor);

        const v = res.voucher as PaymentVoucher;
        const afterPur = db.getData<Purchase[]>('purchases')!.value;
        assert.equal(afterPur.find(p => p.id === 'PUR-A')!.paymentStatus, 'Paid');
        assert.equal(afterPur.find(p => p.id === 'PUR-A')!.paidAmount, 0); // never mutated
        assert.equal(afterPur.find(p => p.id === 'PUR-B')!.paymentStatus, 'Partial');
        assert.equal(afterPur.find(p => p.id === 'PUR-B')!.paidAmount, 500);

        // Lock April 2026 via daily close
        db.upsertPeriodCloseWithAudit({
            periodType: 'daily',
            periodKey: '2026-04-05',
            firmId: 'FIRM001',
            snapshot: {},
            expectedCash: 0,
            countedCash: 0,
            countedUpi: 0,
            countedCard: 0,
            variance: 0,
            closedByUsername: 'owner',
        }, ({ row }) => ({
            userId: 1,
            username: 'owner',
            role: 'admin',
            action: 'create',
            entityType: 'PeriodClose',
            entityId: row.id,
            summary: 'Closed 2026-04-05',
        }));

        assert.throws(() => {
            runWorkflow(db, deleteWf, { voucherId: v.id }, adminActor);
        }, PeriodLockedError);
    });
});

describe('Payment receipt PDF, WhatsApp message, and Tally XML export', () => {
    const voucher: PaymentVoucher = {
        id: 'VCH-2026-009',
        date: '2026-03-25',
        type: 'Receipt',
        firmId: 'FIRM001',
        partyType: 'Customer',
        partyId: 'CUST-1',
        partyName: 'Asha Traders',
        amount: 1500,
        method: 'UPI',
        referenceNumber: 'UTR-9988',
        notes: 'Received in full',
        allocations: [
            { type: 'Against Bill', billType: 'Sale', billId: 'TX-1', billNumber: 'INV-101', amount: 1200 },
            { type: 'Advance', amount: 300 },
        ],
    };

    it('generates a valid payment receipt PDF and WhatsApp receipt message', async () => {
        const result = createPaymentReceiptPdf(voucher, SAMPLE_FIRM, { partyPhone: '9876543210' });
        assert.ok(result.filename.endsWith('.pdf'));
        assert.ok(result.filename.includes('receipt-vch-2026-009'));
        const bytes = await result.file.arrayBuffer();
        assert.ok(bytes.byteLength > 500);

        const msgEn = buildPaymentReceiptWhatsAppMessage(voucher, SAMPLE_FIRM, DEFAULT_WHATSAPP_TEMPLATES.english);
        assert.match(msgEn, /Asha Traders/);
        assert.match(msgEn, /VCH-2026-009/);
        assert.match(msgEn, /INV-101/);
        assert.match(msgEn, /Advance/);
        assert.match(msgEn, /UTR-9988/);

        const msgHi = buildPaymentReceiptWhatsAppMessage(voucher, SAMPLE_FIRM, DEFAULT_WHATSAPP_TEMPLATES.hinglish);
        assert.match(msgHi, /Namaste Asha Traders/);
        assert.match(msgHi, /INV-101/);

        assert.equal(formatVoucherAllocationSummary({ allocations: undefined }), 'On Account');
    });

    it('exports TallyPrime BILLALLOCATIONS.LIST tags for Agst Ref, Advance, and On Account', () => {
        const supplierPayment: PaymentVoucher = {
            id: 'VCH-2026-010',
            date: '2026-03-26',
            type: 'Payment',
            firmId: 'FIRM001',
            partyType: 'Supplier',
            partyId: 'SUP-1',
            partyName: 'Exide Distributors',
            amount: 2500,
            method: 'Bank Transfer',
            allocations: [
                { type: 'Against Bill', billType: 'Purchase', billId: 'PUR-1', billNumber: 'SUP-INV-01', amount: 2000 },
                { type: 'On Account', amount: 500 },
            ],
        };

        const { xml } = buildTallyPrimeXml({
            companyName: 'SalEdge Battery Hub',
            transactions: [],
            purchases: [],
            suppliers: [],
            paymentVouchers: [voucher, supplierPayment],
            expenses: [],
            gstLookup: {
                suppliersById: new Map(),
                firmsById: new Map([[SAMPLE_FIRM.id, SAMPLE_FIRM]]),
            },
        });

        assert.match(xml, /<BILLALLOCATIONS\.LIST>/);
        assert.match(xml, /<NAME>INV-101<\/NAME>\s*<BILLTYPE>Agst Ref<\/BILLTYPE>\s*<AMOUNT>1200\.00<\/AMOUNT>/);
        assert.match(xml, /<BILLTYPE>Advance<\/BILLTYPE>\s*<AMOUNT>300\.00<\/AMOUNT>/);
        assert.match(xml, /<NAME>SUP-INV-01<\/NAME>\s*<BILLTYPE>Agst Ref<\/BILLTYPE>\s*<AMOUNT>-2000\.00<\/AMOUNT>/);
        assert.match(xml, /<BILLTYPE>On Account<\/BILLTYPE>\s*<AMOUNT>-500\.00<\/AMOUNT>/);
    });
});
