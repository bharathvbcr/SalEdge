import React, { useState, useMemo, useCallback } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { IconBuildingBank, IconDownload, IconPrint, IconWallet, IconPlus, IconTrash } from './icons.tsx';
import { EmptyState } from './EmptyState.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import { VoucherForm } from './VoucherForm.tsx';
import { PaymentVoucher } from '../types.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { consumeOpenVoucherFormRequest } from '../utils/pageActions.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { formatVoucherAllocationSummary } from '../utils/voucherAllocations.ts';
import { createPaymentReceiptPdf } from '../utils/documentPdf.ts';
import { buildPaymentReceiptWhatsAppMessage, openWhatsApp } from '../utils/whatsappShare.ts';
import { legacyCustomerKey } from '../utils/customerMigration.ts';

const StatCard: React.FC<{ label: string; value: string; icon: React.ReactElement; colorClass?: string }> = ({ label, value, icon, colorClass = 'text-text-primary' }) => (
    <div className="bg-bg-secondary p-4 rounded-xl shadow-lg border border-border-color flex items-center gap-4">
        <div className="p-3 bg-bg-tertiary rounded-lg text-brand-red">
            {icon}
        </div>
        <div>
            <p className="text-sm text-text-muted font-medium">{label}</p>
            <p className={`text-2xl font-bold ${colorClass}`}>{value}</p>
        </div>
    </div>
);

export const BankingPage: React.FC = () => {
    const { paymentVouchers, addPaymentVoucher, deletePaymentVoucher, transactions, expenses, purchases } = useAppData();
    const { customers, suppliers } = useMasterData();
    const { config, defaultFirm } = useConfig();
    const { addToast } = useToast();
    const { t, subtitle } = useTerminology();
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';
    
    const [voucherType, setVoucherType] = useState<'Receipt' | 'Payment' | null>(null);
    const [voucherPrefill, setVoucherPrefill] = useState<ReturnType<typeof consumeOpenVoucherFormRequest>>(null);
    const [voucherToDelete, setVoucherToDelete] = useState<PaymentVoucher | null>(null);
    const [searchQuery, setSearchQuery] = useState('');

    const applyVoucherFormIntent = useCallback(() => {
        const request = consumeOpenVoucherFormRequest();
        if (request) {
            setVoucherType(request.voucherType);
            setVoucherPrefill(request);
        }
    }, []);

    usePageIntent(applyVoucherFormIntent);

    // Calculate Balances
    const balances = useMemo(
        () => computeBalances(transactions, expenses, purchases, paymentVouchers),
        [transactions, expenses, purchases, paymentVouchers]
    );

    const sortedVouchers = useMemo(() => [...paymentVouchers].sort((a,b) => new Date(b.date).getTime() - new Date(a.date).getTime()), [paymentVouchers]);

    const resolvePartyContact = useCallback((v: PaymentVoucher) => {
        if (v.partyType === 'Supplier') {
            const sup = suppliers.find(s => s.id === v.partyId);
            return { phone: sup?.phone, address: sup?.address, gstin: sup?.gstin };
        }
        if (v.partyType === 'Customer') {
            const cust = customers.find(c =>
                c.id === v.partyId ||
                (v.partyId && legacyCustomerKey(c.name, c.phone) === v.partyId.toLowerCase().trim()),
            );
            return { phone: cust?.phone, address: cust?.address, gstin: cust?.gstin };
        }
        return {};
    }, [customers, suppliers]);

    const handleDownloadVoucherPdf = useCallback((v: PaymentVoucher) => {
        const firm = config.firms.find(f => f.id === v.firmId) || defaultFirm;
        const contact = resolvePartyContact(v);
        const generated = createPaymentReceiptPdf(v, firm, {
            partyPhone: contact.phone,
            partyAddress: contact.address,
            partyGstin: contact.gstin,
        });
        generated.pdf.save(generated.filename);
        addToast('Payment receipt PDF downloaded.', 'success');
    }, [config.firms, defaultFirm, resolvePartyContact, addToast]);

    const handlePrintVoucher = useCallback((v: PaymentVoucher) => {
        const firm = config.firms.find(f => f.id === v.firmId) || defaultFirm;
        const contact = resolvePartyContact(v);
        const generated = createPaymentReceiptPdf(v, firm, {
            partyPhone: contact.phone,
            partyAddress: contact.address,
            partyGstin: contact.gstin,
        });
        generated.pdf.autoPrint();
        const blobUrl = generated.pdf.output('bloburl');
        const win = window.open(String(blobUrl), '_blank', 'noopener,noreferrer');
        if (!win) {
            generated.pdf.save(generated.filename);
            addToast('Popup blocked — downloaded receipt PDF instead.', 'info');
        }
    }, [config.firms, defaultFirm, resolvePartyContact, addToast]);

    const handleShareVoucherWhatsApp = useCallback((v: PaymentVoucher) => {
        const firm = config.firms.find(f => f.id === v.firmId) || defaultFirm;
        const contact = resolvePartyContact(v);
        const message = buildPaymentReceiptWhatsAppMessage(v, firm, config.preferences.whatsappTemplates);
        openWhatsApp(contact.phone, message);
    }, [config.firms, config.preferences.whatsappTemplates, defaultFirm, resolvePartyContact]);

    const filteredVouchers = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return sortedVouchers;
        return sortedVouchers.filter(v =>
            v.partyName.toLowerCase().includes(q) ||
            v.method.toLowerCase().includes(q) ||
            (v.referenceNumber?.toLowerCase().includes(q) ?? false) ||
            (v.notes?.toLowerCase().includes(q) ?? false) ||
            (v.serviceJobId?.toLowerCase().includes(q) ?? false) ||
            v.type.toLowerCase().includes(q)
        );
    }, [sortedVouchers, searchQuery]);

    return (
        <div className="page-shell">
            <PageHeader title="Banking & Accounting">
                <button onClick={() => { setVoucherPrefill(null); setVoucherType('Receipt'); }} className="btn-success">
                    <IconPlus className="h-4 w-4" /> Receive Money
                </button>
                <button onClick={() => { setVoucherPrefill(null); setVoucherType('Payment'); }} className="btn-danger">
                    <IconPlus className="h-4 w-4" /> Make Payment
                </button>
            </PageHeader>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <StatCard 
                    label="Cash In Hand" 
                    value={`${defaultFirm?.financials.currencySymbol || '₹'}${balances.cashBalance.toLocaleString('en-IN')}`} 
                    icon={<IconWallet className="h-8 w-8"/>} 
                    colorClass={balances.cashBalance >= 0 ? 'text-positive' : 'text-negative'}
                />
                <StatCard 
                    label="Bank Balance (Total)" 
                    value={`${defaultFirm?.financials.currencySymbol || '₹'}${balances.bankBalance.toLocaleString('en-IN')}`} 
                    icon={<IconBuildingBank className="h-8 w-8"/>} 
                    colorClass={balances.bankBalance >= 0 ? 'text-info' : 'text-negative'}
                />
            </div>

            <div className="card-section">
                <div className="p-4 border-b border-border-color flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                        <h3 className="font-bold text-text-primary">{t('voucherRegister')}</h3>
                        <p className="text-xs text-text-muted mt-0.5">{subtitle('voucherRegister')}</p>
                    </div>
                    <SearchInput
                        value={searchQuery}
                        onChange={setSearchQuery}
                        placeholder="Search party, method, ref..."
                        className="w-full sm:w-auto sm:min-w-[14rem]"
                    />
                </div>
                <div className="table-wrap">
                    <table className="data-table">
                        <thead>
                            <tr>
                                <th scope="col">Date</th>
                                <th scope="col">Type</th>
                                <th scope="col">Party</th>
                                <th scope="col">Method / Ref</th>
                                <th scope="col" className="text-right">Debit (Out)</th>
                                <th scope="col" className="text-right">Credit (In)</th>
                                <th scope="col" className="text-center">Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredVouchers.length > 0 ? filteredVouchers.map(v => (
                                <tr key={v.id}>
                                    <td>{new Date(v.date).toLocaleDateString()}</td>
                                    <td>
                                        <span className={`badge ${v.type === 'Receipt' ? 'badge-green' : 'badge-red'}`}>
                                            {v.type}
                                        </span>
                                    </td>
                                    <td className="font-medium text-text-primary">
                                        <div>{v.partyName}</div>
                                        {v.voucherCategory === 'StandbyDeposit' && (
                                            <span className="inline-block mt-0.5 text-[11px] font-semibold px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
                                                Standby Deposit{v.serviceJobId ? ` · ${v.serviceJobId}` : ''}
                                            </span>
                                        )}
                                        {v.voucherCategory === 'StandbyDepositRefund' && (
                                            <span className="inline-block mt-0.5 text-[11px] font-semibold px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300">
                                                Deposit Refund{v.serviceJobId ? ` · ${v.serviceJobId}` : ''}
                                            </span>
                                        )}
                                        {v.voucherCategory === 'StandbyDepositApplied' && (
                                            <span className="inline-block mt-0.5 text-[11px] font-semibold px-1.5 py-0.5 rounded bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
                                                Deposit Applied{v.serviceJobId ? ` · ${v.serviceJobId}` : ''}
                                            </span>
                                        )}
                                        {v.allocations && v.allocations.length > 0 && (
                                            <div className="text-xs text-text-secondary mt-0.5">
                                                {formatVoucherAllocationSummary(v, currencySymbol)}
                                            </div>
                                        )}
                                        {v.notes && <div className="text-xs text-text-muted mt-0.5">{v.notes}</div>}
                                    </td>
                                    <td>
                                        {v.method}
                                        {v.referenceNumber && <div className="text-xs text-text-muted">{v.referenceNumber}</div>}
                                    </td>
                                    <td className="text-right font-mono text-negative">
                                        {v.type === 'Payment' ? v.amount.toFixed(2) : '-'}
                                    </td>
                                    <td className="text-right font-mono text-positive">
                                        {v.type === 'Receipt' ? v.amount.toFixed(2) : '-'}
                                    </td>
                                    <td className="text-center">
                                        <div className="inline-flex items-center justify-center gap-1">
                                            {v.type !== 'Contra' && (
                                                <>
                                                    <button
                                                        type="button"
                                                        onClick={() => handlePrintVoucher(v)}
                                                        className="btn-icon text-text-secondary hover:text-text-primary"
                                                        aria-label={`Print receipt for ${v.partyName}`}
                                                        title="Print receipt"
                                                    >
                                                        <IconPrint className="h-4 w-4" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleDownloadVoucherPdf(v)}
                                                        className="btn-icon text-text-secondary hover:text-text-primary"
                                                        aria-label={`Download PDF receipt for ${v.partyName}`}
                                                        title="Download PDF"
                                                    >
                                                        <IconDownload className="h-4 w-4" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleShareVoucherWhatsApp(v)}
                                                        className="px-2 py-0.5 text-[11px] font-semibold rounded bg-status-green-bg text-positive hover:opacity-80"
                                                        aria-label={`Share WhatsApp receipt with ${v.partyName}`}
                                                        title="Share on WhatsApp"
                                                    >
                                                        WA
                                                    </button>
                                                </>
                                            )}
                                            <button type="button" onClick={() => setVoucherToDelete(v)} className="btn-icon text-negative hover:opacity-80" aria-label="Delete voucher"><IconTrash/></button>
                                        </div>
                                    </td>
                                </tr>
                            )) : sortedVouchers.length === 0 ? (
                                <tr>
                                    <td colSpan={7} className="p-0">
                                        <EmptyState
                                            icon={<IconBuildingBank />}
                                            title="No Vouchers Recorded"
                                            message="Record customer receipts or supplier payments to keep cash and bank ledgers up to date."
                                            action={{
                                                label: 'Receive Money',
                                                onClick: () => { setVoucherPrefill(null); setVoucherType('Receipt'); },
                                            }}
                                            secondaryAction={{
                                                label: 'Make Payment',
                                                onClick: () => { setVoucherPrefill(null); setVoucherType('Payment'); },
                                            }}
                                        />
                                    </td>
                                </tr>
                            ) : (
                                <tr>
                                    <td colSpan={7} className="p-0">
                                        <EmptyState
                                            compact
                                            icon={<IconBuildingBank />}
                                            title="No matching vouchers"
                                            message="Try a different search term."
                                            action={{
                                                label: 'Clear Search',
                                                onClick: () => setSearchQuery(''),
                                            }}
                                        />
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {voucherType && (
                <VoucherForm
                    key={voucherPrefill?.intentId != null ? `intent-${voucherPrefill.intentId}` : `manual-${voucherType}`}
                    type={voucherType}
                    initialData={voucherPrefill ?? undefined}
                    onSave={voucher => addPaymentVoucher(voucher)}
                    onClose={() => { setVoucherType(null); setVoucherPrefill(null); }}
                />
            )}

            {voucherToDelete && (
                <ConfirmationModal
                    title="Delete Payment Voucher"
                    message={`Delete ${voucherToDelete.type.toLowerCase()} voucher for ${voucherToDelete.partyName} (${defaultFirm?.financials.currencySymbol || '₹'}${voucherToDelete.amount.toFixed(2)})? You can undo this within 10 seconds.`}
                    confirmText="Delete Voucher"
                    onConfirm={() => {
                        deletePaymentVoucher(voucherToDelete.id);
                        setVoucherToDelete(null);
                    }}
                    onCancel={() => setVoucherToDelete(null)}
                />
            )}
        </div>
    );
};
