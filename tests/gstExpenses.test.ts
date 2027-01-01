import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import type {
    Expense,
    ExpenseCategoryMaster,
    Firm,
    InventoryItem,
    ProductType,
} from '../types.ts';
import {
    DEFAULT_EXPENSE_CATEGORIES,
    EXPENSE_GST_RATES,
    buildExpenseItemsCsv,
    buildExpenseVouchersCsv,
    computeExpenseLineItem,
    computeExpenseVoucherTotals,
    getExpenseCategoriesList,
    getExpenseLines,
    isGstExpense,
    migrateLegacyExpense,
    migrateLegacyExpenses,
} from '../utils/expenses.ts';
import { computeProfitLoss } from '../utils/reports.ts';
import { buildGstLookup, computeGstr3b } from '../utils/gstReports.ts';
import {
    buildFirmGstReturns,
    computePartyPayablesAging,
    computePartyReceivablesAging,
    computeStockValuation,
} from '../utils/accountingExports.ts';
import { validateExpenseRestore } from '../utils/auditRestore.ts';
import { buildTallyPrimeXml, validateVoucherBalance } from '../server/services/exports/tallyXml.ts';
import { buildCaWorkbookXlsx } from '../server/services/exports/xlsxWriter.ts';
import {
    deleteReceiptFile,
    readReceiptFile,
    receiptFileExists,
    saveReceiptFile,
    verifyReceiptMagicBytes,
} from '../server/services/receiptStorage.ts';
import { createDb } from '../server/db.ts';
import { startTestApp } from './helpers/testApp.ts';

function readSheetXml(buf: Buffer, sheet: number): string {
    const name = `xl/worksheets/sheet${sheet}.xml`;
    const nameAt = buf.indexOf(name);
    assert.ok(nameAt !== -1, `Expected ${name} in XLSX buffer`);
    const size = buf.readUInt32LE(nameAt - 12);
    const start = nameAt + name.length;
    return zlib.inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
}

const REGULAR_FIRM: Firm = {
    id: 'F-REG',
    shopDetails: {
        name: 'SalEdge Regular Enterprises',
        address: '100 MG Road, Delhi',
        phone: '9876543210',
        email: 'reg@saledge.test',
        gstin: '07AAAAA0000A1Z5',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 18,
        currencySymbol: '₹',
    },
};

const COMP_FIRM: Firm = {
    id: 'F-COMP',
    shopDetails: {
        name: 'SalEdge Composition Traders',
        address: '200 Market Rd, Delhi',
        phone: '9876543211',
        email: 'comp@saledge.test',
        gstin: '07BBBBB1111B1Z5',
    },
    financials: {
        taxRegime: 'Composition',
        gstRate: 1,
        currencySymbol: '₹',
    },
};

const EMPTY_INVENTORY: InventoryItem[] = [];
const EMPTY_TYPES: ProductType[] = [];

const VALID_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]);
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');

describe('Multi-line GST Expense Vouchers — Math, Migration & Exports', () => {
    it('computes intrastate (CGST+SGST) and interstate (IGST) multi-line voucher totals accurately', () => {
        assert.ok(EXPENSE_GST_RATES.includes(18));
        assert.ok(EXPENSE_GST_RATES.includes(5));

        const intraLines = [
            computeExpenseLineItem(
                { id: 'L1', category: 'Office Supplies', description: 'Printer Toner', hsnSac: '8443', taxableValue: 1000, gstRate: 18, itcEligible: true },
                false,
                false,
            ),
            computeExpenseLineItem(
                { id: 'L2', category: 'Transport & Freight', description: 'Local Courier', hsnSac: '9968', taxableValue: 500, gstRate: 5, itcEligible: true },
                false,
                false,
            ),
            computeExpenseLineItem(
                { id: 'L3', category: 'Other', description: 'Staff Lunch', taxableValue: 400, gstRate: 5, itcEligible: false },
                false,
                false,
            ),
        ];

        assert.equal(intraLines[0].cgstAmount, 90);
        assert.equal(intraLines[0].sgstAmount, 90);
        assert.equal(intraLines[0].igstAmount, 0);
        assert.equal(intraLines[0].lineTotal, 1180);

        assert.equal(intraLines[1].cgstAmount, 12.5);
        assert.equal(intraLines[1].sgstAmount, 12.5);
        assert.equal(intraLines[1].lineTotal, 525);

        const intraTotals = computeExpenseVoucherTotals(intraLines, false);
        assert.equal(intraTotals.subtotal, 1900);
        assert.equal(intraTotals.totalCgst, 112.5);
        assert.equal(intraTotals.totalSgst, 112.5);
        assert.equal(intraTotals.totalIgst, 0);
        assert.equal(intraTotals.taxAmount, 225);
        assert.equal(intraTotals.amount, 2125);
        assert.equal(intraTotals.eligibleItcCgst, 102.5);
        assert.equal(intraTotals.eligibleItcSgst, 102.5);
        assert.equal(intraTotals.eligibleItcIgst, 0);
        assert.equal(intraTotals.eligibleItc, 205);
        assert.equal(intraTotals.isGst, true);

        // Interstate voucher splits full tax into IGST
        const interLine = computeExpenseLineItem(
            { id: 'L1', category: 'Rent', description: 'Warehouse Lease', taxableValue: 10000, gstRate: 18, itcEligible: true },
            true,
            false,
        );
        const interTotals = computeExpenseVoucherTotals([interLine], false);
        assert.equal(interTotals.totalCgst, 0);
        assert.equal(interTotals.totalSgst, 0);
        assert.equal(interTotals.totalIgst, 1800);
        assert.equal(interTotals.amount, 11800);
        assert.equal(interTotals.eligibleItcIgst, 1800);

        // Composition firm forces ITC to false and eligibleItc to 0
        const compLine = computeExpenseLineItem(
            { id: 'L1', category: 'Utilities', description: 'Water', taxableValue: 1000, gstRate: 18, itcEligible: true },
            false,
            true,
        );
        assert.equal(compLine.itcEligible, false);
        const compTotals = computeExpenseVoucherTotals([compLine], true);
        assert.equal(compTotals.eligibleItc, 0);
    });

    it('migrates legacy flat expenses idempotently and preserves P&L category totals', () => {
        const legacy: Expense[] = [
            { id: 'EXP-1', date: '2026-04-10', category: 'Rent', description: 'Shop Rent', amount: 15000, method: 'Bank Transfer' },
            { id: 'EXP-2', date: '2026-04-12', category: 'Electricity', description: 'Power Bill', amount: 2400, method: 'Cash' },
        ];

        const beforePl = computeProfitLoss([], legacy);
        const first = migrateLegacyExpenses(legacy);
        assert.equal(first.migratedCount, 2);
        assert.equal(first.expenses[0].items?.length, 1);
        assert.equal(first.expenses[0].isGst, false);
        assert.equal(first.expenses[0].subtotal, 15000);
        assert.equal(first.expenses[0].taxAmount, 0);
        assert.equal(isGstExpense(first.expenses[0]), false);

        // Second pass is idempotent
        const second = migrateLegacyExpenses(first.expenses);
        assert.equal(second.migratedCount, 0);

        // Already-migrated expense returns migrated: false
        const same = migrateLegacyExpense(first.expenses[0]);
        assert.equal(same.migrated, false);
        assert.strictEqual(same.expense, first.expenses[0]);

        // P&L totals match identically before and after migration
        const afterPl = computeProfitLoss([], first.expenses);
        assert.equal(afterPl.expenses, beforePl.expenses);
        assert.deepEqual(afterPl.expenseByCategory, beforePl.expenseByCategory);

        // getExpenseLines falls back cleanly on unmigrated legacy expense
        const fallbackLines = getExpenseLines(legacy[0]);
        assert.equal(fallbackLines.length, 1);
        assert.equal(fallbackLines[0].lineTotal, 15000);
    });

    it('extracts unique categories across multi-line expense vouchers via getExpenseCategoriesList', () => {
        const multi: Expense = {
            id: 'EXP-CAT-1',
            date: '2026-04-10',
            category: 'Rent',
            description: 'Multi',
            amount: 3000,
            method: 'Cash',
            items: [
                computeExpenseLineItem({ id: 'L1', category: 'Rent', description: 'Shop', taxableValue: 1000, gstRate: 0 }, false, false),
                computeExpenseLineItem({ id: 'L2', category: 'Utilities', description: 'Power', taxableValue: 1000, gstRate: 0 }, false, false),
                computeExpenseLineItem({ id: 'L3', category: 'Rent', description: 'Godown', taxableValue: 1000, gstRate: 0 }, false, false),
            ],
        };
        assert.deepEqual(getExpenseCategoriesList(multi), ['Rent', 'Utilities']);
        assert.ok(DEFAULT_EXPENSE_CATEGORIES.length >= 6);
    });

    it('exports voucher-level and line-item CSVs with formula escaping and exact paise reconciliation', () => {
        const lines = [
            computeExpenseLineItem({ id: 'L1', category: 'Office Supplies', description: '=SUM(A1:A2)', hsnSac: '8443', taxableValue: 1000, gstRate: 18, itcEligible: true }, false, false),
            computeExpenseLineItem({ id: 'L2', category: 'Transport & Freight', description: 'Delivery', hsnSac: '9968', taxableValue: 500, gstRate: 5, itcEligible: false }, false, false),
        ];
        const totals = computeExpenseVoucherTotals(lines, false);
        const voucher: Expense = {
            id: 'EXP-CSV-1',
            date: '2026-05-01',
            firmId: REGULAR_FIRM.id,
            category: 'Office Supplies',
            description: 'Office Supplies + 1 more',
            vendorName: '+EvilVendor',
            vendorGstin: '07CCCCC2222C1Z5',
            invoiceNumber: 'INV-88',
            isGst: true,
            isInterstate: false,
            items: lines,
            subtotal: totals.subtotal,
            taxAmount: totals.taxAmount,
            totalCgst: totals.totalCgst,
            totalSgst: totals.totalSgst,
            totalIgst: totals.totalIgst,
            amount: totals.amount,
            method: 'UPI',
        };

        const voucherCsv = buildExpenseVouchersCsv([voucher], [REGULAR_FIRM]);
        assert.ok(voucherCsv.includes("'+EvilVendor"), 'Vendor formula injection must be neutralized');
        assert.ok(voucherCsv.includes('1705.00'), 'Voucher total must match 1180 + 525 = 1705.00');
        assert.ok(voucherCsv.includes('180.00'), 'Eligible ITC must equal 180.00 (excluding L2)');

        const itemCsv = buildExpenseItemsCsv([voucher], [REGULAR_FIRM]);
        assert.ok(itemCsv.includes("'=SUM(A1:A2)"), 'Line description formula injection must be neutralized');
        assert.ok(itemCsv.includes('1180.00'));
        assert.ok(itemCsv.includes('525.00'));
        assert.equal(itemCsv.trim().split('\n').length, 3); // header + 2 line rows
    });
});

describe('GSTR-3B Table 4 ITC, Tally Prime XML & CA Workbook Sheet 7', () => {
    const regIntraLines = [
        computeExpenseLineItem({ id: 'L1', category: 'Office Supplies', description: 'Stationery', hsnSac: '4820', taxableValue: 2000, gstRate: 18, itcEligible: true }, false, false),
        computeExpenseLineItem({ id: 'L2', category: 'Other', description: 'Blocked Food', hsnSac: '9963', taxableValue: 1000, gstRate: 5, itcEligible: false }, false, false),
    ];
    const regTotalsIntra = computeExpenseVoucherTotals(regIntraLines, false);

    const regInterLines = [
        computeExpenseLineItem({ id: 'L3', category: 'Marketing', description: 'Cloud Ads', hsnSac: '9983', taxableValue: 5000, gstRate: 18, itcEligible: true }, true, false),
    ];
    const regTotalsInter = computeExpenseVoucherTotals(regInterLines, false);

    const compLines = [
        computeExpenseLineItem({ id: 'L4', category: 'Rent', description: 'Comp Shop Rent', hsnSac: '9972', taxableValue: 10000, gstRate: 18, itcEligible: true }, false, false),
    ];
    const compTotals = computeExpenseVoucherTotals(compLines, false);

    const expenses: Expense[] = [
        {
            id: 'EXP-REG-1',
            date: '2026-04-15',
            firmId: REGULAR_FIRM.id,
            category: 'Office Supplies',
            description: 'Stationery & Food',
            vendorName: 'Metro Mart',
            vendorGstin: '07DDDDD3333D1Z5',
            invoiceNumber: 'MM-01',
            isGst: true,
            isInterstate: false,
            items: regIntraLines,
            subtotal: regTotalsIntra.subtotal,
            taxAmount: regTotalsIntra.taxAmount,
            totalCgst: regTotalsIntra.totalCgst,
            totalSgst: regTotalsIntra.totalSgst,
            totalIgst: regTotalsIntra.totalIgst,
            amount: regTotalsIntra.amount,
            method: 'Bank Transfer',
        },
        {
            id: 'EXP-REG-2',
            date: '2026-04-20',
            firmId: REGULAR_FIRM.id,
            category: 'Marketing',
            description: 'Cloud Ads',
            vendorName: 'AdCloud India',
            vendorGstin: '27EEEEE4444E1Z5',
            invoiceNumber: 'AC-99',
            isGst: true,
            isInterstate: true,
            items: regInterLines,
            subtotal: regTotalsInter.subtotal,
            taxAmount: regTotalsInter.taxAmount,
            totalCgst: regTotalsInter.totalCgst,
            totalSgst: regTotalsInter.totalSgst,
            totalIgst: regTotalsInter.totalIgst,
            amount: regTotalsInter.amount,
            method: 'Card',
        },
        {
            id: 'EXP-COMP-1',
            date: '2026-04-22',
            firmId: COMP_FIRM.id,
            category: 'Rent',
            description: 'Comp Shop Rent',
            vendorName: 'Landlord Corp',
            vendorGstin: '07FFFFF5555F1Z5',
            invoiceNumber: 'LC-01',
            isGst: true,
            isInterstate: false,
            items: compLines,
            subtotal: compTotals.subtotal,
            taxAmount: compTotals.taxAmount,
            totalCgst: compTotals.totalCgst,
            totalSgst: compTotals.totalSgst,
            totalIgst: compTotals.totalIgst,
            amount: compTotals.amount,
            method: 'Bank Transfer',
        },
    ];

    it('includes eligible Regular-firm expense ITC in GSTR-3B Table 4 and excludes blocked/Composition expenses', () => {
        const lookup = buildGstLookup([REGULAR_FIRM, COMP_FIRM], []);

        const reg3b = computeGstr3b([], [], lookup, expenses.filter(e => e.firmId === REGULAR_FIRM.id));
        // L1 eligible: CGST 180, SGST 180; L2 blocked: excluded; L3 eligible: IGST 900
        assert.equal(reg3b.itcCgst, 180);
        assert.equal(reg3b.itcSgst, 180);
        assert.equal(reg3b.itcIgst, 900);

        // Composition firm must have 0 ITC even if expense lines are marked itcEligible
        const comp3b = computeGstr3b([], [], lookup, expenses.filter(e => e.firmId === COMP_FIRM.id));
        assert.equal(comp3b.itcCgst, 0);
        assert.equal(comp3b.itcSgst, 0);
        assert.equal(comp3b.itcIgst, 0);

        // buildFirmGstReturns firm-scopes expenses cleanly
        const regPack = buildFirmGstReturns(
            REGULAR_FIRM, [], [], [], lookup, expenses,
        );
        assert.ok(regPack.gstr3b);
        assert.equal(regPack.gstr3b.itcCgst, 180);
        assert.equal(regPack.gstr3b.itcSgst, 180);
        assert.equal(regPack.gstr3b.itcIgst, 900);
    });

    it('emits balanced multi-ledger Tally Prime Payment vouchers for Regular and Composition expenses', () => {
        const lookup = buildGstLookup([REGULAR_FIRM, COMP_FIRM], []);
        const { xml, voucherCount } = buildTallyPrimeXml({
            companyName: REGULAR_FIRM.shopDetails.name,
            transactions: [],
            purchases: [],
            expenses,
            paymentVouchers: [],
            suppliers: [],
            gstLookup: lookup,
        });

        assert.equal(voucherCount, 3, 'Expected 3 expense vouchers in Tally XML');
        const vouchers = xml.match(/<VOUCHER[\s\S]*?<\/VOUCHER>/g) ?? [];
        assert.equal(vouchers.length, 3, 'Expected 3 expense vouchers in Tally XML');

        // Verify every voucher in XML sums its <AMOUNT> entries to 0.00
        for (const v of vouchers) {
            const amounts = [...v.matchAll(/<AMOUNT>([^<]+)<\/AMOUNT>/g)].map(m => Number(m[1]));
            const sumPaise = Math.round(amounts.reduce((a, b) => a + b, 0) * 100);
            assert.equal(sumPaise, 0, `Voucher XML amounts must sum to 0.00 (got ${sumPaise} paise)`);
        }

        // Regular intrastate voucher splits eligible tax into Input CGST/SGST and books blocked line full total (1050) to Indirect Expenses - Other
        assert.ok(xml.includes('Indirect Expenses - Office Supplies'));
        assert.ok(xml.includes('Indirect Expenses - Other'));
        assert.ok(xml.includes('Input CGST'));
        assert.ok(xml.includes('Input SGST'));
        assert.ok(xml.includes('Input IGST'));
        assert.ok(xml.includes('-1050.00'), 'ITC-ineligible line must book full tax-inclusive amount to expense ledger');

        // Composition voucher must book full 11800 to Indirect Expenses - Rent without Input CGST/SGST
        const compVoucher = vouchers[2];
        assert.ok(compVoucher.includes('Indirect Expenses - Rent'));
        assert.ok(compVoucher.includes('-11800.00'));
        assert.ok(!compVoucher.includes('Input CGST'), 'Composition firm must not emit Input CGST ledger');
    });

    it('includes itemized Expense Register as Sheet 7 in CA Excel workbook', () => {
        const lookup = buildGstLookup([REGULAR_FIRM, COMP_FIRM], []);
        const regPack = buildFirmGstReturns(REGULAR_FIRM, [], [], [], lookup, expenses);
        assert.ok(regPack.gstr3b);
        const xlsxBuf = buildCaWorkbookXlsx({
            firmName: REGULAR_FIRM.shopDetails.name,
            periodLabel: '2026-04-01 to 2026-04-30',
            profitLoss: computeProfitLoss([], expenses),
            gstReturns: [regPack],
            receivablesAging: computePartyReceivablesAging([]),
            payablesAging: computePartyPayablesAging([], []),
            stockValuation: computeStockValuation([], []),
            expenses: expenses.filter(e => e.firmId === REGULAR_FIRM.id),
            firms: [REGULAR_FIRM, COMP_FIRM],
        });

        const wbName = 'xl/workbook.xml';
        const wbAt = xlsxBuf.indexOf(wbName);
        assert.ok(wbAt !== -1, 'Expected xl/workbook.xml in XLSX buffer');
        const wbSize = xlsxBuf.readUInt32LE(wbAt - 12);
        const workbookXml = zlib.inflateRawSync(xlsxBuf.subarray(wbAt + wbName.length, wbAt + wbName.length + wbSize)).toString('utf8');
        assert.ok(workbookXml.includes('Expense Register'), 'Workbook must define Expense Register sheet');
        const sheet7 = readSheetXml(xlsxBuf, 7);
        assert.ok(sheet7.includes('HSN/SAC'));
        assert.ok(sheet7.includes('Stationery'));
        assert.ok(sheet7.includes('Blocked Food'));
        assert.ok(sheet7.includes('Cloud Ads'));
        assert.ok(sheet7.includes('Metro Mart'));
        assert.ok(sheet7.includes('Total'));
    });
});

describe('SQLite Startup Migration, Receipt Storage API, Backups, Period Locks & Audit Restore', () => {
    it('automatically migrates legacy flat expenses on DB init and seeds expenseCategories', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-exp-mig-'));
        try {
            const dbPath = path.join(tmpDir, 'bsms.sqlite');
            // First init DB cleanly, write a legacy flat expense, delete expenseCategories, close, then re-init
            const firstStore = createDb({ dataDir: tmpDir, dbPath });
            firstStore.init();
            firstStore.setData('expenses', [
                { id: 'LEG-1', date: '2026-03-01', category: 'Rent', description: 'March Rent', amount: 12000, method: 'Cash' },
            ]);
            firstStore.close();

            const store = createDb({ dataDir: tmpDir, dbPath });
            store.init();

            const migratedExpenses = (store.getData('expenses')?.value as Expense[] | undefined) ?? [];
            assert.equal(migratedExpenses.length, 1);
            assert.equal(migratedExpenses[0].id, 'LEG-1');
            assert.equal(migratedExpenses[0].amount, 12000);
            assert.equal(migratedExpenses[0].isGst, false);
            assert.equal(migratedExpenses[0].items?.length, 1);
            assert.equal(migratedExpenses[0].items?.[0].category, 'Rent');

            const seededCategories = (store.getData('expenseCategories')?.value as ExpenseCategoryMaster[] | undefined) ?? [];
            assert.ok(seededCategories.length >= DEFAULT_EXPENSE_CATEGORIES.length);
            store.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('validates receipt magic bytes, rejects spoofing/oversize/traversal, and serves upload/download/delete API', async () => {
        assert.equal(verifyReceiptMagicBytes(VALID_JPEG, 'image/jpeg'), true);
        assert.equal(verifyReceiptMagicBytes(VALID_PNG, 'image/png'), true);
        assert.equal(verifyReceiptMagicBytes(VALID_PDF, 'application/pdf'), true);
        assert.equal(verifyReceiptMagicBytes(VALID_PDF, 'image/jpeg'), false);

        const app = await startTestApp();
        try {
            const { token } = await app.login('admin', 'admin123');

            // 1. Valid PDF upload
            const pdfUp = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: {
                    filename: '../invoice 01?.pdf',
                    mimeType: 'application/pdf',
                    dataBase64: VALID_PDF.toString('base64'),
                },
            });
            assert.equal(pdfUp.status, 201);
            assert.ok(pdfUp.json.receipt?.id);
            assert.equal(pdfUp.json.receipt.mimeType, 'application/pdf');
            assert.equal(pdfUp.json.receipt.sizeBytes, VALID_PDF.length);
            assert.ok(!pdfUp.json.receipt.filename.includes('..'), 'Filename must be sanitized');

            // 2. Download returns exact bytes
            const pdfGetRes = await fetch(`${app.baseUrl}/api/expenses/receipts/${pdfUp.json.receipt.id}`, {
                headers: { Authorization: `Bearer ${token}` },
            });
            assert.equal(pdfGetRes.status, 200);
            assert.equal(pdfGetRes.headers.get('content-type'), 'application/pdf');
            const downloaded = Buffer.from(await pdfGetRes.arrayBuffer());
            assert.deepEqual(downloaded, VALID_PDF);

            // 3. Valid JPEG & PNG uploads
            const jpgUp = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: { filename: 'bill.jpg', mimeType: 'image/jpeg', dataBase64: VALID_JPEG.toString('base64') },
            });
            assert.equal(jpgUp.status, 201);

            const pngUp = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: { filename: 'bill.png', mimeType: 'image/png', dataBase64: VALID_PNG.toString('base64') },
            });
            assert.equal(pngUp.status, 201);

            // 4. Reject disallowed MIME type
            const badMime = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: { filename: 'x.html', mimeType: 'text/html', dataBase64: Buffer.from('<script>').toString('base64') },
            });
            assert.equal(badMime.status, 400);

            // 5. Reject spoofed magic bytes
            const spoofed = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: { filename: 'fake.jpg', mimeType: 'image/jpeg', dataBase64: VALID_PDF.toString('base64') },
            });
            assert.equal(spoofed.status, 400);

            // 6. Reject > 5 MB file (Express body limit or receiptStorage limit returns 413)
            const oversized = Buffer.concat([VALID_PDF, Buffer.alloc(5 * 1024 * 1024 + 100)]);
            const tooBig = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: { filename: 'huge.pdf', mimeType: 'application/pdf', dataBase64: oversized.toString('base64') },
            });
            assert.ok(tooBig.status === 413 || tooBig.status === 400, `Expected 413 or 400 for >5MB file, got ${tooBig.status}`);

            // 7. Reject path traversal IDs on GET and DELETE
            const travGet = await app.request('/api/expenses/receipts/..%2Fbsms.sqlite', { token });
            assert.equal(travGet.status, 404);
            const travDel = await app.request('/api/expenses/receipts/bad..id', { method: 'DELETE', token });
            assert.equal(travDel.status, 400);

            // 8. Delete receipt and verify 404 afterward
            const delRes = await app.request(`/api/expenses/receipts/${pdfUp.json.receipt.id}`, { method: 'DELETE', token });
            assert.equal(delRes.status, 200);
            assert.equal(delRes.json.deleted, true);

            const afterDel = await app.request(`/api/expenses/receipts/${pdfUp.json.receipt.id}`, { token });
            assert.equal(afterDel.status, 404);

            // 9. Saving voucher with receipt metadata stores no base64/file bytes in expenses JSON
            const expenseWithReceipt: Expense = {
                id: 'EXP-REC-1',
                date: '2026-05-05',
                firmId: REGULAR_FIRM.id,
                category: 'Rent',
                description: 'May Rent',
                isGst: false,
                items: [{ id: 'L1', category: 'Rent', description: 'May Rent', taxableValue: 5000, gstRate: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, taxAmount: 0, lineTotal: 5000, itcEligible: false }],
                subtotal: 5000,
                taxAmount: 0,
                totalCgst: 0,
                totalSgst: 0,
                totalIgst: 0,
                amount: 5000,
                method: 'Bank Transfer',
                receipt: jpgUp.json.receipt,
            };
            const putExp = await app.request('/api/data/expenses', {
                method: 'PUT',
                token,
                body: { value: [expenseWithReceipt], version: app.db.getData('expenses')?.version ?? 0 },
            });
            assert.equal(putExp.status, 200);
            const storedRaw = JSON.stringify(app.db.getData('expenses')?.value);
            assert.ok(!storedRaw.includes('dataBase64'));
            assert.ok(storedRaw.includes(jpgUp.json.receipt.id));
        } finally {
            await app.close();
        }
    });

    it('includes receipt files in workspace backup and staged cold restore', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saledge-exp-bkp-'));
        try {
            const dbPath = path.join(tmpDir, 'bsms.sqlite');
            const store = createDb({ dataDir: tmpDir, dbPath });
            store.init();

            // Save a receipt on disk
            const meta = saveReceiptFile(tmpDir, 'live', {
                filename: 'receipt-backup.pdf',
                mimeType: 'application/pdf',
                buffer: VALID_PDF,
            });
            assert.equal(receiptFileExists(tmpDir, 'live', meta.id), true);

            // Create backup — should snapshot receipts dir alongside sqlite file
            const backupFile = await store.backupDatabase('manual');
            const backupReceiptsDir = `${backupFile.replace(/\.sqlite$/i, '')}.receipts`;
            assert.ok(fs.existsSync(backupReceiptsDir), 'Backup must snapshot receipts directory');

            // Delete the receipt from live workspace
            deleteReceiptFile(tmpDir, 'live', meta.id);
            assert.equal(receiptFileExists(tmpDir, 'live', meta.id), false);

            // Stage restore and apply on next cold boot
            store.stageBackupRestore(path.basename(backupFile), 'admin');
            store.close();

            const restoredStore = createDb({ dataDir: tmpDir, dbPath });
            restoredStore.init();
            assert.equal(receiptFileExists(tmpDir, 'live', meta.id), true, 'Cold restore must restore receipt file');
            const readBack = readReceiptFile(tmpDir, 'live', meta.id);
            assert.ok(readBack);
            assert.deepEqual(readBack.buffer, VALID_PDF);
            restoredStore.close();
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('enforces firm-scoped period locks on expenses and restores deleted GST vouchers safely (including orphan receipt stripping)', async () => {
        // Direct validator check
        const validCheck = validateExpenseRestore({
            id: 'EXP-V1',
            date: '2026-05-01',
            category: 'Rent',
            description: 'Rent',
            amount: 1180,
            method: 'Cash',
            items: [{ id: 'L1', category: 'Rent', description: 'Rent', taxableValue: 1000, gstRate: 18, cgstAmount: 90, sgstAmount: 90, igstAmount: 0, taxAmount: 180, lineTotal: 1180, itcEligible: true }],
        }, []);
        assert.equal(validCheck.ok, true);

        const badItemsCheck = validateExpenseRestore({
            id: 'EXP-V2',
            date: '2026-05-01',
            category: 'Rent',
            description: 'Rent',
            amount: 1180,
            method: 'Cash',
            items: [],
        }, []);
        assert.equal(badItemsCheck.ok, false);

        const app = await startTestApp();
        try {
            const { token } = await app.login('admin', 'admin123');

            // Seed two firms and close April 2026 ONLY for REGULAR_FIRM
            await app.request('/api/data/firms', {
                method: 'PUT',
                token,
                body: { value: [REGULAR_FIRM, COMP_FIRM], version: app.db.getData('firms')?.version ?? 0 },
            });
            const closeRes = await app.request('/api/closes', {
                method: 'POST',
                token,
                body: {
                    firmId: REGULAR_FIRM.id,
                    periodType: 'monthly',
                    year: 2026,
                    month: 4,
                    snapshot: {
                        revenue: 0, returns: 0, netRevenue: 0, cogs: 0, grossProfit: 0,
                        expenses: 0, netProfit: 0, cashIn: 0, cashOut: 0, netCash: 0,
                        transactionCount: 0, purchaseCount: 0, expenseCount: 0,
                    },
                },
            });
            assert.equal(closeRes.status, 201);

            // Saving an expense in closed April for REGULAR_FIRM must be blocked (423 Locked)
            const blockedRes = await app.request('/api/data/expenses', {
                method: 'PUT',
                token,
                body: {
                    value: [{
                        id: 'EXP-LOCK-1',
                        date: '2026-04-15',
                        firmId: REGULAR_FIRM.id,
                        category: 'Rent',
                        description: 'Locked Month Rent',
                        amount: 5000,
                        method: 'Cash',
                    }],
                    version: app.db.getData('expenses')?.version ?? 0,
                },
            });
            assert.equal(blockedRes.status, 423);

            // Saving an expense in April for COMP_FIRM (not closed) must succeed
            const allowedComp = await app.request('/api/data/expenses', {
                method: 'PUT',
                token,
                body: {
                    value: [{
                        id: 'EXP-OPEN-1',
                        date: '2026-04-15',
                        firmId: COMP_FIRM.id,
                        category: 'Rent',
                        description: 'Open Firm Rent',
                        amount: 5000,
                        method: 'Cash',
                    }],
                    version: app.db.getData('expenses')?.version ?? 0,
                },
            });
            assert.equal(allowedComp.status, 200);

            // Audit restore of a deleted GST expense voucher whose receipt was deleted from disk
            const up = await app.request('/api/expenses/receipts', {
                method: 'POST',
                token,
                body: { filename: 'orphan.pdf', mimeType: 'application/pdf', dataBase64: VALID_PDF.toString('base64') },
            });
            assert.equal(up.status, 201);

            const deletedVoucher: Expense = {
                id: 'EXP-AUD-1',
                date: '2026-05-10',
                firmId: REGULAR_FIRM.id,
                category: 'Office Supplies',
                description: 'Restorable GST Expense',
                isGst: true,
                isInterstate: false,
                items: [{
                    id: 'L1',
                    category: 'Office Supplies',
                    description: 'Paper',
                    hsnSac: '4802',
                    taxableValue: 1000,
                    gstRate: 18,
                    cgstAmount: 90,
                    sgstAmount: 90,
                    igstAmount: 0,
                    taxAmount: 180,
                    lineTotal: 1180,
                    itcEligible: true,
                }],
                subtotal: 1000,
                taxAmount: 180,
                totalCgst: 90,
                totalSgst: 90,
                totalIgst: 0,
                amount: 1180,
                method: 'UPI',
                receipt: up.json.receipt,
            };

            // Delete receipt file from disk before restoring
            await app.request(`/api/expenses/receipts/${up.json.receipt.id}`, { method: 'DELETE', token });

            // Record an audit delete event and invoke audit restore endpoint
            const auditId = app.db.appendAuditLog({
                action: 'DELETE',
                entityType: 'Expense',
                entityId: deletedVoucher.id,
                details: 'Deleted GST expense voucher',
                username: 'admin',
                role: 'admin',
                snapshot: JSON.stringify(deletedVoucher),
            });

            const restoreRes = await app.request('/api/commands/workflows/restore-snapshot', {
                method: 'POST',
                token,
                body: { auditId },
            });
            assert.equal(restoreRes.status, 200);

            const restoredList = (app.db.getData('expenses')?.value as Expense[] | undefined) ?? [];
            const restored = restoredList.find(e => e.id === deletedVoucher.id);
            assert.ok(restored, 'Deleted GST expense must be restored');
            assert.equal(restored.items?.length, 1);
            assert.equal(restored.taxAmount, 180);
            assert.equal(restored.receipt, undefined, 'Orphaned receipt reference must be stripped when file is missing');
        } finally {
            await app.close();
        }
    });
});
