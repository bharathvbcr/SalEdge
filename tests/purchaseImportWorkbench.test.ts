import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    LEGACY_CSV_HEADERS,
    PLAIN_CSV_HEADERS,
    autoMapCsvHeaders,
    buildStagingRowsFromCsv,
    buildStagingRowsFromJson,
    exportFailedStagingRowsCsv,
    findDuplicatePurchases,
    parsePurchaseCsv,
    parseRawCsvTable,
    parseSerialsWithDelimiter,
    purchaseCsvTemplate,
    validateStagingRows,
} from '../utils/purchaseImport.ts';
import { exportPurchasesCsv, exportPurchasesJson } from '../utils/purchaseExport.ts';
import { InventoryItem, ProductType, Purchase, Supplier } from '../types.ts';

const suppliers: Supplier[] = [
    { id: 'SUP-1', name: 'Exide Distributor', contactPerson: 'Ravi', phone: '9999999999', gstin: '27AABCE1234F1Z5' },
    { id: 'SUP-2', name: 'Amaron Depot', contactPerson: 'Kiran', phone: '8888888888' },
];

const productTypes: ProductType[] = [
    {
        id: 'PROD-1',
        brandName: 'Exide',
        name: '150Ah Tubular',
        category: 'Inverter',
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' },
    },
    {
        id: 'PROD-2',
        brandName: 'Amaron',
        name: '100Ah Flat Plate',
        category: 'Inverter',
        specifications: { capacity: '100Ah', voltage: '12V', technology: 'Flat Plate', cRating: 'C20' },
    },
];

const ctx = { suppliers, productTypes, defaultFirmId: 'FIRM-1' };

describe('purchase import template and export compatibility', () => {
    it('purchaseCsvTemplate uses plain-language headers', () => {
        const headerLine = purchaseCsvTemplate().split('\n')[0];
        assert.equal(headerLine, PLAIN_CSV_HEADERS.join(','));
        assert.ok(headerLine.includes('Invoice Number'));
        assert.ok(headerLine.includes('Serial Numbers'));
        assert.ok(!headerLine.includes('supplierInvoiceNumber'));
    });

    it('exportPurchasesCsv preserves legacy camelCase headers and round-trips through parsePurchaseCsv', () => {
        const samplePurchase: Purchase = {
            id: 'PUR-1',
            firmId: 'FIRM-1',
            supplierId: 'SUP-1',
            supplierInvoiceNumber: 'INV-500',
            date: '2026-04-01',
            entryDate: '2026-04-01T10:00:00.000Z',
            status: 'Received',
            paymentStatus: 'Paid',
            paidAmount: 20060,
            paymentMethod: 'Bank Transfer',
            subtotal: 17000,
            totalTax: 3060,
            totalAmount: 20060,
            items: [{
                productTypeId: 'PROD-1',
                type: 'New',
                quantity: 2,
                unitPrice: 8500,
                mrp: 12000,
                taxRate: 18,
                taxAmount: 3060,
                total: 20060,
                batchNumber: 'B-26',
                serialNumbers: ['SN-101', 'SN-102'],
            }],
        };

        const exportedCsv = exportPurchasesCsv([samplePurchase], suppliers, productTypes);
        assert.equal(exportedCsv.split('\n')[0], LEGACY_CSV_HEADERS.join(','));

        const roundTripped = parsePurchaseCsv(exportedCsv, ctx);
        assert.equal(roundTripped.errors.length, 0);
        assert.equal(roundTripped.purchases.length, 1);
        assert.equal(roundTripped.purchases[0].supplierInvoiceNumber, 'INV-500');
        assert.deepEqual(roundTripped.purchases[0].items[0].serialNumbers, ['SN-101', 'SN-102']);

        const exportedJson = exportPurchasesJson([samplePurchase], suppliers, productTypes);
        const parsedJson = JSON.parse(exportedJson);
        assert.equal(parsedJson.purchases.length, 1);
        assert.equal(parsedJson.purchases[0].supplierInvoiceNumber, 'INV-500');
    });
});

describe('autoMapCsvHeaders and serial delimiter parsing', () => {
    it('auto-maps custom distributor column names like Bill No, Vendor, Item, Rate', () => {
        const headers = ['Bill No', 'Vendor', 'Bill Date', 'Item', 'Qty', 'Rate', 'MRP', 'GST', 'Serials'];
        const mapping = autoMapCsvHeaders(headers);

        assert.equal(mapping.supplierInvoiceNumber, 'Bill No');
        assert.equal(mapping.supplierName, 'Vendor');
        assert.equal(mapping.date, 'Bill Date');
        assert.equal(mapping.productName, 'Item');
        assert.equal(mapping.quantity, 'Qty');
        assert.equal(mapping.unitPrice, 'Rate');
        assert.equal(mapping.mrp, 'MRP');
        assert.equal(mapping.taxRate, 'GST');
        assert.equal(mapping.serialNumbers, 'Serials');
    });

    it('auto-maps both plain-language template headers and legacy camelCase headers', () => {
        const plainMap = autoMapCsvHeaders([...PLAIN_CSV_HEADERS]);
        assert.equal(plainMap.supplierInvoiceNumber, 'Invoice Number');
        assert.equal(plainMap.taxRate, 'GST Rate (%)');
        assert.equal(plainMap.serialNumbers, 'Serial Numbers');

        const legacyMap = autoMapCsvHeaders([...LEGACY_CSV_HEADERS]);
        assert.equal(legacyMap.supplierInvoiceNumber, 'supplierInvoiceNumber');
        assert.equal(legacyMap.taxRate, 'taxRate');
        assert.equal(legacyMap.serialNumbers, 'serialNumbers');
    });

    it('parses serial numbers with auto, pipe, and semicolon delimiters', () => {
        assert.deepEqual(parseSerialsWithDelimiter('SN1|SN2;SN3', 'auto'), ['SN1', 'SN2', 'SN3']);
        assert.deepEqual(parseSerialsWithDelimiter('SN1|SN2;SN3', '|'), ['SN1', 'SN2;SN3']);
        assert.deepEqual(parseSerialsWithDelimiter('SN1;SN2;SN3', ';'), ['SN1', 'SN2', 'SN3']);
    });
});

describe('staging workbench validation, inline fixes, and failed-row CSV export', () => {
    it('flags cell-level errors and clears them immediately when edited or entity created', () => {
        const csv = [
            'Bill No,Vendor,Item,Qty,Rate,MRP,GST,Serials',
            'BILL-1,Exide Distributor,Exide 150Ah Tubular,2,8500.33,12000,18,SN001',
            'BILL-2,New Vendor Co,Unknown Battery 200Ah,1,9000,13000,35,SN003',
        ].join('\n');

        const { headers, rows } = parseRawCsvTable(csv);
        const mapping = autoMapCsvHeaders(headers);
        const staging = buildStagingRowsFromCsv(rows, headers, mapping, ctx);

        const existingInv: InventoryItem[] = [{
            id: 'INV-1',
            firmId: 'SHARED',
            productTypeId: 'PROD-1',
            type: 'New',
            serialNumber: 'EXISTING-SN',
            purchaseDate: '2026-01-01',
            purchasePrice: 8000,
            mrp: 11000,
            stock: 1,
        }];

        const v1 = validateStagingRows(staging, ctx, existingInv, 'auto');
        assert.equal(v1.validCount, 0);
        assert.equal(v1.invalidCount, 2);

        const row1Errs = v1.rowResults.get(staging[0].rowId)!.fieldErrors;
        assert.ok(row1Errs.serialNumbersRaw?.includes('Need 2 serials'));

        const row2Errs = v1.rowResults.get(staging[1].rowId)!.fieldErrors;
        assert.ok(row2Errs.supplierId);
        assert.ok(row2Errs.productTypeId);
        assert.ok(row2Errs.taxRate?.includes('0% and 28%'));

        // Fix row 1 inline by supplying both serials
        const fixedStaging = staging.map((r, idx) =>
            idx === 0 ? { ...r, serialNumbersRaw: 'SN001|SN002' } : r,
        );
        const v2 = validateStagingRows(fixedStaging, ctx, existingInv, 'auto');
        assert.equal(v2.validCount, 1);
        assert.equal(v2.invalidCount, 1);
        assert.equal(v2.validDrafts.length, 1);
        // Paise-exact rounding: 2 * 8500.33 = 17000.66; 18% GST = 3060.12; total = 20060.78
        assert.equal(v2.validDrafts[0].subtotal, 17000.66);
        assert.equal(v2.validDrafts[0].totalTax, 3060.12);
        assert.equal(v2.validDrafts[0].totalAmount, 20060.78);

        // Export remaining failed rows with plain-language headers
        const failedCsv = exportFailedStagingRowsCsv(fixedStaging, v2, ctx);
        const failedLines = failedCsv.trim().split('\n');
        assert.equal(failedLines.length, 2);
        assert.ok(failedLines[0].startsWith(PLAIN_CSV_HEADERS.join(',')));
        assert.ok(failedLines[1].includes('BILL-2'));
    });

    it('detects duplicate serial numbers across rows and against existing inventory', () => {
        const csv = [
            'Invoice Number,Supplier Name,Product Name,Quantity,Unit Price,MRP,GST Rate (%),Serial Numbers',
            'INV-A,Exide Distributor,Exide 150Ah Tubular,1,8000,11000,18,DUP-001',
            'INV-B,Exide Distributor,Exide 150Ah Tubular,1,8000,11000,18,DUP-001',
        ].join('\n');

        const { headers, rows } = parseRawCsvTable(csv);
        const staging = buildStagingRowsFromCsv(rows, headers, autoMapCsvHeaders(headers), ctx);
        const validation = validateStagingRows(staging, ctx, [], 'auto');

        assert.equal(validation.validCount, 0);
        assert.ok(validation.rowResults.get(staging[0].rowId)!.fieldErrors.serialNumbersRaw?.includes('duplicated in another import row'));
    });

    it('supports JSON staging rows and Ordered status without serials', () => {
        const json = JSON.stringify({
            purchases: [{
                supplierInvoiceNumber: 'JSON-1',
                supplierName: 'Amaron Depot',
                status: 'Ordered',
                items: [{ productName: 'Amaron 100Ah Flat Plate', quantity: 3, unitPrice: 6000, mrp: 8500, taxRate: 18 }],
            }],
        });
        const built = buildStagingRowsFromJson(json, ctx);
        assert.equal(built.fatalError, undefined);
        assert.equal(built.rows.length, 1);

        const validation = validateStagingRows(built.rows, ctx, [], 'auto');
        assert.equal(validation.validCount, 1);
        assert.equal(validation.validDrafts[0].status, 'Ordered');
    });

    it('validates 500 staging rows and duplicate detection smoothly', () => {
        const lines = ['Invoice Number,Supplier Name,Product Name,Quantity,Unit Price,MRP,GST Rate (%),Order Status,Serial Numbers'];
        for (let i = 1; i <= 500; i++) {
            lines.push(`INV-${i},Exide Distributor,Exide 150Ah Tubular,1,8500,12000,18,Received,SN-BATCH-${i}`);
        }
        const { headers, rows } = parseRawCsvTable(lines.join('\n'));
        const staging = buildStagingRowsFromCsv(rows, headers, autoMapCsvHeaders(headers), ctx);
        const t0 = Date.now();
        const validation = validateStagingRows(staging, ctx, [], 'auto');
        const dupes = findDuplicatePurchases(validation.validDrafts, []);
        const elapsed = Date.now() - t0;

        assert.equal(validation.validCount, 500);
        assert.equal(validation.validDrafts.length, 500);
        assert.equal(dupes.length, 0);
        assert.ok(elapsed < 1000, `Expected 500-row validation under 1000ms, took ${elapsed}ms`);
    });
});
