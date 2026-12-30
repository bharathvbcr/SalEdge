import { Request, Response } from 'express';
import { getData } from '../db.js';
import type {
    AppConfig,
    Expense,
    Firm,
    InventoryItem,
    PaymentVoucher,
    ProductType,
    Purchase,
    Supplier,
    Transaction,
} from '../../types.ts';
import {
    computeCustomerStatement,
    computeSupplierStatement,
    formatStatementCsv,
    parseDateValue,
} from '../../utils/partyLedger.ts';
import {
    computeGstr1Rows,
    computePartyPayablesAging,
    computePartyReceivablesAging,
    computeStockValuation,
    formatPartyAgingCsv,
    formatStockValuationCsv,
} from '../../utils/accountingExports.ts';
import { computeHsnSummary, computeProfitLoss } from '../../utils/reports.ts';
import { computeGstr3b } from '../../utils/gstReports.ts';
import {
    endOfDay,
    filterByDateRange,
    getReportDateRange,
    startOfDay,
    type DateRange,
    type ReportPeriod,
} from '../../utils/reportPeriods.ts';
import { generatePartyStatementPdf } from '../services/exports/pdfStatement.js';
import { buildCaWorkbookXlsx } from '../services/exports/xlsxWriter.js';
import { buildTallyPrimeXml } from '../services/exports/tallyXml.js';

const VALID_PERIODS = new Set<ReportPeriod>([
    'today',
    'last7',
    'last30',
    'this_week',
    'prev_week',
    'month',
    'prev_month',
    'this_year',
    'prev_year',
]);

function readArray<T>(key: string): T[] {
    const env = getData<T[]>(key);
    return Array.isArray(env?.value) ? env.value : [];
}

function readConfig(): AppConfig | null {
    const env = getData<AppConfig>('config');
    return env?.value ?? null;
}

function resolveFirm(config: AppConfig | null, firmId?: string | null): Firm | null {
    const firms = config?.firms ?? [];
    if (firms.length === 0) return null;
    if (firmId && firmId !== 'all') {
        return firms.find(f => f.id === firmId) ?? firms[0];
    }
    const defaultId = config?.preferences?.defaultFirmId;
    return firms.find(f => f.id === defaultId) ?? firms[0];
}

function safeFilenamePart(value: string): string {
    return value
        .trim()
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60) || 'export';
}

function resolveExportDateRange(query: Request['query']): {
    range: DateRange | null;
    periodLabel: string;
} {
    const fromStr = typeof query.from === 'string' ? query.from.trim() : '';
    const toStr = typeof query.to === 'string' ? query.to.trim() : '';
    const periodStr = typeof query.period === 'string' ? query.period.trim() : '';

    if (fromStr || toStr) {
        const start = fromStr ? parseDateValue(fromStr) : new Date(1970, 0, 1);
        const end = toStr ? parseDateValue(toStr) : new Date();
        if (!start || !end) {
            return { range: null, periodLabel: 'custom' };
        }
        const s = startOfDay(start);
        const e = endOfDay(end);
        const periodDays = Math.max(1, Math.ceil((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24)) + 1);
        return {
            range: { startDate: s, endDate: e, periodDays },
            periodLabel: `${fromStr || 'start'}_to_${toStr || 'today'}`,
        };
    }

    if (periodStr && VALID_PERIODS.has(periodStr as ReportPeriod)) {
        const range = getReportDateRange(periodStr as ReportPeriod);
        return { range, periodLabel: periodStr };
    }

    const fallback = getReportDateRange('this_year');
    return { range: fallback, periodLabel: 'this_year' };
}

// ---------------------------------------------------------------------------
// GET /api/exports/party-statement
// ---------------------------------------------------------------------------

export function partyStatementHandler(req: Request, res: Response): void {
    const partyTypeRaw = typeof req.query.partyType === 'string' ? req.query.partyType.trim() : '';
    const partyId = typeof req.query.partyId === 'string' ? req.query.partyId.trim() : '';
    const from = typeof req.query.from === 'string' ? req.query.from.trim() || null : null;
    const to = typeof req.query.to === 'string' ? req.query.to.trim() || null : null;
    const firmId = typeof req.query.firmId === 'string' ? req.query.firmId.trim() : 'all';
    const format = (typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'json') as
        | 'json'
        | 'csv'
        | 'pdf';

    if (partyTypeRaw !== 'Customer' && partyTypeRaw !== 'Supplier') {
        res.status(400).json({ error: 'partyType must be "Customer" or "Supplier"' });
        return;
    }
    if (!partyId) {
        res.status(400).json({ error: 'partyId is required' });
        return;
    }
    if (format !== 'json' && format !== 'csv' && format !== 'pdf') {
        res.status(400).json({ error: 'format must be "json", "csv", or "pdf"' });
        return;
    }

    // Role enforcement: staff may access customer statements (Customers page is
    // in STAFF_PAGES), while supplier ledgers require admin permissions.
    if (partyTypeRaw === 'Supplier' && req.user?.role !== 'admin') {
        res.status(403).json({ error: 'Admin access required for supplier statements' });
        return;
    }

    if (from && !parseDateValue(from)) {
        res.status(400).json({ error: 'Invalid "from" date format (expected YYYY-MM-DD)' });
        return;
    }
    if (to && !parseDateValue(to)) {
        res.status(400).json({ error: 'Invalid "to" date format (expected YYYY-MM-DD)' });
        return;
    }

    const config = readConfig();
    const firm = resolveFirm(config, firmId);
    const currencySymbol = firm?.financials.currencySymbol || '₹';
    const firmName = firm?.shopDetails.name || 'SalEdge';
    const paymentVouchers = readArray<PaymentVoucher>('paymentVouchers');

    let statement;
    if (partyTypeRaw === 'Customer') {
        const transactions = readArray<Transaction>('transactions');
        statement = computeCustomerStatement({
            customerId: partyId,
            transactions,
            paymentVouchers,
            from,
            to,
            firmId,
            firmName,
            currencySymbol,
        });
    } else {
        const suppliers = readArray<Supplier>('suppliers');
        const supplier = suppliers.find(s => s.id === partyId);
        if (!supplier) {
            res.status(404).json({ error: 'Supplier not found' });
            return;
        }
        const purchases = readArray<Purchase>('purchases');
        statement = computeSupplierStatement({
            supplier,
            purchases,
            paymentVouchers,
            from,
            to,
            firmId,
            firmName,
            currencySymbol,
        });
    }

    const stamp = new Date().toISOString().split('T')[0];
    const baseName = `${partyTypeRaw.toLowerCase()}-statement-${safeFilenamePart(statement.partyName)}-${stamp}`;

    if (format === 'json') {
        res.json({ statement });
        return;
    }

    if (format === 'csv') {
        const csv = formatStatementCsv(statement);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}.csv"`);
        res.send(csv);
        return;
    }

    const pdfBuffer = generatePartyStatementPdf(statement, firm);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${baseName}.pdf"`);
    res.send(pdfBuffer);
}

// ---------------------------------------------------------------------------
// GET /api/exports/stock-valuation
// ---------------------------------------------------------------------------

export function stockValuationHandler(req: Request, res: Response): void {
    const format = (typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'json') as
        | 'json'
        | 'csv';

    if (format !== 'json' && format !== 'csv') {
        res.status(400).json({ error: 'format must be "json" or "csv"' });
        return;
    }

    const inventory = readArray<InventoryItem>('inventory');
    const productTypes = readArray<ProductType>('productTypes');
    const valuation = computeStockValuation(inventory, productTypes);

    if (format === 'json') {
        res.json({ valuation });
        return;
    }

    const stamp = new Date().toISOString().split('T')[0];
    const csv = formatStockValuationCsv(valuation);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="stock-valuation-${stamp}.csv"`);
    res.send(csv);
}

// ---------------------------------------------------------------------------
// GET /api/exports/aging
// ---------------------------------------------------------------------------

export function agingExportHandler(req: Request, res: Response): void {
    const type = typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : '';
    const firmId = typeof req.query.firmId === 'string' ? req.query.firmId.trim() : 'all';
    const format = (typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : 'json') as
        | 'json'
        | 'csv';

    if (type !== 'receivables' && type !== 'payables') {
        res.status(400).json({ error: 'type must be "receivables" or "payables"' });
        return;
    }
    if (format !== 'json' && format !== 'csv') {
        res.status(400).json({ error: 'format must be "json" or "csv"' });
        return;
    }

    const stamp = new Date().toISOString().split('T')[0];

    if (type === 'receivables') {
        const allTransactions = readArray<Transaction>('transactions');
        const scoped = firmId === 'all' ? allTransactions : allTransactions.filter(t => t.firmId === firmId);
        const report = computePartyReceivablesAging(scoped);

        if (format === 'json') {
            res.json({ type, firmId, report });
            return;
        }
        const csv = formatPartyAgingCsv(report, 'Customer');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="receivables-aging-${stamp}.csv"`);
        res.send(csv);
        return;
    }

    const allPurchases = readArray<Purchase>('purchases');
    const suppliers = readArray<Supplier>('suppliers');
    const scoped = firmId === 'all' ? allPurchases : allPurchases.filter(p => p.firmId === firmId);
    const report = computePartyPayablesAging(scoped, suppliers);

    if (format === 'json') {
        res.json({ type, firmId, report });
        return;
    }
    const csv = formatPartyAgingCsv(report, 'Supplier');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="payables-aging-${stamp}.csv"`);
    res.send(csv);
}

// ---------------------------------------------------------------------------
// GET /api/exports/ca-pack
// ---------------------------------------------------------------------------

export function caPackExportHandler(req: Request, res: Response): void {
    const format = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : '';
    const firmId = typeof req.query.firmId === 'string' ? req.query.firmId.trim() : 'all';

    if (format !== 'xlsx' && format !== 'tally-xml') {
        res.status(400).json({ error: 'format must be "xlsx" or "tally-xml"' });
        return;
    }

    const { range, periodLabel } = resolveExportDateRange(req.query);
    if (!range) {
        res.status(400).json({ error: 'Invalid date range parameters' });
        return;
    }

    const config = readConfig();
    const firms = config?.firms ?? [];
    const activeFirm = resolveFirm(config, firmId);
    const firmName = firmId === 'all' ? 'All Firms (Consolidated)' : (activeFirm?.shopDetails.name || 'SalEdge');
    const defaultGstRate = activeFirm?.financials.gstRate ?? 18;

    const allTransactions = readArray<Transaction>('transactions');
    const allPurchases = readArray<Purchase>('purchases');
    const allExpenses = readArray<Expense>('expenses');
    const allVouchers = readArray<PaymentVoucher>('paymentVouchers');
    const inventory = readArray<InventoryItem>('inventory');
    const productTypes = readArray<ProductType>('productTypes');
    const suppliers = readArray<Supplier>('suppliers');

    const firmTransactions = firmId === 'all' ? allTransactions : allTransactions.filter(t => t.firmId === firmId);
    const firmPurchases = firmId === 'all' ? allPurchases : allPurchases.filter(p => p.firmId === firmId);
    const firmVouchers = firmId === 'all' ? allVouchers : allVouchers.filter(v => v.firmId === firmId);

    const periodTransactions = filterByDateRange(firmTransactions, range);
    const periodPurchases = filterByDateRange(firmPurchases, range);
    const periodExpenses = filterByDateRange(allExpenses, range);
    const periodVouchers = filterByDateRange(firmVouchers, range);

    const stamp = new Date().toISOString().split('T')[0];
    const firmSlug = safeFilenamePart(firmId === 'all' ? 'all-firms' : firmName);

    if (format === 'xlsx') {
        const profitLoss = computeProfitLoss(periodTransactions, periodExpenses);
        const gstr1Rows = computeGstr1Rows(periodTransactions, firms);
        const hsnSummary = computeHsnSummary(periodTransactions, productTypes, defaultGstRate);
        const gstr3b = computeGstr3b(periodTransactions, periodPurchases);
        const receivablesAging = computePartyReceivablesAging(firmTransactions);
        const payablesAging = computePartyPayablesAging(firmPurchases, suppliers);
        const stockValuation = computeStockValuation(inventory, productTypes);

        const buffer = buildCaWorkbookXlsx({
            firmName,
            periodLabel,
            profitLoss,
            gstr1Rows,
            hsnSummary,
            gstr3b,
            receivablesAging,
            payablesAging,
            stockValuation,
        });

        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="SalEdge-CA-Pack-${firmSlug}-${safeFilenamePart(periodLabel)}-${stamp}.xlsx"`
        );
        res.send(buffer);
        return;
    }

    const { xml } = buildTallyPrimeXml({
        companyName: activeFirm?.shopDetails.name || 'SalEdge',
        transactions: periodTransactions,
        purchases: periodPurchases,
        suppliers,
        paymentVouchers: periodVouchers,
        expenses: periodExpenses,
    });

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader(
        'Content-Disposition',
        `attachment; filename="SalEdge-TallyPrime-${firmSlug}-${safeFilenamePart(periodLabel)}-${stamp}.xml"`
    );
    res.send(xml);
}
