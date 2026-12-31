import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from '@e965/xlsx';
import {
    autoMapColumns,
    detectPresetFromHeaders,
    parseCsvText,
    parseExcelBuffer,
    parseNumericAmount,
    normalizeIsoDate,
} from '../utils/migrationParsers.ts';
import { parseTallyMastersXml, XmlDomParserLike } from '../utils/tallyXmlParser.ts';
import {
    buildAtomicImportPayload,
    buildDryRunFromMappedRows,
    buildDryRunFromTallyXml,
    ExistingMigrationData,
} from '../utils/migrationEngine.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { buildCustomerIndex, searchCustomers } from '../utils/customerLookup.ts';
import { computePayablesAging, computeReceivablesAging } from '../utils/reports.ts';
import { CustomerMaster, ProductType, Supplier } from '../types.ts';

/**
 * Minimal DOMParser shim for Node tests (in browsers, native window.DOMParser is used).
 */
class MiniNodeElement {
    tagName: string;
    attrs: Record<string, string>;
    children: MiniNodeElement[] = [];
    text = '';

    constructor(tagName: string, attrs: Record<string, string> = {}) {
        this.tagName = tagName;
        this.attrs = attrs;
    }

    get textContent(): string {
        return this.text + this.children.map(c => c.textContent).join('');
    }

    getAttribute(name: string): string | null {
        return this.attrs[name] ?? this.attrs[name.toUpperCase()] ?? this.attrs[name.toLowerCase()] ?? null;
    }

    getElementsByTagName(name: string): MiniNodeElement[] {
        const target = name.toUpperCase();
        const out: MiniNodeElement[] = [];
        const walk = (node: MiniNodeElement) => {
            for (const child of node.children) {
                if (child.tagName.toUpperCase() === target) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }
}

function createNodeXmlParser(): XmlDomParserLike {
    return {
        parseFromString(xml: string): Document {
            const root = new MiniNodeElement('#document');
            const stack: MiniNodeElement[] = [root];
            const tokenRe = /<\?[^?]*\?>|<!--[\s\S]*?-->|<\/([A-Za-z0-9_.:-]+)\s*>|<([A-Za-z0-9_.:-]+)([^>]*?)(\/?)>|([^<]+)/g;
            let match: RegExpExecArray | null;
            let hasError = false;

            while ((match = tokenRe.exec(xml)) !== null) {
                const [, closeTag, openTag, attrStr, selfClose, text] = match;
                if (closeTag) {
                    const top = stack[stack.length - 1];
                    if (!top || top.tagName !== closeTag) {
                        hasError = true;
                        break;
                    }
                    stack.pop();
                } else if (openTag) {
                    const attrs: Record<string, string> = {};
                    const attrRe = /([A-Za-z0-9_.:-]+)\s*=\s*"([^"]*)"/g;
                    let am: RegExpExecArray | null;
                    while ((am = attrRe.exec(attrStr || '')) !== null) {
                        attrs[am[1]] = am[2];
                    }
                    const el = new MiniNodeElement(openTag, attrs);
                    stack[stack.length - 1].children.push(el);
                    if (!selfClose) stack.push(el);
                } else if (text) {
                    stack[stack.length - 1].text += text;
                }
            }

            if (hasError || stack.length !== 1) {
                const errDoc = new MiniNodeElement('#document');
                const errEl = new MiniNodeElement('parsererror');
                errEl.text = 'Malformed XML document';
                errDoc.children.push(errEl);
                return errDoc as unknown as Document;
            }
            return root as unknown as Document;
        },
    };
}

const EMPTY_EXISTING: ExistingMigrationData = {
    productTypes: [],
    inventory: [],
    inventoryLogs: [],
    suppliers: [],
    customers: [],
};

describe('migrationParsers (CSV, Excel, Presets)', () => {
    it('parses Vyapar CSV headers and auto-maps columns', () => {
        const csv = [
            'Item name*,Item code,HSN,Category,Sale price,Purchase price,Opening stock quantity,Min stock to maintain',
            '"Exide InvaTubular IT500 150Ah",EX-IT500,85071000,Inverter,14500,11800,6,2',
            '"Amaron Pro 55Ah",AM-55,85071000,Automotive,6200,4900,4,2',
        ].join('\n');

        const sheet = parseCsvText(csv, 'vyapar-items.csv');
        assert.equal(sheet.rows.length, 2);
        assert.equal(detectPresetFromHeaders(sheet.headers), 'vyapar');

        const mapping = autoMapColumns(sheet.headers, 'products', 'vyapar');
        assert.equal(mapping.name, 'Item name*');
        assert.equal(mapping.barcode, 'Item code');
        assert.equal(mapping.hsnCode, 'HSN');
        assert.equal(mapping.mrp, 'Sale price');
        assert.equal(mapping.purchasePrice, 'Purchase price');
        assert.equal(mapping.openingStock, 'Opening stock quantity');
        assert.equal(mapping.lowStockThreshold, 'Min stock to maintain');
    });

    it('parses real .xlsx workbooks locally via @e965/xlsx', () => {
        const wb = XLSX.utils.book_new();
        const ws = XLSX.utils.aoa_to_sheet([
            ['Party Name', 'Mobile Number', 'GSTIN', 'Billing Address', 'Opening Balance', 'As of Date'],
            ['Apex Logistics', '9876543210', '27ABCDE1234F1Z5', 'Pune MH', '18500', '01/04/2026'],
            ['Metro Travels', '9123456780', '', 'Mumbai MH', '₹7,250', '2026-04-01'],
        ]);
        XLSX.utils.book_append_sheet(wb, ws, 'Parties');
        const arr = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

        const parsed = parseExcelBuffer(arr);
        assert.deepEqual(parsed.sheetNames, ['Parties']);
        const sheet = parsed.sheets['Parties'];
        assert.equal(sheet.rows.length, 2);
        assert.equal(detectPresetFromHeaders(sheet.headers), 'mybillbook');

        const mapping = autoMapColumns(sheet.headers, 'customers', 'mybillbook');
        assert.equal(mapping.name, 'Party Name');
        assert.equal(mapping.phone, 'Mobile Number');
        assert.equal(mapping.openingBalance, 'Opening Balance');

        const dryRun = buildDryRunFromMappedRows(sheet.rows, 'customers', mapping, EMPTY_EXISTING, '2026-04-01');
        assert.equal(dryRun.newCustomers.length, 2);
        assert.equal(dryRun.errors.length, 0);
        assert.equal(dryRun.totals.openingReceivables, 25750);
        assert.equal(dryRun.newCustomers[0].openingBalanceDate, '2026-04-01');
    });

    it('rejects empty or invalid spreadsheets gracefully', () => {
        assert.throws(() => parseCsvText('OnlyHeaderRow'), /header row and at least one data row/i);
        assert.throws(() => parseExcelBuffer(new ArrayBuffer(0)), /empty/i);
        assert.equal(parseNumericAmount('₹12,500.50'), 12500.5);
        assert.equal(normalizeIsoDate('15/08/2026'), '2026-08-15');
    });
});

describe('tallyXmlParser (TallyPrime Masters XML)', () => {
    const parser = createNodeXmlParser();

    it('extracts STOCKITEM, Sundry Debtors, and Sundry Creditors with Dr/Cr balances', () => {
        const xml = `
        <ENVELOPE>
          <BODY>
            <IMPORTDATA>
              <REQUESTDATA>
                <TALLYMESSAGE>
                  <STOCKITEM NAME="Exide IT500 150Ah">
                    <PARENT>Exide</PARENT>
                    <CATEGORY>Inverter</CATEGORY>
                    <GSTDETAILS.LIST>
                      <HSNCODE>85071000</HSNCODE>
                    </GSTDETAILS.LIST>
                    <OPENINGBALANCE>8 Nos</OPENINGBALANCE>
                    <OPENINGRATE>11500.00/Nos</OPENINGRATE>
                    <OPENINGVALUE>-92000.00</OPENINGVALUE>
                  </STOCKITEM>
                </TALLYMESSAGE>
                <TALLYMESSAGE>
                  <LEDGER NAME="Sharma Motors">
                    <PARENT>Sundry Debtors</PARENT>
                    <PARTYGSTIN>27AABCS1234F1Z2</PARTYGSTIN>
                    <LEDGERMOBILE>9822001122</LEDGERMOBILE>
                    <ADDRESS.LIST>
                      <ADDRESS>Plot 14, MIDC</ADDRESS>
                      <ADDRESS>Pune</ADDRESS>
                    </ADDRESS.LIST>
                    <OPENINGBALANCE>-15000.00</OPENINGBALANCE>
                  </LEDGER>
                </TALLYMESSAGE>
                <TALLYMESSAGE>
                  <LEDGER NAME="Exide Distributors India">
                    <PARENT>Sundry Creditors</PARENT>
                    <PARTYGSTIN>27AAACE9999K1Z8</PARTYGSTIN>
                    <LEDGERPHONE>9811223344</LEDGERPHONE>
                    <OPENINGBALANCE>42000.00</OPENINGBALANCE>
                  </LEDGER>
                </TALLYMESSAGE>
                <TALLYMESSAGE>
                  <LEDGER NAME="Cash">
                    <PARENT>Cash-in-Hand</PARENT>
                    <OPENINGBALANCE>-5000.00</OPENINGBALANCE>
                  </LEDGER>
                </TALLYMESSAGE>
              </REQUESTDATA>
            </IMPORTDATA>
          </BODY>
        </ENVELOPE>`;

        const parsed = parseTallyMastersXml(xml, parser);
        assert.equal(parsed.stockItems.length, 1);
        assert.equal(parsed.stockItems[0].brandName, 'Exide');
        assert.equal(parsed.stockItems[0].name, 'IT500 150Ah');
        assert.equal(parsed.stockItems[0].hsnCode, '85071000');
        assert.equal(parsed.stockItems[0].openingQty, 8);
        assert.equal(parsed.stockItems[0].openingRate, 11500);

        assert.equal(parsed.customers.length, 1);
        assert.equal(parsed.customers[0].name, 'Sharma Motors');
        assert.equal(parsed.customers[0].gstin, '27AABCS1234F1Z2');
        assert.equal(parsed.customers[0].address, 'Plot 14, MIDC, Pune');
        assert.equal(parsed.customers[0].openingBalance, 15000); // Tally -15000 Dr -> positive receivable

        assert.equal(parsed.suppliers.length, 1);
        assert.equal(parsed.suppliers[0].name, 'Exide Distributors India');
        assert.equal(parsed.suppliers[0].openingBalance, 42000); // Tally +42000 Cr -> positive payable

        assert.equal(parsed.skippedOtherLedgers, 1);

        const dryRun = buildDryRunFromTallyXml(parsed, EMPTY_EXISTING, '2026-04-01');
        assert.equal(dryRun.newProducts.length, 1);
        assert.equal(dryRun.newInventory.length, 1);
        assert.equal(dryRun.totals.openingStockUnits, 8);
        assert.equal(dryRun.totals.openingStockValue, 92000);
        assert.equal(dryRun.totals.openingReceivables, 15000);
        assert.equal(dryRun.totals.openingPayables, 42000);
    });

    it('rejects malformed XML cleanly', () => {
        assert.throws(() => parseTallyMastersXml('<ENVELOPE><LEDGER></ENVELOPE>', parser), /Malformed Tally XML/i);
        assert.throws(() => parseTallyMastersXml('not xml at all', parser), /Malformed XML/i);
    });
});

describe('migrationEngine (duplicate skipping, validation errors, atomic merge)', () => {
    it('skips duplicate products and suppliers via purchaseMatching and reports row errors', () => {
        const existingProduct: ProductType = {
            id: 'P1',
            brandName: 'Exide',
            name: 'InvaTubular 150Ah',
            category: 'Inverter',
            specifications: { capacity: '150Ah', voltage: '12V' },
        };
        const existingSupplier: Supplier = {
            id: 'S1',
            name: 'Exide Industries Ltd',
            contactPerson: 'Raj',
            phone: '9999999999',
        };
        const existing: ExistingMigrationData = {
            ...EMPTY_EXISTING,
            productTypes: [existingProduct],
            suppliers: [existingSupplier],
        };

        const rows = [
            { Brand: 'Exide', Model: 'InvaTubular 150Ah', Stock: '5', Cost: '10000', MRP: '13000' }, // duplicate
            { Brand: 'Luminous', Model: 'RedCharge 180Ah', Stock: '3', Cost: '12000', MRP: '15500' }, // new
            { Brand: 'Amaron', Model: '', Stock: '2', Cost: '5000', MRP: '6000' }, // missing name error
            { Brand: 'Amaron', Model: 'Flo 65Ah', Stock: '-4', Cost: '5000', MRP: '6000' }, // negative stock error
        ];
        const mapping = {
            brandName: 'Brand',
            name: 'Model',
            openingStock: 'Stock',
            purchasePrice: 'Cost',
            mrp: 'MRP',
        };

        const dryRun = buildDryRunFromMappedRows(rows, 'products', mapping, existing, '2026-04-01');
        assert.equal(dryRun.newProducts.length, 1);
        assert.equal(dryRun.skippedDuplicates.length, 1);
        assert.equal(dryRun.skippedDuplicates[0].matchedExisting, 'Exide InvaTubular 150Ah');
        assert.equal(dryRun.errors.length, 2);
        assert.equal(dryRun.totals.openingStockUnits, 3);
        assert.equal(dryRun.totals.openingStockValue, 36000);

        const payload = buildAtomicImportPayload(existing, dryRun);
        assert.equal((payload.productTypes as ProductType[]).length, 2);
        assert.equal((payload.inventory as unknown[]).length, 1);
        assert.equal((payload.inventoryLogs as unknown[]).length, 1);
        assert.equal('suppliers' in payload, false);
    });
});

describe('opening balance integration across customerStats, customerLookup, and reports', () => {
    it('wires opening balances into customer dues, customer lookup, and aging reports', () => {
        const profile: CustomerMaster = {
            id: 'sharma motors|9822001122',
            name: 'Sharma Motors',
            phone: '9822001122',
            gstin: '27AABCS1234F1Z2',
            address: 'Pune',
            openingBalance: 15000,
            openingBalanceDate: '2026-01-01',
            createdAt: '2026-01-01',
            updatedAt: '2026-01-01',
        };
        const supplier: Supplier = {
            id: 'SUP1',
            name: 'Exide Distributors',
            contactPerson: 'Amit',
            phone: '9811223344',
            openingBalance: 42000,
            openingBalanceDate: '2026-01-01',
        };

        const fin = computeCustomerFinancials([], [], { enabled: true, earnRate: 1000 }, profile.openingBalance);
        assert.equal(fin.totalDue, 15000);

        const idx = buildCustomerIndex([], [profile]);
        assert.equal(idx.length, 1);
        assert.equal(idx[0].gst, '27AABCS1234F1Z2');
        assert.equal(searchCustomers(idx, 'Sharma').length, 1);

        const recv = computeReceivablesAging([], [profile]);
        assert.equal(recv.aging.total.amount, 15000);
        assert.equal(recv.topDebtors[0].name, 'Sharma Motors');

        const pay = computePayablesAging([], [supplier]);
        assert.equal(pay.aging.total.amount, 42000);
        assert.equal(pay.topCreditors[0].name, 'Exide Distributors');
    });
});

describe('migration into the customer master', () => {
    const master = (over: Partial<CustomerMaster>): CustomerMaster => ({
        id: 'CUST-1', name: 'Sharma Motors', phone: '9822001122', createdAt: '2026-01-01', updatedAt: '2026-01-01', ...over,
    });
    const mapping = { name: 'Name', phone: 'Phone', openingBalance: 'Balance' };

    it('writes the customers collection with stable ids and keeps removed records', () => {
        const removed = master({ id: 'CUST-OLD', name: 'Old Shop', phone: '9000000001', deletedAt: '2026-02-01' });
        const existing = { ...EMPTY_EXISTING, customers: [master({}), removed] };
        const dryRun = buildDryRunFromMappedRows([
            { Name: 'Sharma Motor Works', Phone: '+91 98220 01122', Balance: '900' },
            { Name: 'New Garage', Phone: '+91 91234 56780', Balance: '1200' },
        ], 'customers', mapping, existing, '2026-04-01');

        assert.equal(dryRun.skippedDuplicates[0].matchedExisting, 'Sharma Motors (9822001122)');
        assert.equal(dryRun.newCustomers.length, 1);
        assert.match(dryRun.newCustomers[0].id, /^CUST-/);
        assert.equal(dryRun.newCustomers[0].phone, '9123456780');

        const payload = buildAtomicImportPayload(existing, dryRun);
        assert.deepEqual(Object.keys(payload), ['customers']);
        assert.deepEqual((payload.customers as CustomerMaster[]).map(c => c.name), ['Sharma Motors', 'Old Shop', 'New Garage']);
    });

    it('reads Dr/Cr suffixes as the side of the balance', () => {
        const rows = [
            { Name: 'Owes Us', Phone: '', Balance: '5,000 Dr' },
            { Name: 'Paid Ahead', Phone: '', Balance: '700 Cr' },
        ];
        const customers = buildDryRunFromMappedRows(rows, 'customers', mapping, EMPTY_EXISTING, '2026-04-01');
        assert.deepEqual(customers.newCustomers.map(c => c.openingBalance), [5000, -700]);
        assert.equal(customers.totals.openingReceivables, 5000);
        const suppliers = buildDryRunFromMappedRows(rows, 'suppliers', mapping, EMPTY_EXISTING, '2026-04-01');
        assert.deepEqual(suppliers.newSuppliers.map(s => s.openingBalance), [-5000, 700]);
    });

    it('counts an opening balance once and lets vouchers settle it', () => {
        const customer = master({ openingBalance: 10000, openingBalanceDate: '2026-01-01' });
        const receipt = {
            id: 'V1', date: '2026-02-01', type: 'Receipt' as const, firmId: 'F1', partyType: 'Customer' as const,
            partyId: 'CUST-1', partyName: 'Sharma Motors', amount: 4000, method: 'Cash' as const,
        };
        assert.equal(computeCustomerFinancials([], [receipt], { enabled: false, earnRate: 0 }, 10000).totalDue, 6000);
        assert.equal(computeReceivablesAging([], [customer], [receipt]).aging.total.amount, 6000);
        assert.equal(computeReceivablesAging([], [customer], [{ ...receipt, amount: 10000 }]).aging.total.count, 0);

        const supplier: Supplier = { id: 'S1', name: 'Exide', contactPerson: 'A', phone: '1', openingBalance: 500 };
        const payment = { ...receipt, type: 'Payment' as const, partyType: 'Supplier' as const, partyId: 'S1', amount: 200 };
        assert.equal(computePayablesAging([], [supplier], [payment]).aging.total.amount, 300);
    });
});

describe('migration file edge cases', () => {
    it('keeps multi-line cells and repeated headers apart', () => {
        const sheet = parseCsvText('Name,Address,Name\r\n"Apex","Plot 4\nPune",Owner\r\nMetro,Mumbai,Boss\r\n');
        assert.deepEqual(sheet.headers, ['Name', 'Address', 'Name (2)']);
        assert.deepEqual(sheet.rows, [
            { Name: 'Apex', Address: 'Plot 4\nPune', 'Name (2)': 'Owner' },
            { Name: 'Metro', Address: 'Mumbai', 'Name (2)': 'Boss' },
        ]);
    });

    it('reads Excel date serials and rejects impossible dates', () => {
        assert.equal(normalizeIsoDate('46113'), '2026-04-01');
        assert.equal(normalizeIsoDate('1 Apr 2026'), '2026-04-01');
        assert.equal(normalizeIsoDate('31/13/2026'), undefined);
    });
});
