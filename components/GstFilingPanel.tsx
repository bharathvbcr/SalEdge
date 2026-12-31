import React, { useMemo } from 'react';
import { Firm, ProductType, Purchase, Transaction } from '../types.ts';
import {
    buildGstr1Report,
    computeGstr3b,
    getEligibleGstr1Transactions,
    Gstr1Report,
    Gstr3bSummary,
    reconcileGstr1And3b,
} from '../utils/gstReports.ts';
import { IconAlertTriangle, IconShieldCheck, IconDownload } from './icons.tsx';

interface GstFilingPanelProps {
    firms: Firm[];
    selectedFirmId: string;
    onSelectFirmId: (firmId: string) => void;
    periodTransactions: Transaction[];
    periodPurchases: Purchase[];
    productTypes: ProductType[];
    periodLabel: string;
    currencySymbol: string;
    onExportGstr1Csv: (report: Gstr1Report) => void;
    onExportGstr1Json: (report: Gstr1Report) => void;
    onExportGstr3bCsv: (summary: Gstr3bSummary) => void;
}

const fmt = (currencySymbol: string, n: number): string =>
    `${n < 0 ? '-' : ''}${currencySymbol}${Math.abs(n).toLocaleString('en-IN', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}`;

export const GstFilingPanel: React.FC<GstFilingPanelProps> = ({
    firms,
    selectedFirmId,
    onSelectFirmId,
    periodTransactions,
    periodPurchases,
    productTypes,
    periodLabel,
    currencySymbol,
    onExportGstr1Csv,
    onExportGstr1Json,
    onExportGstr3bCsv,
}) => {
    const regularFirms = useMemo(
        () => firms.filter(f => f.financials.taxRegime === 'Regular'),
        [firms]
    );

    const selectedFirm = useMemo(
        () => firms.find(f => f.id === selectedFirmId),
        [firms, selectedFirmId]
    );

    const isCompositionSelected = selectedFirm?.financials.taxRegime === 'Composition';
    const isRegularSelected = selectedFirm?.financials.taxRegime === 'Regular';
    const gstin = (selectedFirm?.shopDetails.gstin || '').trim();
    const hasValidRegularGstin = Boolean(isRegularSelected && gstin.length > 0);

    const { gstr1, gstr3b, reconciliation } = useMemo(() => {
        if (!selectedFirm || !isRegularSelected) {
            return { gstr1: null, gstr3b: null, reconciliation: null };
        }
        const report = buildGstr1Report(periodTransactions, selectedFirm, productTypes);
        const eligible = getEligibleGstr1Transactions(periodTransactions, selectedFirm);
        const firmPurchases = periodPurchases.filter(p => p.firmId === selectedFirm.id);
        const summary3b = computeGstr3b(eligible, firmPurchases);
        const recon = reconcileGstr1And3b(report, summary3b);
        return { gstr1: report, gstr3b: summary3b, reconciliation: recon };
    }, [selectedFirm, isRegularSelected, periodTransactions, periodPurchases, productTypes]);

    const exportDisabled = !hasValidRegularGstin || !gstr1 || gstr1.eligibleTransactionCount === 0;

    const comparisonRows = reconciliation
        ? [
            {
                label: 'Taxable Value',
                gstr1: reconciliation.gstr1.taxableValue,
                hsn: reconciliation.hsn.taxableValue,
                gstr3b: reconciliation.gstr3b.taxableValue,
                variance: reconciliation.varianceGstr1Vs3b.taxableValue,
            },
            {
                label: 'CGST',
                gstr1: reconciliation.gstr1.cgst,
                hsn: reconciliation.hsn.cgst,
                gstr3b: reconciliation.gstr3b.cgst,
                variance: reconciliation.varianceGstr1Vs3b.cgst,
            },
            {
                label: 'SGST',
                gstr1: reconciliation.gstr1.sgst,
                hsn: reconciliation.hsn.sgst,
                gstr3b: reconciliation.gstr3b.sgst,
                variance: reconciliation.varianceGstr1Vs3b.sgst,
            },
            {
                label: 'IGST',
                gstr1: reconciliation.gstr1.igst,
                hsn: reconciliation.hsn.igst,
                gstr3b: reconciliation.gstr3b.igst,
                variance: reconciliation.varianceGstr1Vs3b.igst,
            },
            {
                label: 'Total Outward Tax',
                gstr1: reconciliation.gstr1.taxAmount,
                hsn: reconciliation.hsn.taxAmount,
                gstr3b: reconciliation.gstr3b.taxAmount,
                variance: reconciliation.varianceGstr1Vs3b.taxAmount,
                bold: true,
            },
        ]
        : [];

    return (
        <div className="card-section-padded" data-testid="gst-filing-panel">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 mb-4">
                <div>
                    <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-lg font-bold text-text-primary">GST Filing &amp; Reconciliation (GSTR-1 vs GSTR-3B)</h3>
                        {reconciliation && (
                            reconciliation.isReconciled ? (
                                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-green-500/15 text-green-600 border border-green-500/30">
                                    <IconShieldCheck className="h-3.5 w-3.5" /> Reconciled ({fmt(currencySymbol, 0)} variance)
                                </span>
                            ) : (
                                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-red-500/15 text-red-600 border border-red-500/30">
                                    <IconAlertTriangle className="h-3.5 w-3.5" /> Discrepancy Detected
                                </span>
                            )
                        )}
                    </div>
                    <p className="text-xs text-text-muted mt-0.5">
                        Per-GSTIN GSTR-1 ledger reconciliation against GSTR-3B outward supplies (Period: {periodLabel}). Composition firms and Quotations are excluded.
                    </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                    <select
                        aria-label="Select Regular GSTIN Firm"
                        value={isRegularSelected ? selectedFirm.id : ''}
                        onChange={e => onSelectFirmId(e.target.value || 'all')}
                        className="form-input w-auto min-w-[15rem] text-sm py-1.5"
                    >
                        <option value="">Select Regular-Regime GSTIN…</option>
                        {regularFirms.map(f => (
                            <option key={f.id} value={f.id}>
                                {f.shopDetails.name} {f.shopDetails.gstin ? `(${f.shopDetails.gstin})` : '(No GSTIN)'}
                            </option>
                        ))}
                    </select>
                </div>
            </div>

            {!isRegularSelected && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300 mb-4 flex items-start gap-2.5">
                    <IconAlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
                    <div>
                        {isCompositionSelected ? (
                            <p>
                                <strong>{selectedFirm?.shopDetails.name}</strong> is on the <strong>Composition</strong> scheme and is excluded from GSTR-1 filing views and exports. Select a single Regular-regime GSTIN above to prepare GSTR-1.
                            </p>
                        ) : (
                            <p>
                                Select a single <strong>Regular-regime GSTIN</strong> above to inspect GSTR-1 vs GSTR-3B reconciliation and enable exports. Multi-GSTIN consolidated exports are disabled to prevent filing mismatches.
                            </p>
                        )}
                    </div>
                </div>
            )}

            {isRegularSelected && !gstin && (
                <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300 mb-4 flex items-start gap-2.5">
                    <IconAlertTriangle className="h-5 w-5 shrink-0 mt-0.5" />
                    <p>
                        <strong>{selectedFirm.shopDetails.name}</strong> does not have a GSTIN configured. Add a valid GSTIN in Settings before exporting GSTR-1.
                    </p>
                </div>
            )}

            {reconciliation && !reconciliation.isReconciled && (
                <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-300 mb-4">
                    <p className="font-semibold mb-1">Discrepancies found before export:</p>
                    <ul className="list-disc pl-5 space-y-0.5 text-xs">
                        {reconciliation.discrepancies.map((d, idx) => (
                            <li key={idx}>{d}</li>
                        ))}
                    </ul>
                </div>
            )}

            {gstr1 && reconciliation && (
                <>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 mb-4 text-sm">
                        <div className="bg-bg-tertiary rounded-lg p-3">
                            <p className="text-xs text-text-muted">GSTIN</p>
                            <p className="font-mono font-semibold text-text-primary text-xs mt-0.5 truncate">{gstin || '—'}</p>
                        </div>
                        <div className="bg-bg-tertiary rounded-lg p-3">
                            <p className="text-xs text-text-muted">B2B Rows (4A)</p>
                            <p className="font-bold text-text-primary text-base">{gstr1.b2b.length}</p>
                        </div>
                        <div className="bg-bg-tertiary rounded-lg p-3">
                            <p className="text-xs text-text-muted">B2CS Buckets (7)</p>
                            <p className="font-bold text-text-primary text-base">{gstr1.b2cs.length}</p>
                        </div>
                        <div className="bg-bg-tertiary rounded-lg p-3">
                            <p className="text-xs text-text-muted">CDNR Notes (9B)</p>
                            <p className="font-bold text-text-primary text-base">{gstr1.cdnr.length}</p>
                        </div>
                        <div className="bg-bg-tertiary rounded-lg p-3">
                            <p className="text-xs text-text-muted">HSN Rows (12)</p>
                            <p className="font-bold text-text-primary text-base">{gstr1.hsn.length}</p>
                        </div>
                    </div>

                    <div className="table-wrap rounded-lg border border-border-color overflow-x-auto mb-4">
                        <table className="data-table w-full">
                            <thead>
                                <tr>
                                    <th scope="col">Component</th>
                                    <th scope="col" className="text-right">GSTR-1 Net</th>
                                    <th scope="col" className="text-right">HSN (Table 12)</th>
                                    <th scope="col" className="text-right">GSTR-3B (3.1)</th>
                                    <th scope="col" className="text-right">Variance</th>
                                </tr>
                            </thead>
                            <tbody>
                                {comparisonRows.map(row => (
                                    <tr key={row.label} className={row.bold ? 'font-semibold bg-bg-tertiary/40' : ''}>
                                        <td>{row.label}</td>
                                        <td className="text-right font-mono">{fmt(currencySymbol, row.gstr1)}</td>
                                        <td className="text-right font-mono">{fmt(currencySymbol, row.hsn)}</td>
                                        <td className="text-right font-mono">{fmt(currencySymbol, row.gstr3b)}</td>
                                        <td className={`text-right font-mono ${row.variance === 0 ? 'text-green-600' : 'text-red-600 font-bold'}`}>
                                            {fmt(currencySymbol, row.variance)}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-border-color">
                <p className="text-xs text-text-muted">
                    {gstr1
                        ? `${gstr1.eligibleTransactionCount} eligible transaction(s) in period • Filing Period ${gstr1.filingPeriod}`
                        : 'Select a Regular-regime firm with a GSTIN to unlock GSTR-1 exports.'}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        disabled={exportDisabled}
                        onClick={() => gstr1 && onExportGstr1Csv(gstr1)}
                        className="btn-secondary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        <IconDownload className="h-4 w-4" /> Export GSTR-1 CSVs
                    </button>
                    <button
                        type="button"
                        disabled={exportDisabled}
                        onClick={() => gstr1 && onExportGstr1Json(gstr1)}
                        className="btn-primary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        <IconDownload className="h-4 w-4" /> Export GSTR-1 JSON
                    </button>
                    <button
                        type="button"
                        disabled={!hasValidRegularGstin || !gstr3b}
                        onClick={() => gstr3b && onExportGstr3bCsv(gstr3b)}
                        className="btn-secondary text-sm disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                        <IconDownload className="h-4 w-4" /> Export GSTR-3B CSV
                    </button>
                </div>
            </div>
        </div>
    );
};
