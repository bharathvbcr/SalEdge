import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import type {
    Expense,
    Firm,
    InventoryItem,
    PaymentVoucher,
    ProductType,
    Purchase,
    Supplier,
    Transaction,
} from '../types.ts';
import {
    computeCustomerStatement,
    computeSupplierStatement,
    computeSupplierSummary,
    formatStatementCsv,
    normalizeCustomerKey,
} from '../utils/partyLedger.ts';
import {
    buildFirmGstReturns,
    computePartyPayablesAging,
    computePartyReceivablesAging,
    computeStockValuation,
    flattenGstr1Report,
    formatPartyAgingCsv,
} from '../utils/accountingExports.ts';
import { computeProfitLoss, computeReceivablesAging } from '../utils/reports.ts';
import { buildGstLookup, buildGstr1Report, computeGstr3b } from '../utils/gstReports.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { computeDayBook } from '../utils/periodSummary.ts';
import { escapeCsvCell, escapeXml, stripFormulaGuard } from '../utils/exportEscaping.ts';
import { exportPurchasesCsv } from '../utils/purchaseExport.ts';
import { parsePurchaseCsv } from '../utils/purchaseImport.ts';
import { isExcludedFromTotals } from '../utils/transactionStatus.ts';
import { buildCaWorkbookXlsx, buildXlsxBuffer } from '../server/services/exports/xlsxWriter.ts';
import { buildTallyPrimeXml, validateVoucherBalance } from '../server/services/exports/tallyXml.ts';

/** Reads one worksheet back out of the stored ZIP entries. */
function readSheetXml(buf: Buffer, sheet: number): string {
    const name = `xl/worksheets/sheet${sheet}.xml`;
    const nameAt = buf.indexOf(name);
    const size = buf.readUInt32LE(nameAt - 12);
    const start = nameAt + name.length;
    return zlib.inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
}

const SAMPLE_FIRM: Firm = {
    id: 'F1',
    shopDetails: {
        name: 'Apex Battery & Power <North>',
        address: '12 MG Road, Delhi',
        phone: '9876543210',
        email: 'sales@apex.example',
        gstin: '07AAAAA0000A1Z5',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const SAMPLE_COMPOSITION_FIRM: Firm = {
    ...SAMPLE_FIRM,
    id: 'F2',
    shopDetails: { ...SAMPLE_FIRM.shopDetails, name: 'Apex Retail', gstin: '07EEEEE4444E1Z5' },
    financials: { taxRegime: 'Composition', gstRate: 1, currencySymbol: '₹' },
};

const SAMPLE_SUPPLIERS: Supplier[] = [
    {
        id: 'SUP-1',
        name: 'Exide & Sons Distributors',
        contactPerson: 'Rajesh Sharma',
        phone: '9811111111',
        gstin: '07BBBBB1111B1Z2',
        address: 'Okhla Industrial Area',
    },
    {
        id: 'SUP-2',
        name: 'Amaron Wholesale',
        contactPerson: 'Meera Nair',
        phone: '9822222222',
        gstin: '07CCCCC2222C1Z3',
    },
];

const SAMPLE_PRODUCT_TYPES: ProductType[] = [
    {
        id: 'PT-1',
        brandName: 'Exide',
        name: 'InvaTubular 150Ah',
        category: 'Inverter',
        hsnCode: '85072000',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular' },
    },
    {
        id: 'PT-2',
        brandName: 'Amaron',
        name: 'Flo 45Ah',
        category: 'Automotive',
        hsnCode: '85071000',
        specifications: { capacity: '45Ah', voltage: '12V', technology: 'SMF' },
    },
];

const SAMPLE_INVENTORY: InventoryItem[] = [
    {
        id: 'INV-1',
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        supplierId: 'SUP-1',
        type: 'New',
        serialNumber: 'EX-001',
        purchaseDate: '2026-04-05',
        purchasePrice: 10000,
        mrp: 13500,
        stock: 4,
    },
    {
        id: 'INV-2',
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        supplierId: 'SUP-1',
        type: 'New',
        serialNumber: 'EX-002',
        purchaseDate: '2026-05-05',
        purchasePrice: 10500,
        mrp: 14000,
        stock: 2,
    },
    {
        id: 'INV-3',
        firmId: 'SHARED',
        productTypeId: 'PT-2',
        supplierId: 'SUP-2',
        type: 'New',
        serialNumber: 'AM-001',
        purchaseDate: '2026-04-10',
        purchasePrice: 4000,
        mrp: 5200,
        stock: 5,
    },
    {
        id: 'INV-ZERO',
        firmId: 'SHARED',
        productTypeId: 'PT-2',
        supplierId: 'SUP-2',
        type: 'New',
        serialNumber: 'AM-002',
        purchaseDate: '2026-04-10',
        purchasePrice: 4000,
        mrp: 5200,
        stock: 0,
    },
];

const SAMPLE_TRANSACTIONS: Transaction[] = [
    {
        id: 'TX-1',
        invoiceNumber: 'INV-001',
        firmId: 'F1',
        type: 'Sale',
        date: '2026-03-15',
        customerName: 'Sharma & Co',
        customerPhone: '9999900001',
        customerGst: '07DDDDD3333D1Z4',
        items: [
            {
                id: 'INV-1',
                name: 'Exide InvaTubular 150Ah',
                quantity: 1,
                price: 11800,
                purchasePrice: 10000,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85072000',
                gstRate: 18,
            },
        ],
        subtotal: 10000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 1800,
        totalCgst: 900,
        totalSgst: 900,
        totalIgst: 0,
        total: 11800,
        payments: [{ method: 'Cash', amount: 5000 }],
        status: 'Due',
        paymentDueDate: '2026-03-25',
    },
    {
        id: 'TX-QUOTE',
        invoiceNumber: 'QT-999',
        firmId: 'F1',
        type: 'Sale',
        date: '2026-04-10',
        customerName: 'Sharma & Co',
        customerPhone: '9999900001',
        items: [],
        subtotal: 50000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 9000,
        total: 59000,
        payments: [],
        status: 'Quotation',
    },
    {
        id: 'TX-2',
        invoiceNumber: 'INV-002',
        firmId: 'F1',
        type: 'Sale',
        date: '2026-04-20',
        customerName: 'Sharma & Co',
        customerPhone: '9999900001',
        customerGst: '07DDDDD3333D1Z4',
        items: [
            {
                id: 'INV-3',
                name: 'Amaron Flo 45Ah',
                quantity: 1,
                price: 5900,
                purchasePrice: 4000,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85071000',
                gstRate: 18,
            },
        ],
        subtotal: 5000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 900,
        totalCgst: 450,
        totalSgst: 450,
        totalIgst: 0,
        total: 5900,
        payments: [{ method: 'UPI', amount: 2000 }],
        status: 'Due',
        paymentDueDate: '2026-05-20',
    },
    {
        id: 'TX-RET',
        invoiceNumber: 'CN-001',
        firmId: 'F1',
        type: 'Return',
        originalTransactionId: 'TX-2',
        date: '2026-04-25',
        customerName: 'Sharma & Co',
        customerPhone: '9999900001',
        customerGst: '07DDDDD3333D1Z4',
        items: [
            {
                id: 'INV-3',
                name: 'Amaron Flo 45Ah',
                quantity: 1,
                price: 1180,
                discount: { type: 'fixed', value: 0 },
                hsnCode: '85071000',
                gstRate: 18,
            },
        ],
        subtotal: 1000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 180,
        totalCgst: 90,
        totalSgst: 90,
        totalIgst: 0,
        total: 1180,
        payments: [],
        status: 'Paid',
    },
];

const SAMPLE_PURCHASES: Purchase[] = [
    {
        id: 'PUR-1',
        firmId: 'F1',
        supplierId: 'SUP-1',
        supplierInvoiceNumber: 'EX-BILL-101',
        date: '2026-03-10',
        entryDate: '2026-03-10',
        items: [
            {
                productTypeId: 'PT-1',
                type: 'New',
                quantity: 4,
                unitPrice: 10000,
                mrp: 13500,
                taxRate: 18,
                taxAmount: 7200,
                total: 47200,
            },
        ],
        subtotal: 40000,
        totalTax: 7200,
        totalAmount: 47200,
        status: 'Received',
        paymentStatus: 'Partial',
        paidAmount: 20000,
        paymentMethod: 'Bank Transfer',
        paymentDueDate: '2026-03-20',
    },
    {
        id: 'PUR-2',
        firmId: 'F1',
        supplierId: 'SUP-1',
        supplierInvoiceNumber: 'EX-BILL-102',
        date: '2026-04-15',
        entryDate: '2026-04-15',
        items: [
            {
                productTypeId: 'PT-1',
                type: 'New',
                quantity: 2,
                unitPrice: 10500,
                mrp: 14000,
                taxRate: 18,
                taxAmount: 3780,
                total: 24780,
            },
        ],
        subtotal: 21000,
        totalTax: 3780,
        totalAmount: 24780,
        status: 'Received',
        paymentStatus: 'Due',
        paidAmount: 0,
        paymentDueDate: '2026-05-15',
    },
];

const SAMPLE_VOUCHERS: PaymentVoucher[] = [
    {
        id: 'VCH-1',
        date: '2026-04-28',
        type: 'Receipt',
        firmId: 'F1',
        partyType: 'Customer',
        partyId: normalizeCustomerKey('Sharma & Co', '9999900001'),
        partyName: 'Sharma & Co',
        amount: 3000,
        method: 'UPI',
        referenceNumber: 'UPI-555',
        notes: 'Part payment',
    },
    {
        id: 'VCH-2',
        date: '2026-04-22',
        type: 'Payment',
        firmId: 'F1',
        partyType: 'Supplier',
        partyId: 'SUP-1',
        partyName: 'Exide & Sons Distributors',
        amount: 15000,
        method: 'Bank Transfer',
        referenceNumber: 'NEFT-888',
        notes: 'Against bill 101',
    },
];

const SAMPLE_EXPENSES: Expense[] = [
    {
        id: 'EXP-1',
        date: '2026-04-05',
        category: 'Rent',
        description: 'Shop Rent & Electricity',
        amount: 12000,
        method: 'Bank Transfer',
    },
];

describe('party ledger calculations (shared helpers)', () => {
    it('computes customer statement with opening balance carry-forward and excludes Quotation records', () => {
        const customerId = normalizeCustomerKey('Sharma & Co', '9999900001');
        const statement = computeCustomerStatement({
            customerId,
            transactions: SAMPLE_TRANSACTIONS,
            paymentVouchers: SAMPLE_VOUCHERS,
            from: '2026-04-01',
            to: '2026-04-30',
            firmName: SAMPLE_FIRM.shopDetails.name,
        });

        // Pre-April TX-1: 11800 debit - 5000 credit = 6800 opening balance
        assert.equal(statement.openingBalance, 6800);
        // Quotation QT-999 MUST be excluded
        assert.ok(!statement.entries.some(e => e.description.includes('QT-999')));
        // Period entries: INV-002 (+5900), Payment (-2000), CN-001 (-1180), VCH-1 (-3000)
        assert.equal(statement.entries.length, 4);
        assert.equal(statement.totalDebit, 5900);
        assert.equal(statement.totalCredit, 6180);
        assert.equal(statement.closingBalance, 6520);

        const csv = formatStatementCsv(statement);
        assert.ok(csv.includes('Opening Balance b/f'));
        assert.ok(csv.includes('6800.00'));
        assert.ok(csv.includes('Closing Balance c/f'));
        assert.ok(csv.includes('6520.00'));
    });

    it('computes supplier statement and KPI summary with matching payable balance', () => {
        const summary = computeSupplierSummary('SUP-1', SAMPLE_PURCHASES, SAMPLE_VOUCHERS);
        // Purchased: 47200 + 24780 = 71980; Paid: 20000 + 15000 = 35000; Payable: 36980
        assert.equal(summary.totalPurchased, 71980);
        assert.equal(summary.totalPaid, 35000);
        assert.equal(summary.totalPayable, 36980);

        const statement = computeSupplierStatement({
            supplier: SAMPLE_SUPPLIERS[0],
            purchases: SAMPLE_PURCHASES,
            paymentVouchers: SAMPLE_VOUCHERS,
            from: '2026-04-01',
            to: '2026-04-30',
        });

        // Pre-April PUR-1: 47200 credit - 20000 debit = 27200 opening payable
        assert.equal(statement.openingBalance, 27200);
        // April: PUR-2 (+24780 credit), VCH-2 (-15000 debit) => closing 36980
        assert.equal(statement.closingBalance, summary.totalPayable);
    });
});

describe('stock valuation and party-wise aging (shared helpers)', () => {
    it('item-wise stock valuation totals exactly match Dealer Price and MRP sums', () => {
        const report = computeStockValuation(SAMPLE_INVENTORY, SAMPLE_PRODUCT_TYPES);
        const expectedDealer = SAMPLE_INVENTORY.reduce((s, i) => s + i.purchasePrice * i.stock, 0);
        const expectedMrp = SAMPLE_INVENTORY.reduce((s, i) => s + i.mrp * i.stock, 0);

        assert.equal(report.items.length, 2);
        assert.equal(report.totalDealerValue, expectedDealer); // 40000 + 21000 + 20000 = 81000
        assert.equal(report.totalMrpValue, expectedMrp); // 54000 + 28000 + 26000 = 108000
        assert.equal(report.totalPotentialMargin, expectedMrp - expectedDealer);
        assert.equal(
            report.items.reduce((s, r) => s + r.dealerValue, 0),
            report.totalDealerValue
        );
    });

    it('party-wise receivables and payables aging reconcile with aggregate totals', () => {
        const refDate = new Date('2026-06-01');
        const rec = computePartyReceivablesAging(SAMPLE_TRANSACTIONS, refDate);
        assert.equal(rec.partyRows.length, 1);
        assert.equal(rec.partyRows[0].total, rec.aging.total.amount);
        // TX-1 due 6800 (68 days -> 61-90), TX-2 due 3900 (12 days -> 0-30)
        assert.equal(rec.aging.total.amount, 10700);
        assert.equal(rec.partyRows[0].days61_90, 6800);
        assert.equal(rec.partyRows[0].current, 3900);

        const recCsv = formatPartyAgingCsv(rec, 'Customer');
        assert.ok(recCsv.includes('Sharma & Co'));
        assert.ok(recCsv.includes('Total'));

        const pay = computePartyPayablesAging(SAMPLE_PURCHASES, SAMPLE_SUPPLIERS, refDate);
        assert.equal(pay.partyRows.length, 1);
        assert.equal(pay.partyRows[0].partyName, 'Exide & Sons Distributors');
        assert.equal(pay.partyRows[0].total, pay.aging.total.amount);
    });
});

describe('CA workbook (.xlsx) and TallyPrime XML generators', () => {
    it('builds a valid 6-sheet OOXML .xlsx workbook', () => {
        const buf = buildCaWorkbookXlsx({
            firmName: SAMPLE_FIRM.shopDetails.name,
            periodLabel: 'this_year',
            profitLoss: computeProfitLoss(SAMPLE_TRANSACTIONS, SAMPLE_EXPENSES),
            gstReturns: [SAMPLE_FIRM, SAMPLE_COMPOSITION_FIRM].map(f =>
                buildFirmGstReturns(f, SAMPLE_TRANSACTIONS, SAMPLE_PURCHASES, SAMPLE_PRODUCT_TYPES, buildGstLookup([SAMPLE_FIRM, SAMPLE_COMPOSITION_FIRM], SAMPLE_SUPPLIERS))
            ),
            receivablesAging: computePartyReceivablesAging(SAMPLE_TRANSACTIONS),
            payablesAging: computePartyPayablesAging(SAMPLE_PURCHASES, SAMPLE_SUPPLIERS),
            stockValuation: computeStockValuation(SAMPLE_INVENTORY, SAMPLE_PRODUCT_TYPES),
        });

        // Standard ZIP local file header signature "PK\x03\x04"
        assert.equal(buf[0], 0x50);
        assert.equal(buf[1], 0x4b);
        assert.equal(buf[2], 0x03);
        assert.equal(buf[3], 0x04);
        const text = buf.toString('latin1');
        assert.ok(text.includes('xl/workbook.xml'));
        for (let i = 1; i <= 6; i++) {
            assert.ok(text.includes(`xl/worksheets/sheet${i}.xml`), `sheet${i}.xml missing`);
        }
        const gstr1Sheet = readSheetXml(buf, 2);
        assert.ok(gstr1Sheet.includes('INV-001'));
        assert.ok(!gstr1Sheet.includes('QT-999'));
        // The composition firm files CMP-08, never GSTR-1.
        assert.ok(!gstr1Sheet.includes('07EEEEE4444E1Z5'));
        assert.ok(readSheetXml(buf, 3).includes('CMP-08'));
    });

    it('workbook GST figures are the same ledger numbers the Reports screen files', () => {
        const lookup = buildGstLookup([SAMPLE_FIRM], SAMPLE_SUPPLIERS);
        const returns = buildFirmGstReturns(SAMPLE_FIRM, SAMPLE_TRANSACTIONS, SAMPLE_PURCHASES, SAMPLE_PRODUCT_TYPES, lookup);
        assert.deepEqual(returns.gstr1, buildGstr1Report(SAMPLE_TRANSACTIONS, SAMPLE_FIRM, SAMPLE_PRODUCT_TYPES));
        assert.deepEqual(returns.gstr3b, computeGstr3b(SAMPLE_TRANSACTIONS, SAMPLE_PURCHASES, lookup));

        const rows = flattenGstr1Report(returns.gstr1!);
        assert.deepEqual(rows.filter(r => r.section === 'B2B').map(r => r.date), ['15-03-2026', '20-04-2026']);
        const net = rows.reduce((sum, r) => sum + (r.section === 'CDNR' ? -1 : 1) * r.taxableValue, 0);
        assert.equal(net, returns.gstr3b!.outwardTaxable);
    });

    it('writes formula-like text to the workbook as inert strings and strips illegal XML characters', () => {
        const xml = readSheetXml(buildXlsxBuffer([{ name: 'S', rows: [['=HYPERLINK("http://x")', 'a\uFFFE\u0001<b>\uD800']] }]), 1);
        assert.ok(!xml.includes('<f>'));
        assert.ok(xml.includes('t="inlineStr"><is><t>=HYPERLINK(&quot;http://x&quot;)</t>'));
        assert.ok(xml.includes('<t>a&lt;b&gt;</t>'));
    });

    it('guards CSV cells against formula injection and round-trips through the importer', () => {
        assert.equal(escapeCsvCell('=1+1'), "'=1+1");
        assert.equal(escapeCsvCell('@SUM(A1,A2)'), `"'@SUM(A1,A2)"`);
        assert.equal(escapeCsvCell('+cmd|calc'), "'+cmd|calc");
        assert.equal(escapeCsvCell('-1000.00'), '-1000.00');
        assert.equal(escapeCsvCell(-5), '-5');
        assert.equal(escapeCsvCell('+91 98765 43210'), '+91 98765 43210');
        assert.equal(stripFormulaGuard("'=1+1"), '=1+1');
        assert.equal(stripFormulaGuard("'quoted"), "'quoted");

        const evil = { ...SAMPLE_TRANSACTIONS[0], customerName: '=cmd|calc' };
        const csv = formatPartyAgingCsv(computePartyReceivablesAging([evil]), 'Customer');
        assert.ok(csv.includes("\n'=cmd|calc,"));

        const purchaseCsv = exportPurchasesCsv([{ ...SAMPLE_PURCHASES[1], status: 'Ordered', notes: '=1+1' }], SAMPLE_SUPPLIERS, SAMPLE_PRODUCT_TYPES);
        assert.ok(purchaseCsv.includes(",'=1+1,"));
        const reimported = parsePurchaseCsv(purchaseCsv, { suppliers: SAMPLE_SUPPLIERS, productTypes: SAMPLE_PRODUCT_TYPES, defaultFirmId: 'F1' });
        assert.equal(reimported.purchases[0].notes, '=1+1');
    });

    it('posts interstate, composition, ordered, walk-in and contra records to the right Tally ledgers', () => {
        const tally = (over: Partial<Parameters<typeof buildTallyPrimeXml>[0]>) => buildTallyPrimeXml({
            companyName: 'X', transactions: [], purchases: [], suppliers: SAMPLE_SUPPLIERS, paymentVouchers: [], expenses: [],
            gstLookup: buildGstLookup([SAMPLE_FIRM, SAMPLE_COMPOSITION_FIRM], SAMPLE_SUPPLIERS),
            ...over,
        });
        const entry = (xml: string, ledger: string) =>
            new RegExp(`<LEDGERNAME>${ledger.replace(/[()]/g, '\\$&')}</LEDGERNAME>\\s*<ISDEEMEDPOSITIVE>(?:Yes|No)</ISDEEMEDPOSITIVE>\\s*<AMOUNT>([^<]+)`).exec(xml)?.[1];

        const due = SAMPLE_PURCHASES[1];
        const interstate = tally({ purchases: [{ ...due, isInterstate: true }] }).xml;
        assert.equal(entry(interstate, 'Input IGST'), '-3780.00');
        assert.equal(entry(interstate, 'Input CGST'), undefined);

        const composition = tally({ purchases: [{ ...due, firmId: 'F2' }] }).xml;
        assert.equal(entry(composition, 'Purchase Account'), '-24780.00');
        assert.ok(!composition.includes('Input '));

        assert.equal(tally({ purchases: [{ ...due, status: 'Ordered' }] }).voucherCount, 0);

        const walkIn = tally({ transactions: [{ ...SAMPLE_TRANSACTIONS[0], customerName: 'Walk-in' }] });
        assert.equal(walkIn.voucherCount, 2);
        assert.equal(entry(walkIn.xml, 'Walk-in Customer'), '-11800.00');
        assert.equal(entry(walkIn.xml, 'Cash'), '-5000.00');

        const contra = { ...SAMPLE_VOUCHERS[0], type: 'Contra' as const, amount: 700 };
        const deposit = tally({ paymentVouchers: [{ ...contra, method: 'Cash' }] }).xml;
        assert.equal(entry(deposit, 'Bank Account (Bank Transfer)'), '-700.00');
        assert.equal(entry(deposit, 'Cash'), '700.00');
        const withdrawal = tally({ paymentVouchers: [{ ...contra, method: 'Bank Transfer' }] }).xml;
        assert.equal(entry(withdrawal, 'Cash'), '-700.00');
        assert.equal(entry(withdrawal, 'Bank Account (Bank Transfer)'), '700.00');
    });

    it('escapes XML special chars and enforces debit-credit balance on every TallyPrime voucher', () => {
        assert.equal(escapeXml(`A & B <C> "D" 'E'`), 'A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;');

        assert.throws(() => {
            validateVoucherBalance({
                voucherType: 'Sales',
                date: '20260401',
                voucherNumber: 'BAD-1',
                partyLedgerName: 'Test',
                narration: 'Unbalanced',
                entries: [
                    { ledgerName: 'Test', amount: -100 },
                    { ledgerName: 'Sales Account', amount: 99 },
                ],
            });
        }, /unbalanced/i);

        const { xml, voucherCount } = buildTallyPrimeXml({
            companyName: SAMPLE_FIRM.shopDetails.name,
            transactions: SAMPLE_TRANSACTIONS,
            purchases: SAMPLE_PURCHASES,
            suppliers: SAMPLE_SUPPLIERS,
            paymentVouchers: SAMPLE_VOUCHERS,
            expenses: SAMPLE_EXPENSES,
            gstLookup: buildGstLookup([SAMPLE_FIRM], SAMPLE_SUPPLIERS),
        });

        assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
        assert.ok(xml.includes('<ENVELOPE>'));
        assert.ok(xml.includes('</ENVELOPE>'));
        // Company name special chars escaped
        assert.ok(xml.includes('Apex Battery &amp; Power &lt;North&gt;'));
        // Quotation excluded
        assert.ok(!xml.includes('QT-999'));
        // 3 billable txns + 2 on-bill receipts + 2 purchases + 1 on-bill purchase payment
        // + 2 payment vouchers + 1 expense = 11 vouchers
        assert.equal(voucherCount, 11);

        // Verify every <VOUCHER> sums to 0.00
        const voucherBlocks = xml.match(/<VOUCHER[\s\S]*?<\/VOUCHER>/g) ?? [];
        assert.equal(voucherBlocks.length, voucherCount);
        for (const block of voucherBlocks) {
            const amounts = Array.from(block.matchAll(/<AMOUNT>([^<]+)<\/AMOUNT>/g)).map(m => Number(m[1]));
            assert.ok(amounts.length >= 2);
            const sumPaise = amounts.reduce((s, a) => s + Math.round(a * 100), 0);
            assert.equal(sumPaise, 0, `Voucher unbalanced: ${block}`);
        }
    });
});

describe('non-counting transaction statuses', () => {
    it('excludes Cancelled bills from every total through the shared helper', () => {
        const live = SAMPLE_TRANSACTIONS;
        // The status is introduced elsewhere; the shared helper already covers it.
        const cancelled = {
            ...SAMPLE_TRANSACTIONS[2], id: 'TX-X', invoiceNumber: 'INV-X', status: 'Cancelled',
        } as unknown as Transaction;
        assert.equal(isExcludedFromTotals(cancelled), true);
        assert.equal(isExcludedFromTotals(live[0]), false);

        const customerId = normalizeCustomerKey('Sharma & Co', '9999900001');
        const lookup = buildGstLookup([SAMPLE_FIRM], SAMPLE_SUPPLIERS);
        const totals = (transactions: Transaction[]) => ({
            pnl: computeProfitLoss(transactions, []),
            gst: buildFirmGstReturns(SAMPLE_FIRM, transactions, [], SAMPLE_PRODUCT_TYPES, lookup),
            balances: computeBalances(transactions, [], [], []),
            dayBook: computeDayBook(transactions, [], '2026-04-20'),
            aging: computePartyReceivablesAging(transactions, new Date('2026-06-01')),
            statement: computeCustomerStatement({ customerId, transactions, paymentVouchers: [] }),
            tally: buildTallyPrimeXml({ companyName: 'X', transactions, purchases: [], suppliers: [], paymentVouchers: [], expenses: [], gstLookup: lookup }),
        });
        assert.deepEqual(totals([...live, cancelled]), totals(live));
    });

    it('does not count a part-refunded credit note as a receivable', () => {
        const dueReturn: Transaction = { ...SAMPLE_TRANSACTIONS[3], status: 'Due' };
        assert.equal(computeReceivablesAging([dueReturn]).aging.total.amount, 0);
    });
});

// ---------------------------------------------------------------------------
// Live Express Server HTTP Integration Tests
// ---------------------------------------------------------------------------

/** Seeded accounts only reach business endpoints after rotating their password. */
async function rotatePassword(base: string, token: string, currentPassword: string): Promise<string> {
    const res = await fetch(`${base}/api/auth/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ currentPassword, newPassword: `${currentPassword}-Rotated1!` }),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { token: string }).token;
}

describe('export API HTTP integration (auth, RBAC, PDF/CSV/XLSX/XML)', () => {
    const PORT = String(3910 + Math.floor(Math.random() * 30));
    const BASE = `http://127.0.0.1:${PORT}`;
    const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-exports-'));
    const SERVER_LOG = path.join(TMP_ROOT, 'server.log');
    let child: ReturnType<typeof spawn> | null = null;
    let logFd: number | null = null;
    let adminToken = '';
    let staffToken = '';

    before(async () => {
        if (!fs.existsSync('dist-server/index.cjs')) {
            throw new Error('dist-server/index.cjs not found — run `npm run build:server` first');
        }
        logFd = fs.openSync(SERVER_LOG, 'a');
        child = spawn(process.execPath, ['dist-server/index.cjs'], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                PORT,
                DATABASE_PATH: path.join(TMP_ROOT, 'bsms.sqlite'),
                BSMS_DATA_DIR: TMP_ROOT,
                BSMS_HTTPS: 'false',
                BSMS_DEV: 'true',
                SEMANTIC_LAYER_AUTO_START: 'false',
            },
            stdio: ['ignore', logFd, logFd],
        });

        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
            try {
                const res = await fetch(`${BASE}/api/health`);
                if (res.ok) break;
            } catch { /* wait */ }
            await new Promise(r => setTimeout(r, 200));
        }

        const adminLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'admin', password: 'admin123' }),
        });
        assert.equal(adminLogin.status, 200);
        adminToken = ((await adminLogin.json()) as { token: string }).token;
        adminToken = await rotatePassword(BASE, adminToken, 'admin123');

        const staffLogin = await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'staff', password: 'staff123' }),
        });
        assert.equal(staffLogin.status, 200);
        staffToken = ((await staffLogin.json()) as { token: string }).token;
        staffToken = await rotatePassword(BASE, staffToken, 'staff123');

        // Seed realistic business data via bulk import
        const seedRes = await fetch(`${BASE}/api/data/import`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${adminToken}`,
            },
            body: JSON.stringify({
                config: {
                    firms: [SAMPLE_FIRM, SAMPLE_COMPOSITION_FIRM],
                    preferences: {
                        defaultDashboardView: 'last7',
                        defaultLowStockAlert: 5,
                        defaultFirmId: 'F1',
                        loyaltyProgram: { enabled: false, earnRate: 100, redemptionValue: 1, tiers: { silver: 0, gold: 10000, platinum: 50000 } },
                    },
                },
                suppliers: SAMPLE_SUPPLIERS,
                productTypes: SAMPLE_PRODUCT_TYPES,
                inventory: SAMPLE_INVENTORY,
                transactions: SAMPLE_TRANSACTIONS,
                purchases: SAMPLE_PURCHASES,
                paymentVouchers: SAMPLE_VOUCHERS,
                expenses: SAMPLE_EXPENSES,
                expectedVersions: {
                    config: 0, suppliers: 0, productTypes: 0, inventory: 0,
                    transactions: 0, purchases: 0, paymentVouchers: 0, expenses: 0,
                },
            }),
        });
        assert.equal(seedRes.status, 200);
    });

    after(async () => {
        if (child) {
            child.kill('SIGTERM');
            await new Promise(resolve => {
                child!.once('exit', resolve);
                setTimeout(() => {
                    child?.kill('SIGKILL');
                    resolve(undefined);
                }, 3000);
            });
        }
        if (logFd !== null) {
            try { fs.closeSync(logFd); } catch { /* ignore */ }
        }
        fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    });

    it('returns HTTP 401 for unauthenticated requests to all export routes', async () => {
        const paths = [
            '/api/exports/party-statement?partyType=Customer&partyId=test|123',
            '/api/exports/stock-valuation',
            '/api/exports/aging?type=receivables',
            '/api/exports/ca-pack?format=xlsx',
        ];
        for (const p of paths) {
            const res = await fetch(`${BASE}${p}`);
            assert.equal(res.status, 401, `Expected 401 for ${p}`);
        }
    });

    it('enforces RBAC: every export route is admin-only', async () => {
        const customerId = encodeURIComponent(normalizeCustomerKey('Sharma & Co', '9999900001'));
        const adminOnlyPaths = [
            `/api/exports/party-statement?partyType=Customer&partyId=${customerId}&format=json`,
            '/api/exports/party-statement?partyType=Supplier&partyId=SUP-1&format=json',
            '/api/exports/stock-valuation?format=json',
            '/api/exports/aging?type=receivables&format=csv',
            '/api/exports/ca-pack?format=xlsx',
            '/api/exports/ca-pack?format=tally-xml',
        ];
        for (const p of adminOnlyPaths) {
            const res = await fetch(`${BASE}${p}`, {
                headers: { Authorization: `Bearer ${staffToken}` },
            });
            assert.equal(res.status, 403, `Expected 403 for staff on ${p}`);
        }
    });

    it('rejects parameters that would produce a mislabelled export', async () => {
        const badPaths = [
            '/api/exports/aging?type=receivables&firmId=NOPE',
            '/api/exports/ca-pack?format=xlsx&firmId=NOPE',
            '/api/exports/ca-pack?format=xlsx&period=forever',
            '/api/exports/ca-pack?format=xlsx&from=2026-05-01&to=2026-04-01',
            '/api/exports/ca-pack?format=xlsx&from=2026-02-31',
            // Two GSTINs cannot share one Tally company file.
            '/api/exports/ca-pack?format=tally-xml',
        ];
        for (const p of badPaths) {
            const res = await fetch(`${BASE}${p}`, { headers: { Authorization: `Bearer ${adminToken}` } });
            assert.equal(res.status, 400, `Expected 400 for ${p}`);
        }
    });

    it('serves date-filtered customer & supplier statements in JSON, CSV, and PDF formats', async () => {
        const customerId = encodeURIComponent(normalizeCustomerKey('Sharma & Co', '9999900001'));
        const jsonRes = await fetch(
            `${BASE}/api/exports/party-statement?partyType=Customer&partyId=${customerId}&from=2026-04-01&to=2026-04-30&format=json`,
            { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(jsonRes.status, 200);
        const body = (await jsonRes.json()) as { statement: { openingBalance: number; closingBalance: number; entries: unknown[] } };
        assert.equal(body.statement.openingBalance, 6800);
        assert.equal(body.statement.closingBalance, 6520);

        const pdfRes = await fetch(
            `${BASE}/api/exports/party-statement?partyType=Customer&partyId=${customerId}&from=2026-04-01&to=2026-04-30&format=pdf`,
            { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(pdfRes.status, 200);
        assert.ok(pdfRes.headers.get('content-type')?.includes('application/pdf'));
        const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
        assert.equal(pdfBuf.subarray(0, 5).toString(), '%PDF-');

        const supCsvRes = await fetch(
            `${BASE}/api/exports/party-statement?partyType=Supplier&partyId=SUP-1&from=2026-04-01&to=2026-04-30&format=csv`,
            { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(supCsvRes.status, 200);
        const supCsv = await supCsvRes.text();
        assert.ok(supCsv.includes('27200.00'));
        assert.ok(supCsv.includes('36980.00'));

        const supPdfRes = await fetch(
            `${BASE}/api/exports/party-statement?partyType=Supplier&partyId=SUP-1&format=pdf`,
            { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(supPdfRes.status, 200);
        const supPdfBuf = Buffer.from(await supPdfRes.arrayBuffer());
        assert.equal(supPdfBuf.subarray(0, 5).toString(), '%PDF-');
    });

    it('serves item-wise stock valuation, party-wise aging CSVs, 6-sheet CA workbook, and TallyPrime XML', async () => {
        const stockRes = await fetch(`${BASE}/api/exports/stock-valuation?format=json`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(stockRes.status, 200);
        const stockBody = (await stockRes.json()) as { valuation: { totalDealerValue: number; totalMrpValue: number; items: unknown[] } };
        assert.equal(stockBody.valuation.totalDealerValue, 81000);
        assert.equal(stockBody.valuation.totalMrpValue, 108000);
        assert.equal(stockBody.valuation.items.length, 2);

        const agingRes = await fetch(`${BASE}/api/exports/aging?type=payables&firmId=F1&format=csv`, {
            headers: { Authorization: `Bearer ${adminToken}` },
        });
        assert.equal(agingRes.status, 200);
        const agingCsv = await agingRes.text();
        assert.ok(agingCsv.includes('Exide & Sons Distributors'));

        const xlsxRes = await fetch(
            `${BASE}/api/exports/ca-pack?format=xlsx&from=2026-03-01&to=2026-05-31&firmId=F1`,
            { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(xlsxRes.status, 200);
        assert.ok(xlsxRes.headers.get('content-type')?.includes('spreadsheetml.sheet'));
        const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
        assert.equal(xlsxBuf[0], 0x50);
        assert.equal(xlsxBuf[1], 0x4b);

        const xmlRes = await fetch(
            `${BASE}/api/exports/ca-pack?format=tally-xml&from=2026-03-01&to=2026-05-31&firmId=F1`,
            { headers: { Authorization: `Bearer ${adminToken}` } }
        );
        assert.equal(xmlRes.status, 200);
        assert.ok(xmlRes.headers.get('content-type')?.includes('application/xml'));
        const xmlText = await xmlRes.text();
        assert.ok(xmlText.includes('<ENVELOPE>'));
        assert.ok(xmlText.includes('<VOUCHER VCHTYPE="Sales"'));
        assert.ok(xmlText.includes('<VOUCHER VCHTYPE="Purchase"'));
        assert.ok(!xmlText.includes('QT-999'));
    });
});
