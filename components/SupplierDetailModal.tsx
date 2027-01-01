import React, { useState, useMemo } from 'react';
import { Supplier, Purchase, PaymentVoucher } from '../types.ts';
import { IconDownload, IconShoppingBag, IconWallet, IconTruck } from './icons.tsx';
import { Modal, ModalFooter, ModalHeader } from './Modal.tsx';
import { EmptyState } from './EmptyState.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { api } from '../utils/api.ts';
import {
    computeSupplierStatement,
    computeSupplierSummary,
    getFinancialYearRange,
} from '../utils/partyLedger.ts';
import { computePurchaseRemainingBalance, getAllocatedAmountForBill } from '../utils/voucherAllocations.ts';

const StatCard: React.FC<{ label: string; value: string; color?: string }> = ({
    label,
    value,
    color = 'text-text-primary',
}) => (
    <div className="bg-bg-tertiary p-3 rounded-lg text-center">
        <p className="text-xs font-semibold text-text-muted uppercase tracking-wider">{label}</p>
        <p className={`text-xl font-bold ${color}`}>{value}</p>
    </div>
);

export const SupplierDetailModal: React.FC<{
    supplier: Supplier;
    purchases: Purchase[];
    paymentVouchers: PaymentVoucher[];
    onClose: () => void;
    onMakePayment?: (supplier: Supplier, suggestedAmount?: number) => void;
}> = ({ supplier, purchases, paymentVouchers, onClose, onMakePayment }) => {
    const { defaultFirm, config } = useConfig();
    const { addToast } = useToast();
    const { userRole } = useAuth();
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';

    const [activeTab, setActiveTab] = useState<'purchases' | 'statement' | 'payments'>('purchases');
    const [fromDate, setFromDate] = useState<string>('');
    const [toDate, setToDate] = useState<string>('');
    const [downloadingFormat, setDownloadingFormat] = useState<'pdf' | 'csv' | null>(null);

    const supplierPurchases = useMemo(
        () =>
            purchases
                .filter(p => p.supplierId === supplier.id)
                .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
        [purchases, supplier.id]
    );

    const supplierVouchers = useMemo(
        () =>
            paymentVouchers
                .filter(v => v.partyType === 'Supplier' && v.partyId === supplier.id)
                .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()),
        [paymentVouchers, supplier.id]
    );

    const summary = useMemo(
        () => computeSupplierSummary(supplier.id, purchases, paymentVouchers, null, supplier.openingBalance),
        [supplier.id, supplier.openingBalance, purchases, paymentVouchers]
    );

    const statement = useMemo(
        () =>
            computeSupplierStatement({
                supplier,
                purchases,
                paymentVouchers,
                from: fromDate || null,
                to: toDate || null,
                firmName: defaultFirm?.shopDetails.name,
                currencySymbol,
            }),
        [supplier, purchases, paymentVouchers, fromDate, toDate, defaultFirm?.shopDetails.name, currencySymbol]
    );

    const applyPreset = (preset: 'this_fy' | 'last_fy' | 'all') => {
        if (preset === 'all') {
            setFromDate('');
            setToDate('');
            return;
        }
        const range = getFinancialYearRange(preset === 'this_fy' ? 0 : -1);
        setFromDate(range.from);
        setToDate(range.to);
    };

    const handleDownload = async (format: 'pdf' | 'csv') => {
        setDownloadingFormat(format);
        try {
            await api.downloadPartyStatement({
                partyType: 'Supplier',
                partyId: supplier.id,
                format,
                from: fromDate || undefined,
                to: toDate || undefined,
            });
            addToast(`Supplier statement (${format.toUpperCase()}) downloaded.`, 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : `Failed to download ${format.toUpperCase()} statement.`, 'error');
        } finally {
            setDownloadingFormat(null);
        }
    };

    const TabButton: React.FC<{ tab: typeof activeTab; label: string }> = ({ tab, label }) => (
        <button
            type="button"
            onClick={() => setActiveTab(tab)}
            className={`tab-btn whitespace-nowrap ${activeTab === tab ? 'active' : ''}`}
        >
            {label}
        </button>
    );

    const subtitleParts = [supplier.contactPerson, supplier.phone, supplier.gstin ? `GSTIN: ${supplier.gstin}` : '']
        .filter(Boolean)
        .join(' • ');

    return (
        <Modal onClose={onClose} size="xl" overlayClassName="!z-[110]" ariaLabel={`Supplier: ${supplier.name}`}>
            <ModalHeader title={supplier.name} subtitle={subtitleParts} onClose={onClose} />

            <div className="p-6 grid grid-cols-2 md:grid-cols-4 gap-4 border-b border-border-color">
                <StatCard
                    label="Total Purchased"
                    value={`${currencySymbol}${summary.totalPurchased.toLocaleString('en-IN')}`}
                />
                <StatCard
                    label="Total Paid"
                    value={`${currencySymbol}${summary.totalPaid.toLocaleString('en-IN')}`}
                    color="text-green-600"
                />
                <StatCard
                    label="Balance Payable"
                    value={`${currencySymbol}${summary.totalPayable.toLocaleString('en-IN')}`}
                    color={summary.totalPayable > 0 ? 'text-red-500' : 'text-green-600'}
                />
                <StatCard label="Purchase Bills" value={String(summary.purchaseCount)} />
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-4">
                <div className="tab-bar overflow-x-auto">
                    <TabButton tab="purchases" label={`Purchases (${supplierPurchases.length})`} />
                    <TabButton tab="statement" label="Statement (Ledger)" />
                    <TabButton tab="payments" label={`Payment Vouchers (${supplierVouchers.length})`} />
                </div>

                {activeTab === 'purchases' && (
                    <div className="space-y-2">
                        {supplierPurchases.length > 0 ? (
                            supplierPurchases.map(p => {
                                const firm = config.firms.find(f => f.id === p.firmId);
                                const sym = firm?.financials.currencySymbol || currencySymbol;
                                const allocated = getAllocatedAmountForBill('Purchase', p.id, paymentVouchers);
                                const totalPaid = Math.round((p.paidAmount + allocated) * 100) / 100;
                                const due = computePurchaseRemainingBalance(p, paymentVouchers);
                                return (
                                    <div key={p.id} className="p-3 bg-bg-tertiary rounded-lg flex justify-between items-center gap-4">
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2 mb-1 flex-wrap">
                                                <p className="font-mono text-xs font-semibold text-text-primary">
                                                    Bill #{p.supplierInvoiceNumber || p.id}
                                                </p>
                                                <span
                                                    className={`px-2 py-0.5 text-[10px] font-bold rounded-full ${
                                                        p.paymentStatus === 'Paid'
                                                            ? 'bg-status-green-bg text-status-green-text'
                                                            : p.paymentStatus === 'Partial'
                                                            ? 'bg-status-yellow-bg text-status-yellow-text'
                                                            : 'bg-status-red-bg text-status-red-text'
                                                    }`}
                                                >
                                                    {p.paymentStatus}
                                                </span>
                                                <span className="px-1.5 py-0.5 text-[10px] rounded bg-bg-secondary text-text-muted">
                                                    {p.status}
                                                </span>
                                            </div>
                                            <p className="text-xs text-text-muted">
                                                Date: {new Date(p.date).toLocaleDateString('en-IN')} • {p.items.length} item(s)
                                                {p.notes ? ` • ${p.notes}` : ''}
                                            </p>
                                        </div>
                                        <div className="text-right shrink-0">
                                            <p className="font-semibold text-text-primary">
                                                {sym}{p.totalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                            </p>
                                            <p className="text-xs text-text-muted">
                                                Paid: {sym}{totalPaid.toLocaleString('en-IN')}
                                                {due > 0 && <span className="text-red-500 ml-1">(Due: {sym}{due.toLocaleString('en-IN')})</span>}
                                            </p>
                                        </div>
                                    </div>
                                );
                            })
                        ) : (
                            <EmptyState
                                icon={<IconShoppingBag />}
                                title="No Purchases Recorded"
                                message="Purchase bills linked to this supplier will appear here."
                            />
                        )}
                    </div>
                )}

                {activeTab === 'statement' && (
                    <div className="space-y-4">
                        <div className="flex flex-wrap items-end justify-between gap-3 bg-bg-tertiary p-3 rounded-lg">
                            <div className="flex flex-wrap items-end gap-3">
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">From</label>
                                    <input
                                        type="date"
                                        value={fromDate}
                                        onChange={e => setFromDate(e.target.value)}
                                        className="form-input text-sm py-1.5"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">To</label>
                                    <input
                                        type="date"
                                        value={toDate}
                                        onChange={e => setToDate(e.target.value)}
                                        className="form-input text-sm py-1.5"
                                    />
                                </div>
                                <div className="flex gap-1.5">
                                    <button type="button" onClick={() => applyPreset('this_fy')} className="btn-secondary text-xs py-1.5 px-2.5">
                                        This FY
                                    </button>
                                    <button type="button" onClick={() => applyPreset('last_fy')} className="btn-secondary text-xs py-1.5 px-2.5">
                                        Last FY
                                    </button>
                                    <button type="button" onClick={() => applyPreset('all')} className="btn-secondary text-xs py-1.5 px-2.5">
                                        All Time
                                    </button>
                                </div>
                            </div>

                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => void handleDownload('csv')}
                                    disabled={downloadingFormat !== null}
                                    className="btn-secondary text-sm"
                                >
                                    <IconDownload className="h-4 w-4" />
                                    {downloadingFormat === 'csv' ? 'Downloading...' : 'Download CSV'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => void handleDownload('pdf')}
                                    disabled={downloadingFormat !== null}
                                    className="btn-primary text-sm"
                                >
                                    <IconDownload className="h-4 w-4" />
                                    {downloadingFormat === 'pdf' ? 'Generating PDF...' : 'Download PDF'}
                                </button>
                            </div>
                        </div>


                        <div className="overflow-x-auto border border-border-color rounded-lg">
                            <table className="w-full text-sm text-left">
                                <thead className="bg-bg-tertiary text-text-muted text-xs uppercase font-semibold">
                                    <tr>
                                        <th className="p-3">Date</th>
                                        <th className="p-3">Description</th>
                                        <th className="p-3 text-right">Debit (Paid)</th>
                                        <th className="p-3 text-right">Credit (Billed)</th>
                                        <th className="p-3 text-right">Payable Balance</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-border-color">
                                    <tr className="bg-bg-tertiary/40 italic text-text-secondary">
                                        <td className="p-3 whitespace-nowrap">
                                            {statement.from ? new Date(statement.from).toLocaleDateString('en-IN') : '—'}
                                        </td>
                                        <td className="p-3">Opening Balance b/f</td>
                                        <td className="p-3 text-right font-mono">-</td>
                                        <td className="p-3 text-right font-mono">-</td>
                                        <td className="p-3 text-right font-mono font-semibold">
                                            {currencySymbol}{statement.openingBalance.toFixed(2)}
                                        </td>
                                    </tr>
                                    {statement.entries.length > 0 ? (
                                        statement.entries.map((row, idx) => (
                                            <tr key={`${row.ref || idx}-${idx}`} className="hover:bg-bg-tertiary/50">
                                                <td className="p-3 whitespace-nowrap">
                                                    {new Date(row.date).toLocaleDateString('en-IN')}
                                                </td>
                                                <td className="p-3">{row.description}</td>
                                                <td className="p-3 text-right font-mono text-green-600">
                                                    {row.debit > 0 ? row.debit.toFixed(2) : '-'}
                                                </td>
                                                <td className="p-3 text-right font-mono">
                                                    {row.credit > 0 ? row.credit.toFixed(2) : '-'}
                                                </td>
                                                <td className="p-3 text-right font-mono font-bold">
                                                    {row.balance.toFixed(2)}
                                                </td>
                                            </tr>
                                        ))
                                    ) : (
                                        <tr>
                                            <td colSpan={5} className="p-6 text-center text-text-muted">
                                                No ledger entries in the selected period.
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                                <tfoot className="bg-bg-tertiary font-bold">
                                    <tr>
                                        <td colSpan={2} className="p-3">Closing Balance c/f</td>
                                        <td className="p-3 text-right font-mono text-green-600">
                                            {statement.totalDebit.toFixed(2)}
                                        </td>
                                        <td className="p-3 text-right font-mono">
                                            {statement.totalCredit.toFixed(2)}
                                        </td>
                                        <td className="p-3 text-right font-mono">
                                            {currencySymbol}{statement.closingBalance.toFixed(2)}
                                        </td>
                                    </tr>
                                </tfoot>
                            </table>
                        </div>
                    </div>
                )}

                {activeTab === 'payments' && (
                    <div className="space-y-2">
                        {supplierVouchers.length > 0 ? (
                            supplierVouchers.map(v => (
                                <div key={v.id} className="p-3 bg-bg-tertiary rounded-lg flex justify-between items-center gap-4">
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <span className="font-semibold text-sm text-text-primary">{v.type} ({v.method})</span>
                                            {v.referenceNumber && (
                                                <span className="font-mono text-xs text-text-muted">Ref: {v.referenceNumber}</span>
                                            )}
                                        </div>
                                        <p className="text-xs text-text-muted mt-0.5">
                                            {new Date(v.date).toLocaleDateString('en-IN')}
                                            {v.notes ? ` • ${v.notes}` : ''}
                                        </p>
                                    </div>
                                    <p className={`font-semibold font-mono ${v.type === 'Payment' ? 'text-green-600' : 'text-red-500'}`}>
                                        {v.type === 'Payment' ? '-' : '+'}{currencySymbol}{v.amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                    </p>
                                </div>
                            ))
                        ) : (
                            <EmptyState
                                icon={<IconWallet />}
                                title="No Payment Vouchers"
                                message="Record a supplier payment to settle open purchase bills or log an advance."
                                action={onMakePayment && userRole === 'admin' ? {
                                    label: 'Make Payment',
                                    onClick: () => onMakePayment(supplier, summary.totalPayable > 0 ? Math.round(summary.totalPayable * 100) / 100 : undefined),
                                } : undefined}
                            />
                        )}
                    </div>
                )}
            </div>

            <ModalFooter className="flex-wrap">
                {onMakePayment && userRole === 'admin' && (
                    <button
                        type="button"
                        onClick={() => onMakePayment(supplier, summary.totalPayable > 0 ? Math.round(summary.totalPayable * 100) / 100 : undefined)}
                        className="btn-danger flex items-center gap-1.5"
                    >
                        <IconWallet className="h-4 w-4" /> Make Payment
                    </button>
                )}
                {supplier.phone && (
                    <a href={`tel:${supplier.phone}`} className="btn-secondary flex items-center gap-1.5">
                        <IconTruck className="h-4 w-4" /> Call Supplier
                    </a>
                )}
                <button type="button" onClick={onClose} className="btn-secondary ml-auto">
                    Close
                </button>
            </ModalFooter>
        </Modal>
    );
};
