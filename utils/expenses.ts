import type { Expense, ExpenseCategoryMaster, ExpenseLineItem, Firm } from '../types.js';
import { roundPaise, splitTaxAmount } from '../indianGST.js';
import { toCsv } from './exportEscaping.js';

export const EXPENSE_GST_RATES = [0, 5, 12, 18, 28] as const;

export const DEFAULT_EXPENSE_CATEGORIES: ExpenseCategoryMaster[] = [
    { id: 'EXPCAT_RENT', name: 'Rent', defaultGstRate: 18, defaultHsnSac: '997212', defaultItcEligible: true, isSystem: true, isArchived: false },
    { id: 'EXPCAT_SALARIES', name: 'Salaries', defaultGstRate: 0, defaultHsnSac: '', defaultItcEligible: false, isSystem: true, isArchived: false },
    { id: 'EXPCAT_UTILITIES', name: 'Utilities', defaultGstRate: 18, defaultHsnSac: '9986', defaultItcEligible: true, isSystem: true, isArchived: false },
    { id: 'EXPCAT_MARKETING', name: 'Marketing', defaultGstRate: 18, defaultHsnSac: '998361', defaultItcEligible: true, isSystem: true, isArchived: false },
    { id: 'EXPCAT_SUPPLIES', name: 'Supplies', defaultGstRate: 18, defaultHsnSac: '4820', defaultItcEligible: true, isSystem: true, isArchived: false },
    { id: 'EXPCAT_OTHER', name: 'Other', defaultGstRate: 0, defaultHsnSac: '', defaultItcEligible: false, isSystem: true, isArchived: false },
];

export interface ExpenseLineCalculationInput {
    id: string;
    categoryId?: string;
    category: string;
    description: string;
    hsnSac?: string;
    taxableValue: number;
    gstRate: number;
    itcEligible?: boolean;
}

/**
 * Computes paise-exact GST tax splits and line total for a single expense line.
 * When `isCompositionFirm` is true, ITC is forced to false under s.10(4) CGST Act.
 */
export function computeExpenseLineItem(
    input: ExpenseLineCalculationInput,
    isInterstate: boolean,
    isCompositionFirm = false
): ExpenseLineItem {
    const taxableValue = roundPaise(Math.max(0, Number(input.taxableValue) || 0));
    const gstRate = Math.max(0, Number(input.gstRate) || 0);
    const rawTax = gstRate > 0 ? roundPaise(taxableValue * (gstRate / 100)) : 0;
    const split = splitTaxAmount(rawTax, isInterstate);
    const lineTotal = roundPaise(taxableValue + split.total);
    const itcEligible = !isCompositionFirm && gstRate > 0 && input.itcEligible !== false;

    return {
        id: input.id,
        ...(input.categoryId ? { categoryId: input.categoryId } : {}),
        category: input.category.trim() || 'Other',
        description: input.description.trim(),
        ...(input.hsnSac?.trim() ? { hsnSac: input.hsnSac.trim() } : {}),
        taxableValue,
        gstRate,
        cgstAmount: split.cgst,
        sgstAmount: split.sgst,
        igstAmount: split.igst,
        taxAmount: split.total,
        lineTotal,
        itcEligible,
    };
}

export interface ExpenseVoucherTotals {
    subtotal: number;
    totalCgst: number;
    totalSgst: number;
    totalIgst: number;
    taxAmount: number;
    amount: number;
    eligibleItcCgst: number;
    eligibleItcSgst: number;
    eligibleItcIgst: number;
    eligibleItc: number;
    isGst: boolean;
}

export function computeExpenseVoucherTotals(
    items: ExpenseLineItem[],
    isCompositionFirm = false
): ExpenseVoucherTotals {
    let subtotal = 0;
    let totalCgst = 0;
    let totalSgst = 0;
    let totalIgst = 0;
    let eligibleItcCgst = 0;
    let eligibleItcSgst = 0;
    let eligibleItcIgst = 0;
    let hasGst = false;

    for (const item of items) {
        subtotal += item.taxableValue;
        totalCgst += item.cgstAmount;
        totalSgst += item.sgstAmount;
        totalIgst += item.igstAmount;
        if (item.gstRate > 0 || item.taxAmount > 0) {
            hasGst = true;
        }
        if (!isCompositionFirm && item.itcEligible && item.taxAmount > 0) {
            eligibleItcCgst += item.cgstAmount;
            eligibleItcSgst += item.sgstAmount;
            eligibleItcIgst += item.igstAmount;
        }
    }

    subtotal = roundPaise(subtotal);
    totalCgst = roundPaise(totalCgst);
    totalSgst = roundPaise(totalSgst);
    totalIgst = roundPaise(totalIgst);
    const taxAmount = roundPaise(totalCgst + totalSgst + totalIgst);
    const amount = roundPaise(subtotal + taxAmount);

    eligibleItcCgst = roundPaise(eligibleItcCgst);
    eligibleItcSgst = roundPaise(eligibleItcSgst);
    eligibleItcIgst = roundPaise(eligibleItcIgst);
    const eligibleItc = roundPaise(eligibleItcCgst + eligibleItcSgst + eligibleItcIgst);

    return {
        subtotal,
        totalCgst,
        totalSgst,
        totalIgst,
        taxAmount,
        amount,
        eligibleItcCgst,
        eligibleItcSgst,
        eligibleItcIgst,
        eligibleItc,
        isGst: hasGst,
    };
}

/**
 * Returns the line items of an expense voucher, synthesizing a single non-GST
 * line for legacy flat Expense records so every report and export works uniformly.
 */
export function getExpenseLines(expense: Expense): ExpenseLineItem[] {
    if (Array.isArray(expense.items) && expense.items.length > 0) {
        return expense.items;
    }
    const amt = roundPaise(Number(expense.amount) || 0);
    return [{
        id: `${expense.id}-L1`,
        category: expense.category || 'Other',
        description: expense.description || expense.category || 'Expense',
        taxableValue: amt,
        gstRate: 0,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        taxAmount: 0,
        lineTotal: amt,
        itcEligible: false,
    }];
}

/**
 * One-time idempotent migration of a legacy flat Expense into a single-line
 * non-GST voucher without losing dates, categories, amounts, or payment methods.
 */
export function migrateLegacyExpense(expense: Expense): { expense: Expense; migrated: boolean } {
    if (!expense || typeof expense !== 'object' || Array.isArray(expense)) {
        return { expense, migrated: false };
    }
    if (Array.isArray(expense.items) && expense.items.length > 0) {
        return { expense, migrated: false };
    }
    const amt = roundPaise(Number(expense.amount) || 0);
    const line: ExpenseLineItem = {
        id: `${expense.id}-L1`,
        category: expense.category || 'Other',
        description: expense.description || expense.category || 'Expense',
        taxableValue: amt,
        gstRate: 0,
        cgstAmount: 0,
        sgstAmount: 0,
        igstAmount: 0,
        taxAmount: 0,
        lineTotal: amt,
        itcEligible: false,
    };
    return {
        migrated: true,
        expense: {
            ...expense,
            amount: amt,
            isGst: false,
            items: [line],
            subtotal: amt,
            taxAmount: 0,
            totalCgst: 0,
            totalSgst: 0,
            totalIgst: 0,
        },
    };
}

export function migrateLegacyExpenses(expenses: Expense[]): { expenses: Expense[]; migratedCount: number } {
    let migratedCount = 0;
    const next = expenses.map(e => {
        const res = migrateLegacyExpense(e);
        if (res.migrated) migratedCount += 1;
        return res.expense;
    });
    return { expenses: next, migratedCount };
}

export function isGstExpense(expense: Expense): boolean {
    if (expense.isGst) return true;
    const lines = getExpenseLines(expense);
    return lines.some(l => l.gstRate > 0 || l.taxAmount > 0);
}

export function getExpenseCategoriesList(expense: Expense): string[] {
    const lines = getExpenseLines(expense);
    const seen = new Set<string>();
    for (const l of lines) {
        if (l.category) seen.add(l.category);
    }
    return [...seen];
}

function formatDateYmd(dateStr: string): string {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toISOString().split('T')[0];
}

/**
 * Voucher-level Expense Transaction CSV export (formula-escaped via toCsv).
 */
export function buildExpenseVouchersCsv(expenses: Expense[], firms: Firm[] = []): string {
    const firmById = new Map(firms.map(f => [f.id, f]));
    const headers = [
        'Date',
        'Voucher ID',
        'Invoice Ref',
        'Firm',
        'Vendor',
        'Vendor GSTIN',
        'Category',
        'Description',
        'Line Count',
        'GST Status',
        'Taxable Value',
        'CGST',
        'SGST',
        'IGST',
        'Total Tax',
        'Grand Total',
        'Eligible ITC',
        'Payment Method',
        'Receipt',
    ];
    const rows = expenses.map(e => {
        const lines = getExpenseLines(e);
        const firm = e.firmId ? firmById.get(e.firmId) : undefined;
        const isComp = firm?.financials?.taxRegime === 'Composition';
        const totals = computeExpenseVoucherTotals(lines, isComp);
        const categories = getExpenseCategoriesList(e).join('; ');
        return {
            Date: formatDateYmd(e.date),
            'Voucher ID': e.id,
            'Invoice Ref': e.invoiceNumber || '',
            Firm: firm?.shopDetails.name || '',
            Vendor: e.vendorName || '',
            'Vendor GSTIN': e.vendorGstin || '',
            Category: categories || e.category,
            Description: e.description,
            'Line Count': lines.length,
            'GST Status': totals.isGst ? 'GST' : 'Non-GST',
            'Taxable Value': totals.subtotal.toFixed(2),
            CGST: totals.totalCgst.toFixed(2),
            SGST: totals.totalSgst.toFixed(2),
            IGST: totals.totalIgst.toFixed(2),
            'Total Tax': totals.taxAmount.toFixed(2),
            'Grand Total': totals.amount.toFixed(2),
            'Eligible ITC': totals.eligibleItc.toFixed(2),
            'Payment Method': e.method ?? 'Cash',
            Receipt: e.receipt?.filename || '',
        };
    });
    return toCsv(rows, headers);
}

/**
 * Itemized Expense Line-Item CSV export (formula-escaped via toCsv).
 */
export function buildExpenseItemsCsv(expenses: Expense[], firms: Firm[] = []): string {
    const firmById = new Map(firms.map(f => [f.id, f]));
    const headers = [
        'Date',
        'Voucher ID',
        'Invoice Ref',
        'Firm',
        'Vendor',
        'Vendor GSTIN',
        'Category',
        'Line Description',
        'HSN/SAC',
        'Taxable Value',
        'GST Rate (%)',
        'CGST',
        'SGST',
        'IGST',
        'Total Tax',
        'Line Total',
        'ITC Eligible',
        'Payment Method',
        'Receipt',
    ];
    const rows: Record<string, unknown>[] = [];
    for (const e of expenses) {
        const firm = e.firmId ? firmById.get(e.firmId) : undefined;
        const isComp = firm?.financials?.taxRegime === 'Composition';
        for (const line of getExpenseLines(e)) {
            const itcEligible = !isComp && line.itcEligible && line.taxAmount > 0;
            rows.push({
                Date: formatDateYmd(e.date),
                'Voucher ID': e.id,
                'Invoice Ref': e.invoiceNumber || '',
                Firm: firm?.shopDetails.name || '',
                Vendor: e.vendorName || '',
                'Vendor GSTIN': e.vendorGstin || '',
                Category: line.category,
                'Line Description': line.description,
                'HSN/SAC': line.hsnSac || '',
                'Taxable Value': roundPaise(line.taxableValue).toFixed(2),
                'GST Rate (%)': line.gstRate,
                CGST: roundPaise(line.cgstAmount).toFixed(2),
                SGST: roundPaise(line.sgstAmount).toFixed(2),
                IGST: roundPaise(line.igstAmount).toFixed(2),
                'Total Tax': roundPaise(line.taxAmount).toFixed(2),
                'Line Total': roundPaise(line.lineTotal).toFixed(2),
                'ITC Eligible': itcEligible ? 'Yes' : 'No',
                'Payment Method': e.method ?? 'Cash',
                Receipt: e.receipt?.filename || '',
            });
        }
    }
    return toCsv(rows, headers);
}
