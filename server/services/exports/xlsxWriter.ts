import zlib from 'zlib';
import type { Expense, Firm } from '../../../types.js';
import type { ProfitLossStatement } from '../../../utils/reports.js';
import { roundPaise } from '../../../indianGST.js';
import { getExpenseLines } from '../../../utils/expenses.js';
import { escapeXml } from '../../../utils/exportEscaping.js';
import {
    flattenGstr1Report,
    type FirmGstReturns,
    type PartyAgingReport,
    type StockValuationReport,
} from '../../../utils/accountingExports.js';

export type CellValue = string | number | boolean | null | undefined;

export interface WorksheetSpec {
    name: string;
    rows: CellValue[][];
}

// ---------------------------------------------------------------------------
// Minimal standards-compliant OOXML (.xlsx) writer using Node built-in zlib
// ---------------------------------------------------------------------------

function sanitizeSheetName(name: string): string {
    return name.replace(/[\\/*?:[\]]/g, ' ').trim().slice(0, 31) || 'Sheet';
}

function colIndexToLetter(index: number): string {
    let n = index + 1;
    let letters = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        letters = String.fromCharCode(65 + rem) + letters;
        n = Math.floor((n - 1) / 26);
    }
    return letters;
}

function buildWorksheetXml(rows: CellValue[][]): string {
    const rowXmlParts: string[] = [];
    for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const cellParts: string[] = [];
        for (let c = 0; c < row.length; c++) {
            const val = row[c];
            if (val === null || val === undefined || val === '') continue;
            const ref = `${colIndexToLetter(c)}${r + 1}`;
            const styleAttr = r === 0 ? ' s="1"' : '';
            if (typeof val === 'number' && Number.isFinite(val)) {
                cellParts.push(`<c r="${ref}"${styleAttr} t="n"><v>${val}</v></c>`);
            } else if (typeof val === 'boolean') {
                cellParts.push(`<c r="${ref}"${styleAttr} t="b"><v>${val ? 1 : 0}</v></c>`);
            } else {
                cellParts.push(`<c r="${ref}"${styleAttr} t="inlineStr"><is><t>${escapeXml(String(val))}</t></is></c>`);
            }
        }
        rowXmlParts.push(`<row r="${r + 1}">${cellParts.join('')}</row>`);
    }

    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        `<sheetData>${rowXmlParts.join('')}</sheetData>` +
        '</worksheet>'
    );
}

// Standard CRC32 table for ZIP archive entries
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function createZipArchive(entries: { name: string; content: Buffer }[]): Buffer {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const uncompressed = entry.content;
        const compressed = zlib.deflateRawSync(uncompressed);
        const checksum = crc32(uncompressed);

        // Local file header (30 bytes + filename)
        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0); // signature
        localHeader.writeUInt16LE(20, 4); // version needed
        localHeader.writeUInt16LE(0, 6); // flags
        localHeader.writeUInt16LE(8, 8); // compression method: deflate
        localHeader.writeUInt16LE(0, 10); // mod time
        localHeader.writeUInt16LE(0, 12); // mod date
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(compressed.length, 18);
        localHeader.writeUInt32LE(uncompressed.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28); // extra length

        localParts.push(localHeader, nameBuf, compressed);

        // Central directory header (46 bytes + filename)
        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0); // signature
        centralHeader.writeUInt16LE(20, 4); // version made by
        centralHeader.writeUInt16LE(20, 6); // version needed
        centralHeader.writeUInt16LE(0, 8); // flags
        centralHeader.writeUInt16LE(8, 10); // compression method: deflate
        centralHeader.writeUInt16LE(0, 12); // mod time
        centralHeader.writeUInt16LE(0, 14); // mod date
        centralHeader.writeUInt32LE(checksum, 16);
        centralHeader.writeUInt32LE(compressed.length, 20);
        centralHeader.writeUInt32LE(uncompressed.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30); // extra length
        centralHeader.writeUInt16LE(0, 32); // comment length
        centralHeader.writeUInt16LE(0, 34); // disk number
        centralHeader.writeUInt16LE(0, 36); // internal attrs
        centralHeader.writeUInt32LE(0, 38); // external attrs
        centralHeader.writeUInt32LE(offset, 42); // relative offset

        centralParts.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + compressed.length;
    }

    const centralDirBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // signature
    eocd.writeUInt16LE(0, 4); // disk number
    eocd.writeUInt16LE(0, 6); // start disk
    eocd.writeUInt16LE(entries.length, 8); // entries on disk
    eocd.writeUInt16LE(entries.length, 10); // total entries
    eocd.writeUInt32LE(centralDirBuf.length, 12); // central dir size
    eocd.writeUInt32LE(offset, 16); // central dir offset
    eocd.writeUInt16LE(0, 20); // comment length

    return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

export function buildXlsxBuffer(sheets: WorksheetSpec[]): Buffer {
    const safeSheets = sheets.map((s, idx) => ({
        name: sanitizeSheetName(s.name || `Sheet${idx + 1}`),
        rows: s.rows,
        index: idx + 1,
    }));

    const contentTypesOverrides = safeSheets
        .map(
            s =>
                `<Override PartName="/xl/worksheets/sheet${s.index}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
        )
        .join('');

    const contentTypesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        contentTypesOverrides +
        '</Types>';

    const rootRelsXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>';

    const workbookSheetsXml = safeSheets
        .map(s => `<sheet name="${escapeXml(s.name)}" sheetId="${s.index}" r:id="rId${s.index}"/>`)
        .join('');

    const workbookXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<sheets>${workbookSheetsXml}</sheets>` +
        '</workbook>';

    const workbookRelsParts = safeSheets
        .map(
            s =>
                `<Relationship Id="rId${s.index}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.index}.xml"/>`
        )
        .join('');

    const stylesRelId = `rId${safeSheets.length + 1}`;
    const workbookRelsXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        workbookRelsParts +
        `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        '</Relationships>';

    const stylesXml =
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="2">' +
        '<font><sz val="11"/><name val="Calibri"/></font>' +
        '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
        '</fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="2">' +
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
        '</cellXfs>' +
        '</styleSheet>';

    const zipEntries: { name: string; content: Buffer }[] = [
        { name: '[Content_Types].xml', content: Buffer.from(contentTypesXml, 'utf8') },
        { name: '_rels/.rels', content: Buffer.from(rootRelsXml, 'utf8') },
        { name: 'xl/workbook.xml', content: Buffer.from(workbookXml, 'utf8') },
        { name: 'xl/_rels/workbook.xml.rels', content: Buffer.from(workbookRelsXml, 'utf8') },
        { name: 'xl/styles.xml', content: Buffer.from(stylesXml, 'utf8') },
        ...safeSheets.map(s => ({
            name: `xl/worksheets/sheet${s.index}.xml`,
            content: Buffer.from(buildWorksheetXml(s.rows), 'utf8'),
        })),
    ];

    return createZipArchive(zipEntries);
}

// ---------------------------------------------------------------------------
// 7-Sheet CA Accounting Pack Workbook Builder
// ---------------------------------------------------------------------------

export interface CaWorkbookInput {
    firmName: string;
    periodLabel: string;
    profitLoss: ProfitLossStatement;
    /** One entry per GSTIN; returns are never combined across firms. */
    gstReturns: FirmGstReturns[];
    receivablesAging: PartyAgingReport;
    payablesAging: PartyAgingReport;
    stockValuation: StockValuationReport;
    /** Optional itemized expenses for the Expense Register sheet. */
    expenses?: Expense[];
    /** Optional firms list for resolving firm names and Composition regime. */
    firms?: Firm[];
}

export function buildCaWorkbookXlsx(input: CaWorkbookInput): Buffer {
    // Sheet 1: P&L
    const pnlRows: CellValue[][] = [
        ['Particulars', 'Amount', 'Firm', 'Period'],
        ['Gross Sales Revenue (Excl. GST)', input.profitLoss.revenue, input.firmName, input.periodLabel],
        ['Less: Sales Returns', -input.profitLoss.returns, '', ''],
        ['Net Sales Revenue', input.profitLoss.netRevenue, '', ''],
        ['Less: Cost of Goods Sold (COGS)', -input.profitLoss.cogs, '', ''],
        ['Gross Profit', input.profitLoss.grossProfit, '', ''],
        ...Object.entries(input.profitLoss.expenseByCategory).map(([cat, amt]) => [
            `Operating Expense - ${cat}`,
            -Number(amt),
            '',
            '',
        ]),
        ['Total Operating Expenses', -input.profitLoss.expenses, '', ''],
        ['Net Profit', input.profitLoss.netProfit, '', ''],
    ];

    // Sheet 2: GSTR-1 (Invoices + HSN Summary), one block per Regular GSTIN
    const gstr1SheetRows: CellValue[][] = [];
    for (const { firmName, gstin, gstr1 } of input.gstReturns) {
        if (!gstr1) continue;
        if (gstr1SheetRows.length > 0) gstr1SheetRows.push([]);
        gstr1SheetRows.push(
            ['Firm', firmName, 'GSTIN', gstin],
            [
                'Section',
                'GSTIN of Recipient',
                'Receiver Name',
                'Invoice / Note Number',
                'Date',
                'Place of Supply',
                'GST Rate (%)',
                'Taxable Value',
                'Tax Amount',
                'Invoice Value',
            ],
            ...flattenGstr1Report(gstr1).map(r => [
                r.section,
                r.gstin,
                r.receiverName,
                r.invoiceNumber,
                r.date,
                r.placeOfSupply,
                r.rate,
                r.taxableValue,
                r.taxAmount,
                r.invoiceValue,
            ]),
            ['Net (B2B + B2CS - CDNR)', '', '', '', '', '', '', gstr1.totals.taxableValue, gstr1.totals.taxAmount, ''],
        );

        if (gstr1.hsn.length > 0) {
            gstr1SheetRows.push(
                [],
                [
                    'HSN Summary',
                    'HSN Code',
                    'Description',
                    'GST Rate (%)',
                    'Quantity',
                    'Taxable Value',
                    'CGST',
                    'SGST',
                    'IGST',
                    'Total Value',
                ],
                ...gstr1.hsn.map(h => [
                    'HSN',
                    h.hsn,
                    h.description,
                    h.rate,
                    h.qty,
                    h.taxableValue,
                    h.cgst,
                    h.sgst,
                    h.igst,
                    h.totalValue,
                ]),
            );
        }
    }
    if (gstr1SheetRows.length === 0) {
        gstr1SheetRows.push(['GSTR-1 does not apply: no Regular-scheme firm in this export']);
    }

    // Sheet 3: GSTR-3B (Regular) / CMP-08 (Composition), one block per GSTIN
    const gstr3bRows: CellValue[][] = [];
    for (const { firmName, gstin, gstr3b, cmp08 } of input.gstReturns) {
        if (gstr3bRows.length > 0) gstr3bRows.push([]);
        gstr3bRows.push(['Firm', firmName, 'GSTIN', gstin]);
        if (gstr3b) {
            gstr3bRows.push(
                ['Section', 'Taxable Value', 'CGST', 'SGST', 'IGST', 'Total Tax'],
                [
                    '3.1 Outward Taxable Supplies (Net of Credit Notes)',
                    gstr3b.outwardTaxable,
                    gstr3b.outwardCgst,
                    gstr3b.outwardSgst,
                    gstr3b.outwardIgst,
                    gstr3b.outwardTax,
                ],
                ['4 Eligible Input Tax Credit (ITC)', '', gstr3b.itcCgst, gstr3b.itcSgst, gstr3b.itcIgst, gstr3b.inputTaxCredit],
                [
                    '6.1 Net Tax Payable / (Excess ITC)',
                    '',
                    roundPaise(gstr3b.outwardCgst - gstr3b.itcCgst),
                    roundPaise(gstr3b.outwardSgst - gstr3b.itcSgst),
                    roundPaise(gstr3b.outwardIgst - gstr3b.itcIgst),
                    gstr3b.netTaxPayable,
                ],
            );
        }
        if (cmp08) {
            gstr3bRows.push(
                [`CMP-08 (Composition ${cmp08.compositionRate}%)`, 'Net Turnover', 'CGST', 'SGST', 'IGST', 'Total Tax'],
                ['Outward Supplies (Net of Returns)', cmp08.netOutwardTurnover, cmp08.cgstPayable, cmp08.sgstPayable, 0, cmp08.taxPayable],
                ['Input Tax Credit (Ineligible u/s 10(4))', '', 0, 0, 0, 0],
            );
        }
    }
    if (gstr3bRows.length === 0) gstr3bRows.push(['No firms configured']);

    // Sheet 4: Receivables Aging (Party-wise)
    const receivablesRows: CellValue[][] = [
        ['Customer', 'Phone', 'GSTIN', 'Invoices', '0-30 Days', '31-60 Days', '61-90 Days', '90+ Days', 'Total Due', 'Oldest Days'],
        ...input.receivablesAging.partyRows.map(r => [
            r.partyName,
            r.phone,
            r.gstin,
            r.billCount,
            r.current,
            r.days31_60,
            r.days61_90,
            r.over90,
            r.total,
            r.oldestDays,
        ]),
        [
            'Total',
            '',
            '',
            input.receivablesAging.aging.total.count,
            input.receivablesAging.aging.current.amount,
            input.receivablesAging.aging.days31_60.amount,
            input.receivablesAging.aging.days61_90.amount,
            input.receivablesAging.aging.over90.amount,
            input.receivablesAging.aging.total.amount,
            '',
        ],
    ];

    // Sheet 5: Payables Aging (Party-wise)
    const payablesRows: CellValue[][] = [
        ['Supplier', 'Phone', 'GSTIN', 'Bills', '0-30 Days', '31-60 Days', '61-90 Days', '90+ Days', 'Total Payable', 'Oldest Days'],
        ...input.payablesAging.partyRows.map(r => [
            r.partyName,
            r.phone,
            r.gstin,
            r.billCount,
            r.current,
            r.days31_60,
            r.days61_90,
            r.over90,
            r.total,
            r.oldestDays,
        ]),
        [
            'Total',
            '',
            '',
            input.payablesAging.aging.total.count,
            input.payablesAging.aging.current.amount,
            input.payablesAging.aging.days31_60.amount,
            input.payablesAging.aging.days61_90.amount,
            input.payablesAging.aging.over90.amount,
            input.payablesAging.aging.total.amount,
            '',
        ],
    ];

    // Sheet 6: Stock Valuation (Item-wise)
    const stockRows: CellValue[][] = [
        ['Brand', 'Product', 'Category', 'HSN', 'Stock Qty', 'Avg Dealer Price', 'Avg MRP', 'Dealer Value', 'MRP Value', 'Potential Margin'],
        ...input.stockValuation.items.map(item => [
            item.brandName,
            item.productName,
            item.category,
            item.hsnCode,
            item.stockQty,
            item.avgDealerPrice,
            item.avgMrp,
            item.dealerValue,
            item.mrpValue,
            item.potentialMargin,
        ]),
        [
            'Total',
            '',
            '',
            '',
            input.stockValuation.totalStockQty,
            '',
            '',
            input.stockValuation.totalDealerValue,
            input.stockValuation.totalMrpValue,
            input.stockValuation.totalPotentialMargin,
        ],
    ];

    // Sheet 7: Expense Register (Itemized)
    const firmById = new Map((input.firms ?? []).map(f => [f.id, f]));
    const expenseRows: CellValue[][] = [
        [
            'Date',
            'Voucher ID',
            'Invoice Ref',
            'Firm',
            'Vendor',
            'Vendor GSTIN',
            'Category',
            'Description',
            'HSN/SAC',
            'Taxable Value',
            'GST Rate (%)',
            'CGST',
            'SGST',
            'IGST',
            'Total',
            'ITC Eligible',
            'Payment Method',
            'Receipt',
        ],
    ];
    let expTaxableSum = 0;
    let expCgstSum = 0;
    let expSgstSum = 0;
    let expIgstSum = 0;
    let expTotalSum = 0;
    for (const e of input.expenses ?? []) {
        const firm = e.firmId ? firmById.get(e.firmId) : undefined;
        const isComp = firm?.financials?.taxRegime === 'Composition';
        const dateStr = (() => {
            const d = new Date(e.date);
            return Number.isNaN(d.getTime()) ? e.date : d.toISOString().split('T')[0];
        })();
        for (const line of getExpenseLines(e)) {
            const taxable = roundPaise(line.taxableValue);
            const cgst = roundPaise(line.cgstAmount);
            const sgst = roundPaise(line.sgstAmount);
            const igst = roundPaise(line.igstAmount);
            const total = roundPaise(line.lineTotal);
            const itcEligible = !isComp && line.itcEligible && line.taxAmount > 0;
            expTaxableSum = roundPaise(expTaxableSum + taxable);
            expCgstSum = roundPaise(expCgstSum + cgst);
            expSgstSum = roundPaise(expSgstSum + sgst);
            expIgstSum = roundPaise(expIgstSum + igst);
            expTotalSum = roundPaise(expTotalSum + total);
            expenseRows.push([
                dateStr,
                e.id,
                e.invoiceNumber || '',
                firm?.shopDetails.name || '',
                e.vendorName || '',
                e.vendorGstin || '',
                line.category,
                line.description,
                line.hsnSac || '',
                taxable,
                line.gstRate,
                cgst,
                sgst,
                igst,
                total,
                itcEligible ? 'Yes' : 'No',
                e.method ?? 'Cash',
                e.receipt?.filename || '',
            ]);
        }
    }
    expenseRows.push([
        'Total',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        expTaxableSum,
        '',
        expCgstSum,
        expSgstSum,
        expIgstSum,
        expTotalSum,
        '',
        '',
        '',
    ]);

    return buildXlsxBuffer([
        { name: 'P&L', rows: pnlRows },
        { name: 'GSTR-1', rows: gstr1SheetRows },
        { name: 'GSTR-3B', rows: gstr3bRows },
        { name: 'Receivables Aging', rows: receivablesRows },
        { name: 'Payables Aging', rows: payablesRows },
        { name: 'Stock Valuation', rows: stockRows },
        { name: 'Expense Register', rows: expenseRows },
    ]);
}
