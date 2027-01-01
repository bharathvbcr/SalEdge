

import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { isNonSaleTransaction } from '../utils/transactionStatus.ts';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { Transaction } from '../types.ts';
import { IconDownload, IconCalendar, IconAlertTriangle } from './icons.tsx';
import { PageHeader } from './PageHeader.tsx';
import { EmptyState } from './EmptyState.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { GstFilingPanel } from './GstFilingPanel.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import {
    computeReceivablesAging,
    computePayablesAging,
    computeProfitLoss,
    computeInventoryTurnover,
    computeSlowMovingStock,
    computeSalesByCategory,
} from '../utils/reports.ts';
import { filterByDateRange, getReportDateRange, toDateKey, type ReportPeriod } from '../utils/reportPeriods.ts';
import { consumeReportsFilterRequest } from '../utils/pageActions.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { computeDayBook } from '../utils/periodSummary.ts';
import { PeriodFilterBar } from './PeriodFilterBar.tsx';
import { DailyCloseSection } from './DailyCloseSection.tsx';
import { WeeklySummarySection, AnnualSummarySection, MonthlyYearlyCloseSection } from './MonthlyYearlyCloseSection.tsx';
import {
    buildGstLookup,
    buildGstr1Report,
    computeCmp08,
    computeGstr3b,
    downloadCSV as saveCsv,
    exportCmp08Csv,
    exportGstr1CsvBundle,
    exportGstr1Json,
    exportGstr3bCsv,
    exportProfitLossCsv,
    Gstr1Report,
} from '../utils/gstReports.ts';
import { computeStockValuation } from '../utils/accountingExports.ts';
import { isExcludedFromTotals } from '../utils/transactionStatus.ts';
import { api } from '../utils/api.ts';
import { findLegacyRegimeMismatches } from '../utils/gstCompliance.ts';
import {
    computeMonthlySales,
    computeSeasonalYoY,
    computeMovingAverageForecast,
    computeMomGrowth,
} from '../utils/forecasting.ts';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, BarChart, Bar } from 'recharts';

type FilterPeriod = ReportPeriod;

const ReportMetric: React.FC<{ label: string; value: string; subvalue?: string; colorClass?: string }> = ({ label, value, subvalue, colorClass = 'text-text-primary' }) => (
    <div className="bg-bg-tertiary p-4 rounded-lg">
        <p className="text-sm text-text-muted">{label}</p>
        <p className={`text-2xl font-bold ${colorClass}`}>{value}</p>
        {subvalue && <p className="text-xs text-text-secondary">{subvalue}</p>}
    </div>
);


export const ReportsPage: React.FC = () => {
    const { addToast } = useToast();
    const { transactions, expenses, inventory, purchases, paymentVouchers } = useAppData();
    const { productTypes, suppliers, customers } = useMasterData();
    const { defaultFirm, config } = useConfig();
    const { t, subtitle, isSimpleMode } = useTerminology();
    const [filter, setFilter] = useState<FilterPeriod>('last7');
    const [firmFilter, setFirmFilter] = useState<string>('all');
    const [exportingAction, setExportingAction] = useState<string | null>(null);
    const [showLegacyMismatchList, setShowLegacyMismatchList] = useState(false);

    const applyReportsFilterIntent = useCallback(() => {
        const request = consumeReportsFilterRequest();
        if (request?.period) {
            setFilter(request.period as FilterPeriod);
        }
        if (request?.firmId) {
            setFirmFilter(request.firmId);
        }
    }, []);

    usePageIntent(applyReportsFilterIntent);

    const { filteredTransactions, periodTransactions, filteredPurchases, filteredExpenses, periodDays } = useMemo(() => {
        const range = getReportDateRange(filter);
        const inRangeTransactions = filterByDateRange(transactions, range);
        const inRangePurchases = filterByDateRange(purchases, range);
        const firmFiltered = inRangeTransactions.filter(
            t => !isNonSaleTransaction(t) && (firmFilter === 'all' || t.firmId === firmFilter)
        );

        return {
            filteredTransactions: firmFiltered,
            periodTransactions: inRangeTransactions,
            filteredPurchases: inRangePurchases.filter(p => firmFilter === 'all' || p.firmId === firmFilter),
            filteredExpenses: filterByDateRange(expenses, range),
            periodDays: range.periodDays,
        };
    }, [transactions, purchases, expenses, filter, firmFilter]);

    const countedTransactions = useMemo(
        () => filteredTransactions.filter(t => !isExcludedFromTotals(t)),
        [filteredTransactions]
    );

    const salesReport = useMemo(() => {
        let totalRevenue = 0;
        let totalDiscount = 0;
        let totalTax = 0;
        countedTransactions.forEach(t => {
            // Credit notes are stored as positive magnitudes and reduce every total.
            const direction = t.type === 'Return' ? -1 : 1;
            totalRevenue += direction * t.total;
            totalDiscount += direction * (t.subtotal - (t.total - t.taxAmount));
            totalTax += direction * t.taxAmount;
        });
        return { totalRevenue, totalDiscount, totalTax, numTransactions: countedTransactions.length };
    }, [countedTransactions]);

    const topProfitableItems = useMemo(() => {
        const profitByItem: { [key: string]: { name: string; profit: number; count: number } } = {};

        countedTransactions.forEach(t => {
            const direction = t.type === 'Return' ? -1 : 1;
            t.items.forEach(item => {
                if (item.isBuyback || !item.purchasePrice) return;
                const itemTotal = item.price * item.quantity;
                const itemDiscountAmount = item.discount ? (item.discount.type === 'percentage' ? itemTotal * (item.discount.value / 100) : item.discount.value * item.quantity) : 0;
                const itemProfit = itemTotal - itemDiscountAmount - item.purchasePrice * item.quantity;

                if (!profitByItem[item.id]) {
                    profitByItem[item.id] = { name: item.name, profit: 0, count: 0 };
                }
                profitByItem[item.id].profit += direction * itemProfit;
                profitByItem[item.id].count += direction * item.quantity;
            });
        });

        return Object.values(profitByItem)
            .filter(item => item.count > 0)
            .sort((a, b) => b.profit - a.profit)
            .slice(0, 5);
    }, [countedTransactions]);

    const dayBook = useMemo(() => {
        const todayStr = toDateKey(new Date());
        const book = computeDayBook(transactions, expenses, todayStr, firmFilter, paymentVouchers, purchases);
        return {
            cashIn: book.cashIn,
            upiIn: book.upiIn,
            cardIn: book.cardIn,
            expenseOut: book.totalExpenses,
        };
    }, [transactions, expenses, firmFilter, paymentVouchers, purchases]);


    const customerReport = useMemo(() => {
        const spendingByCustomer: { [key: string]: { name: string; phone: string; spent: number } } = {};

        countedTransactions.forEach(t => {
            if (t.customerName && t.customerName !== 'Walk-in') {
                const key = `${t.customerName}|${t.customerPhone}`;
                if (!spendingByCustomer[key]) {
                    spendingByCustomer[key] = { name: t.customerName, phone: t.customerPhone || '', spent: 0 };
                }
                spendingByCustomer[key].spent += (t.type === 'Return' ? -1 : 1) * t.total;
            }
        });

        const topCustomers = Object.values(spendingByCustomer)
            .sort((a, b) => b.spent - a.spent)
            .slice(0, 5);

        return { topCustomers };
    }, [countedTransactions]);

    const shopInventory = useMemo(() => inventory, [inventory]);

    const stockValuation = useMemo(
        () => computeStockValuation(shopInventory, productTypes),
        [shopInventory, productTypes]
    );

    const inventoryValuationReport = useMemo(() => ({
        totalDealerValue: stockValuation.totalDealerValue,
        totalMrpValue: stockValuation.totalMrpValue,
    }), [stockValuation]);

    const firmPurchases = useMemo(() => {
        if (firmFilter === 'all') return purchases;
        return purchases.filter(p => p.firmId === firmFilter);
    }, [purchases, firmFilter]);

    const gstLookup = useMemo(
        () => buildGstLookup(config.firms, suppliers),
        [config.firms, suppliers]
    );

    const allFirmTransactions = useMemo(() => {
        const active = transactions.filter(t => !isNonSaleTransaction(t));
        if (firmFilter === 'all') return active;
        return active.filter(t => t.firmId === firmFilter);
    }, [transactions, firmFilter]);

    const selectedFirm = useMemo(
        () => (firmFilter === 'all' ? undefined : config.firms.find(f => f.id === firmFilter)),
        [config.firms, firmFilter]
    );
    const isConsolidated = !selectedFirm;
    const needsSingleFirmForTally = isConsolidated && config.firms.length > 1;
    const isCompositionFirm = selectedFirm?.financials.taxRegime === 'Composition';
    const isRegularFirm = selectedFirm?.financials.taxRegime === 'Regular';

    const currencySymbol = selectedFirm?.financials.currencySymbol || defaultFirm?.financials.currencySymbol || '₹';

    const profitLoss = useMemo(
        () => computeProfitLoss(filteredTransactions, filteredExpenses),
        [filteredTransactions, filteredExpenses]
    );

    // Canonical per-GSTIN ledger report; the on-screen HSN table and every
    // GSTR-1 export read from this one object.
    const gstr1Report = useMemo(
        () => (isRegularFirm && selectedFirm ? buildGstr1Report(periodTransactions, selectedFirm, productTypes) : null),
        [isRegularFirm, selectedFirm, periodTransactions, productTypes]
    );
    const hsnSummary = gstr1Report?.hsn ?? [];

    const inventoryTurnover = useMemo(
        () => computeInventoryTurnover(filteredTransactions, shopInventory, productTypes, periodDays),
        [filteredTransactions, shopInventory, productTypes, periodDays]
    );

    const slowMovingStock = useMemo(
        () => computeSlowMovingStock(filteredTransactions, shopInventory, productTypes).slice(0, 10),
        [filteredTransactions, shopInventory, productTypes]
    );

    const salesByCategory = useMemo(
        () => computeSalesByCategory(filteredTransactions),
        [filteredTransactions]
    );

    const monthlySales = useMemo(() => computeMonthlySales(allFirmTransactions), [allFirmTransactions]);
    const seasonalYoY = useMemo(() => computeSeasonalYoY(allFirmTransactions), [allFirmTransactions]);
    const forecast30 = useMemo(() => computeMovingAverageForecast(allFirmTransactions, 30, 30), [allFirmTransactions]);
    const forecast90 = useMemo(() => computeMovingAverageForecast(allFirmTransactions, 30, 90), [allFirmTransactions]);
    const momGrowth = useMemo(() => computeMomGrowth(monthlySales), [monthlySales]);
    const forecast30Total = useMemo(() => forecast30.filter(p => p.isForecast).reduce((s, p) => s + p.predicted, 0), [forecast30]);
    const forecast90Total = useMemo(() => forecast90.filter(p => p.isForecast).reduce((s, p) => s + p.predicted, 0), [forecast90]);

    const receivablesAging = useMemo(
        () => computeReceivablesAging(allFirmTransactions, customers, paymentVouchers),
        [allFirmTransactions, customers, paymentVouchers]
    );

    const payablesAging = useMemo(
        () => computePayablesAging(firmPurchases, suppliers, paymentVouchers),
        [firmPurchases, suppliers, paymentVouchers]
    );

    const gstr3b = useMemo(
        () => {
            if (!isRegularFirm) return null;
            const firmExpenses = selectedFirm
                ? filteredExpenses.filter(e => e.firmId === selectedFirm.id)
                : filteredExpenses;
            return computeGstr3b(filteredTransactions, filteredPurchases, gstLookup, firmExpenses);
        },
        [isRegularFirm, selectedFirm, filteredTransactions, filteredPurchases, filteredExpenses, gstLookup]
    );

    const cmp08 = useMemo(
        () => (isCompositionFirm && selectedFirm ? computeCmp08(filteredTransactions, selectedFirm) : null),
        [isCompositionFirm, selectedFirm, filteredTransactions]
    );

    const legacyRegimeMismatches = useMemo(
        () => findLegacyRegimeMismatches(allFirmTransactions, config.firms),
        [allFirmTransactions, config.firms]
    );

    // Receivables Aging Analysis (legacy alias)
    const agingAnalysis = receivablesAging;

    const downloadCSV = (data: any[], filename: string) => {
        if (data.length === 0) {
            addToast('No data to export for the selected period.', 'warning');
            return;
        }
        saveCsv(data, filename);
    };

    const handleExport = () => {
        const flattenedData = countedTransactions.flatMap(t =>
            t.items.map(item => ({
                transaction_id: t.invoiceNumber || t.id,
                transaction_type: t.type,
                date: new Date(t.date).toLocaleDateString('en-IN'),
                customer_name: t.customerName,
                sale_category: t.saleCategory || '',
                vehicle_number: t.vehicleNumber || '',
                vehicle_model: t.vehicleModel || '',
                item_name: item.name,
                quantity: item.quantity,
                sale_price_per_unit: item.price,
                purchase_price_per_unit: item.purchasePrice === undefined ? 'N/A' : item.purchasePrice,
                item_revenue: item.price * item.quantity,
                item_cogs: item.purchasePrice === undefined ? 'N/A' : item.purchasePrice * item.quantity,
                item_profit: item.purchasePrice === undefined ? 'N/A' : (item.price - (item.purchasePrice || 0)) * item.quantity,
                is_buyback: item.isBuyback ? 'Yes' : 'No',
                transaction_total: t.total,
            }))
        );
        downloadCSV(flattenedData, `sales-report-${filter}-${new Date().toISOString().split('T')[0]}.csv`);
    };

    const handleExportCategoryReport = () => {
        const data = salesByCategory.map(row => ({
            category: row.category,
            transactions: row.count,
            revenue: row.revenue.toFixed(2),
            avg_ticket: row.avgTicket.toFixed(2),
        }));
        downloadCSV(data, `sales-by-category-${filter}-${new Date().toISOString().split('T')[0]}.csv`);
    };

    const canExportGstr1 = Boolean(
        isRegularFirm &&
        selectedFirm?.shopDetails.gstin?.trim()
    );

    const handleExportGstr1CsvReport = (report: Gstr1Report) => {
        if (report.eligibleTransactionCount === 0) {
            addToast('No eligible Regular-regime transactions to export for GSTR-1.', 'warning');
            return;
        }
        exportGstr1CsvBundle(report, filter);
        addToast(
            `GSTR-1 CSV export complete (${report.gstin}) — B2B: ${report.b2b.length}, B2CS: ${report.b2cs.length}, CDNR: ${report.cdnr.length}, HSN: ${report.hsn.length}`,
            'success'
        );
    };

    const handleExportGstr1JsonReport = (report: Gstr1Report) => {
        if (report.eligibleTransactionCount === 0) {
            addToast('No eligible Regular-regime transactions to export for GSTR-1.', 'warning');
            return;
        }
        exportGstr1Json(report, filter);
        addToast(`GSTR-1 JSON exported for ${report.gstin} (period ${report.filingPeriod}).`, 'success');
    };

    const handleGSTR1Export = () => {
        if (!selectedFirm) {
            addToast('Select a single Regular-regime firm with a GSTIN before exporting GSTR-1.', 'warning');
            return;
        }
        if (isCompositionFirm || !gstr1Report) {
            addToast('GSTR-1 is not applicable to Composition firms under Section 10(4) of the CGST Act. Export CMP-08 instead.', 'warning');
            return;
        }
        if (!selectedFirm.shopDetails.gstin?.trim()) {
            addToast('Configure a GSTIN for this firm in Settings before exporting GSTR-1.', 'warning');
            return;
        }
        handleExportGstr1CsvReport(gstr1Report);
    };

    const handleGSTR3BExport = () => {
        if (!selectedFirm) {
            addToast('Select a single firm before exporting GSTR-3B.', 'warning');
            return;
        }
        if (isCompositionFirm || !gstr3b) {
            addToast('GSTR-3B is not applicable to Composition firms under Section 10(4) of the CGST Act. Export CMP-08 instead.', 'warning');
            return;
        }
        exportGstr3bCsv(gstr3b, filter);
    };

    const handleCmp08Export = () => {
        if (!selectedFirm) {
            addToast('Select a single firm before exporting CMP-08.', 'warning');
            return;
        }
        if (!cmp08) {
            addToast('CMP-08 applies only to Composition scheme firms.', 'warning');
            return;
        }
        exportCmp08Csv(cmp08, filter);
    };

    const handlePnLExport = () => {
        exportProfitLossCsv(profitLoss, currencySymbol, filter);
    };

    const handleReceivablesExport = async () => {
        setExportingAction('receivables');
        try {
            await api.downloadAgingCsv('receivables', firmFilter);
            addToast('Party-wise receivables aging CSV downloaded.', 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to export receivables aging.', 'error');
        } finally {
            setExportingAction(null);
        }
    };

    const handlePayablesExport = async () => {
        setExportingAction('payables');
        try {
            await api.downloadAgingCsv('payables', firmFilter);
            addToast('Party-wise payables aging CSV downloaded.', 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to export payables aging.', 'error');
        } finally {
            setExportingAction(null);
        }
    };

    const handleStockValuationExport = async () => {
        setExportingAction('stock');
        try {
            await api.downloadStockValuationCsv();
            addToast('Item-wise stock valuation CSV downloaded.', 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to export stock valuation.', 'error');
        } finally {
            setExportingAction(null);
        }
    };

    const handleCaPackExport = async (format: 'xlsx' | 'tally-xml') => {
        setExportingAction(format);
        try {
            await api.downloadCaPack({
                format,
                period: filter,
                firmId: firmFilter,
            });
            addToast(
                format === 'xlsx'
                    ? 'Multi-sheet CA Excel workbook downloaded.'
                    : 'TallyPrime XML voucher pack downloaded.',
                'success'
            );
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to generate CA accounting export.', 'error');
        } finally {
            setExportingAction(null);
        }
    };

    return (
        <div className="page-shell">
            <PageHeader title="Reports" subtitle="Sales, GST, and financial summaries">
                <div className="page-toolbar-row">
                    <select
                        value={firmFilter}
                        onChange={e => setFirmFilter(e.target.value)}
                        className="form-input w-auto min-w-[12rem] text-sm py-2"
                    >
                        <option value="all">All Firms (Consolidated)</option>
                        {config.firms.map(f => (
                            <option key={f.id} value={f.id}>{f.shopDetails.name}</option>
                        ))}
                    </select>
                    <div className="page-toolbar-actions flex-wrap">
                        <div className="btn-group">
                            <button
                                type="button"
                                onClick={() => void handleCaPackExport('xlsx')}
                                disabled={exportingAction !== null}
                                className="btn-primary text-sm"
                            >
                                <IconDownload className="h-4 w-4" />
                                {exportingAction === 'xlsx' ? 'Building Workbook...' : 'Export CA Workbook'}
                            </button>
                            <button
                                type="button"
                                onClick={() => void handleCaPackExport('tally-xml')}
                                disabled={exportingAction !== null || needsSingleFirmForTally}
                                title={needsSingleFirmForTally ? 'Select a single firm: each GSTIN is a separate Tally company' : undefined}
                                className="btn-secondary text-sm"
                            >
                                <IconDownload className="h-4 w-4" />
                                {exportingAction === 'tally-xml' ? 'Generating XML...' : 'Export Tally XML'}
                            </button>
                        </div>
                        {isCompositionFirm ? (
                            <button type="button" onClick={handleCmp08Export} className="btn-secondary text-sm">
                                <IconDownload className="h-4 w-4" /> CMP-08
                            </button>
                        ) : (
                            <div className="btn-group">
                                <button
                                    type="button"
                                    onClick={handleGSTR1Export}
                                    disabled={!canExportGstr1}
                                    title={canExportGstr1 ? subtitle('gstr1Button') : 'Select a single Regular-regime firm with a GSTIN'}
                                    className="btn-secondary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    <IconDownload className="h-4 w-4" /> {t('gstr1Button')}
                                </button>
                                <button
                                    type="button"
                                    onClick={handleGSTR3BExport}
                                    disabled={isConsolidated}
                                    title={isConsolidated ? 'Select a single firm to export statutory GST returns' : subtitle('gstr3bButton')}
                                    className="btn-secondary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    <IconDownload className="h-4 w-4" /> {t('gstr3bButton')}
                                </button>
                            </div>
                        )}
                        <button type="button" onClick={handleExport} className="btn-secondary text-sm">
                            <IconDownload className="h-4 w-4" /> Export
                        </button>
                    </div>
                </div>
                <PeriodFilterBar value={filter} onChange={setFilter} fullWidth />
            </PageHeader>

            {legacyRegimeMismatches.length > 0 && (
                <div className="p-4 rounded-xl border border-amber-500/40 bg-amber-500/10 text-sm space-y-3" role="alert">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5">
                            <IconAlertTriangle className="h-5 w-5 text-amber-500 flex-shrink-0 mt-0.5" />
                            <div>
                                <p className="font-bold text-text-primary">
                                    GST Compliance Audit: {legacyRegimeMismatches.length} legacy transaction{legacyRegimeMismatches.length === 1 ? ' conflicts' : 's conflict'} with firm tax regime
                                </p>
                                <p className="text-xs text-text-secondary mt-0.5">
                                    These historical records have a stored tax regime that differs from their firm&apos;s GST registration. Review them before filing GSTR-1 or CMP-08 (records are not auto-modified).
                                </p>
                            </div>
                        </div>
                        <button
                            type="button"
                            onClick={() => setShowLegacyMismatchList(prev => !prev)}
                            className="btn-secondary btn-sm whitespace-nowrap"
                        >
                            {showLegacyMismatchList ? 'Hide details' : `Review ${legacyRegimeMismatches.length} record${legacyRegimeMismatches.length === 1 ? '' : 's'}`}
                        </button>
                    </div>

                    {showLegacyMismatchList && (
                        <div className="overflow-x-auto rounded-lg border border-border-color bg-bg-secondary">
                            <table className="w-full text-xs text-left">
                                <thead className="bg-bg-tertiary text-text-muted uppercase">
                                    <tr>
                                        <th className="px-3 py-2">Invoice / ID</th>
                                        <th className="px-3 py-2">Date</th>
                                        <th className="px-3 py-2">Customer</th>
                                        <th className="px-3 py-2">Firm</th>
                                        <th className="px-3 py-2">Stored Regime</th>
                                        <th className="px-3 py-2">Firm Regime</th>
                                        <th className="px-3 py-2 text-right">Total</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-border-color">
                                    {legacyRegimeMismatches.map(({ transaction, firm, transactionRegime, firmRegime }) => (
                                        <tr key={transaction.id}>
                                            <td className="px-3 py-2 font-mono font-semibold text-text-primary">
                                                {transaction.invoiceNumber || transaction.id}
                                            </td>
                                            <td className="px-3 py-2 text-text-secondary">
                                                {new Date(transaction.date).toLocaleDateString('en-IN')}
                                            </td>
                                            <td className="px-3 py-2 text-text-primary">{transaction.customerName}</td>
                                            <td className="px-3 py-2 text-text-secondary">{firm.shopDetails.name}</td>
                                            <td className="px-3 py-2">
                                                <span className="badge badge-red">{transactionRegime}</span>
                                            </td>
                                            <td className="px-3 py-2">
                                                <span className="badge badge-blue">{firmRegime}</span>
                                            </td>
                                            <td className="px-3 py-2 text-right font-medium text-text-primary">
                                                {firm.financials.currencySymbol || currencySymbol}{transaction.total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            )}

            <DailyCloseSection firmFilter={firmFilter} />

            <WeeklySummarySection
                transactions={transactions}
                expenses={expenses}
                firmFilter={firmFilter}
                filter={filter}
                currencySymbol={currencySymbol}
            />

            <AnnualSummarySection
                transactions={transactions}
                expenses={expenses}
                firmFilter={firmFilter}
                filter={filter}
                currencySymbol={currencySymbol}
            />

            <MonthlyYearlyCloseSection
                transactions={transactions}
                expenses={expenses}
                firmFilter={firmFilter}
                filter={filter}
            />

            {/* Day Book Section */}
            <div className="card-section-padded">
                <div className="flex items-center justify-between mb-4">
                    <h3 className="text-lg font-bold text-text-primary flex items-center gap-2"><IconCalendar /> Day Book (Today)</h3>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <ReportMetric label="Cash In" value={`${defaultFirm?.financials.currencySymbol || '₹'}${dayBook.cashIn.toLocaleString('en-IN')}`} colorClass="text-green-600" />
                    <ReportMetric label="UPI In" value={`${defaultFirm?.financials.currencySymbol || '₹'}${dayBook.upiIn.toLocaleString('en-IN')}`} colorClass="text-blue-600" />
                    <ReportMetric label="Card In" value={`${defaultFirm?.financials.currencySymbol || '₹'}${dayBook.cardIn.toLocaleString('en-IN')}`} colorClass="text-purple-600" />
                    <ReportMetric label="Expenses (Cash Out)" value={`${defaultFirm?.financials.currencySymbol || '₹'}${dayBook.expenseOut.toLocaleString('en-IN')}`} colorClass="text-red-500" />
                </div>
            </div>

            {/* Sales Report */}
            <div className="card-section-padded">
                <h3 className="text-lg font-bold text-text-primary mb-4">Sales Summary</h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <ReportMetric label="Total Revenue" value={`${defaultFirm?.financials.currencySymbol || '₹'}${salesReport.totalRevenue.toLocaleString('en-IN')}`} />
                    <ReportMetric label="Transactions" value={salesReport.numTransactions.toString()} />
                    <ReportMetric label="Total Discount" value={`${defaultFirm?.financials.currencySymbol || '₹'}${salesReport.totalDiscount.toLocaleString('en-IN')}`} colorClass="text-yellow-500" />
                    <ReportMetric label="Tax Collected" value={`${defaultFirm?.financials.currencySymbol || '₹'}${salesReport.totalTax.toLocaleString('en-IN')}`} />
                </div>
            </div>

            {/* Profit Report */}
            <div className="card-section-padded">
                <h3 className="text-lg font-bold text-text-primary mb-4">Profit & Loss Summary</h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                    <ReportMetric label="Gross Profit" value={`${defaultFirm?.financials.currencySymbol || '₹'}${profitLoss.grossProfit.toLocaleString('en-IN')}`} subvalue={t('grossProfitSubvalue')} colorClass="text-yellow-500" />
                    <ReportMetric label="Total Expenses" value={`${defaultFirm?.financials.currencySymbol || '₹'}${profitLoss.expenses.toLocaleString('en-IN')}`} colorClass="text-red-500" />
                    <ReportMetric label="Net Profit" value={`${defaultFirm?.financials.currencySymbol || '₹'}${profitLoss.netProfit.toLocaleString('en-IN')}`} colorClass="text-green-500" />
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className="card-section-padded">
                    <h3 className="text-lg font-bold text-text-primary mb-4">Top 5 Profitable Items</h3>
                    {topProfitableItems.length > 0 ? (
                        <ul className="space-y-2">
                            {topProfitableItems.map(item => (
                                <li key={item.name} className="flex justify-between items-center bg-bg-tertiary p-2 rounded-md text-sm">
                                    <div>
                                        <p className="font-medium text-text-primary">{item.name}</p>
                                        <p className="text-xs text-text-muted">Sold: {item.count}</p>
                                    </div>
                                    <p className="font-semibold text-green-600">Profit: {defaultFirm?.financials.currencySymbol || '₹'}{item.profit.toLocaleString('en-IN')}</p>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-center text-text-muted py-4">No profitable sales with cost data in this period.</p>
                    )}
                </div>

                <div className="card-section-padded">
                    <h3 className="text-lg font-bold text-text-primary mb-4">Top 5 Spending Customers</h3>
                    {customerReport.topCustomers.length > 0 ? (
                        <ul className="space-y-2">
                            {customerReport.topCustomers.map(cust => (
                                <li key={cust.name + cust.phone} className="flex justify-between items-center bg-bg-tertiary p-2 rounded-md text-sm">
                                    <div>
                                        <p className="font-medium text-text-primary">{cust.name}</p>
                                        <p className="text-xs text-text-muted">{cust.phone}</p>
                                    </div>
                                    <p className="font-semibold text-green-600">{defaultFirm?.financials.currencySymbol || '₹'}{cust.spent.toLocaleString('en-IN')}</p>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-center text-text-muted py-4">No customer spending data in this period.</p>
                    )}
                </div>
            </div>

            <div className="card-section-padded">
                <div className="flex flex-wrap justify-between items-start gap-2 mb-4">
                    <div>
                        <h3 className="text-lg font-bold text-text-primary mb-1">Current Inventory Valuation</h3>
                        <p className="text-sm text-text-muted">Shop-wide stock — same total regardless of firm filter above.</p>
                    </div>
                    <button
                        type="button"
                        onClick={() => void handleStockValuationExport()}
                        disabled={exportingAction !== null}
                        className="btn-secondary btn-sm text-sm"
                    >
                        <IconDownload className="h-4 w-4" />
                        {exportingAction === 'stock' ? 'Exporting...' : 'Export CSV'}
                    </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
                    <ReportMetric
                        label="Total Value (Dealer Price)"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${inventoryValuationReport.totalDealerValue.toLocaleString('en-IN')}`}
                        subvalue="Based on purchase prices"
                        colorClass="text-yellow-500"
                    />
                    <ReportMetric
                        label="Total Value (MRP)"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${inventoryValuationReport.totalMrpValue.toLocaleString('en-IN')}`}
                        subvalue="Potential retail value"
                        colorClass="text-green-500"
                    />
                </div>
                {stockValuation.items.length > 0 ? (
                    <div className="table-wrap rounded-lg border border-border-color overflow-hidden max-h-96 overflow-y-auto">
                        <table className="data-table">
                            <thead className="sticky top-0 z-10">
                                <tr>
                                    <th scope="col">Product</th>
                                    <th scope="col">Category</th>
                                    <th scope="col">HSN</th>
                                    <th scope="col" className="text-right">Qty</th>
                                    <th scope="col" className="text-right">Avg Dealer</th>
                                    <th scope="col" className="text-right">Avg MRP</th>
                                    <th scope="col" className="text-right">Dealer Value</th>
                                    <th scope="col" className="text-right">MRP Value</th>
                                    <th scope="col" className="text-right">Margin</th>
                                </tr>
                            </thead>
                            <tbody>
                                {stockValuation.items.map(item => (
                                    <tr key={item.productTypeId}>
                                        <td className="font-medium">{item.displayName}</td>
                                        <td className="text-text-muted">{item.category}</td>
                                        <td className="font-mono text-xs">{item.hsnCode}</td>
                                        <td className="text-right font-mono">{item.stockQty}</td>
                                        <td className="text-right font-mono">{currencySymbol}{item.avgDealerPrice.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                        <td className="text-right font-mono">{currencySymbol}{item.avgMrp.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                        <td className="text-right font-mono font-semibold text-yellow-600">{currencySymbol}{item.dealerValue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                        <td className="text-right font-mono font-semibold text-green-600">{currencySymbol}{item.mrpValue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                        <td className="text-right font-mono">{currencySymbol}{item.potentialMargin.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                    </tr>
                                ))}
                            </tbody>
                            <tfoot className="bg-bg-tertiary font-bold">
                                <tr>
                                    <td colSpan={3}>Total</td>
                                    <td className="text-right font-mono">{stockValuation.totalStockQty}</td>
                                    <td colSpan={2} />
                                    <td className="text-right font-mono text-yellow-600">{currencySymbol}{stockValuation.totalDealerValue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                    <td className="text-right font-mono text-green-600">{currencySymbol}{stockValuation.totalMrpValue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                    <td className="text-right font-mono">{currencySymbol}{stockValuation.totalPotentialMargin.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                </tr>
                            </tfoot>
                        </table>
                    </div>
                ) : (
                    <EmptyState compact icon={<IconCalendar />} title="No Stock in Inventory" message="Add inventory batches to see item-wise stock valuation." />
                )}
            </div>

            {/* Profit & Loss Statement */}
            <div className="card-section-padded">
                <div className="flex justify-between items-center mb-4">
                    <h3 className="text-lg font-bold text-text-primary">Profit & Loss Statement</h3>
                    <button onClick={handlePnLExport} className="text-sm text-blue-600 hover:underline font-medium flex items-center gap-1"><IconDownload /> Export CSV</button>
                </div>
                <div className="max-w-lg space-y-2 text-sm">
                    <div className="flex justify-between py-2 border-b border-border-color">
                        <span className="text-text-secondary">Net Sales Revenue</span>
                        <span className="font-semibold text-text-primary">{currencySymbol}{profitLoss.netRevenue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                    </div>
                    {profitLoss.returns > 0 && (
                        <div className="flex justify-between py-2 border-b border-border-color">
                            <span className="text-text-secondary">Sales Returns</span>
                            <span className="font-semibold text-red-500">-{currencySymbol}{profitLoss.returns.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                        </div>
                    )}
                    <div className="flex justify-between py-2 border-b border-border-color">
                        <span className="text-text-secondary">{t('costOfGoodsSold')}</span>
                        <span className="font-semibold text-red-500">-{currencySymbol}{profitLoss.cogs.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                    </div>
                    <div className="flex justify-between py-2 border-b border-border-color font-bold">
                        <span className="text-text-primary">Gross Profit</span>
                        <span className="text-yellow-600">{currencySymbol}{profitLoss.grossProfit.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                    </div>
                    {Object.entries(profitLoss.expenseByCategory).map(([cat, amt]) => (
                        <div key={cat} className="flex justify-between py-1 pl-4">
                            <span className="text-text-muted">{cat}</span>
                            <span className="text-red-500">-{currencySymbol}{Number(amt).toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                        </div>
                    ))}
                    <div className="flex justify-between py-2 border-t-2 border-border-color font-bold text-lg">
                        <span className="text-text-primary">Net Profit</span>
                        <span className={profitLoss.netProfit >= 0 ? 'text-green-600' : 'text-red-600'}>{currencySymbol}{profitLoss.netProfit.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
                    </div>
                </div>
            </div>

            {/* Statutory GST Reporting Section — Single-GSTIN Scoped */}
            {isConsolidated ? (
                <div className="card-section-padded">
                    <div className="flex items-start gap-3 mb-4">
                        <div className="p-2 rounded-lg bg-amber-500/10 text-amber-600 shrink-0 mt-0.5">
                            <IconAlertTriangle className="h-5 w-5" />
                        </div>
                        <div>
                            <h3 className="text-lg font-bold text-text-primary">Statutory GST Returns (Single Firm Required)</h3>
                            <p className="text-sm text-text-muted mt-1">
                                GSTR-1, GSTR-3B, and CMP-08 returns are filed per GSTIN and cannot combine separate legal entities or mix Regular and Composition tax regimes. Select one firm below to view and export its statutory GST return:
                            </p>
                        </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {config.firms.map(firm => {
                            const isComp = firm.financials.taxRegime === 'Composition';
                            return (
                                <button
                                    key={firm.id}
                                    type="button"
                                    onClick={() => setFirmFilter(firm.id)}
                                    className="flex flex-col items-start gap-1 p-3.5 rounded-lg border border-border-color bg-bg-tertiary hover:border-brand-red/50 hover:bg-bg-secondary transition text-left"
                                >
                                    <div className="w-full flex items-center justify-between gap-2">
                                        <span className="font-semibold text-text-primary text-sm truncate">{firm.shopDetails.name}</span>
                                        <span className={`badge ${isComp ? 'badge-yellow' : 'badge-blue'} shrink-0`}>
                                            {isComp ? `Composition (${firm.financials.gstRate}%)` : `Regular (${firm.financials.gstRate}%)`}
                                        </span>
                                    </div>
                                    <span className="text-xs text-text-muted font-mono">
                                        GSTIN: {firm.shopDetails.gstin || 'Not configured'}
                                    </span>
                                    <span className="text-xs text-blue-600 font-medium mt-1">
                                        {isComp ? 'Open CMP-08 Summary →' : 'Open GSTR-3B & GSTR-1 →'}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </div>
            ) : isCompositionFirm && cmp08 ? (
                <div className="card-section-padded">
                    <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                        <div>
                            <div className="flex items-center gap-2 flex-wrap">
                                <h3 className="text-lg font-bold text-text-primary">CMP-08 Composition Summary</h3>
                                <span className="badge badge-yellow">Composition ({cmp08.compositionRate}%)</span>
                            </div>
                            <p className="text-xs text-text-muted mt-1">
                                {cmp08.firmName} {cmp08.gstin ? `• GSTIN: ${cmp08.gstin}` : ''}
                            </p>
                        </div>
                        <button type="button" onClick={handleCmp08Export} className="text-sm text-indigo-600 hover:underline font-medium flex items-center gap-1">
                            <IconDownload className="h-4 w-4" /> Export CMP-08 CSV →
                        </button>
                    </div>

                    <div className="mb-4 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-text-primary flex items-start gap-2.5">
                        <IconAlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                        <p>
                            <strong>Section 10(4) of the CGST Act:</strong> Composition scheme taxpayers cannot collect GST from customers, cannot claim Input Tax Credit (ITC is always {currencySymbol}0.00), and file quarterly <strong>CMP-08</strong> (and annual GSTR-4) instead of GSTR-1 and GSTR-3B.
                        </p>
                    </div>

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                        <ReportMetric
                            label="Net Outward Turnover"
                            value={`${currencySymbol}${cmp08.netOutwardTurnover.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`}
                            subvalue={cmp08.salesReturns > 0
                                ? `Gross ${currencySymbol}${cmp08.grossOutwardTurnover.toLocaleString('en-IN')} − Returns ${currencySymbol}${cmp08.salesReturns.toLocaleString('en-IN')}`
                                : `${cmp08.invoiceCount} bill${cmp08.invoiceCount === 1 ? '' : 's'} of supply`}
                        />
                        <ReportMetric
                            label={`Composition Tax (@ ${cmp08.compositionRate}%)`}
                            value={`${currencySymbol}${cmp08.taxPayable.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`}
                            subvalue="Self-assessed on turnover"
                            colorClass="text-blue-600"
                        />
                        <ReportMetric
                            label="Input Tax Credit (ITC)"
                            value={`${currencySymbol}0.00`}
                            subvalue="Ineligible u/s 10(4) CGST Act"
                            colorClass="text-text-muted"
                        />
                        <ReportMetric
                            label="Net Tax Payable"
                            value={`${currencySymbol}${cmp08.taxPayable.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`}
                            subvalue="Payable in cash via CMP-08"
                            colorClass="text-red-600"
                        />
                    </div>
                    <div className="mt-4 grid grid-cols-3 gap-2 text-xs text-text-muted">
                        <span>CGST ({(cmp08.compositionRate / 2).toFixed(2)}%): {currencySymbol}{cmp08.cgstPayable.toFixed(2)}</span>
                        <span>SGST ({(cmp08.compositionRate / 2).toFixed(2)}%): {currencySymbol}{cmp08.sgstPayable.toFixed(2)}</span>
                        <span>Bills: {cmp08.invoiceCount}{cmp08.returnCount > 0 ? ` • Returns: ${cmp08.returnCount}` : ''}</span>
                    </div>
                </div>
            ) : gstr3b ? (
                <>
                    {/* Dedicated Per-GSTIN GSTR-1 Reconciliation & Filing Panel */}
                    <GstFilingPanel
                        firms={config.firms}
                        selectedFirmId={firmFilter}
                        onSelectFirmId={setFirmFilter}
                        gstr1={gstr1Report}
                        gstr3b={gstr3b}
                        periodLabel={filter}
                        currencySymbol={currencySymbol}
                        onExportGstr1Csv={handleExportGstr1CsvReport}
                        onExportGstr1Json={handleExportGstr1JsonReport}
                        onExportGstr3bCsv={handleGSTR3BExport}
                    />

                    {/* GSTR-3B Summary */}
                    <div className="card-section-padded">
                        <div className="flex flex-wrap justify-between items-start gap-2 mb-4">
                            <div>
                                <div className="flex items-center gap-2 flex-wrap">
                                    <h3 className="text-lg font-bold text-text-primary">{t('gstr3bHeading')}</h3>
                                    <span className="badge badge-blue">Regular</span>
                                </div>
                                <p className="text-xs text-text-muted mt-1">
                                    {selectedFirm?.shopDetails.name}{selectedFirm?.shopDetails.gstin ? ` • GSTIN: ${selectedFirm.shopDetails.gstin}` : ''}
                                    {subtitle('gstr3bHeading') ? ` • ${subtitle('gstr3bHeading')}` : ''}
                                </p>
                            </div>
                            <button type="button" onClick={handleGSTR3BExport} className="text-sm text-indigo-600 hover:underline font-medium">Export CSV →</button>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                            <ReportMetric label="Outward Taxable" value={`${currencySymbol}${gstr3b.outwardTaxable.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`} />
                            <ReportMetric label="Outward Tax" value={`${currencySymbol}${gstr3b.outwardTax.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`} colorClass="text-blue-600" />
                            <ReportMetric label={t('inputTaxCredit')} value={`${currencySymbol}${gstr3b.inputTaxCredit.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`} subvalue={isSimpleMode ? subtitle('inputTaxCredit') : undefined} colorClass="text-green-600" />
                            <ReportMetric label="Net Tax Payable" value={`${currencySymbol}${gstr3b.netTaxPayable.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`} colorClass="text-red-600" />
                        </div>
                        <div className="mt-4 grid grid-cols-3 gap-2 text-xs text-text-muted">
                            <span>CGST out: {currencySymbol}{gstr3b.outwardCgst.toFixed(2)}</span>
                            <span>SGST out: {currencySymbol}{gstr3b.outwardSgst.toFixed(2)}</span>
                            <span>IGST out: {currencySymbol}{gstr3b.outwardIgst.toFixed(2)}</span>
                        </div>
                        <div className="mt-2 grid grid-cols-3 gap-2 text-xs text-text-muted">
                            <span>ITC CGST: {currencySymbol}{gstr3b.itcCgst.toFixed(2)}</span>
                            <span>ITC SGST: {currencySymbol}{gstr3b.itcSgst.toFixed(2)}</span>
                            <span>ITC IGST: {currencySymbol}{gstr3b.itcIgst.toFixed(2)}</span>
                        </div>
                    </div>

                    {/* GSTR-1 HSN Summary (on-screen) */}
                    <div className="card-section-padded">
                        <div className="flex justify-between items-center mb-4">
                            <div>
                                <h3 className="text-lg font-bold text-text-primary">{t('gstr1HsnHeading')}</h3>
                                <p className="text-xs text-text-muted mt-0.5">
                                    {selectedFirm?.shopDetails.name} — Regular taxable supplies only{subtitle('gstr1HsnHeading') ? ` • ${subtitle('gstr1HsnHeading')}` : ''}
                                </p>
                            </div>
                            <button type="button" onClick={handleGSTR1Export} disabled={!canExportGstr1} className="text-sm text-blue-600 hover:underline font-medium disabled:opacity-50 disabled:cursor-not-allowed">Export CSV →</button>
                        </div>
                        {hsnSummary.length > 0 ? (
                            <div className="table-wrap rounded-lg border border-border-color overflow-hidden">
                                <table className="data-table">
                                    <thead>
                                        <tr>
                                            <th scope="col">{t('hsnColumn')}</th>
                                            <th scope="col">Description</th>
                                            <th scope="col" className="text-right">Rate</th>
                                            <th scope="col" className="text-right">Qty</th>
                                            <th scope="col" className="text-right">Taxable Value</th>
                                            <th scope="col" className="text-right">CGST</th>
                                            <th scope="col" className="text-right">SGST</th>
                                            <th scope="col" className="text-right">IGST</th>
                                            <th scope="col" className="text-right">Total</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {hsnSummary.map(row => (
                                            <tr key={`${row.hsn}-${row.rate ?? 0}`}>
                                                <td className="font-mono">{row.hsn}</td>
                                                <td>{row.description}</td>
                                                <td className="text-right">{row.rate ?? 0}%</td>
                                                <td className="text-right">{row.qty}</td>
                                                <td className="text-right">{currencySymbol}{row.taxableValue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                                <td className="text-right">{currencySymbol}{row.cgst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                                <td className="text-right">{currencySymbol}{row.sgst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                                <td className="text-right">{currencySymbol}{row.igst.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                                <td className="text-right font-semibold">{currencySymbol}{row.totalValue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        ) : (
                            <EmptyState compact icon={<IconCalendar />} title="No taxable sales" message="No taxable sales in this period." />
                        )}
                    </div>
                </>
            ) : null}

            {/* Payables Aging */}
            <div className="card-section-padded">
                <div className="flex justify-between items-center mb-4">
                    <h3 className="text-lg font-bold text-text-primary">Payables Aging (Supplier Dues)</h3>
                    <button onClick={handlePayablesExport} className="text-sm text-blue-600 hover:underline font-medium">Export CSV</button>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-6">
                    <ReportMetric label="0-30 Days" value={`${currencySymbol}${payablesAging.aging.current.amount.toLocaleString('en-IN')}`} subvalue={`${payablesAging.aging.current.count} bills`} colorClass="text-green-500" />
                    <ReportMetric label="31-60 Days" value={`${currencySymbol}${payablesAging.aging.days31_60.amount.toLocaleString('en-IN')}`} subvalue={`${payablesAging.aging.days31_60.count} bills`} colorClass="text-yellow-500" />
                    <ReportMetric label="61-90 Days" value={`${currencySymbol}${payablesAging.aging.days61_90.amount.toLocaleString('en-IN')}`} subvalue={`${payablesAging.aging.days61_90.count} bills`} colorClass="text-orange-500" />
                    <ReportMetric label="90+ Days" value={`${currencySymbol}${payablesAging.aging.over90.amount.toLocaleString('en-IN')}`} subvalue={`${payablesAging.aging.over90.count} bills`} colorClass="text-red-500" />
                    <ReportMetric label="Total Payable" value={`${currencySymbol}${payablesAging.aging.total.amount.toLocaleString('en-IN')}`} subvalue={`${payablesAging.aging.total.count} bills`} />
                </div>
                {payablesAging.topCreditors.length > 0 && (
                    <div className="pt-4 border-t border-border-color">
                        <h4 className="font-bold text-text-primary mb-3">Top Outstanding Suppliers</h4>
                        <ul className="space-y-2">
                            {payablesAging.topCreditors.map(creditor => (
                                <li key={creditor.name} className="flex justify-between items-center bg-bg-tertiary p-2 rounded-md text-sm">
                                    <div>
                                        <p className="font-medium text-text-primary">{creditor.name}</p>
                                        <p className="text-xs text-text-muted">Oldest: {creditor.oldestDays} days</p>
                                    </div>
                                    <p className="font-semibold text-red-500">{currencySymbol}{creditor.amount.toLocaleString('en-IN')}</p>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Sales by Category */}
                <div className="card-section-padded">
                    <div className="flex justify-between items-center mb-4">
                        <h3 className="text-lg font-bold text-text-primary">Sales by Category</h3>
                        <button onClick={handleExportCategoryReport} className="btn-secondary btn-sm">
                            <IconDownload className="h-4 w-4" /> Export
                        </button>
                    </div>
                    {salesByCategory.length > 0 ? (
                        <div className="table-wrap rounded-lg border border-border-color overflow-hidden">
                            <table className="data-table">
                                <thead>
                                    <tr>
                                        <th scope="col">Category</th>
                                        <th scope="col" className="text-right">Sales</th>
                                        <th scope="col" className="text-right">Revenue</th>
                                        <th scope="col" className="text-right">Avg Ticket</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {salesByCategory.map(row => (
                                        <tr key={row.category}>
                                            <td className="font-medium">{row.category}</td>
                                            <td className="text-right">{row.count}</td>
                                            <td className="text-right">{currencySymbol}{row.revenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</td>
                                            <td className="text-right">{currencySymbol}{row.avgTicket.toLocaleString('en-IN', { maximumFractionDigits: 0 })}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    ) : (
                        <EmptyState compact icon={<IconDownload />} title="No categorized sales" message="No categorized sales in this period." />
                    )}
                </div>

                {/* Inventory Turnover */}
                <div className="card-section-padded">
                    <h3 className="text-lg font-bold text-text-primary mb-1">Inventory Turnover</h3>
                    <p className="text-sm text-text-muted mb-4">Based on shop-wide stock; sales filtered by firm above.</p>
                    {inventoryTurnover.length > 0 ? (
                        <div className="table-wrap rounded-lg border border-border-color overflow-hidden max-h-80 overflow-y-auto">
                            <table className="data-table">
                                <thead className="sticky top-0 z-10">
                                    <tr>
                                        <th scope="col">Product</th>
                                        <th scope="col" className="text-right">Sold</th>
                                        <th scope="col" className="text-right">Stock</th>
                                        <th scope="col" className="text-right">Turnover</th>
                                        <th scope="col" className="text-right">Days to Sell</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {inventoryTurnover.slice(0, 10).map(row => (
                                        <tr key={row.productName}>
                                            <td className="font-medium">{row.productName}</td>
                                            <td className="text-right">{row.unitsSold}</td>
                                            <td className="text-right">{row.avgInventory}</td>
                                            <td className="text-right">{row.turnoverRatio.toFixed(2)}x</td>
                                            <td className="text-right">{row.daysToSell >= 999 ? '—' : row.daysToSell}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    ) : (
                        <EmptyState compact icon={<IconCalendar />} title="No turnover data" message="No turnover data for this period." />
                    )}
                </div>

                {/* Slow Moving Stock */}
                <div className="card-section-padded">
                    <h3 className="text-lg font-bold text-text-primary mb-4">Slow-Moving Stock Aging</h3>
                    {slowMovingStock.length > 0 ? (
                        <ul className="space-y-2 max-h-80 overflow-y-auto">
                            {slowMovingStock.map(row => (
                                <li key={row.productName} className="flex justify-between items-center bg-bg-tertiary p-2 rounded-md text-sm">
                                    <div>
                                        <p className="font-medium text-text-primary">{row.productName}</p>
                                        <p className="text-xs text-text-muted">
                                            Stock: {row.stock} • Value: {currencySymbol}{row.value.toLocaleString('en-IN')}
                                            {row.lastSaleDate ? ` • Last sale: ${new Date(row.lastSaleDate).toLocaleDateString()}` : ' • Never sold'}
                                        </p>
                                    </div>
                                    <span className={`badge ${row.daysSinceLastSale > 90 ? 'badge-red' : row.daysSinceLastSale > 30 ? 'badge-yellow' : 'badge-green'}`}>
                                        {row.daysSinceLastSale >= 999 ? 'No sales' : `${row.daysSinceLastSale}d`}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-center text-text-muted py-4">No stock on hand.</p>
                    )}
                </div>
            </div>

            {/* Sales Forecasting & Seasonal Analytics */}
            <div className="card-section-padded">
                <h3 className="text-lg font-bold text-text-primary mb-4">📈 Sales Forecasting & Seasonal Analytics</h3>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                    <ReportMetric label="30-Day Forecast" value={`${currencySymbol}${forecast30Total.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`} subvalue="Simple moving avg" colorClass="text-blue-600" />
                    <ReportMetric label="90-Day Forecast" value={`${currencySymbol}${forecast90Total.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`} subvalue="Simple moving avg" colorClass="text-indigo-600" />
                    <ReportMetric label="Months Tracked" value={String(monthlySales.length)} subvalue={t('momTrendAvailable')} />
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div>
                        <h4 className="font-semibold text-text-primary mb-2 text-sm">{t('monthlyRevenueMom')}</h4>
                        {monthlySales.length > 0 ? (
                            <ResponsiveContainer width="100%" height={220}>
                                <BarChart data={monthlySales.slice(-12)}>
                                    <CartesianGrid strokeDasharray="3 3" />
                                    <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                                    <YAxis tick={{ fontSize: 10 }} />
                                    <Tooltip formatter={(v) => `${currencySymbol}${Number(v).toLocaleString('en-IN')}`} />
                                    <Bar dataKey="revenue" fill="#D32F2F" name="Revenue" />
                                </BarChart>
                            </ResponsiveContainer>
                        ) : <p className="text-text-muted text-sm">Not enough sales data.</p>}
                        {momGrowth.filter(m => m.growth !== null).slice(-3).map(m => (
                            <p key={m.month} className="text-xs text-text-muted mt-1">
                                {m.month}: {m.growth! >= 0 ? '+' : ''}{m.growth!.toFixed(1)}% {t('momSuffix')}
                            </p>
                        ))}
                    </div>
                    <div>
                        <h4 className="font-semibold text-text-primary mb-2 text-sm">{t('seasonalYoY')}</h4>
                        <ResponsiveContainer width="100%" height={220}>
                            <BarChart data={seasonalYoY}>
                                <CartesianGrid strokeDasharray="3 3" />
                                <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                                <YAxis tick={{ fontSize: 10 }} />
                                <Tooltip formatter={(v) => `${currencySymbol}${Number(v).toLocaleString('en-IN')}`} />
                                <Legend />
                                <Bar dataKey="currentYear" fill="#3b82f6" name="This Year" />
                                <Bar dataKey="previousYear" fill="#94a3b8" name="Last Year" />
                            </BarChart>
                        </ResponsiveContainer>
                    </div>
                    <div className="lg:col-span-2">
                        <h4 className="font-semibold text-text-primary mb-2 text-sm">30-Day Revenue Forecast</h4>
                        <ResponsiveContainer width="100%" height={200}>
                            <LineChart data={forecast30}>
                                <CartesianGrid strokeDasharray="3 3" />
                                <XAxis dataKey="date" tick={{ fontSize: 9 }} tickFormatter={d => d.slice(5)} />
                                <YAxis tick={{ fontSize: 10 }} />
                                <Tooltip formatter={(v) => `${currencySymbol}${Number(v).toLocaleString('en-IN')}`} />
                                <Line type="monotone" dataKey="predicted" stroke="#D32F2F" strokeWidth={2} dot={false} name="Revenue" strokeDasharray="4 4" />
                            </LineChart>
                        </ResponsiveContainer>
                        <p className="text-xs text-text-muted mt-1">Dashed line includes forecasted days based on 30-day moving average.</p>
                    </div>
                </div>
            </div>

            {/* Receivables Aging Analysis */}
            <div className="card-section-padded">
                <div className="flex justify-between items-center mb-4">
                    <h3 className="text-lg font-bold text-text-primary">📊 Receivables Aging Analysis</h3>
                    <button onClick={handleReceivablesExport} className="text-sm text-blue-600 hover:underline font-medium">Export CSV</button>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-6">
                    <ReportMetric
                        label="0-30 Days"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${agingAnalysis.aging.current.amount.toLocaleString('en-IN')}`}
                        subvalue={`${agingAnalysis.aging.current.count} invoices`}
                        colorClass="text-green-500"
                    />
                    <ReportMetric
                        label="31-60 Days"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${agingAnalysis.aging.days31_60.amount.toLocaleString('en-IN')}`}
                        subvalue={`${agingAnalysis.aging.days31_60.count} invoices`}
                        colorClass="text-yellow-500"
                    />
                    <ReportMetric
                        label="61-90 Days"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${agingAnalysis.aging.days61_90.amount.toLocaleString('en-IN')}`}
                        subvalue={`${agingAnalysis.aging.days61_90.count} invoices`}
                        colorClass="text-orange-500"
                    />
                    <ReportMetric
                        label="90+ Days"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${agingAnalysis.aging.over90.amount.toLocaleString('en-IN')}`}
                        subvalue={`${agingAnalysis.aging.over90.count} invoices`}
                        colorClass="text-red-500"
                    />
                    <ReportMetric
                        label="Total Outstanding"
                        value={`${defaultFirm?.financials.currencySymbol || '₹'}${agingAnalysis.aging.total.amount.toLocaleString('en-IN')}`}
                        subvalue={`${agingAnalysis.aging.total.count} invoices`}
                        colorClass="text-text-primary"
                    />
                </div>

                {agingAnalysis.topDebtors.length > 0 && (
                    <div className="mt-4 pt-4 border-t border-border-color">
                        <h4 className="font-bold text-text-primary mb-3">Top Outstanding Customers</h4>
                        <ul className="space-y-2">
                            {agingAnalysis.topDebtors.map(debtor => (
                                <li key={debtor.name + debtor.phone} className="flex justify-between items-center bg-bg-tertiary p-2 rounded-md text-sm">
                                    <div>
                                        <p className="font-medium text-text-primary">{debtor.name}</p>
                                        <p className="text-xs text-text-muted">{debtor.phone} • Oldest: {debtor.oldestDays} days</p>
                                    </div>
                                    <p className="font-semibold text-red-500">{defaultFirm?.financials.currencySymbol || '₹'}{debtor.amount.toLocaleString('en-IN')}</p>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}
            </div>

        </div>
    );
};
