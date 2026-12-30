import { Transaction, Purchase, Firm, ProductType } from '../types.ts';
import { roundPaise, splitTaxAmount } from '../indianGST.ts';
import { computeHsnSummary } from './reports.ts';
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
