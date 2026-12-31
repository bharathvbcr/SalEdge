import { Firm, InventoryItem, PaymentMethod, ProductType, Purchase, PurchaseItem, Supplier } from '../types.ts';
import { findProduct, findSupplier } from './purchaseMatching.ts';
import { validateBatterySerials } from './serialNumbers.ts';
import { getGstRateForHsn, getStateCodeFromGSTIN, isInterstateTransaction, roundPaise, splitTaxAmount } from '../indianGST.ts';

export interface PurchaseImportContext {
    suppliers: Supplier[];
    productTypes: ProductType[];
    defaultFirmId: string;
    firms?: Firm[];
}

export interface ParsedPurchaseDraft extends Omit<Purchase, 'id'> {}

export interface PurchaseImportResult {
    purchases: ParsedPurchaseDraft[];
    errors: string[];
    warnings: string[];
}

export type SerialDelimiterOption = 'auto' | '|' | ';';

export type PurchaseImportFieldKey =
    | 'supplierInvoiceNumber'
    | 'supplierName'
    | 'date'
    | 'productName'
    | 'quantity'
    | 'unitPrice'
    | 'mrp'
    | 'taxRate'
    | 'batchNumber'
    | 'type'
    | 'status'
    | 'paymentStatus'
    | 'firmId'
    | 'paidAmount'
    | 'paymentMethod'
    | 'notes'
    | 'serialNumbers'
    | 'isInterstate'
    | 'placeOfSupply';

export interface PurchaseImportFieldDefinition {
    key: PurchaseImportFieldKey;
    label: string;
    plainHeader: string;
    legacyHeader: string;
    required: boolean;
    hint: string;
    aliases: string[];
}

export const PURCHASE_IMPORT_FIELDS: readonly PurchaseImportFieldDefinition[] = [
    {
        key: 'supplierInvoiceNumber',
        label: 'Invoice / Bill Number',
        plainHeader: 'Invoice Number',
        legacyHeader: 'supplierInvoiceNumber',
        required: true,
        hint: 'Rows with the same invoice number are grouped into one bill.',
        aliases: [
            'supplierinvoicenumber', 'invoicenumber', 'invoiceno', 'invoice', 'invno', 'invnumber',
            'billno', 'billnumber', 'bill', 'voucherno', 'vouchernumber', 'docno', 'refno',
        ],
    },
    {
        key: 'supplierName',
        label: 'Supplier / Vendor Name',
        plainHeader: 'Supplier Name',
        legacyHeader: 'supplierName',
        required: true,
        hint: 'Matched against your saved suppliers; missing suppliers can be created in Step 2.',
        aliases: [
            'suppliername', 'supplier', 'vendorname', 'vendor', 'partyname', 'party',
            'distributor', 'distributorname', 'companyname', 'seller',
        ],
    },
    {
        key: 'date',
        label: 'Invoice Date',
        plainHeader: 'Invoice Date',
        legacyHeader: 'date',
        required: false,
        hint: 'YYYY-MM-DD format. Defaults to today if left blank.',
        aliases: ['date', 'invoicedate', 'billdate', 'purchasedate', 'docdate', 'entrydate'],
    },
    {
        key: 'productName',
        label: 'Product / Item Name',
        plainHeader: 'Product Name',
        legacyHeader: 'productName',
        required: true,
        hint: 'Matched against your product catalog; missing items can be created in Step 2.',
        aliases: [
            'productname', 'product', 'itemname', 'item', 'description', 'itemdescription',
            'particulars', 'model', 'modelname', 'sku', 'battery', 'partname',
        ],
    },
    {
        key: 'quantity',
        label: 'Quantity',
        plainHeader: 'Quantity',
        legacyHeader: 'quantity',
        required: true,
        hint: 'Whole number of units (1 or more).',
        aliases: ['quantity', 'qty', 'units', 'pcs', 'count', 'nos', 'noofunits'],
    },
    {
        key: 'unitPrice',
        label: 'Unit Price (Excl. Tax)',
        plainHeader: 'Unit Price',
        legacyHeader: 'unitPrice',
        required: true,
        hint: 'Purchase cost per unit before GST.',
        aliases: [
            'unitprice', 'rate', 'price', 'cost', 'purchaseprice', 'dealerprice',
            'baseprice', 'unitrate', 'basicrate', 'costprice', 'netrate', 'buyingprice',
        ],
    },
    {
        key: 'mrp',
        label: 'MRP',
        plainHeader: 'MRP',
        legacyHeader: 'mrp',
        required: true,
        hint: 'Maximum Retail Price per unit.',
        aliases: ['mrp', 'maxretailprice', 'retailprice', 'listprice'],
    },
    {
        key: 'taxRate',
        label: 'GST Rate (%)',
        plainHeader: 'GST Rate (%)',
        legacyHeader: 'taxRate',
        required: false,
        hint: 'Between 0 and 28%. Defaults to 18% if omitted.',
        aliases: ['taxrate', 'gstrate', 'gst', 'tax', 'gstpercent', 'taxpercent', 'gstpercentage', 'taxpercentage'],
    },
    {
        key: 'serialNumbers',
        label: 'Serial Numbers',
        plainHeader: 'Serial Numbers',
        legacyHeader: 'serialNumbers',
        required: false,
        hint: 'Required for Received orders (one per unit), separated by | or ;.',
        aliases: ['serialnumbers', 'serialnumber', 'serials', 'serialno', 'serial', 'slno', 'barcodes', 'imei'],
    },
    {
        key: 'batchNumber',
        label: 'Batch / Model Year',
        plainHeader: 'Batch Number',
        legacyHeader: 'batchNumber',
        required: false,
        hint: 'Optional batch code or manufacturing year.',
        aliases: ['batchnumber', 'batchno', 'batch', 'lotno', 'lotnumber', 'lot', 'modelyear'],
    },
    {
        key: 'type',
        label: 'Condition',
        plainHeader: 'Condition',
        legacyHeader: 'type',
        required: false,
        hint: 'New or Refurbished (defaults to New).',
        aliases: ['type', 'condition', 'itemtype', 'grade'],
    },
    {
        key: 'status',
        label: 'Order Status',
        plainHeader: 'Order Status',
        legacyHeader: 'status',
        required: false,
        hint: 'Received or Ordered (defaults to Received).',
        aliases: ['status', 'orderstatus', 'deliverystatus', 'receiptstatus'],
    },
    {
        key: 'paymentStatus',
        label: 'Payment Status',
        plainHeader: 'Payment Status',
        legacyHeader: 'paymentStatus',
        required: false,
        hint: 'Due, Paid, or Partial (defaults to Due).',
        aliases: ['paymentstatus', 'paystatus'],
    },
    {
        key: 'firmId',
        label: 'Billing Firm',
        plainHeader: 'Billing Firm',
        legacyHeader: 'firmId',
        required: false,
        hint: 'Optional firm ID. Defaults to your active billing firm.',
        aliases: ['firmid', 'billingfirm', 'firm', 'branch'],
    },
    {
        key: 'paidAmount',
        label: 'Paid Amount',
        plainHeader: 'Paid Amount',
        legacyHeader: 'paidAmount',
        required: false,
        hint: 'Amount already paid (auto-calculated if Payment Status is Paid).',
        aliases: ['paidamount', 'amountpaid', 'paid'],
    },
    {
        key: 'paymentMethod',
        label: 'Payment Method',
        plainHeader: 'Payment Method',
        legacyHeader: 'paymentMethod',
        required: false,
        hint: 'Bank Transfer, UPI, Cash, or Card.',
        aliases: ['paymentmethod', 'paymethod', 'paymentmode', 'mode'],
    },
    {
        key: 'notes',
        label: 'Notes',
        plainHeader: 'Notes',
        legacyHeader: 'notes',
        required: false,
        hint: 'Optional remarks for this bill.',
        aliases: ['notes', 'remarks', 'memo', 'comment', 'comments'],
    },
    {
        key: 'isInterstate',
        label: 'Interstate Supply (IGST)',
        plainHeader: 'Interstate Supply',
        legacyHeader: 'isInterstate',
        required: false,
        hint: 'true/false. Auto-derived from supplier and firm GSTINs when blank.',
        aliases: ['isinterstate', 'interstatesupply', 'interstate', 'igst'],
    },
    {
        key: 'placeOfSupply',
        label: 'Place of Supply',
        plainHeader: 'Place of Supply',
        legacyHeader: 'placeOfSupply',
        required: false,
        hint: '2-digit GST state code (e.g. 27, 29). Auto-derived when blank.',
        aliases: ['placeofsupply', 'supplystate', 'statecode', 'pos'],
    },
] as const;

export const LEGACY_CSV_HEADERS = [
    'supplierInvoiceNumber',
    'supplierName',
    'date',
    'productName',
    'quantity',
    'unitPrice',
    'mrp',
    'taxRate',
    'batchNumber',
    'type',
    'status',
    'paymentStatus',
    'firmId',
    'paidAmount',
    'paymentMethod',
    'notes',
    'serialNumbers',
    'isInterstate',
    'placeOfSupply',
] as const;

export const PLAIN_CSV_HEADERS = [
    'Invoice Number',
    'Supplier Name',
    'Invoice Date',
    'Product Name',
    'Quantity',
    'Unit Price',
    'MRP',
    'GST Rate (%)',
    'Batch Number',
    'Condition',
    'Order Status',
    'Payment Status',
    'Billing Firm',
    'Paid Amount',
    'Payment Method',
    'Notes',
    'Serial Numbers',
    'Interstate Supply',
    'Place of Supply',
] as const;

export function normalizeHeader(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function parseCsvLine(line: string): string[] {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
            continue;
        }
        if (ch === ',' && !inQuotes) {
            cells.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    cells.push(current.trim());
    return cells;
}

function parseBooleanFlag(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') {
        if (value === 1) return true;
        if (value === 0) return false;
        return undefined;
    }
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true' || normalized === 'yes' || normalized === '1') return true;
        if (normalized === 'false' || normalized === 'no' || normalized === '0') return false;
    }
    return undefined;
}

function resolvePurchaseGstMeta(
    rawIsInterstate: unknown,
    rawPlaceOfSupply: unknown,
    supplier: Supplier | undefined,
    firm: Firm | undefined,
): { isInterstate: boolean; placeOfSupply?: string } {
    const explicitIsInterstate = parseBooleanFlag(rawIsInterstate);
    const explicitPlaceOfSupply = typeof rawPlaceOfSupply === 'string' ? rawPlaceOfSupply.trim() : '';
    const supplierState = getStateCodeFromGSTIN(supplier?.gstin || '');
    const firmState = getStateCodeFromGSTIN(firm?.shopDetails?.gstin || '');

    const placeOfSupply = explicitPlaceOfSupply || supplierState || firmState || undefined;
    let isInterstate = false;
    if (explicitIsInterstate !== undefined) {
        isInterstate = explicitIsInterstate;
    } else if (supplierState && firmState) {
        isInterstate = isInterstateTransaction(supplierState, firmState);
    } else if (explicitPlaceOfSupply && firmState) {
        isInterstate = isInterstateTransaction(explicitPlaceOfSupply, firmState);
    }

    return { isInterstate, placeOfSupply };
}

export function parseRawCsvTable(text: string): { headers: string[]; rows: string[][] } {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
    if (lines.length === 0) return { headers: [], rows: [] };
    const headers = parseCsvLine(lines[0]).map(h => h.trim());
    const rows: string[][] = [];
    for (let i = 1; i < lines.length; i++) {
        const cells = parseCsvLine(lines[i]);
        if (cells.every(c => !c.trim())) continue;
        rows.push(cells);
    }
    return { headers, rows };
}

export function autoMapCsvHeaders(rawHeaders: string[]): Record<PurchaseImportFieldKey, string> {
    const mapping = {} as Record<PurchaseImportFieldKey, string>;
    for (const field of PURCHASE_IMPORT_FIELDS) {
        mapping[field.key] = '';
    }

    const normalizedHeaders = rawHeaders.map((raw, index) => ({
        raw,
        index,
        norm: normalizeHeader(raw),
    }));
    const claimedIndices = new Set<number>();

    // Pass 1: exact alias match in priority order of aliases
    for (const field of PURCHASE_IMPORT_FIELDS) {
        for (const alias of field.aliases) {
            const match = normalizedHeaders.find(h => !claimedIndices.has(h.index) && h.norm === alias);
            if (match) {
                mapping[field.key] = match.raw;
                claimedIndices.add(match.index);
                break;
            }
        }
    }

    // Pass 2: substring fallback for unmapped fields with distinctive aliases (length >= 4)
    for (const field of PURCHASE_IMPORT_FIELDS) {
        if (mapping[field.key]) continue;
        const match = normalizedHeaders.find(h =>
            !claimedIndices.has(h.index) &&
            h.norm.length >= 4 &&
            field.aliases.some(alias => alias.length >= 4 && (h.norm.includes(alias) || alias.includes(h.norm)))
        );
        if (match) {
            mapping[field.key] = match.raw;
            claimedIndices.add(match.index);
        }
    }

    return mapping;
}

export function parseSerialsWithDelimiter(raw: string, delimiter: SerialDelimiterOption = 'auto'): string[] {
    if (!raw.trim()) return [];
    const pattern = delimiter === '|' ? /\|/ : delimiter === ';' ? /;/ : /[|;]/;
    return raw.split(pattern).map(s => s.trim()).filter(Boolean);
}

export interface StagingPurchaseRow {
    rowId: string;
    sourceRowNumber: number;
    supplierInvoiceNumber: string;
    supplierId: string;
    rawSupplierName: string;
    date: string;
    productTypeId: string;
    rawProductName: string;
    quantity: string;
    unitPrice: string;
    mrp: string;
    taxRate: string;
    batchNumber: string;
    type: 'New' | 'Refurbished';
    status: 'Received' | 'Ordered';
    paymentStatus: 'Due' | 'Paid' | 'Partial';
    firmId: string;
    paidAmount: string;
    paymentMethod: PaymentMethod;
    notes: string;
    serialNumbersRaw: string;
    isInterstate?: string;
    placeOfSupply?: string;
}

export type StagingFieldErrorKey =
    | 'supplierInvoiceNumber'
    | 'supplierId'
    | 'productTypeId'
    | 'quantity'
    | 'unitPrice'
    | 'mrp'
    | 'taxRate'
    | 'serialNumbersRaw';

export interface StagingRowValidation {
    valid: boolean;
    fieldErrors: Partial<Record<StagingFieldErrorKey, string>>;
    errors: string[];
    computedTotal: number | null;
    parsedSerials: string[];
}

export interface StagingValidationSummary {
    rowResults: Map<string, StagingRowValidation>;
    validRowIds: Set<string>;
    invalidRowIds: Set<string>;
    validDrafts: ParsedPurchaseDraft[];
    validCount: number;
    invalidCount: number;
}

function normalizePaymentMethod(raw: string): PaymentMethod {
    const lower = raw.trim().toLowerCase();
    if (lower === 'cash') return 'Cash';
    if (lower === 'card') return 'Card';
    if (lower === 'upi') return 'UPI';
    return 'Bank Transfer';
}

function normalizePaymentStatus(raw: string): Purchase['paymentStatus'] {
    const lower = raw.trim().toLowerCase();
    if (lower === 'paid') return 'Paid';
    if (lower === 'partial') return 'Partial';
    return 'Due';
}

function normalizeOrderStatus(raw: string): Purchase['status'] {
    return raw.trim().toLowerCase() === 'ordered' ? 'Ordered' : 'Received';
}

function normalizeItemType(raw: string): 'New' | 'Refurbished' {
    return raw.trim().toLowerCase() === 'refurbished' ? 'Refurbished' : 'New';
}

export function buildStagingRowsFromCsv(
    rawRows: string[][],
    rawHeaders: string[],
    mapping: Partial<Record<PurchaseImportFieldKey, string>>,
    ctx: PurchaseImportContext,
): StagingPurchaseRow[] {
    const headerIndexMap = new Map<string, number>();
    rawHeaders.forEach((h, idx) => {
        if (!headerIndexMap.has(h)) headerIndexMap.set(h, idx);
    });

    const getCell = (cells: string[], key: PurchaseImportFieldKey): string => {
        const mappedHeader = mapping[key];
        if (!mappedHeader) return '';
        const idx = headerIndexMap.get(mappedHeader);
        if (idx === undefined) return '';
        return (cells[idx] ?? '').trim();
    };

    const today = new Date().toISOString().split('T')[0];

    return rawRows.map((cells, i) => {
        const rawSupplierName = getCell(cells, 'supplierName');
        const rawProductName = getCell(cells, 'productName');
        const matchedSupplier = rawSupplierName ? findSupplier(ctx.suppliers, rawSupplierName) : undefined;
        const matchedProduct = rawProductName ? findProduct(ctx.productTypes, rawProductName) : undefined;

        const invoiceNo = getCell(cells, 'supplierInvoiceNumber') || `ROW-${i + 1}`;
        const taxRateRaw = getCell(cells, 'taxRate');
        const defaultTaxRate = getGstRateForHsn(matchedProduct?.hsnCode) ?? 18;

        return {
            rowId: `csv-row-${i + 1}`,
            sourceRowNumber: i + 2,
            supplierInvoiceNumber: invoiceNo,
            supplierId: matchedSupplier?.id ?? '',
            rawSupplierName,
            date: getCell(cells, 'date') || today,
            productTypeId: matchedProduct?.id ?? '',
            rawProductName,
            quantity: getCell(cells, 'quantity') || '1',
            unitPrice: getCell(cells, 'unitPrice'),
            mrp: getCell(cells, 'mrp'),
            taxRate: taxRateRaw !== '' ? taxRateRaw : String(defaultTaxRate),
            batchNumber: getCell(cells, 'batchNumber'),
            type: normalizeItemType(getCell(cells, 'type')),
            status: normalizeOrderStatus(getCell(cells, 'status')),
            paymentStatus: normalizePaymentStatus(getCell(cells, 'paymentStatus')),
            firmId: getCell(cells, 'firmId') || ctx.defaultFirmId,
            paidAmount: getCell(cells, 'paidAmount'),
            paymentMethod: normalizePaymentMethod(getCell(cells, 'paymentMethod')),
            notes: getCell(cells, 'notes'),
            serialNumbersRaw: getCell(cells, 'serialNumbers'),
            isInterstate: getCell(cells, 'isInterstate') || undefined,
            placeOfSupply: getCell(cells, 'placeOfSupply') || undefined,
        };
    });
}

export function buildStagingRowsFromJson(
    text: string,
    ctx: PurchaseImportContext,
): { rows: StagingPurchaseRow[]; fatalError?: string } {
    let payload: unknown;
    try {
        payload = JSON.parse(text);
    } catch {
        return { rows: [], fatalError: 'This file is not valid JSON. Please check the file or download the template.' };
    }

    const list = Array.isArray(payload)
        ? payload
        : payload && typeof payload === 'object' && Array.isArray((payload as { purchases?: unknown }).purchases)
            ? (payload as { purchases: unknown[] }).purchases
            : null;

    if (!list) {
        return {
            rows: [],
            fatalError: 'Could not find a list of purchases in this JSON file. Download the JSON template to see the expected format.',
        };
    }

    const today = new Date().toISOString().split('T')[0];
    const rows: StagingPurchaseRow[] = [];
    let counter = 0;

    list.forEach((entry, billIdx) => {
        if (!entry || typeof entry !== 'object') return;
        const raw = entry as Record<string, unknown>;
        const rawSupplierName = String(raw.supplierName ?? raw.supplier ?? '').trim();
        const supplierIdRaw = String(raw.supplierId ?? '').trim();
        const matchedSupplier = supplierIdRaw
            ? ctx.suppliers.find(s => s.id === supplierIdRaw)
            : findSupplier(ctx.suppliers, rawSupplierName);

        const invoiceNo = String(raw.supplierInvoiceNumber ?? raw.invoiceNumber ?? '').trim() || `IMPORT-${billIdx + 1}`;
        const itemsRaw = Array.isArray(raw.items) ? raw.items : [];
        if (itemsRaw.length === 0) {
            counter++;
            rows.push({
                rowId: `json-row-${counter}`,
                sourceRowNumber: billIdx + 1,
                supplierInvoiceNumber: invoiceNo,
                supplierId: matchedSupplier?.id ?? '',
                rawSupplierName: rawSupplierName || supplierIdRaw,
                date: String(raw.date ?? today),
                productTypeId: '',
                rawProductName: '',
                quantity: '1',
                unitPrice: '',
                mrp: '',
                taxRate: '18',
                batchNumber: '',
                type: 'New',
                status: normalizeOrderStatus(String(raw.status ?? 'Received')),
                paymentStatus: normalizePaymentStatus(String(raw.paymentStatus ?? 'Due')),
                firmId: String(raw.firmId ?? ctx.defaultFirmId) || ctx.defaultFirmId,
                paidAmount: raw.paidAmount !== undefined ? String(raw.paidAmount) : '',
                paymentMethod: normalizePaymentMethod(String(raw.paymentMethod ?? 'Bank Transfer')),
                notes: raw.notes ? String(raw.notes) : '',
                serialNumbersRaw: '',
                isInterstate: raw.isInterstate !== undefined ? String(raw.isInterstate) : undefined,
                placeOfSupply: raw.placeOfSupply ? String(raw.placeOfSupply) : undefined,
            });
            return;
        }

        itemsRaw.forEach((itemEntry) => {
            counter++;
            const item = (itemEntry && typeof itemEntry === 'object' ? itemEntry : {}) as Record<string, unknown>;
            const rawProductName = String(item.productName ?? item.product ?? '').trim();
            const productTypeIdRaw = String(item.productTypeId ?? '').trim();
            const matchedProduct = productTypeIdRaw
                ? ctx.productTypes.find(p => p.id === productTypeIdRaw)
                : findProduct(ctx.productTypes, rawProductName);

            const serialsArr = Array.isArray(item.serialNumbers)
                ? item.serialNumbers.map(s => String(s ?? '').trim()).filter(Boolean)
                : typeof item.serialNumbers === 'string'
                    ? parseSerialsWithDelimiter(item.serialNumbers, 'auto')
                    : [];
            const itemHsn = String(item.hsnCode ?? matchedProduct?.hsnCode ?? '').trim() || undefined;
            const defaultTaxRate = getGstRateForHsn(itemHsn) ?? 18;

            rows.push({
                rowId: `json-row-${counter}`,
                sourceRowNumber: billIdx + 1,
                supplierInvoiceNumber: invoiceNo,
                supplierId: matchedSupplier?.id ?? '',
                rawSupplierName: rawSupplierName || supplierIdRaw,
                date: String(raw.date ?? today),
                productTypeId: matchedProduct?.id ?? '',
                rawProductName: rawProductName || productTypeIdRaw,
                quantity: item.quantity !== undefined ? String(item.quantity) : '1',
                unitPrice: item.unitPrice !== undefined ? String(item.unitPrice) : '',
                mrp: item.mrp !== undefined ? String(item.mrp) : '',
                taxRate: item.taxRate !== undefined ? String(item.taxRate) : String(defaultTaxRate),
                batchNumber: item.batchNumber ? String(item.batchNumber) : '',
                type: normalizeItemType(String(item.type ?? 'New')),
                status: normalizeOrderStatus(String(raw.status ?? 'Received')),
                paymentStatus: normalizePaymentStatus(String(raw.paymentStatus ?? 'Due')),
                firmId: String(raw.firmId ?? ctx.defaultFirmId) || ctx.defaultFirmId,
                paidAmount: raw.paidAmount !== undefined ? String(raw.paidAmount) : '',
                paymentMethod: normalizePaymentMethod(String(raw.paymentMethod ?? 'Bank Transfer')),
                notes: raw.notes ? String(raw.notes) : '',
                serialNumbersRaw: serialsArr.join('|'),
                isInterstate: raw.isInterstate !== undefined ? String(raw.isInterstate) : undefined,
                placeOfSupply: raw.placeOfSupply ? String(raw.placeOfSupply) : undefined,
            });
        });
    });

    if (rows.length === 0) {
        return { rows: [], fatalError: 'No purchase rows were found in this file.' };
    }

    return { rows };
}

export function validateStagingRows(
    rows: StagingPurchaseRow[],
    ctx: PurchaseImportContext,
    existingInventory: InventoryItem[] = [],
    delimiter: SerialDelimiterOption = 'auto',
): StagingValidationSummary {
    const supplierIds = new Set(ctx.suppliers.map(s => s.id));
    const productIds = new Set(ctx.productTypes.map(p => p.id));

    // O(I) lookup set for in-stock serial numbers so 500-row validation stays instant
    const inStockSerials = new Set<string>();
    for (const inv of existingInventory) {
        if (inv.stock > 0 && inv.serialNumber?.trim()) {
            inStockSerials.add(inv.serialNumber.trim().toLowerCase());
        }
    }

    // Track serial occurrences across all Received rows in this staging batch
    const batchSerialCounts = new Map<string, number>();
    const parsedSerialsByRow = new Map<string, string[]>();
    for (const row of rows) {
        const serials = parseSerialsWithDelimiter(row.serialNumbersRaw, delimiter);
        parsedSerialsByRow.set(row.rowId, serials);
        if (row.status === 'Received') {
            for (const s of serials) {
                const key = s.toLowerCase();
                batchSerialCounts.set(key, (batchSerialCounts.get(key) ?? 0) + 1);
            }
        }
    }

    const rowResults = new Map<string, StagingRowValidation>();
    const validRowIds = new Set<string>();
    const invalidRowIds = new Set<string>();
    const groups = new Map<string, { meta: StagingPurchaseRow; items: PurchaseItem[] }>();

    for (const row of rows) {
        const fieldErrors: Partial<Record<StagingFieldErrorKey, string>> = {};
        const parsedSerials = parsedSerialsByRow.get(row.rowId) ?? [];

        const invoiceNo = row.supplierInvoiceNumber.trim();
        if (!invoiceNo) {
            fieldErrors.supplierInvoiceNumber = 'Invoice number is required.';
        }

        if (!row.supplierId || !supplierIds.has(row.supplierId)) {
            fieldErrors.supplierId = row.rawSupplierName
                ? `Supplier "${row.rawSupplierName}" not matched — pick or create.`
                : 'Select or create a supplier.';
        }

        if (!row.productTypeId || !productIds.has(row.productTypeId)) {
            fieldErrors.productTypeId = row.rawProductName
                ? `Product "${row.rawProductName}" not matched — pick or create.`
                : 'Select or create a product.';
        }

        const quantity = Number(row.quantity);
        if (!row.quantity.trim() || !Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 1) {
            fieldErrors.quantity = 'Enter a whole number ≥ 1.';
        }

        const unitPrice = Number(row.unitPrice);
        if (!row.unitPrice.trim() || !Number.isFinite(unitPrice) || unitPrice < 0) {
            fieldErrors.unitPrice = 'Enter a valid unit price (≥ 0).';
        }

        const mrp = Number(row.mrp);
        if (!row.mrp.trim() || !Number.isFinite(mrp) || mrp < 0) {
            fieldErrors.mrp = 'Enter a valid MRP (≥ 0).';
        }

        const taxRate = row.taxRate.trim() === '' ? 18 : Number(row.taxRate);
        if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 28) {
            fieldErrors.taxRate = 'GST rate must be between 0% and 28%.';
        }

        if (row.status === 'Received' && !fieldErrors.quantity) {
            if (parsedSerials.length !== quantity) {
                fieldErrors.serialNumbersRaw = `Need ${quantity} serial${quantity === 1 ? '' : 's'} (${parsedSerials.length} found). Separate with | or ;.`;
            } else {
                const seenInRow = new Set<string>();
                let serialErr: string | null = null;
                for (const s of parsedSerials) {
                    const key = s.toLowerCase();
                    if (seenInRow.has(key)) {
                        serialErr = `Duplicate serial "${s}" in this row.`;
                        break;
                    }
                    seenInRow.add(key);
                    if (inStockSerials.has(key)) {
                        serialErr = `Serial "${s}" is already in stock.`;
                        break;
                    }
                    if ((batchSerialCounts.get(key) ?? 0) > 1) {
                        serialErr = `Serial "${s}" is duplicated in another import row.`;
                        break;
                    }
                }
                if (serialErr) {
                    fieldErrors.serialNumbersRaw = serialErr;
                }
            }
        }

        let computedTotal: number | null = null;
        if (!fieldErrors.quantity && !fieldErrors.unitPrice && !fieldErrors.taxRate) {
            const totalExclTax = unitPrice * quantity;
            const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
            computedTotal = roundPaise(totalExclTax + taxAmount);
        }

        const errors = Object.values(fieldErrors).filter((e): e is string => Boolean(e));
        const valid = errors.length === 0;
        rowResults.set(row.rowId, {
            valid,
            fieldErrors,
            errors,
            computedTotal,
            parsedSerials,
        });

        if (valid) {
            validRowIds.add(row.rowId);
            const totalExclTax = roundPaise(unitPrice * quantity);
            const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
            const product = ctx.productTypes.find(p => p.id === row.productTypeId);
            const item: PurchaseItem = {
                productTypeId: row.productTypeId,
                type: row.type,
                quantity,
                unitPrice,
                mrp,
                taxRate,
                taxAmount,
                total: roundPaise(totalExclTax + taxAmount),
                batchNumber: row.batchNumber.trim() || undefined,
                serialNumbers: parsedSerials,
                hsnCode: product?.hsnCode,
            };

            const firmId = row.firmId || ctx.defaultFirmId;
            const key = `${invoiceNo}::${row.supplierId}::${firmId}`;
            const existing = groups.get(key) ?? { meta: row, items: [] };
            existing.items.push(item);
            groups.set(key, existing);
        } else {
            invalidRowIds.add(row.rowId);
        }
    }

    const validDrafts: ParsedPurchaseDraft[] = [];
    for (const { meta, items } of groups.values()) {
        const firmId = meta.firmId || ctx.defaultFirmId;
        const supplier = ctx.suppliers.find(s => s.id === meta.supplierId);
        const firm = ctx.firms?.find(f => f.id === firmId);
        const gstMeta = resolvePurchaseGstMeta(meta.isInterstate, meta.placeOfSupply, supplier, firm);

        const subtotal = roundPaise(items.reduce((sum, item) => sum + roundPaise(item.unitPrice * item.quantity), 0));
        const totalTax = roundPaise(items.reduce((sum, item) => sum + item.taxAmount, 0));
        const totalAmount = roundPaise(subtotal + totalTax);
        const paidAmountParsed = meta.paidAmount.trim() !== '' ? Number(meta.paidAmount) : NaN;
        const paidAmount = Number.isFinite(paidAmountParsed)
            ? roundPaise(paidAmountParsed)
            : meta.paymentStatus === 'Paid'
                ? totalAmount
                : 0;

        validDrafts.push(finalizePurchase({
            supplierInvoiceNumber: meta.supplierInvoiceNumber.trim(),
            supplierId: meta.supplierId,
            firmId,
            date: meta.date || new Date().toISOString().split('T')[0],
            status: meta.status,
            paymentStatus: meta.paymentStatus,
            paidAmount,
            paymentMethod: meta.paymentMethod,
            notes: meta.notes.trim() || undefined,
            isInterstate: gstMeta.isInterstate,
            placeOfSupply: gstMeta.placeOfSupply,
        }, items));
    }

    return {
        rowResults,
        validRowIds,
        invalidRowIds,
        validDrafts,
        validCount: validRowIds.size,
        invalidCount: invalidRowIds.size,
    };
}

function escapeCsvCell(value: string | number | undefined): string {
    const str = value === undefined ? '' : String(value);
    if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
}

export function exportFailedStagingRowsCsv(
    rows: StagingPurchaseRow[],
    validation: StagingValidationSummary,
    ctx: Pick<PurchaseImportContext, 'suppliers' | 'productTypes'>,
): string {
    const supplierMap = new Map(ctx.suppliers.map(s => [s.id, s.name]));
    const productMap = new Map(ctx.productTypes.map(p => [p.id, `${p.brandName} ${p.name}`]));

    const header = [...PLAIN_CSV_HEADERS, 'Import Error'].map(escapeCsvCell).join(',');
    const lines: string[] = [header];

    for (const row of rows) {
        const res = validation.rowResults.get(row.rowId);
        if (!res || res.valid) continue;
        const supplierLabel = (row.supplierId && supplierMap.get(row.supplierId)) || row.rawSupplierName;
        const productLabel = (row.productTypeId && productMap.get(row.productTypeId)) || row.rawProductName;

        lines.push([
            row.supplierInvoiceNumber,
            supplierLabel,
            row.date,
            productLabel,
            row.quantity,
            row.unitPrice,
            row.mrp,
            row.taxRate,
            row.batchNumber,
            row.type,
            row.status,
            row.paymentStatus,
            row.firmId,
            row.paidAmount,
            row.paymentMethod,
            row.notes,
            row.serialNumbersRaw,
            row.isInterstate ?? '',
            row.placeOfSupply ?? '',
            res.errors.join(' | '),
        ].map(escapeCsvCell).join(','));
    }

    return `${lines.join('\n')}\n`;
}

function buildPurchaseItem(
    product: ProductType,
    row: Record<string, string>,
    lineLabel: string,
    errors: string[],
): PurchaseItem | null {
    const quantity = Number(row.quantity);
    const unitPrice = Number(row.unitprice ?? row.unitPrice);
    const mrp = Number(row.mrp);
    const hsnCode = (row.hsncode || row.hsnCode || product.hsnCode || '').trim() || undefined;
    const rawTaxRate = row.taxrate ?? row.taxRate;
    const taxRate = rawTaxRate !== undefined && rawTaxRate !== ''
        ? Number(rawTaxRate)
        : (getGstRateForHsn(hsnCode) ?? 18);

    if (!Number.isFinite(quantity) || quantity < 1) {
        errors.push(`${lineLabel}: invalid quantity`);
        return null;
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        errors.push(`${lineLabel}: invalid unit price`);
        return null;
    }
    if (!Number.isFinite(mrp) || mrp < 0) {
        errors.push(`${lineLabel}: invalid MRP`);
        return null;
    }
    // Statutory GST rates top out at 28%. A malformed row (e.g. taxRate=-18)
    // previously produced negative tax that REDUCED the bill total and fed a
    // bogus ITC into GSTR exports.
    if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 28) {
        errors.push(`${lineLabel}: invalid GST rate (must be between 0 and 28)`);
        return null;
    }

    const totalExclTax = roundPaise(unitPrice * quantity);
    // Paise-exact: raw floats leak 28.000000000000004-style noise into bill
    // totals and GSTR ITC aggregates.
    const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
    const typeRaw = (row.type || 'New').trim();
    const type = typeRaw.toLowerCase() === 'refurbished' ? 'Refurbished' : 'New';
    const serialRaw = row.serialnumbers || row.serialNumbers || '';
    const serialNumbers = parseSerialsWithDelimiter(serialRaw, 'auto');

    return {
        productTypeId: product.id,
        type,
        quantity,
        unitPrice,
        mrp,
        taxRate: Number.isFinite(taxRate) ? taxRate : 18,
        taxAmount,
        total: roundPaise(totalExclTax + taxAmount),
        batchNumber: row.batchnumber || row.batchNumber || undefined,
        serialNumbers: serialNumbers.length > 0 ? serialNumbers : [],
        hsnCode,
    };
}

function finalizePurchase(
    header: {
        supplierInvoiceNumber: string;
        supplierId: string;
        firmId: string;
        date: string;
        status: Purchase['status'];
        paymentStatus: Purchase['paymentStatus'];
        paidAmount: number;
        paymentMethod?: PaymentMethod;
        notes?: string;
        isInterstate?: boolean;
        placeOfSupply?: string;
    },
    items: PurchaseItem[],
): ParsedPurchaseDraft {
    const isInterstate = header.isInterstate ?? false;
    const itemsWithSplits = items.map(item => {
        const taxAmount = roundPaise(item.taxAmount);
        const split = splitTaxAmount(taxAmount, isInterstate);
        return {
            ...item,
            taxAmount,
            total: roundPaise(roundPaise(item.unitPrice * item.quantity) + taxAmount),
            cgstAmount: split.cgst,
            sgstAmount: split.sgst,
            igstAmount: split.igst,
        };
    });

    const subtotal = roundPaise(itemsWithSplits.reduce((sum, item) => sum + roundPaise(item.unitPrice * item.quantity), 0));
    const totalTax = roundPaise(itemsWithSplits.reduce((sum, item) => sum + item.taxAmount, 0));
    const totalCgst = roundPaise(itemsWithSplits.reduce((sum, item) => sum + (item.cgstAmount ?? 0), 0));
    const totalSgst = roundPaise(itemsWithSplits.reduce((sum, item) => sum + (item.sgstAmount ?? 0), 0));
    const totalIgst = roundPaise(itemsWithSplits.reduce((sum, item) => sum + (item.igstAmount ?? 0), 0));

    return {
        ...header,
        isInterstate,
        placeOfSupply: header.placeOfSupply,
        entryDate: new Date().toISOString(),
        items: itemsWithSplits,
        subtotal,
        totalTax,
        totalCgst,
        totalSgst,
        totalIgst,
        totalAmount: roundPaise(subtotal + totalTax),
    };
}

function normalizePurchaseRow(raw: Record<string, unknown>, ctx: PurchaseImportContext, label: string, errors: string[], warnings: string[]): ParsedPurchaseDraft | null {
    const supplierName = String(raw.supplierName ?? raw.supplier ?? '').trim();
    const supplierIdRaw = String(raw.supplierId ?? '').trim();
    const supplier = supplierIdRaw
        ? ctx.suppliers.find(s => s.id === supplierIdRaw)
        : findSupplier(ctx.suppliers, supplierName);

    if (!supplier) {
        errors.push(`${label}: supplier not found (${supplierName || supplierIdRaw || 'missing'})`);
        return null;
    }

    const itemsRaw = Array.isArray(raw.items) ? raw.items : [];
    if (itemsRaw.length === 0) {
        errors.push(`${label}: no line items`);
        return null;
    }

    const items: PurchaseItem[] = [];
    itemsRaw.forEach((itemRaw, idx) => {
        const item = itemRaw as Record<string, unknown>;
        const productName = String(item.productName ?? item.product ?? '').trim();
        const productTypeIdRaw = String(item.productTypeId ?? '').trim();
        const product = productTypeIdRaw
            ? ctx.productTypes.find(p => p.id === productTypeIdRaw)
            : findProduct(ctx.productTypes, productName);

        if (!product) {
            errors.push(`${label} item ${idx + 1}: product not found (${productName || productTypeIdRaw || 'missing'})`);
            return;
        }

        const row: Record<string, string> = {};
        for (const [k, v] of Object.entries(item)) {
            row[k.toLowerCase()] = String(v ?? '');
        }
        const built = buildPurchaseItem(product, row, `${label} item ${idx + 1}`, errors);
        if (built) items.push(built);
    });

    if (items.length === 0) return null;

    const statusRaw = String(raw.status ?? 'Received');
    const paymentStatusRaw = String(raw.paymentStatus ?? 'Due');
    const status: Purchase['status'] = statusRaw.toLowerCase() === 'ordered' ? 'Ordered' : 'Received';
    const paymentStatus: Purchase['paymentStatus'] =
        paymentStatusRaw.toLowerCase() === 'paid' ? 'Paid'
        : paymentStatusRaw.toLowerCase() === 'partial' ? 'Partial'
        : 'Due';

    const paidAmount = raw.paidAmount !== undefined ? Number(raw.paidAmount) : paymentStatus === 'Paid' ? items.reduce((s, i) => s + i.total, 0) : 0;
    const paymentMethodRaw = String(raw.paymentMethod ?? 'Bank Transfer') as PaymentMethod;

    if (supplierName && supplier.name.toLowerCase() !== supplierName.toLowerCase()) {
        warnings.push(`${label}: matched supplier "${supplier.name}"`);
    }

    const firmId = String(raw.firmId ?? ctx.defaultFirmId);
    const firm = ctx.firms?.find(f => f.id === firmId);
    const gstMeta = resolvePurchaseGstMeta(raw.isInterstate, raw.placeOfSupply, supplier, firm);

    if (status === 'Received') {
        items.forEach((item, idx) => {
            const serialError = validateBatterySerials(item.serialNumbers ?? [], item.quantity, [], undefined, { requireAll: true });
            if (serialError) {
                errors.push(`${label} item ${idx + 1}: ${serialError}`);
            }
        });
        if (errors.some(e => e.startsWith(`${label} item`))) return null;
    }

    return finalizePurchase({
        supplierInvoiceNumber: String(raw.supplierInvoiceNumber ?? raw.invoiceNumber ?? '').trim() || `IMPORT-${Date.now()}`,
        supplierId: supplier.id,
        firmId,
        date: String(raw.date ?? new Date().toISOString().split('T')[0]),
        status,
        paymentStatus,
        paidAmount: Number.isFinite(paidAmount) ? paidAmount : 0,
        paymentMethod: paymentMethodRaw,
        notes: raw.notes ? String(raw.notes) : undefined,
        isInterstate: gstMeta.isInterstate,
        placeOfSupply: gstMeta.placeOfSupply,
    }, items);
}

export function parsePurchaseJson(text: string, ctx: PurchaseImportContext): PurchaseImportResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    let payload: unknown;

    try {
        payload = JSON.parse(text);
    } catch {
        return { purchases: [], errors: ['Invalid JSON file.'], warnings };
    }

    const list = Array.isArray(payload)
        ? payload
        : Array.isArray((payload as { purchases?: unknown }).purchases)
            ? (payload as { purchases: unknown[] }).purchases
            : null;

    if (!list) {
        return { purchases: [], errors: ['JSON file must contain a list of purchase bills.'], warnings };
    }

    const purchases: ParsedPurchaseDraft[] = [];
    list.forEach((entry, idx) => {
        if (!entry || typeof entry !== 'object') {
            errors.push(`Purchase ${idx + 1}: invalid object`);
            return;
        }
        const parsed = normalizePurchaseRow(entry as Record<string, unknown>, ctx, `Purchase ${idx + 1}`, errors, warnings);
        if (parsed) purchases.push(parsed);
    });

    return { purchases, errors, warnings };
}

export function parsePurchaseCsv(text: string, ctx: PurchaseImportContext): PurchaseImportResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const { headers: rawHeaders, rows: rawRows } = parseRawCsvTable(text);

    if (rawHeaders.length === 0 || rawRows.length === 0) {
        return { purchases: [], errors: ['CSV must include a header row and at least one data row.'], warnings };
    }

    const autoMap = autoMapCsvHeaders(rawHeaders);
    const headerIndexMap = new Map<string, number>();
    rawHeaders.forEach((h, idx) => {
        if (!headerIndexMap.has(h)) headerIndexMap.set(h, idx);
    });

    const groups = new Map<string, { meta: Record<string, string>; items: PurchaseItem[] }>();

    for (let i = 0; i < rawRows.length; i++) {
        const cells = rawRows[i];
        const row: Record<string, string> = {};
        for (const field of PURCHASE_IMPORT_FIELDS) {
            const rawHeader = autoMap[field.key];
            if (!rawHeader) continue;
            const idx = headerIndexMap.get(rawHeader);
            if (idx === undefined) continue;
            const val = cells[idx]?.trim() ?? '';
            row[field.key.toLowerCase()] = val;
            row[field.key] = val;
        }

        const invoiceNo = row.supplierinvoicenumber || `ROW-${i + 1}`;
        const supplierName = row.suppliername || '';
        const productName = row.productname || '';
        const supplier = findSupplier(ctx.suppliers, supplierName);
        const product = findProduct(ctx.productTypes, productName);

        if (!supplier) {
            errors.push(`Row ${i + 2}: supplier not found (${supplierName || 'missing'})`);
            continue;
        }
        if (!product) {
            errors.push(`Row ${i + 2}: product not found (${productName || 'missing'})`);
            continue;
        }

        const item = buildPurchaseItem(product, row, `Row ${i + 2}`, errors);
        if (!item) continue;

        const key = `${invoiceNo}::${supplier.id}::${row.firmid || ctx.defaultFirmId}`;
        const existing = groups.get(key) ?? { meta: { ...row, supplierId: supplier.id, supplierInvoiceNumber: invoiceNo }, items: [] };
        existing.items.push(item);
        groups.set(key, existing);
    }

    const purchases: ParsedPurchaseDraft[] = [];
    for (const { meta, items } of groups.values()) {
        const statusRaw = meta.status || 'Received';
        const status: Purchase['status'] = statusRaw.toLowerCase() === 'ordered' ? 'Ordered' : 'Received';
        const paymentStatusRaw = meta.paymentstatus || meta.paymentStatus || 'Due';
        const paymentStatus: Purchase['paymentStatus'] =
            paymentStatusRaw.toLowerCase() === 'paid' ? 'Paid'
            : paymentStatusRaw.toLowerCase() === 'partial' ? 'Partial'
            : 'Due';
        const paidAmount = meta.paidamount || meta.paidAmount
            ? Number(meta.paidamount || meta.paidAmount)
            : paymentStatus === 'Paid'
                ? items.reduce((s, item) => s + item.total, 0)
                : 0;
        const firmId = meta.firmid || meta.firmId || ctx.defaultFirmId;
        const invoiceNo = meta.supplierinvoicenumber || meta.invoicenumber || meta.invoice || 'unknown';
        const supplier = ctx.suppliers.find(s => s.id === meta.supplierId);
        const firm = ctx.firms?.find(f => f.id === firmId);
        const gstMeta = resolvePurchaseGstMeta(
            meta.isinterstate ?? meta.isInterstate,
            meta.placeofsupply ?? meta.placeOfSupply,
            supplier,
            firm,
        );

        if (status === 'Received') {
            items.forEach((item, idx) => {
                const serialError = validateBatterySerials(item.serialNumbers ?? [], item.quantity, [], undefined, { requireAll: true });
                if (serialError) {
                    errors.push(`Invoice ${invoiceNo} item ${idx + 1}: ${serialError}`);
                }
            });
            if (errors.some(e => e.startsWith(`Invoice ${invoiceNo} item`))) continue;
        }

        purchases.push(finalizePurchase({
            supplierInvoiceNumber: invoiceNo,
            supplierId: meta.supplierId,
            firmId,
            date: meta.date || new Date().toISOString().split('T')[0],
            status,
            paymentStatus,
            paidAmount: Number.isFinite(paidAmount) ? paidAmount : 0,
            paymentMethod: (meta.paymentmethod || meta.paymentMethod || 'Bank Transfer') as PaymentMethod,
            notes: meta.notes || undefined,
            isInterstate: gstMeta.isInterstate,
            placeOfSupply: gstMeta.placeOfSupply,
        }, items));
    }

    if (purchases.length === 0 && errors.length === 0) {
        errors.push('No valid purchase rows found in CSV.');
    }

    return { purchases, errors, warnings };
}

export function findDuplicatePurchases(
    drafts: ParsedPurchaseDraft[],
    existing: Purchase[],
): { draft: ParsedPurchaseDraft; existingId: string }[] {
    const duplicates: { draft: ParsedPurchaseDraft; existingId: string }[] = [];
    // OCR-typical variants (INV-1001 / INV 1001 / inv1001) are the same bill.
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const existingByKey = new Map<string, string>();
    for (const p of existing) {
        const key = `${p.firmId}::${p.supplierId}::${norm(p.supplierInvoiceNumber)}`;
        if (!existingByKey.has(key)) existingByKey.set(key, p.id);
    }
    for (const draft of drafts) {
        const key = `${draft.firmId}::${draft.supplierId}::${norm(draft.supplierInvoiceNumber)}`;
        const existingId = existingByKey.get(key);
        if (existingId) duplicates.push({ draft, existingId });
    }
    return duplicates;
}

export function purchaseCsvTemplate(): string {
    const header = PLAIN_CSV_HEADERS.map(escapeCsvCell).join(',');
    const sample = [
        'INV-1001',
        'Exide Distributor',
        '2026-01-15',
        'Exide 150Ah Tubular',
        '2',
        '8500',
        '12000',
        '18',
        'BATCH-2026-A',
        'New',
        'Received',
        'Due',
        '',
        '',
        'Bank Transfer',
        'Imported bill',
        'SN001|SN002',
        'false',
        '',
    ].map(escapeCsvCell).join(',');
    return `${header}\n${sample}\n`;
}
