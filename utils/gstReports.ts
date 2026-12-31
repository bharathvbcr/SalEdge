import { Firm, ProductType, Transaction, Purchase } from '../types.ts';
import { getStateCodeFromGSTIN, isInterstateTransaction, roundPaise, splitTaxAmount } from '../indianGST.ts';
import { resolveTransactionTaxLines } from './gstBackfill.ts';
import { computeHsnSummary, HsnSummaryRow } from './reports.ts';
import { isFinalizedSaleTransaction } from './transactionStatus.ts';

export type Gstr3bSummary = {
    outwardTaxable: number;
    outwardTax: number;
    outwardCgst: number;
    outwardSgst: number;
    outwardIgst: number;
    inputTaxCredit: number;
    itcCgst: number;
    itcSgst: number;
    itcIgst: number;
    netTaxPayable: number;
    exemptSupplies: number;
    nilRatedSupplies: number;
};

export type Cmp08Summary = {
    firmId: string;
    firmName: string;
    gstin: string;
    compositionRate: number;
    grossOutwardTurnover: number;
    salesReturns: number;
    netOutwardTurnover: number;
    taxPayable: number;
    cgstPayable: number;
    sgstPayable: number;
    inputTaxCredit: number;
    invoiceCount: number;
    returnCount: number;
};

export type Gstr1ExportData = {
    b2bData: Record<string, string | number>[];
    b2csData: Record<string, string | number>[];
    hsnData: Record<string, string | number>[];
    cdnrData: Record<string, string | number>[];
};

function buildCompositionFirmIds(firms?: Firm[]): Set<string> {
    const ids = new Set<string>();
    if (!firms) return ids;
    for (const firm of firms) {
        if (firm.financials?.taxRegime === 'Composition') {
            ids.add(firm.id);
        }
    }
    return ids;
}

export function isCompositionTransaction(
    t: Pick<Transaction, 'taxRegime' | 'firmId'>,
    compositionFirmIds?: Set<string>
): boolean {
    if (t.taxRegime === 'Composition') return true;
    if (compositionFirmIds && compositionFirmIds.has(t.firmId)) return true;
    return false;
}

export function computeGstr3b(
    transactions: Transaction[],
    purchases: Purchase[],
    firms?: Firm[]
): Gstr3bSummary {
    const compositionFirmIds = buildCompositionFirmIds(firms);

    // Quotations never become supplies; Returns (credit notes) NET against
    // outward taxable supplies instead of being dropped entirely — dropping
    // them overstates the filed liability by the credit-note amount.
    // Under Section 10(4) of the CGST Act, Composition supplies are excluded
    // from GSTR-3B and reported via CMP-08 instead.
    const billable = transactions.filter(
        t => isFinalizedSaleTransaction(t) && !isCompositionTransaction(t, compositionFirmIds)
    );

    let outwardTaxable = 0;
    let outwardTax = 0;
    let outwardCgst = 0;
    let outwardSgst = 0;
    let outwardIgst = 0;

    billable.forEach(t => {
        const direction = t.type === 'Return' ? -1 : 1;
        const taxable = t.total - t.taxAmount;
        outwardTaxable += direction * taxable;
        outwardTax += direction * t.taxAmount;
        // Prefer the reconciled splits stored on the transaction at save time;
        // fall back to paise-exact derivation for legacy records.
        if (t.isInterstate) {
            outwardIgst += direction * (t.totalIgst ?? t.taxAmount);
        } else if (t.totalCgst != null && t.totalSgst != null) {
            outwardCgst += direction * t.totalCgst;
            outwardSgst += direction * t.totalSgst;
        } else {
            const split = splitTaxAmount(direction * t.taxAmount, false);
            outwardCgst += split.cgst;
            outwardSgst += split.sgst;
        }
    });

    // Purchases belonging to Composition firms are ineligible for ITC under
    // Section 10(4) of the CGST Act.
    const receivedPurchases = purchases.filter(
        p => p.status === 'Received' && !compositionFirmIds.has(p.firmId)
    );
    let inputTaxCredit = 0;
    let itcCgst = 0;
    let itcSgst = 0;
    let itcIgst = 0;

    receivedPurchases.forEach(p => {
        // Use the per-item tax captured at purchase entry (each item carries
        // its own HSN rate) instead of back-calculating every bill at one
        // global rate.
        p.items.forEach(item => {
            const tax = item.taxAmount ?? 0;
            inputTaxCredit += tax;
            const split = splitTaxAmount(tax, false);
            itcCgst += split.cgst;
            itcSgst += split.sgst;
        });
    });

    // True net position: negative means excess ITC carried forward, which
    // Math.max(0, …) previously masked as a zero payable.
    const netTaxPayable = roundPaise(outwardTax - inputTaxCredit);

    return {
        outwardTaxable: roundPaise(outwardTaxable),
        outwardTax: roundPaise(outwardTax),
        outwardCgst: roundPaise(outwardCgst),
        outwardSgst: roundPaise(outwardSgst),
        outwardIgst: roundPaise(outwardIgst),
        inputTaxCredit: roundPaise(inputTaxCredit),
        itcCgst: roundPaise(itcCgst),
        itcSgst: roundPaise(itcSgst),
        itcIgst: roundPaise(itcIgst),
        netTaxPayable,
        exemptSupplies: 0,
        nilRatedSupplies: 0,
    };
}

export function computeCmp08(
    transactions: Transaction[],
    firm: Firm
): Cmp08Summary {
    const rate = firm.financials?.gstRate ?? 1;
    if (firm.financials?.taxRegime !== 'Composition') {
        return {
            firmId: firm.id,
            firmName: firm.shopDetails.name,
            gstin: firm.shopDetails.gstin || '',
            compositionRate: rate,
            grossOutwardTurnover: 0,
            salesReturns: 0,
            netOutwardTurnover: 0,
            taxPayable: 0,
            cgstPayable: 0,
            sgstPayable: 0,
            inputTaxCredit: 0,
            invoiceCount: 0,
            returnCount: 0,
        };
    }

    const billable = transactions.filter(
        t => t.firmId === firm.id && isFinalizedSaleTransaction(t)
    );

    let grossOutwardTurnover = 0;
    let salesReturns = 0;
    let invoiceCount = 0;
    let returnCount = 0;

    billable.forEach(t => {
        const turnover = t.total - t.taxAmount;
        if (t.type === 'Return') {
            salesReturns += turnover;
            returnCount++;
        } else {
            grossOutwardTurnover += turnover;
            invoiceCount++;
        }
    });

    const netOutwardTurnover = roundPaise(grossOutwardTurnover - salesReturns);
    const taxableTurnover = Math.max(0, netOutwardTurnover);
    const taxPayable = roundPaise(taxableTurnover * (rate / 100));
    const split = splitTaxAmount(taxPayable, false);

    return {
        firmId: firm.id,
        firmName: firm.shopDetails.name,
        gstin: firm.shopDetails.gstin || '',
        compositionRate: rate,
        grossOutwardTurnover: roundPaise(grossOutwardTurnover),
        salesReturns: roundPaise(salesReturns),
        netOutwardTurnover,
        taxPayable,
        cgstPayable: split.cgst,
        sgstPayable: split.sgst,
        inputTaxCredit: 0,
        invoiceCount,
        returnCount,
    };
}

export function buildGstr1ExportData(
    transactions: Transaction[],
    firms: Firm[],
    productTypes: ProductType[],
    defaultGstRate: number
): Gstr1ExportData {
    const compositionFirmIds = buildCompositionFirmIds(firms);
    const regularBillable = transactions.filter(
        t => isFinalizedSaleTransaction(t) && !isCompositionTransaction(t, compositionFirmIds)
    );

    const salesTransactions = regularBillable.filter(t => t.type !== 'Return');
    // Credit notes (CDNR / Table 9B): dropping them overstates filed
    // liability — same defect class the GSTR-3B summary had.
    const creditNotes = regularBillable.filter(t => t.type === 'Return');

    // B2B - Invoices with customer GSTIN
    const b2bData = salesTransactions.filter(t => t.customerGst).map(t => {
        const firm = firms.find(f => f.id === t.firmId);
        const sellerStateCode = firm?.shopDetails.gstin?.substring(0, 2) || '';
        const buyerStateCode = t.placeOfSupply || t.customerGst?.substring(0, 2) || sellerStateCode;
        return {
            'GSTIN of Recipient': t.customerGst || '',
            'Receiver Name': t.customerName,
            'Invoice Number': t.invoiceNumber || t.id,
            'Invoice Date': new Date(t.date).toLocaleDateString('en-GB').replace(/\//g, '-'),
            'Invoice Value': t.total.toFixed(2),
            'Place of Supply': buyerStateCode,
            'Reverse Charge': 'N',
            'Applicable % of Tax Rate': '',
            'Invoice Type': 'Regular',
            'E-Commerce GSTIN': '',
            'Rate': firm?.financials.gstRate ?? defaultGstRate,
            'Taxable Value': (t.total - t.taxAmount).toFixed(2),
            'Cess Amount': '0',
        };
    });

    // B2CS - B2C Small (without GSTIN, typically local sales < 2.5L per customer)
    const b2csData = salesTransactions.filter(t => !t.customerGst).map(t => {
        const firm = firms.find(f => f.id === t.firmId);
        const sellerStateCode = firm?.shopDetails.gstin?.substring(0, 2) || '';
        const buyerStateCode = t.placeOfSupply || sellerStateCode;
        const isInterstate = t.isInterstate ?? (sellerStateCode !== buyerStateCode);
        return {
            'Type': isInterstate ? 'OE' : 'INTR', // OE = Other State, INTR = Intrastate
            'Place of Supply': buyerStateCode,
            'Applicable % of Tax Rate': '',
            'Rate': firm?.financials.gstRate ?? defaultGstRate,
            'Taxable Value': (t.total - t.taxAmount).toFixed(2),
            'Cess Amount': '0',
            'E-Commerce GSTIN': '',
        };
    });

    // HSN Summary - Reuse computeHsnSummary so GSTR-1 HSN matches on-screen HSN
    // and never fabricates tax on Composition transactions.
    const hsnRows = computeHsnSummary(salesTransactions, productTypes, defaultGstRate, firms);
    const hsnData = hsnRows.map(h => ({
        'HSN': h.hsn,
        'Description': h.description,
        'UQC': 'NOS',
        'Total Quantity': h.qty,
        'Total Value': h.totalValue.toFixed(2),
        'Taxable Value': h.taxableValue.toFixed(2),
        'Integrated Tax Amount': h.igst.toFixed(2),
        'Central Tax Amount': h.cgst.toFixed(2),
        'State/UT Tax Amount': h.sgst.toFixed(2),
        'Cess Amount': '0',
    }));

    // CDNR — credit note rows carry NEGATIVE values so the filed totals
    // net against the B2B/B2CS invoices they reverse.
    const cdnrData = creditNotes.map(t => {
        const firm = firms.find(f => f.id === t.firmId);
        const sellerStateCode = firm?.shopDetails.gstin?.substring(0, 2) || '';
        const buyerStateCode = t.placeOfSupply || sellerStateCode;
        return {
            'GSTIN of Recipient': t.customerGst || '',
            'Receiver Name': t.customerName,
            'Note Number': t.invoiceNumber || t.id,
            'Note Date': new Date(t.date).toLocaleDateString('en-GB').replace(/\//g, '-'),
            'Place of Supply': buyerStateCode,
            'Note Type': 'Credit Note',
            'Original Invoice No.': t.originalTransactionId || '',
            'Rate': firm?.financials.gstRate ?? defaultGstRate,
            'Taxable Value': (-(t.total - t.taxAmount)).toFixed(2),
            'Cess Amount': '0',
        };
    });

    return { b2bData, b2csData, hsnData, cdnrData };
}

export function downloadCSV(data: Record<string, unknown>[], filename: string): void {
    if (data.length === 0) return;
    const header = Object.keys(data[0]).join(',');
    const csvRows = data.map(row =>
        Object.values(row).map(value => {
            const strValue = String(value);
            if (strValue.includes(',') || strValue.includes('"') || strValue.includes('\n')) {
                return `"${strValue.replace(/"/g, '""')}"`;
            }
            return strValue;
        }).join(',')
    );
    const blob = new Blob([[header, ...csvRows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);
}

export function exportProfitLossCsv(
    profitLoss: {
        netRevenue: number;
        returns: number;
        cogs: number;
        grossProfit: number;
        netProfit: number;
        expenseByCategory: Record<string, number>;
    },
    currencySymbol: string,
    periodLabel: string
): void {
    const rows: Record<string, unknown>[] = [
        { Line: 'Net Sales Revenue', Amount: profitLoss.netRevenue },
        { Line: 'Sales Returns', Amount: -profitLoss.returns },
        { Line: 'Cost of Goods Sold', Amount: -profitLoss.cogs },
        { Line: 'Gross Profit', Amount: profitLoss.grossProfit },
        ...Object.entries(profitLoss.expenseByCategory).map(([cat, amt]) => ({
            Line: `Expense: ${cat}`,
            Amount: -Number(amt),
        })),
        { Line: 'Net Profit', Amount: profitLoss.netProfit },
    ];
    downloadCSV(rows, `P&L_${periodLabel}_${new Date().toISOString().split('T')[0]}.csv`);
}

export function exportAgingCsv(
    label: string,
    aging: {
        current: { count: number; amount: number };
        days31_60: { count: number; amount: number };
        days61_90: { count: number; amount: number };
        over90: { count: number; amount: number };
        total: { count: number; amount: number };
    },
    periodLabel: string
): void {
    downloadCSV([
        { Bucket: '0-30 Days', Count: aging.current.count, Amount: aging.current.amount },
        { Bucket: '31-60 Days', Count: aging.days31_60.count, Amount: aging.days31_60.amount },
        { Bucket: '61-90 Days', Count: aging.days61_90.count, Amount: aging.days61_90.amount },
        { Bucket: '90+ Days', Count: aging.over90.count, Amount: aging.over90.amount },
        { Bucket: 'Total', Count: aging.total.count, Amount: aging.total.amount },
    ], `${label}_Aging_${periodLabel}_${new Date().toISOString().split('T')[0]}.csv`);
}

export function exportGstr3bCsv(summary: Gstr3bSummary, periodLabel: string): void {
    downloadCSV([
        { Section: '3.1 Outward taxable supplies', TaxableValue: summary.outwardTaxable.toFixed(2), Tax: summary.outwardTax.toFixed(2) },
        { Section: 'CGST on outward', TaxableValue: '', Tax: summary.outwardCgst.toFixed(2) },
        { Section: 'SGST on outward', TaxableValue: '', Tax: summary.outwardSgst.toFixed(2) },
        { Section: 'IGST on outward', TaxableValue: '', Tax: summary.outwardIgst.toFixed(2) },
        { Section: '4 Input Tax Credit', TaxableValue: '', Tax: summary.inputTaxCredit.toFixed(2) },
        { Section: 'ITC CGST', TaxableValue: '', Tax: summary.itcCgst.toFixed(2) },
        { Section: 'ITC SGST', TaxableValue: '', Tax: summary.itcSgst.toFixed(2) },
        { Section: '6.1 Net tax payable', TaxableValue: '', Tax: summary.netTaxPayable.toFixed(2) },
    ], `GSTR3B_${periodLabel}_${new Date().toISOString().split('T')[0]}.csv`);
}

export function exportCmp08Csv(summary: Cmp08Summary, periodLabel: string): void {
    const halfRate = (summary.compositionRate / 2).toFixed(2);
    downloadCSV([
        { Field: 'Firm', Value: summary.firmName, Amount: '' },
        { Field: 'GSTIN', Value: summary.gstin || 'N/A', Amount: '' },
        { Field: 'Tax Regime', Value: `Composition (${summary.compositionRate}%)`, Amount: '' },
        { Field: 'Outward Supplies (Gross Turnover)', Value: `${summary.invoiceCount} invoices`, Amount: summary.grossOutwardTurnover.toFixed(2) },
        { Field: 'Less: Sales Returns', Value: `${summary.returnCount} returns`, Amount: (-summary.salesReturns).toFixed(2) },
        { Field: 'Net Outward Turnover', Value: 'Table 3.1', Amount: summary.netOutwardTurnover.toFixed(2) },
        { Field: `Composition Tax Payable (@ ${summary.compositionRate}%)`, Value: 'CGST + SGST', Amount: summary.taxPayable.toFixed(2) },
        { Field: `CGST Payable (@ ${halfRate}%)`, Value: 'Central Tax', Amount: summary.cgstPayable.toFixed(2) },
        { Field: `SGST Payable (@ ${halfRate}%)`, Value: 'State/UT Tax', Amount: summary.sgstPayable.toFixed(2) },
        { Field: 'Input Tax Credit (ITC)', Value: 'Ineligible u/s 10(4) CGST Act', Amount: '0.00' },
        { Field: 'Net Tax Payable (Cash)', Value: 'Table 3.3', Amount: summary.taxPayable.toFixed(2) },
    ], `CMP08_${periodLabel}_${new Date().toISOString().split('T')[0]}.csv`);
}

// ---------------------------------------------------------------------------
// GSTR-1 Builders (B2B, B2CS, CDNR, HSN) & GSTN Offline-Tool CSV/JSON Exports
// ---------------------------------------------------------------------------

export interface Gstr1TaxTotals {
    taxableValue: number;
    cgst: number;
    sgst: number;
    igst: number;
    taxAmount: number;
}

export interface Gstr1B2bRow {
    ctin: string;
    receiverName: string;
    invoiceNumber: string;
    invoiceDate: string; // DD-MM-YYYY
    invoiceValue: number;
    placeOfSupply: string;
    reverseCharge: 'Y' | 'N';
    invoiceType: 'Regular';
    isInterstate: boolean;
    rate: number;
    taxableValue: number;
    cgst: number;
    sgst: number;
    igst: number;
    cess: number;
}

export interface Gstr1B2csRow {
    type: 'OE';
    placeOfSupply: string;
    supplyType: 'INTRA' | 'INTER';
    rate: number;
    taxableValue: number;
    cgst: number;
    sgst: number;
    igst: number;
    cess: number;
}

export interface Gstr1CdnrRow {
    ctin: string;
    receiverName: string;
    noteNumber: string;
    noteDate: string; // DD-MM-YYYY
    noteType: 'C';
    placeOfSupply: string;
    reverseCharge: 'Y' | 'N';
    noteSupplyType: 'Regular';
    noteValue: number;
    originalInvoiceNumber: string;
    isInterstate: boolean;
    rate: number;
    taxableValue: number;
    cgst: number;
    sgst: number;
    igst: number;
    cess: number;
}

export interface Gstr1Report {
    firmId: string;
    firmName: string;
    gstin: string;
    filingPeriod: string; // MMYYYY
    eligibleTransactionCount: number;
    b2b: Gstr1B2bRow[];
    b2cs: Gstr1B2csRow[];
    cdnr: Gstr1CdnrRow[];
    hsn: HsnSummaryRow[];
    totals: Gstr1TaxTotals;
    hsnTotals: Gstr1TaxTotals;
}

export interface Gstr1CsvTables {
    b2b: Record<string, string | number>[];
    b2cs: Record<string, string | number>[];
    cdnr: Record<string, string | number>[];
    hsn: Record<string, string | number>[];
}

export interface Gstr1JsonPayload {
    gstin: string;
    fp: string;
    version: string;
    hash: string;
    b2b: Array<{
        ctin: string;
        inv: Array<{
            inum: string;
            idt: string;
            val: number;
            pos: string;
            rchrg: 'Y' | 'N';
            inv_typ: 'R';
            itms: Array<{
                num: number;
                itm_det: {
                    rt: number;
                    txval: number;
                    iamt?: number;
                    camt?: number;
                    samt?: number;
                    csamt: number;
                };
            }>;
        }>;
    }>;
    b2cs: Array<{
        sply_ty: 'INTRA' | 'INTER';
        rt: number;
        typ: 'OE';
        pos: string;
        txval: number;
        iamt?: number;
        camt?: number;
        samt?: number;
        csamt: number;
    }>;
    cdnr: Array<{
        ctin: string;
        nt: Array<{
            ntty: 'C';
            nt_num: string;
            nt_dt: string;
            p_gst: 'N';
            rchrg: 'Y' | 'N';
            inv_typ: 'R';
            val: number;
            pos: string;
            itms: Array<{
                num: number;
                itm_det: {
                    rt: number;
                    txval: number;
                    iamt?: number;
                    camt?: number;
                    samt?: number;
                    csamt: number;
                };
            }>;
        }>;
    }>;
    hsn: {
        data: Array<{
            num: number;
            hsn_sc: string;
            desc: string;
            uqc: string;
            qty: number;
            rt: number;
            txval: number;
            iamt: number;
            camt: number;
            samt: number;
            csamt: number;
        }>;
    };
}

export interface GstReconciliationSummary {
    gstr1: Gstr1TaxTotals;
    hsn: Gstr1TaxTotals;
    gstr3b: Gstr1TaxTotals;
    varianceGstr1Vs3b: Gstr1TaxTotals;
    varianceHsnVs3b: Gstr1TaxTotals;
    varianceHsnVsGstr1: Gstr1TaxTotals;
    isReconciled: boolean;
    discrepancies: string[];
}

export function formatGstDate(isoDate: string): string {
    const d = new Date(isoDate);
    if (Number.isNaN(d.getTime())) return isoDate;
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}-${mm}-${yyyy}`;
}

export function deriveFilingPeriod(transactions: Transaction[], fallbackDate = new Date()): string {
    const first = transactions[0]?.date ? new Date(transactions[0].date) : fallbackDate;
    const d = Number.isNaN(first.getTime()) ? fallbackDate : first;
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${mm}${d.getFullYear()}`;
}

function emptyTaxTotals(): Gstr1TaxTotals {
    return { taxableValue: 0, cgst: 0, sgst: 0, igst: 0, taxAmount: 0 };
}

function subtractTaxTotals(a: Gstr1TaxTotals, b: Gstr1TaxTotals): Gstr1TaxTotals {
    const taxableValue = roundPaise(a.taxableValue - b.taxableValue);
    const cgst = roundPaise(a.cgst - b.cgst);
    const sgst = roundPaise(a.sgst - b.sgst);
    const igst = roundPaise(a.igst - b.igst);
    const taxAmount = roundPaise(a.taxAmount - b.taxAmount);
    return { taxableValue, cgst, sgst, igst, taxAmount };
}

/**
 * Filter transactions eligible for GSTR-1 filing for a single Regular-regime firm.
 * Excludes Composition-regime firms/transactions, Quotations, and other firms.
 */
export function getEligibleGstr1Transactions(transactions: Transaction[], firm: Firm): Transaction[] {
    if (firm.financials.taxRegime !== 'Regular') {
        return [];
    }
    return transactions.filter(t =>
        t.firmId === firm.id &&
        (t.status === 'Paid' || t.status === 'Due') &&
        t.taxRegime !== 'Composition'
    );
}

/**
 * Build GSTN-compliant GSTR-1 tables (B2B, B2CS, CDNR, HSN) for a single
 * Regular-regime firm by reading persisted per-line tax breakdowns directly.
 */
export function buildGstr1Report(
    transactions: Transaction[],
    firm: Firm,
    productTypes: ProductType[],
    filingPeriod?: string,
): Gstr1Report {
    const eligible = getEligibleGstr1Transactions(transactions, firm);
    const gstin = (firm.shopDetails.gstin || '').trim().toUpperCase();
    const sellerStateCode = getStateCodeFromGSTIN(gstin) || '';
    const fallbackGstRate = firm.financials.gstRate || 18;
    const fp = filingPeriod || deriveFilingPeriod(eligible);

    const b2b: Gstr1B2bRow[] = [];
    const cdnr: Gstr1CdnrRow[] = [];
    const b2csMap = new Map<string, Gstr1B2csRow>();

    for (const t of eligible) {
        const ctin = (t.customerGst || '').trim().toUpperCase();
        const isRegistered = ctin.length > 0;
        const pos = t.placeOfSupply || (isRegistered ? getStateCodeFromGSTIN(ctin) : null) || sellerStateCode;
        const isInterstate = t.isInterstate ?? !!(sellerStateCode && pos && isInterstateTransaction(sellerStateCode, pos));
        const { taxBuckets } = resolveTransactionTaxLines(t, productTypes, fallbackGstRate);

        if (isRegistered && t.type !== 'Return') {
            // Table 4A — B2B outward supplies split by rate.
            for (const bucket of taxBuckets) {
                b2b.push({
                    ctin,
                    receiverName: t.customerName,
                    invoiceNumber: t.invoiceNumber || t.id,
                    invoiceDate: formatGstDate(t.date),
                    invoiceValue: roundPaise(t.total),
                    placeOfSupply: pos,
                    reverseCharge: 'N',
                    invoiceType: 'Regular',
                    isInterstate,
                    rate: bucket.rate,
                    taxableValue: roundPaise(bucket.taxableValue),
                    cgst: roundPaise(bucket.cgstAmount),
                    sgst: roundPaise(bucket.sgstAmount),
                    igst: roundPaise(bucket.igstAmount),
                    cess: 0,
                });
            }
        } else if (isRegistered && t.type === 'Return') {
            // Table 9B — CDNR registered credit notes ONLY, split by rate.
            for (const bucket of taxBuckets) {
                cdnr.push({
                    ctin,
                    receiverName: t.customerName,
                    noteNumber: t.invoiceNumber || t.id,
                    noteDate: formatGstDate(t.date),
                    noteType: 'C',
                    placeOfSupply: pos,
                    reverseCharge: 'N',
                    noteSupplyType: 'Regular',
                    noteValue: roundPaise(t.total),
                    originalInvoiceNumber: t.originalTransactionId || '',
                    isInterstate,
                    rate: bucket.rate,
                    taxableValue: roundPaise(bucket.taxableValue),
                    cgst: roundPaise(bucket.cgstAmount),
                    sgst: roundPaise(bucket.sgstAmount),
                    igst: roundPaise(bucket.igstAmount),
                    cess: 0,
                });
            }
        } else {
            // Table 7 — B2CS aggregated by Place of Supply + Rate, Type 'OE',
            // with unregistered B2C credit notes netted directly.
            const direction = t.type === 'Return' ? -1 : 1;
            const supplyType: 'INTRA' | 'INTER' = isInterstate ? 'INTER' : 'INTRA';
            for (const bucket of taxBuckets) {
                const key = `${pos}|${supplyType}|${bucket.rate}`;
                const existing = b2csMap.get(key);
                if (!existing) {
                    b2csMap.set(key, {
                        type: 'OE',
                        placeOfSupply: pos,
                        supplyType,
                        rate: bucket.rate,
                        taxableValue: roundPaise(direction * bucket.taxableValue),
                        cgst: roundPaise(direction * bucket.cgstAmount),
                        sgst: roundPaise(direction * bucket.sgstAmount),
                        igst: roundPaise(direction * bucket.igstAmount),
                        cess: 0,
                    });
                } else {
                    existing.taxableValue = roundPaise(existing.taxableValue + direction * bucket.taxableValue);
                    existing.cgst = roundPaise(existing.cgst + direction * bucket.cgstAmount);
                    existing.sgst = roundPaise(existing.sgst + direction * bucket.sgstAmount);
                    existing.igst = roundPaise(existing.igst + direction * bucket.igstAmount);
                }
            }
        }
    }

    const b2cs = [...b2csMap.values()]
        .filter(r => r.taxableValue !== 0 || r.cgst !== 0 || r.sgst !== 0 || r.igst !== 0)
        .sort((a, b) => a.placeOfSupply.localeCompare(b.placeOfSupply) || a.rate - b.rate);

    const hsn = computeHsnSummary(eligible, productTypes, fallbackGstRate);

    // Net GSTR-1 outward totals = B2B + B2CS - CDNR
    const totals = emptyTaxTotals();
    for (const r of b2b) {
        totals.taxableValue = roundPaise(totals.taxableValue + r.taxableValue);
        totals.cgst = roundPaise(totals.cgst + r.cgst);
        totals.sgst = roundPaise(totals.sgst + r.sgst);
        totals.igst = roundPaise(totals.igst + r.igst);
    }
    for (const r of b2cs) {
        totals.taxableValue = roundPaise(totals.taxableValue + r.taxableValue);
        totals.cgst = roundPaise(totals.cgst + r.cgst);
        totals.sgst = roundPaise(totals.sgst + r.sgst);
        totals.igst = roundPaise(totals.igst + r.igst);
    }
    for (const r of cdnr) {
        totals.taxableValue = roundPaise(totals.taxableValue - r.taxableValue);
        totals.cgst = roundPaise(totals.cgst - r.cgst);
        totals.sgst = roundPaise(totals.sgst - r.sgst);
        totals.igst = roundPaise(totals.igst - r.igst);
    }
    totals.taxAmount = roundPaise(totals.cgst + totals.sgst + totals.igst);

    const hsnTotals = emptyTaxTotals();
    for (const r of hsn) {
        hsnTotals.taxableValue = roundPaise(hsnTotals.taxableValue + r.taxableValue);
        hsnTotals.cgst = roundPaise(hsnTotals.cgst + r.cgst);
        hsnTotals.sgst = roundPaise(hsnTotals.sgst + r.sgst);
        hsnTotals.igst = roundPaise(hsnTotals.igst + r.igst);
    }
    hsnTotals.taxAmount = roundPaise(hsnTotals.cgst + hsnTotals.sgst + hsnTotals.igst);

    return {
        firmId: firm.id,
        firmName: firm.shopDetails.name,
        gstin,
        filingPeriod: fp,
        eligibleTransactionCount: eligible.length,
        b2b,
        b2cs,
        cdnr,
        hsn,
        totals,
        hsnTotals,
    };
}

export function buildGstr1CsvTables(report: Gstr1Report): Gstr1CsvTables {
    const b2b = report.b2b.map(r => ({
        'GSTIN/UIN of Recipient': r.ctin,
        'Receiver Name': r.receiverName,
        'Invoice Number': r.invoiceNumber,
        'Invoice date': r.invoiceDate,
        'Invoice Value': r.invoiceValue.toFixed(2),
        'Place Of Supply': r.placeOfSupply,
        'Reverse Charge': r.reverseCharge,
        'Applicable % of Tax Rate': '',
        'Invoice Type': r.invoiceType,
        'E-Commerce GSTIN': '',
        'Rate': r.rate,
        'Taxable Value': r.taxableValue.toFixed(2),
        'Cess Amount': r.cess.toFixed(2),
    }));

    const b2cs = report.b2cs.map(r => ({
        'Type': r.type,
        'Place Of Supply': r.placeOfSupply,
        'Applicable % of Tax Rate': '',
        'Rate': r.rate,
        'Taxable Value': r.taxableValue.toFixed(2),
        'Cess Amount': r.cess.toFixed(2),
        'E-Commerce GSTIN': '',
    }));

    const cdnr = report.cdnr.map(r => ({
        'GSTIN/UIN of Recipient': r.ctin,
        'Receiver Name': r.receiverName,
        'Note Number': r.noteNumber,
        'Note Date': r.noteDate,
        'Note Type': r.noteType,
        'Place Of Supply': r.placeOfSupply,
        'Reverse Charge': r.reverseCharge,
        'Note Supply Type': r.noteSupplyType,
        'Note Value': r.noteValue.toFixed(2),
        'Applicable % of Tax Rate': '',
        'Rate': r.rate,
        'Taxable Value': r.taxableValue.toFixed(2),
        'Cess Amount': r.cess.toFixed(2),
    }));

    const hsn = report.hsn.map(h => ({
        'HSN': h.hsn,
        'Description': h.description,
        'UQC': h.uqc || 'NOS',
        'Total Quantity': h.qty,
        'Total Value': h.totalValue.toFixed(2),
        'Rate': h.rate ?? 0,
        'Taxable Value': h.taxableValue.toFixed(2),
        'Integrated Tax Amount': h.igst.toFixed(2),
        'Central Tax Amount': h.cgst.toFixed(2),
        'State/UT Tax Amount': h.sgst.toFixed(2),
        'Cess Amount': '0.00',
    }));

    return { b2b, b2cs, cdnr, hsn };
}

export function buildGstr1Json(report: Gstr1Report): Gstr1JsonPayload {
    // Group B2B rows by ctin -> invoiceNumber
    const b2bByCtin = new Map<string, Map<string, Gstr1B2bRow[]>>();
    for (const row of report.b2b) {
        if (!b2bByCtin.has(row.ctin)) b2bByCtin.set(row.ctin, new Map());
        const invMap = b2bByCtin.get(row.ctin)!;
        if (!invMap.has(row.invoiceNumber)) invMap.set(row.invoiceNumber, []);
        invMap.get(row.invoiceNumber)!.push(row);
    }

    const b2b = [...b2bByCtin.entries()].map(([ctin, invMap]) => ({
        ctin,
        inv: [...invMap.entries()].map(([, rows]) => {
            const first = rows[0];
            return {
                inum: first.invoiceNumber,
                idt: first.invoiceDate,
                val: first.invoiceValue,
                pos: first.placeOfSupply,
                rchrg: first.reverseCharge,
                inv_typ: 'R' as const,
                itms: rows.map((r, idx) => ({
                    num: (idx + 1) * 100 + Math.round(r.rate),
                    itm_det: {
                        rt: r.rate,
                        txval: r.taxableValue,
                        ...(r.isInterstate
                            ? { iamt: r.igst }
                            : { camt: r.cgst, samt: r.sgst }),
                        csamt: r.cess,
                    },
                })),
            };
        }),
    }));

    const b2cs = report.b2cs.map(r => ({
        sply_ty: r.supplyType,
        rt: r.rate,
        typ: r.type,
        pos: r.placeOfSupply,
        txval: r.taxableValue,
        ...(r.supplyType === 'INTER'
            ? { iamt: r.igst }
            : { camt: r.cgst, samt: r.sgst }),
        csamt: r.cess,
    }));

    // Group CDNR rows by ctin -> noteNumber
    const cdnrByCtin = new Map<string, Map<string, Gstr1CdnrRow[]>>();
    for (const row of report.cdnr) {
        if (!cdnrByCtin.has(row.ctin)) cdnrByCtin.set(row.ctin, new Map());
        const noteMap = cdnrByCtin.get(row.ctin)!;
        if (!noteMap.has(row.noteNumber)) noteMap.set(row.noteNumber, []);
        noteMap.get(row.noteNumber)!.push(row);
    }

    const cdnr = [...cdnrByCtin.entries()].map(([ctin, noteMap]) => ({
        ctin,
        nt: [...noteMap.entries()].map(([, rows]) => {
            const first = rows[0];
            return {
                ntty: 'C' as const,
                nt_num: first.noteNumber,
                nt_dt: first.noteDate,
                p_gst: 'N' as const,
                rchrg: first.reverseCharge,
                inv_typ: 'R' as const,
                val: first.noteValue,
                pos: first.placeOfSupply,
                itms: rows.map((r, idx) => ({
                    num: (idx + 1) * 100 + Math.round(r.rate),
                    itm_det: {
                        rt: r.rate,
                        txval: r.taxableValue,
                        ...(r.isInterstate
                            ? { iamt: r.igst }
                            : { camt: r.cgst, samt: r.sgst }),
                        csamt: r.cess,
                    },
                })),
            };
        }),
    }));

    const hsn = {
        data: report.hsn.map((h, idx) => ({
            num: idx + 1,
            hsn_sc: h.hsn,
            desc: h.description,
            uqc: h.uqc || 'NOS',
            qty: h.qty,
            rt: h.rate ?? 0,
            txval: h.taxableValue,
            iamt: h.igst,
            camt: h.cgst,
            samt: h.sgst,
            csamt: 0,
        })),
    };

    return {
        gstin: report.gstin,
        fp: report.filingPeriod,
        version: 'GST3.0.4',
        hash: 'hash',
        b2b,
        b2cs,
        cdnr,
        hsn,
    };
}

export function reconcileGstr1And3b(
    gstr1: Gstr1Report,
    gstr3b: Gstr3bSummary,
): GstReconciliationSummary {
    const gstr3bTotals: Gstr1TaxTotals = {
        taxableValue: roundPaise(gstr3b.outwardTaxable),
        cgst: roundPaise(gstr3b.outwardCgst),
        sgst: roundPaise(gstr3b.outwardSgst),
        igst: roundPaise(gstr3b.outwardIgst),
        taxAmount: roundPaise(gstr3b.outwardTax),
    };

    const varianceGstr1Vs3b = subtractTaxTotals(gstr1.totals, gstr3bTotals);
    const varianceHsnVs3b = subtractTaxTotals(gstr1.hsnTotals, gstr3bTotals);
    const varianceHsnVsGstr1 = subtractTaxTotals(gstr1.hsnTotals, gstr1.totals);

    const discrepancies: string[] = [];
    const check = (label: string, v: Gstr1TaxTotals) => {
        if (v.taxableValue !== 0) discrepancies.push(`${label} taxable variance: ${v.taxableValue.toFixed(2)}`);
        if (v.cgst !== 0) discrepancies.push(`${label} CGST variance: ${v.cgst.toFixed(2)}`);
        if (v.sgst !== 0) discrepancies.push(`${label} SGST variance: ${v.sgst.toFixed(2)}`);
        if (v.igst !== 0) discrepancies.push(`${label} IGST variance: ${v.igst.toFixed(2)}`);
        if (v.taxAmount !== 0) discrepancies.push(`${label} total tax variance: ${v.taxAmount.toFixed(2)}`);
    };

    check('GSTR-1 vs GSTR-3B', varianceGstr1Vs3b);
    check('HSN vs GSTR-3B', varianceHsnVs3b);
    check('HSN vs GSTR-1', varianceHsnVsGstr1);

    return {
        gstr1: gstr1.totals,
        hsn: gstr1.hsnTotals,
        gstr3b: gstr3bTotals,
        varianceGstr1Vs3b,
        varianceHsnVs3b,
        varianceHsnVsGstr1,
        isReconciled: discrepancies.length === 0,
        discrepancies,
    };
}

export function downloadJSON(data: unknown, filename: string): void {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);
}

export function exportGstr1CsvBundle(report: Gstr1Report, periodLabel: string): void {
    const tables = buildGstr1CsvTables(report);
    const gstinTag = report.gstin || report.firmId;
    const dateTag = new Date().toISOString().split('T')[0];

    if (tables.b2b.length > 0) {
        downloadCSV(tables.b2b, `GSTR1_B2B_${gstinTag}_${periodLabel}_${dateTag}.csv`);
    }
    if (tables.b2cs.length > 0) {
        downloadCSV(tables.b2cs, `GSTR1_B2CS_${gstinTag}_${periodLabel}_${dateTag}.csv`);
    }
    if (tables.cdnr.length > 0) {
        downloadCSV(tables.cdnr, `GSTR1_CDNR_${gstinTag}_${periodLabel}_${dateTag}.csv`);
    }
    if (tables.hsn.length > 0) {
        downloadCSV(tables.hsn, `GSTR1_HSN_${gstinTag}_${periodLabel}_${dateTag}.csv`);
    }
}

export function exportGstr1Json(report: Gstr1Report, periodLabel: string): void {
    const payload = buildGstr1Json(report);
    const gstinTag = report.gstin || report.firmId;
    const dateTag = new Date().toISOString().split('T')[0];
    downloadJSON(payload, `GSTR1_${gstinTag}_${periodLabel}_${dateTag}.json`);
}
