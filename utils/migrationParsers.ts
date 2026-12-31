import * as XLSX from '@e965/xlsx';

export type MigrationFormat = 'excel' | 'csv' | 'tally_xml';
export type MigrationEntityType = 'products' | 'customers' | 'suppliers';
export type MigrationPreset = 'auto' | 'vyapar' | 'mybillbook' | 'saledge';

export const MAX_MIGRATION_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_MIGRATION_ROWS = 10000;

export interface ParsedTabularSheet {
    sheetName: string;
    headers: string[];
    rows: Record<string, string>[];
}

export interface ParsedWorkbook {
    sheetNames: string[];
    sheets: Record<string, ParsedTabularSheet>;
}

export interface TargetFieldDef {
    key: string;
    label: string;
    required?: boolean;
    description?: string;
}

export const TARGET_FIELDS: Record<MigrationEntityType, TargetFieldDef[]> = {
    products: [
        { key: 'brandName', label: 'Brand Name', description: 'e.g. Exide, Amaron, Luminous' },
        { key: 'name', label: 'Product / Model Name', required: true, description: 'Item name or model' },
        { key: 'category', label: 'Category', description: 'e.g. Automotive, Inverter, Solar' },
        { key: 'hsnCode', label: 'HSN Code', description: 'e.g. 85071000' },
        { key: 'capacity', label: 'Capacity (Ah)', description: 'e.g. 150Ah' },
        { key: 'voltage', label: 'Voltage (V)', description: 'e.g. 12V' },
        { key: 'technology', label: 'Technology', description: 'Tubular, Flat Plate, SMF, Gel, Lithium' },
        { key: 'barcode', label: 'Barcode / SKU', description: 'Item code or barcode' },
        { key: 'openingStock', label: 'Opening Stock Qty', description: 'Initial units in stock' },
        { key: 'purchasePrice', label: 'Purchase / Cost Price', description: 'Dealer cost per unit' },
        { key: 'mrp', label: 'MRP / Sale Price', description: 'Selling price or MRP' },
        { key: 'batchNumber', label: 'Batch Number', description: 'Optional batch ref' },
        { key: 'lowStockThreshold', label: 'Low Stock Alert', description: 'Minimum stock level' },
        { key: 'defaultGuaranteeMonths', label: 'Guarantee (Months)', description: 'Free replacement months' },
        { key: 'defaultWarrantyMonths', label: 'Warranty (Months)', description: 'Pro-rata warranty months' },
    ],
    customers: [
        { key: 'name', label: 'Customer / Party Name', required: true },
        { key: 'phone', label: 'Phone / Mobile Number' },
        { key: 'gstin', label: 'GSTIN' },
        { key: 'address', label: 'Address' },
        { key: 'openingBalance', label: 'Opening Receivable Balance', description: 'Positive = customer owes you' },
        { key: 'openingBalanceDate', label: 'Opening Balance Date', description: 'YYYY-MM-DD' },
        { key: 'creditLimit', label: 'Credit Limit' },
        { key: 'notes', label: 'Notes' },
    ],
    suppliers: [
        { key: 'name', label: 'Supplier / Party Name', required: true },
        { key: 'contactPerson', label: 'Contact Person' },
        { key: 'phone', label: 'Phone / Mobile Number' },
        { key: 'email', label: 'Email' },
        { key: 'gstin', label: 'GSTIN' },
        { key: 'address', label: 'Address' },
        { key: 'openingBalance', label: 'Opening Payable Balance', description: 'Positive = you owe supplier' },
        { key: 'openingBalanceDate', label: 'Opening Balance Date', description: 'YYYY-MM-DD' },
    ],
};

function normalizeHeader(header: string): string {
    return header
        .replace(/^\uFEFF/, '')
        .toLowerCase()
        .replace(/[*()[\]{}:]/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

const PRESET_ALIASES: Record<MigrationEntityType, Record<string, Record<MigrationPreset, string[]>>> = {
    products: {
        brandName: {
            auto: ['brand', 'brand name', 'manufacturer', 'make', 'company'],
            vyapar: ['brand', 'brand name', 'manufacturer'],
            mybillbook: ['brand', 'brand name', 'manufacturer'],
            saledge: ['brandname', 'brand name', 'brand'],
        },
        name: {
            auto: ['item name', 'product name', 'name', 'model', 'model name', 'item', 'description', 'particulars', 'stock item'],
            vyapar: ['item name', 'item', 'product name', 'name'],
            mybillbook: ['item name', 'product name', 'name'],
            saledge: ['name', 'product name', 'item name'],
        },
        category: {
            auto: ['category', 'item category', 'group', 'product category', 'type'],
            vyapar: ['category', 'item category'],
            mybillbook: ['category', 'item category'],
            saledge: ['category', 'product category'],
        },
        hsnCode: {
            auto: ['hsn', 'hsn code', 'hsncode', 'hsn sac', 'sac', 'hsn number'],
            vyapar: ['hsn', 'hsn code', 'hsn sac'],
            mybillbook: ['hsn code', 'hsn', 'hsn sac'],
            saledge: ['hsncode', 'hsn code', 'hsn'],
        },
        capacity: {
            auto: ['capacity', 'ah', 'ampere hour', 'battery capacity'],
            vyapar: ['capacity', 'ah'],
            mybillbook: ['capacity', 'ah'],
            saledge: ['capacity', 'specifications capacity'],
        },
        voltage: {
            auto: ['voltage', 'volt', 'v'],
            vyapar: ['voltage', 'volt'],
            mybillbook: ['voltage', 'volt'],
            saledge: ['voltage', 'specifications voltage'],
        },
        technology: {
            auto: ['technology', 'tech', 'battery type', 'battery tech'],
            vyapar: ['technology', 'tech'],
            mybillbook: ['technology', 'tech'],
            saledge: ['technology', 'specifications technology'],
        },
        barcode: {
            auto: ['barcode', 'item code', 'sku', 'sku code', 'code', 'product code'],
            vyapar: ['item code', 'barcode', 'sku'],
            mybillbook: ['item code', 'barcode', 'sku code'],
            saledge: ['barcode', 'sku', 'item code'],
        },
        openingStock: {
            auto: ['opening stock', 'opening stock quantity', 'opening qty', 'opening quantity', 'current stock', 'stock', 'qty', 'quantity', 'available stock'],
            vyapar: ['opening stock quantity', 'opening stock', 'current stock', 'stock'],
            mybillbook: ['opening stock', 'opening stock qty', 'current stock', 'stock'],
            saledge: ['openingstock', 'opening stock', 'stock', 'quantity'],
        },
        purchasePrice: {
            auto: ['purchase price', 'cost price', 'dealer price', 'at price', 'opening rate', 'buying price', 'cost', 'rate', 'unit price'],
            vyapar: ['purchase price', 'at price', 'purchase rate'],
            mybillbook: ['purchase price', 'purchase rate', 'cost price'],
            saledge: ['purchaseprice', 'purchase price', 'dealer price', 'cost price'],
        },
        mrp: {
            auto: ['mrp', 'sale price', 'selling price', 'sales price', 'retail price', 'price'],
            vyapar: ['sale price', 'mrp', 'selling price'],
            mybillbook: ['selling price', 'sale price', 'mrp'],
            saledge: ['mrp', 'sale price', 'selling price'],
        },
        batchNumber: {
            auto: ['batch', 'batch number', 'batch no', 'lot'],
            vyapar: ['batch no', 'batch number', 'batch'],
            mybillbook: ['batch no', 'batch number', 'batch'],
            saledge: ['batchnumber', 'batch number', 'batch'],
        },
        lowStockThreshold: {
            auto: ['low stock', 'low stock threshold', 'min stock', 'min stock to maintain', 'minimum stock', 'low stock warning', 'reorder level'],
            vyapar: ['min stock to maintain', 'min stock', 'low stock'],
            mybillbook: ['low stock warning', 'low stock alert', 'min stock'],
            saledge: ['lowstockthreshold', 'low stock threshold', 'low stock'],
        },
        defaultGuaranteeMonths: {
            auto: ['guarantee', 'guarantee months', 'default guarantee months', 'free replacement'],
            vyapar: ['guarantee', 'guarantee months'],
            mybillbook: ['guarantee', 'guarantee months'],
            saledge: ['defaultguaranteemonths', 'guarantee months', 'guarantee'],
        },
        defaultWarrantyMonths: {
            auto: ['warranty', 'warranty months', 'default warranty months', 'pro rata'],
            vyapar: ['warranty', 'warranty months'],
            mybillbook: ['warranty', 'warranty months'],
            saledge: ['defaultwarrantymonths', 'warranty months', 'warranty'],
        },
    },
    customers: {
        name: {
            auto: ['party name', 'customer name', 'name', 'ledger name', 'client name', 'buyer name', 'customer'],
            vyapar: ['party name', 'name', 'customer name'],
            mybillbook: ['party name', 'customer name', 'name'],
            saledge: ['name', 'customername', 'customer name'],
        },
        phone: {
            auto: ['phone', 'phone no', 'phone number', 'mobile', 'mobile no', 'mobile number', 'contact', 'contact no', 'whatsapp'],
            vyapar: ['phone no', 'phone number', 'mobile', 'phone'],
            mybillbook: ['mobile number', 'phone number', 'mobile', 'phone'],
            saledge: ['phone', 'customerphone', 'mobile'],
        },
        gstin: {
            auto: ['gstin', 'gst', 'gst no', 'gst number', 'party gstin', 'gstin uin'],
            vyapar: ['gstin', 'gst no', 'gst number'],
            mybillbook: ['gstin', 'gst number', 'gst no'],
            saledge: ['gstin', 'customergst', 'gst'],
        },
        address: {
            auto: ['address', 'billing address', 'party address', 'city', 'location'],
            vyapar: ['billing address', 'address'],
            mybillbook: ['billing address', 'address'],
            saledge: ['address', 'billingaddress'],
        },
        openingBalance: {
            auto: ['opening balance', 'receivable balance', 'balance', 'due', 'amount due', 'outstanding', 'to receive', 'current balance', 'opening due'],
            vyapar: ['opening balance', 'receivable balance', 'balance', 'to receive'],
            mybillbook: ['opening balance', 'balance', 'receivable', 'current balance'],
            saledge: ['openingbalance', 'opening balance', 'totaldue', 'balance'],
        },
        openingBalanceDate: {
            auto: ['as of date', 'opening balance date', 'opening date', 'balance date', 'date'],
            vyapar: ['as of date', 'opening balance date', 'date'],
            mybillbook: ['as of date', 'opening balance date', 'date'],
            saledge: ['openingbalancedate', 'opening balance date', 'date'],
        },
        creditLimit: {
            auto: ['credit limit', 'max credit', 'limit'],
            vyapar: ['credit limit'],
            mybillbook: ['credit limit'],
            saledge: ['creditlimit', 'credit limit'],
        },
        notes: {
            auto: ['notes', 'remarks', 'additional info', 'description'],
            vyapar: ['additional field', 'notes', 'remarks'],
            mybillbook: ['notes', 'remarks'],
            saledge: ['notes', 'remarks'],
        },
    },
    suppliers: {
        name: {
            auto: ['party name', 'supplier name', 'vendor name', 'company name', 'name', 'ledger name', 'supplier'],
            vyapar: ['party name', 'name', 'supplier name'],
            mybillbook: ['party name', 'supplier name', 'name'],
            saledge: ['name', 'suppliername', 'company name'],
        },
        contactPerson: {
            auto: ['contact person', 'contact name', 'representative', 'poc'],
            vyapar: ['contact person', 'contact name'],
            mybillbook: ['contact person', 'contact name'],
            saledge: ['contactperson', 'contact person'],
        },
        phone: {
            auto: ['phone', 'phone no', 'phone number', 'mobile', 'mobile no', 'mobile number', 'contact', 'contact no'],
            vyapar: ['phone no', 'phone number', 'mobile', 'phone'],
            mybillbook: ['mobile number', 'phone number', 'mobile', 'phone'],
            saledge: ['phone', 'mobile'],
        },
        email: {
            auto: ['email', 'email id', 'email address', 'e mail'],
            vyapar: ['email', 'email id'],
            mybillbook: ['email', 'email id'],
            saledge: ['email'],
        },
        gstin: {
            auto: ['gstin', 'gst', 'gst no', 'gst number', 'party gstin', 'gstin uin'],
            vyapar: ['gstin', 'gst no', 'gst number'],
            mybillbook: ['gstin', 'gst number', 'gst no'],
            saledge: ['gstin', 'gst'],
        },
        address: {
            auto: ['address', 'billing address', 'party address', 'location'],
            vyapar: ['billing address', 'address'],
            mybillbook: ['billing address', 'address'],
            saledge: ['address'],
        },
        openingBalance: {
            auto: ['opening balance', 'payable balance', 'balance', 'due', 'to pay', 'outstanding', 'current balance'],
            vyapar: ['opening balance', 'payable balance', 'balance', 'to pay'],
            mybillbook: ['opening balance', 'balance', 'payable', 'current balance'],
            saledge: ['openingbalance', 'opening balance', 'balance'],
        },
        openingBalanceDate: {
            auto: ['as of date', 'opening balance date', 'opening date', 'balance date', 'date'],
            vyapar: ['as of date', 'opening balance date', 'date'],
            mybillbook: ['as of date', 'opening balance date', 'date'],
            saledge: ['openingbalancedate', 'opening balance date', 'date'],
        },
    },
};

export function autoMapColumns(
    headers: string[],
    entityType: MigrationEntityType,
    preset: MigrationPreset = 'auto'
): Record<string, string> {
    const mapping: Record<string, string> = {};
    const usedHeaders = new Set<string>();
    const normalizedHeaders = headers.map(h => ({ raw: h, norm: normalizeHeader(h) }));
    const fieldAliases = PRESET_ALIASES[entityType];

    for (const field of TARGET_FIELDS[entityType]) {
        const aliases = [
            ...(fieldAliases[field.key]?.[preset] ?? []),
            ...(preset !== 'auto' ? (fieldAliases[field.key]?.auto ?? []) : []),
        ];
        const uniqueAliases = Array.from(new Set(aliases.map(normalizeHeader)));

        // 1. Exact normalized match
        let matched = normalizedHeaders.find(
            h => !usedHeaders.has(h.raw) && uniqueAliases.includes(h.norm)
        );
        // 2. Partial contains match for descriptive competitor headers (e.g. "Sale price (excl tax)")
        if (!matched) {
            matched = normalizedHeaders.find(
                h =>
                    !usedHeaders.has(h.raw) &&
                    uniqueAliases.some(alias => alias.length >= 4 && h.norm.includes(alias))
            );
        }

        if (matched) {
            mapping[field.key] = matched.raw;
            usedHeaders.add(matched.raw);
        }
    }

    return mapping;
}

export function detectPresetFromHeaders(headers: string[]): MigrationPreset {
    const norms = headers.map(normalizeHeader);
    if (norms.some(h => h.includes('min stock to maintain') || h.includes('at price') || h === 'phone no')) {
        return 'vyapar';
    }
    if (norms.some(h => h.includes('low stock warning') || h === 'mobile number' || h === 'selling price')) {
        return 'mybillbook';
    }
    if (norms.some(h => h === 'brandname' || h === 'hsncode' || h === 'openingbalance')) {
        return 'saledge';
    }
    return 'auto';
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

/** Rows are keyed by header, so repeated headers would overwrite each other. */
function uniqueHeaders(labels: string[]): string[] {
    const used = new Set<string>();
    return labels.map((label, idx) => {
        const base = label.trim() || `Column_${idx + 1}`;
        let name = base;
        for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
        used.add(name);
        return name;
    });
}

/** Split into records, keeping line breaks inside quoted cells (multi-line addresses). */
function splitCsvRecords(text: string): string[] {
    const records: string[] = [];
    let start = 0;
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '"') inQuotes = !inQuotes;
        else if (text[i] === '\n' && !inQuotes) {
            records.push(text.slice(start, i).replace(/\r$/, ''));
            start = i + 1;
        }
    }
    records.push(text.slice(start));
    return records.filter(record => record.trim().length > 0);
}

export function parseCsvText(csvText: string, fileName = 'CSV'): ParsedTabularSheet {
    const cleaned = csvText.replace(/^\uFEFF/, '');
    const rawLines = splitCsvRecords(cleaned);
    if (rawLines.length < 2) {
        throw new Error('CSV file must include a header row and at least one data row.');
    }
    if (rawLines.length - 1 > MAX_MIGRATION_ROWS) {
        throw new Error(`CSV file exceeds the maximum limit of ${MAX_MIGRATION_ROWS.toLocaleString()} rows.`);
    }

    const headerCells = parseCsvLine(rawLines[0]);
    if (headerCells.every(h => !h.trim())) {
        throw new Error('CSV header row is empty.');
    }
    const headers = uniqueHeaders(headerCells);

    const rows: Record<string, string>[] = [];
    for (let i = 1; i < rawLines.length; i++) {
        const cells = parseCsvLine(rawLines[i]);
        if (cells.every(c => !c.trim())) continue;
        const row: Record<string, string> = {};
        headers.forEach((h, idx) => {
            row[h] = (cells[idx] ?? '').trim();
        });
        rows.push(row);
    }

    if (rows.length === 0) {
        throw new Error('CSV file contains no data rows.');
    }

    return { sheetName: fileName, headers, rows };
}

export function parseExcelBuffer(buffer: ArrayBuffer): ParsedWorkbook {
    if (!buffer || buffer.byteLength === 0) {
        throw new Error('The uploaded Excel file is empty.');
    }
    if (buffer.byteLength > MAX_MIGRATION_FILE_BYTES) {
        throw new Error(`Spreadsheet exceeds maximum supported size of ${MAX_MIGRATION_FILE_BYTES / (1024 * 1024)} MB.`);
    }

    let workbook: XLSX.WorkBook;
    try {
        workbook = XLSX.read(new Uint8Array(buffer), { type: 'array' });
    } catch (err) {
        throw new Error(
            `Could not read Excel workbook. Ensure it is a valid .xlsx or .xls file (${err instanceof Error ? err.message : 'parse error'}).`
        );
    }

    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
        throw new Error('Excel workbook contains no worksheets.');
    }

    const sheets: Record<string, ParsedTabularSheet> = {};
    for (const sheetName of workbook.SheetNames) {
        const ws = workbook.Sheets[sheetName];
        if (!ws) continue;
        const rawMatrix = XLSX.utils.sheet_to_json<unknown[]>(ws, {
            header: 1,
            defval: '',
            blankrows: false,
        });

        // Find the first non-empty row as header (Vyapar/myBillBook sometimes have a title row,
        // so pick the first row with at least 2 non-empty cells if available).
        let headerRowIdx = rawMatrix.findIndex(
            r => Array.isArray(r) && r.filter(cell => String(cell ?? '').trim().length > 0).length >= 2
        );
        if (headerRowIdx === -1) {
            headerRowIdx = rawMatrix.findIndex(
                r => Array.isArray(r) && r.some(cell => String(cell ?? '').trim().length > 0)
            );
        }
        if (headerRowIdx === -1) continue;

        const dataRows = rawMatrix.slice(headerRowIdx + 1);
        if (dataRows.length > MAX_MIGRATION_ROWS) {
            throw new Error(
                `Worksheet "${sheetName}" has ${dataRows.length.toLocaleString()} rows, exceeding the maximum limit of ${MAX_MIGRATION_ROWS.toLocaleString()} rows.`
            );
        }

        const headerCells = rawMatrix[headerRowIdx] as unknown[];
        const headers = uniqueHeaders(Array.from(headerCells, cell => String(cell ?? '')));

        const rows: Record<string, string>[] = [];
        for (const rawRow of dataRows) {
            if (!Array.isArray(rawRow)) continue;
            const values = rawRow.map(v => String(v ?? '').trim());
            if (values.every(v => !v)) continue;
            const record: Record<string, string> = {};
            headers.forEach((h, idx) => {
                record[h] = values[idx] ?? '';
            });
            rows.push(record);
        }

        if (rows.length > 0) {
            sheets[sheetName] = { sheetName, headers, rows };
        }
    }

    const validSheetNames = Object.keys(sheets);
    if (validSheetNames.length === 0) {
        throw new Error('No worksheets with data rows were found in the uploaded Excel file.');
    }

    return { sheetNames: validSheetNames, sheets };
}

export function parseNumericAmount(raw: string | number | undefined): number {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    if (!raw) return 0;
    const trimmed = String(raw).trim();
    if (!trimmed) return 0;
    const isParenNeg = trimmed.startsWith('(') && trimmed.endsWith(')');
    const cleaned = trimmed
        .replace(/[₹$,\s]/g, '')
        .replace(/^(rs\.?|inr)/i, '')
        .replace(/[()]/g, '')
        .replace(/(dr|cr)\.?$/i, '');
    if (!cleaned) return 0;
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return NaN;
    return isParenNeg ? -num : num;
}

export function normalizeIsoDate(raw: string | undefined): string | undefined {
    if (!raw || !raw.trim()) return undefined;
    const trimmed = raw.trim();
    const iso = (y: number, m: number, d: number): string | undefined => {
        const date = new Date(Date.UTC(y, m - 1, d));
        return date.getUTCMonth() === m - 1 && date.getUTCDate() === d
            ? date.toISOString().split('T')[0]
            : undefined;
    };
    // YYYYMMDD (Tally format) and YYYY-MM-DD
    const ymd = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/) ?? trimmed.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[T\s].*)?$/);
    if (ymd) return iso(+ymd[1], +ymd[2], +ymd[3]);
    // DD/MM/YYYY or DD-MM-YYYY
    const dmy = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (dmy) return iso(+dmy[3], +dmy[2], +dmy[1]);
    // Date-formatted Excel cells arrive as day serials
    if (/^\d{5}(?:\.\d+)?$/.test(trimmed)) {
        return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(trimmed)) * 86400000).toISOString().split('T')[0];
    }
    const parsed = new Date(trimmed);
    // Parsed as local time, so read it back as local time.
    return Number.isNaN(parsed.getTime()) ? undefined : iso(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
}
