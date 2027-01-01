import { legacyCustomerKey } from './customerMigration.js';
import { outstandingOpening } from './openingBalance.js';
import type { CustomerMaster, Expense, PaymentVoucher, Firm, InventoryItem, ProductType, Purchase, Supplier, Transaction } from '../types.js';
import { DEFAULT_BATTERY_HSN, roundPaise } from '../indianGST.js';
import { AgingSummary, getAgingBucket } from './reports.js';
import { toCsv } from './exportEscaping.js';
import {
    buildGstr1Report,
    computeCmp08,
    computeGstr3b,
    type Cmp08Summary,
    type Gstr1Report,
    type Gstr3bLookupContext,
    type Gstr3bSummary,
} from './gstReports.js';

// ---------------------------------------------------------------------------
// Item-wise Stock Valuation (shared between ReportsPage & /api/exports/stock-valuation)
// ---------------------------------------------------------------------------

export interface StockValuationItemRow {
    productTypeId: string;
    brandName: string;
    productName: string;
    displayName: string;
    category: string;
    hsnCode: string;
    stockQty: number;
    avgDealerPrice: number;
    avgMrp: number;
    dealerValue: number;
    mrpValue: number;
    potentialMargin: number;
}

export interface StockValuationReport {
    items: StockValuationItemRow[];
    totalStockQty: number;
    totalDealerValue: number;
    totalMrpValue: number;
    totalPotentialMargin: number;
}

export function computeStockValuation(
    inventory: InventoryItem[],
    productTypes: ProductType[]
): StockValuationReport {
    const ptMap = new Map<string, ProductType>();
    for (const pt of productTypes) {
        ptMap.set(pt.id, pt);
    }

    const grouped = new Map<
        string,
        {
            productTypeId: string;
            brandName: string;
            productName: string;
            category: string;
            hsnCode: string;
            stockQty: number;
            dealerValue: number;
            mrpValue: number;
        }
    >();

    for (const item of inventory) {
        const qty = Number(item.stock) || 0;
        if (qty <= 0) continue;

        const pt = ptMap.get(item.productTypeId);
        const key = item.productTypeId || item.id;
        let bucket = grouped.get(key);
        if (!bucket) {
            bucket = {
                productTypeId: key,
                brandName: pt?.brandName || 'Unmapped',
                productName: pt?.name || item.serialNumber || key,
                category: pt?.category || 'Uncategorized',
                hsnCode: pt?.hsnCode || DEFAULT_BATTERY_HSN,
                stockQty: 0,
                dealerValue: 0,
                mrpValue: 0,
            };
            grouped.set(key, bucket);
        }

        bucket.stockQty += qty;
        bucket.dealerValue += (Number(item.purchasePrice) || 0) * qty;
        bucket.mrpValue += (Number(item.mrp) || 0) * qty;
    }

    let totalStockQty = 0;
    let totalDealerValue = 0;
    let totalMrpValue = 0;

    const items: StockValuationItemRow[] = Array.from(grouped.values())
        .map(row => {
            const dealerValue = roundPaise(row.dealerValue);
            const mrpValue = roundPaise(row.mrpValue);
            const potentialMargin = roundPaise(mrpValue - dealerValue);
            const avgDealerPrice = row.stockQty > 0 ? roundPaise(dealerValue / row.stockQty) : 0;
            const avgMrp = row.stockQty > 0 ? roundPaise(mrpValue / row.stockQty) : 0;

            totalStockQty += row.stockQty;
            totalDealerValue += dealerValue;
            totalMrpValue += mrpValue;

            return {
                productTypeId: row.productTypeId,
                brandName: row.brandName,
                productName: row.productName,
                displayName: row.brandName === 'Unmapped' ? row.productName : `${row.brandName} ${row.productName}`,
                category: row.category,
                hsnCode: row.hsnCode,
                stockQty: row.stockQty,
                avgDealerPrice,
                avgMrp,
                dealerValue,
                mrpValue,
                potentialMargin,
            };
        })
        .sort((a, b) => b.dealerValue - a.dealerValue);

    totalDealerValue = roundPaise(totalDealerValue);
    totalMrpValue = roundPaise(totalMrpValue);

    return {
        items,
        totalStockQty,
        totalDealerValue,
        totalMrpValue,
        totalPotentialMargin: roundPaise(totalMrpValue - totalDealerValue),
    };
}

// ---------------------------------------------------------------------------
// Party-wise Receivables & Payables Aging
// ---------------------------------------------------------------------------

export interface PartyAgingRow {
    partyId: string;
    partyName: string;
    phone: string;
    gstin: string;
    billCount: number;
    current: number;
    days31_60: number;
    days61_90: number;
    over90: number;
    total: number;
    oldestDays: number;
}

export interface PartyAgingReport {
    aging: AgingSummary;
    partyRows: PartyAgingRow[];
}

function emptyAgingSummary(): AgingSummary {
    return {
        current: { count: 0, amount: 0 },
        days31_60: { count: 0, amount: 0 },
        days61_90: { count: 0, amount: 0 },
        over90: { count: 0, amount: 0 },
        total: { count: 0, amount: 0 },
    };
}

/** Ages each party's unpaid opening balance from its as-of date, alongside their bills. */
function addOpeningBalances(
    aging: AgingSummary,
    partyMap: Map<string, PartyAgingRow>,
    parties: { id: string; name: string; phone?: string; gstin?: string; openingBalance?: number; openingBalanceDate?: string }[],
    partyType: 'Customer' | 'Supplier',
    paymentVouchers: PaymentVoucher[],
    referenceDate: Date
): void {
    for (const party of parties) {
        const opening = outstandingOpening(party, partyType, paymentVouchers);
        if (opening <= 0) continue;
        const asOf = party.openingBalanceDate ? new Date(party.openingBalanceDate) : referenceDate;
        const daysPast = Math.max(0, Math.floor((referenceDate.getTime() - asOf.getTime()) / (1000 * 60 * 60 * 24)));
        const bucket = getAgingBucket(daysPast);
        for (const target of [aging[bucket], aging.total]) {
            target.count += 1;
            target.amount = roundPaise(target.amount + opening);
        }
        const row = partyMap.get(party.id) ?? {
            partyId: party.id,
            partyName: party.name,
            phone: party.phone || '',
            gstin: party.gstin || '',
            billCount: 0,
            current: 0,
            days31_60: 0,
            days61_90: 0,
            over90: 0,
            total: 0,
            oldestDays: 0,
        };
        partyMap.set(party.id, row);
        row[bucket] = roundPaise(row[bucket] + opening);
        row.total = roundPaise(row.total + opening);
        row.oldestDays = Math.max(row.oldestDays, daysPast);
    }
}

export function computePartyReceivablesAging(
    transactions: Transaction[],
    referenceDate = new Date(),
    customers: CustomerMaster[] = [],
    paymentVouchers: PaymentVoucher[] = []
): PartyAgingReport {
    const aging = emptyAgingSummary();
    const partyMap = new Map<string, PartyAgingRow>();
    const masterIdByKey = new Map(customers.map(c => [legacyCustomerKey(c.name, c.phone), c.id]));

    transactions
        .filter(t => t.status === 'Due' && t.type !== 'Return')
        .forEach(t => {
            const paidAmount = (t.payments ?? []).reduce((sum, p) => sum + p.amount, 0);
            const dueAmount = roundPaise(t.total - paidAmount);
            if (dueAmount <= 0) return;

            const dueDate = t.paymentDueDate ? new Date(t.paymentDueDate) : new Date(t.date);
            const daysPast = Math.floor((referenceDate.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
            const bucket = getAgingBucket(daysPast);

            aging[bucket].count += 1;
            aging[bucket].amount = roundPaise(aging[bucket].amount + dueAmount);
            aging.total.count += 1;
            aging.total.amount = roundPaise(aging.total.amount + dueAmount);

            const legacyKey = legacyCustomerKey(t.customerName || 'Unknown', t.customerPhone);
            const key = t.customerId || masterIdByKey.get(legacyKey) || legacyKey;
            let row = partyMap.get(key);
            if (!row) {
                row = {
                    partyId: key,
                    partyName: t.customerName || 'Unknown',
                    phone: t.customerPhone || '',
                    gstin: t.customerGst || '',
                    billCount: 0,
                    current: 0,
                    days31_60: 0,
                    days61_90: 0,
                    over90: 0,
                    total: 0,
                    oldestDays: 0,
                };
                partyMap.set(key, row);
            }
            row.billCount += 1;
            row[bucket] = roundPaise(row[bucket] + dueAmount);
            row.total = roundPaise(row.total + dueAmount);
            row.oldestDays = Math.max(row.oldestDays, Math.max(0, daysPast));
        });

    addOpeningBalances(aging, partyMap, customers, 'Customer', paymentVouchers, referenceDate);

    const partyRows = Array.from(partyMap.values()).sort((a, b) => b.total - a.total);
    return { aging, partyRows };
}

export function computePartyPayablesAging(
    purchases: Purchase[],
    suppliers: Supplier[],
    referenceDate = new Date(),
    paymentVouchers: PaymentVoucher[] = []
): PartyAgingReport {
    const aging = emptyAgingSummary();
    const supplierMap = new Map<string, Supplier>();
    for (const s of suppliers) supplierMap.set(s.id, s);

    const partyMap = new Map<string, PartyAgingRow>();

    purchases
        .filter(p => p.paymentStatus === 'Due' || p.paymentStatus === 'Partial')
        .forEach(p => {
            const dueAmount = roundPaise(p.totalAmount - p.paidAmount);
            if (dueAmount <= 0) return;

            const dueDate = p.paymentDueDate ? new Date(p.paymentDueDate) : new Date(p.date);
            const daysPast = Math.floor((referenceDate.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
            const bucket = getAgingBucket(daysPast);

            aging[bucket].count += 1;
            aging[bucket].amount = roundPaise(aging[bucket].amount + dueAmount);
            aging.total.count += 1;
            aging.total.amount = roundPaise(aging.total.amount + dueAmount);

            const supplier = supplierMap.get(p.supplierId);
            const key = p.supplierId || 'unknown';
            let row = partyMap.get(key);
            if (!row) {
                row = {
                    partyId: key,
                    partyName: supplier?.name || 'Unknown Supplier',
                    phone: supplier?.phone || '',
                    gstin: supplier?.gstin || '',
                    billCount: 0,
                    current: 0,
                    days31_60: 0,
                    days61_90: 0,
                    over90: 0,
                    total: 0,
                    oldestDays: 0,
                };
                partyMap.set(key, row);
            }
            row.billCount += 1;
            row[bucket] = roundPaise(row[bucket] + dueAmount);
            row.total = roundPaise(row.total + dueAmount);
            row.oldestDays = Math.max(row.oldestDays, Math.max(0, daysPast));
        });

    addOpeningBalances(aging, partyMap, suppliers, 'Supplier', paymentVouchers, referenceDate);

    const partyRows = Array.from(partyMap.values()).sort((a, b) => b.total - a.total);
    return { aging, partyRows };
}

// ---------------------------------------------------------------------------
// GST returns per GSTIN (used by CA Workbook)
// ---------------------------------------------------------------------------

export interface Gstr1ExportRow {
    section: 'B2B' | 'B2CS' | 'CDNR';
    gstin: string;
    receiverName: string;
    invoiceNumber: string;
    date: string; // DD-MM-YYYY
    placeOfSupply: string;
    rate: number;
    taxableValue: number;
    taxAmount: number;
    invoiceValue: number | null;
}

/**
 * Flattens the canonical GSTR-1 report into one row per invoice/rate. Values match
 * the GSTR-1 CSV/JSON exports: credit notes (CDNR) are positive magnitudes and
 * unregistered sales are aggregated by place of supply and rate.
 */
export function flattenGstr1Report(report: Gstr1Report): Gstr1ExportRow[] {
    const tax = (r: { cgst: number; sgst: number; igst: number }) => roundPaise(r.cgst + r.sgst + r.igst);
    return [
        ...report.b2b.map((r): Gstr1ExportRow => ({
            section: 'B2B',
            gstin: r.ctin,
            receiverName: r.receiverName,
            invoiceNumber: r.invoiceNumber,
            date: r.invoiceDate,
            placeOfSupply: r.placeOfSupply,
            rate: r.rate,
            taxableValue: r.taxableValue,
            taxAmount: tax(r),
            invoiceValue: r.invoiceValue,
        })),
        ...report.b2cs.map((r): Gstr1ExportRow => ({
            section: 'B2CS',
            gstin: '',
            receiverName: '',
            invoiceNumber: '',
            date: '',
            placeOfSupply: r.placeOfSupply,
            rate: r.rate,
            taxableValue: r.taxableValue,
            taxAmount: tax(r),
            invoiceValue: null,
        })),
        ...report.cdnr.map((r): Gstr1ExportRow => ({
            section: 'CDNR',
            gstin: r.ctin,
            receiverName: r.receiverName,
            invoiceNumber: r.noteNumber,
            date: r.noteDate,
            placeOfSupply: r.placeOfSupply,
            rate: r.rate,
            taxableValue: r.taxableValue,
            taxAmount: tax(r),
            invoiceValue: r.noteValue,
        })),
    ];
}

/** The returns one GSTIN files: GSTR-1 + GSTR-3B for Regular firms, CMP-08 for Composition. */
export interface FirmGstReturns {
    firmName: string;
    gstin: string;
    gstr1?: Gstr1Report;
    gstr3b?: Gstr3bSummary;
    cmp08?: Cmp08Summary;
}

export function buildFirmGstReturns(
    firm: Firm,
    transactions: Transaction[],
    purchases: Purchase[],
    productTypes: ProductType[],
    lookup: Gstr3bLookupContext,
    expenses: Expense[] = []
): FirmGstReturns {
    const header = { firmName: firm.shopDetails.name, gstin: firm.shopDetails.gstin || '' };
    if (firm.financials.taxRegime === 'Composition') {
        return { ...header, cmp08: computeCmp08(transactions, firm) };
    }
    return {
        ...header,
        gstr1: buildGstr1Report(transactions, firm, productTypes),
        gstr3b: computeGstr3b(
            transactions.filter(t => t.firmId === firm.id),
            purchases.filter(p => p.firmId === firm.id),
            lookup,
            expenses.filter(e => e.firmId === firm.id)
        ),
    };
}

export function formatPartyAgingCsv(report: PartyAgingReport, partyLabel: 'Customer' | 'Supplier'): string {
    const headers = [
        partyLabel,
        'Phone',
        'GSTIN',
        'Bills',
        '0-30 Days',
        '31-60 Days',
        '61-90 Days',
        '90+ Days',
        'Total Due',
        'Oldest Days',
    ];
    const rows: Record<string, unknown>[] = report.partyRows.map(r => ({
        [partyLabel]: r.partyName,
        Phone: r.phone,
        GSTIN: r.gstin,
        Bills: r.billCount,
        '0-30 Days': r.current.toFixed(2),
        '31-60 Days': r.days31_60.toFixed(2),
        '61-90 Days': r.days61_90.toFixed(2),
        '90+ Days': r.over90.toFixed(2),
        'Total Due': r.total.toFixed(2),
        'Oldest Days': r.oldestDays,
    }));

    rows.push({
        [partyLabel]: 'Total',
        Phone: '',
        GSTIN: '',
        Bills: report.aging.total.count,
        '0-30 Days': report.aging.current.amount.toFixed(2),
        '31-60 Days': report.aging.days31_60.amount.toFixed(2),
        '61-90 Days': report.aging.days61_90.amount.toFixed(2),
        '90+ Days': report.aging.over90.amount.toFixed(2),
        'Total Due': report.aging.total.amount.toFixed(2),
        'Oldest Days': '',
    });

    return toCsv(rows, headers);
}

export function formatStockValuationCsv(report: StockValuationReport): string {
    const headers = [
        'Brand',
        'Product',
        'Category',
        'HSN',
        'Stock Qty',
        'Avg Dealer Price',
        'Avg MRP',
        'Dealer Value',
        'MRP Value',
        'Potential Margin',
    ];
    const rows: Record<string, unknown>[] = report.items.map(item => ({
        Brand: item.brandName,
        Product: item.productName,
        Category: item.category,
        HSN: item.hsnCode,
        'Stock Qty': item.stockQty,
        'Avg Dealer Price': item.avgDealerPrice.toFixed(2),
        'Avg MRP': item.avgMrp.toFixed(2),
        'Dealer Value': item.dealerValue.toFixed(2),
        'MRP Value': item.mrpValue.toFixed(2),
        'Potential Margin': item.potentialMargin.toFixed(2),
    }));

    rows.push({
        Brand: 'Total',
        Product: '',
        Category: '',
        HSN: '',
        'Stock Qty': report.totalStockQty,
        'Avg Dealer Price': '',
        'Avg MRP': '',
        'Dealer Value': report.totalDealerValue.toFixed(2),
        'MRP Value': report.totalMrpValue.toFixed(2),
        'Potential Margin': report.totalPotentialMargin.toFixed(2),
    });

    return toCsv(rows, headers);
}
