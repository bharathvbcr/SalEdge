import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import type {
    AppConfig,
    Expense,
    Firm,
    InventoryItem,
    PaymentVoucher,
    ProductType,
    Purchase,
    Supplier,
    CustomerMaster,
    Transaction,
} from '../../types.js';
import {
    computeCustomerStatement,
    computeSupplierStatement,
    formatStatementCsv,
    parseDateValue,
} from '../../utils/partyLedger.js';
import {
    buildFirmGstReturns,
    computePartyPayablesAging,
    computePartyReceivablesAging,
    computeStockValuation,
    formatPartyAgingCsv,
    formatStockValuationCsv,
} from '../../utils/accountingExports.js';
import { computeProfitLoss } from '../../utils/reports.js';
import { buildGstLookup } from '../../utils/gstReports.js';
import { toLocalDateKey } from '../../utils/transactionStatus.js';
import {
    endOfDay,
    filterByDateRange,
    getReportDateRange,
    startOfDay,
    type DateRange,
    type ReportPeriod,
} from '../../utils/reportPeriods.js';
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

/** Rejects a request whose parameters would otherwise yield a mislabelled export. */
class BadRequest extends Error {}

function readFirmId(query: Request['query'], config: AppConfig | null): string {
    const firmId = typeof query.firmId === 'string' ? query.firmId.trim() || 'all' : 'all';
    if (firmId !== 'all' && !(config?.firms ?? []).some(f => f.id === firmId)) {
        throw new BadRequest('Unknown firmId');
    }
    return firmId;
}

function resolveFirm(config: AppConfig | null, firmId: string): Firm | null {
    const firms = config?.firms ?? [];
    const id = firmId === 'all' ? config?.preferences?.defaultFirmId : firmId;
    return firms.find(f => f.id === id) ?? firms[0] ?? null;
}

function readDateParam(query: Request['query'], name: 'from' | 'to'): string | null {
    const raw = typeof query[name] === 'string' ? query[name].trim() : '';
    if (!raw) return null;
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? parseDateValue(raw) : null;
    // The round trip rejects dates such as 2026-02-31 that would roll over.
    if (!parsed || toLocalDateKey(parsed) !== raw) {
        throw new BadRequest(`Invalid "${name}" date format (expected YYYY-MM-DD)`);
    }
    return raw;
}

function readDateBounds(query: Request['query']): { from: string | null; to: string | null } {
    const from = readDateParam(query, 'from');
    const to = readDateParam(query, 'to');
    if (from && to && from > to) throw new BadRequest('"from" must not be after "to"');
    return { from, to };
}

/** Turns a BadRequest thrown while reading parameters into a 400. */
function withBadRequest(handler: (req: Request, res: Response) => void) {
    return (req: Request, res: Response): void => {
        try {
            handler(req, res);
        } catch (err) {
            if (!(err instanceof BadRequest)) throw err;
            res.status(400).json({ error: err.message });
        }
    };
}

function safeFilenamePart(value: string): string {
    return value
        .trim()
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 60) || 'export';
}

function resolveExportDateRange(query: Request['query']): { range: DateRange; periodLabel: string } {
    const { from, to } = readDateBounds(query);
    if (from || to) {
        const startDate = startOfDay((from && parseDateValue(from)) || new Date(1970, 0, 1));
        const endDate = endOfDay((to && parseDateValue(to)) || new Date());
        if (startDate > endDate) throw new BadRequest('"from" must not be after "to"');
        const periodDays = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
        return {
            range: { startDate, endDate, periodDays },
            periodLabel: `${from || 'start'}_to_${to || 'today'}`,
        };
    }

    const period = (typeof query.period === 'string' && query.period.trim()) || 'this_year';
    if (!VALID_PERIODS.has(period as ReportPeriod)) throw new BadRequest('Unknown period');
    return { range: getReportDateRange(period as ReportPeriod), periodLabel: period };
}

const withoutOpeningBalances = (suppliers: Supplier[]) =>
    suppliers.map(s => ({ ...s, openingBalance: undefined }));

export function createExportRoutes(db: DbStore = getDefaultDb()) {
    function readArray<T>(key: string): T[] {
        const env = db.getData<T[]>(key);
        return Array.isArray(env?.value) ? env.value : [];
    }

    function readConfig(): AppConfig | null {
        const env = db.getData<AppConfig>('config');
        return env?.value ?? null;
    }

    const readActiveCustomers = () => readArray<CustomerMaster>('customers').filter(c => !c.deletedAt);

    // ---------------------------------------------------------------------------
    // GET /api/exports/party-statement
    // ---------------------------------------------------------------------------

    const partyStatementHandler = withBadRequest((req, res) => {
        const partyTypeRaw = typeof req.query.partyType === 'string' ? req.query.partyType.trim() : '';
        const partyId = typeof req.query.partyId === 'string' ? req.query.partyId.trim() : '';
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

        const { from, to } = readDateBounds(req.query);
        const config = readConfig();
        const firmId = readFirmId(req.query, config);
        const firm = resolveFirm(config, firmId);
        const currencySymbol = firm?.financials.currencySymbol || '₹';
        const firmName = firm?.shopDetails.name || 'SalEdge';
        const paymentVouchers = readArray<PaymentVoucher>('paymentVouchers');

        let statement;
        if (partyTypeRaw === 'Customer') {
            const transactions = readArray<Transaction>('transactions');
            const customer = readArray<CustomerMaster>('customers').find(c => c.id === partyId);
            statement = computeCustomerStatement({
                customerId: partyId,
                customerName: customer?.name,
                customerPhone: customer?.phone,
                openingBalance: customer?.openingBalance,
                openingBalanceDate: customer?.openingBalanceDate,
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

        const stamp = toLocalDateKey();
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
    });

    // ---------------------------------------------------------------------------
    // GET /api/exports/stock-valuation
    // ---------------------------------------------------------------------------

    function stockValuationHandler(req: Request, res: Response): void {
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

        const stamp = toLocalDateKey();
        const csv = formatStockValuationCsv(valuation);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="stock-valuation-${stamp}.csv"`);
        res.send(csv);
    }

    // ---------------------------------------------------------------------------
    // GET /api/exports/aging
    // ---------------------------------------------------------------------------

    const agingExportHandler = withBadRequest((req, res) => {
        const type = typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : '';
        const firmId = readFirmId(req.query, readConfig());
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

        const stamp = toLocalDateKey();

        if (type === 'receivables') {
            const allTransactions = readArray<Transaction>('transactions');
            const scoped = firmId === 'all' ? allTransactions : allTransactions.filter(t => t.firmId === firmId);
            // Opening balances belong to the party, not to one firm.
            const report = computePartyReceivablesAging(
                scoped,
                undefined,
                firmId === 'all' ? readActiveCustomers() : [],
                readArray<PaymentVoucher>('paymentVouchers'),
            );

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
        const report = computePartyPayablesAging(
            scoped,
            firmId === 'all' ? suppliers : withoutOpeningBalances(suppliers),
            undefined,
            readArray<PaymentVoucher>('paymentVouchers'),
        );

        if (format === 'json') {
            res.json({ type, firmId, report });
            return;
        }
        const csv = formatPartyAgingCsv(report, 'Supplier');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="payables-aging-${stamp}.csv"`);
        res.send(csv);
    });

    // ---------------------------------------------------------------------------
    // GET /api/exports/ca-pack
    // ---------------------------------------------------------------------------

    const caPackExportHandler = withBadRequest((req, res) => {
        const format = typeof req.query.format === 'string' ? req.query.format.trim().toLowerCase() : '';

        if (format !== 'xlsx' && format !== 'tally-xml') {
            res.status(400).json({ error: 'format must be "xlsx" or "tally-xml"' });
            return;
        }

        const { range, periodLabel } = resolveExportDateRange(req.query);
        const config = readConfig();
        const firms = config?.firms ?? [];
        const firmId = readFirmId(req.query, config);
        if (format === 'tally-xml' && firmId === 'all' && firms.length > 1) {
            // Each GSTIN is its own Tally company; one file would merge their books.
            throw new BadRequest('Select a single firm for the Tally export');
        }
        const activeFirm = resolveFirm(config, firmId);
        const firmName = firmId === 'all' ? 'All Firms (Consolidated)' : (activeFirm?.shopDetails.name || 'SalEdge');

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
        const firmExpenses = firmId === 'all' ? allExpenses : allExpenses.filter(e => !e.firmId || e.firmId === firmId);

        const periodTransactions = filterByDateRange(firmTransactions, range);
        const periodPurchases = filterByDateRange(firmPurchases, range);
        const periodExpenses = filterByDateRange(firmExpenses, range);
        const periodVouchers = filterByDateRange(firmVouchers, range);

        const gstLookup = buildGstLookup(firms, suppliers);
        const stamp = toLocalDateKey();
        const firmSlug = safeFilenamePart(firmId === 'all' ? 'all-firms' : firmName);

        if (format === 'xlsx') {
            const profitLoss = computeProfitLoss(periodTransactions, periodExpenses);
            const gstReturns = firms
                .filter(f => firmId === 'all' || f.id === firmId)
                .map(f => buildFirmGstReturns(f, periodTransactions, periodPurchases, productTypes, gstLookup, periodExpenses));
            const receivablesAging = computePartyReceivablesAging(
                firmTransactions,
                undefined,
                firmId === 'all' ? readActiveCustomers() : [],
                allVouchers,
            );
            const payablesAging = computePartyPayablesAging(
                firmPurchases,
                firmId === 'all' ? suppliers : withoutOpeningBalances(suppliers),
                undefined,
                allVouchers,
            );
            const stockValuation = computeStockValuation(inventory, productTypes);

            const buffer = buildCaWorkbookXlsx({
                firmName,
                periodLabel,
                profitLoss,
                gstReturns,
                receivablesAging,
                payablesAging,
                stockValuation,
                expenses: periodExpenses,
                firms,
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
            gstLookup,
        });

        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="SalEdge-TallyPrime-${firmSlug}-${safeFilenamePart(periodLabel)}-${stamp}.xml"`
        );
        res.send(xml);
    });

    return { partyStatementHandler, stockValuationHandler, agingExportHandler, caPackExportHandler };
}
