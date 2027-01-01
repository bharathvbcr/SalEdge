import React, { useState, useMemo, useEffect } from 'react';
import { Customer, CustomerMaster, Transaction, ServiceJob, ServiceJobStatus, WarrantyLog, PaymentVoucher } from '../types.ts';
import { IconPrint, IconBox, IconTool, IconShieldCheck, IconSales, IconTrash, IconDownload, IconClock } from './icons.tsx';
import { Modal, ModalFooter, ModalHeader } from './Modal.tsx';
import { TabBar } from './TabBar.tsx';
import { FormField, FormInput } from './FormField.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { EmptyState } from './EmptyState.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { getWarrantyStatus as getWarrantyStatusFull } from '../utils/warrantyLookup.ts';
import {
    mergeWhatsAppTemplates,
    openWhatsApp,
    renderWhatsAppTemplate,
    shareFileOrDownload,
} from '../utils/whatsappShare.ts';
import { buildUpiPayLink } from '../utils/upiQr.ts';
import {
    buildCustomerKey,
    computeCustomerOverdueMeta,
    formatRelativeReminderTime,
    getLatestReminderForCustomer,
    isWithinCooldown,
} from '../utils/reminderLogs.ts';
import { computeCustomerStatement, getFinancialYearRange } from '../utils/partyLedger.ts';
import { api } from '../utils/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { escapeHtml } from '../utils/escapeHtml.ts';
import { createLedgerPdf } from '../utils/documentPdf.ts';
import { normalizeCustomerPhone } from '../utils/customerMigration.ts';
import { openingBalanceFields, todayIso } from '../utils/openingBalance.ts';
import { hasChargeAmount } from '../utils/serviceJobGuards.ts';

const StatCard: React.FC<{ label: string; value: string; color?: string }> = ({ label, value, color = 'text-text-primary' }) => (
    <div className="bg-bg-tertiary p-3 rounded-lg text-center">
        <p className="text-xs font-semibold text-text-muted uppercase tracking-wider">{label}</p>
        <p className={`text-xl font-bold ${color}`}>{value}</p>
    </div>
);

// Shared with WarrantyPage so both surfaces can never drift apart.
const getWarrantyStatus = (log: WarrantyLog): { text: string; className: string } => {
    const status = getWarrantyStatusFull(log);
    return { text: status.text, className: status.className };
};

export const CustomerDetailModal: React.FC<{
    customer: Customer;
    transactions: Transaction[];
    serviceJobs: ServiceJob[];
    warrantyLogs: WarrantyLog[];
    paymentVouchers?: PaymentVoucher[];
    onClose: () => void;
    onStartSale?: (customer: Customer) => void;
}> = ({ customer, transactions, serviceJobs, warrantyLogs, paymentVouchers = [], onClose, onStartSale }) => {
    const { config, defaultFirm } = useConfig();
    const { productTypes, customers, updateCustomer, deleteCustomer } = useMasterData();
    const { reminderLogs, logReminder } = useAppData();
    const { addToast } = useToast();
    const { userRole } = useAuth();
    const canExport = userRole === 'admin';
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';
    const [fromDate, setFromDate] = useState<string>('');
    const [toDate, setToDate] = useState<string>('');
    const [isDownloadingCsv, setIsDownloadingCsv] = useState(false);
    const [confirmReminderCooldown, setConfirmReminderCooldown] = useState(false);
    const [isSharingLedgerPdf, setIsSharingLedgerPdf] = useState(false);
    const latestReminder = useMemo(
        () => getLatestReminderForCustomer(reminderLogs, customer.id, buildCustomerKey(customer.name, customer.phone)),
        [reminderLogs, customer.id, customer.name, customer.phone]
    );
    const inReminderCooldown = isWithinCooldown(latestReminder);
    const overdueMeta = useMemo(
        () => computeCustomerOverdueMeta(customer, transactions),
        [customer, transactions]
    );
    const saleCategories = config.preferences.saleCategories ?? [];

    const [activeTab, setActiveTab] = useState<'transactions' | 'statement' | 'services' | 'warranty' | 'profile' | 'pricing'>('transactions');
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

    // Profile form state
    const [profileName, setProfileName] = useState(customer.name);
    const [profilePhone, setProfilePhone] = useState(customer.phone || '');
    const [profileAddress, setProfileAddress] = useState(customer.address || '');
    const [profileGstin, setProfileGstin] = useState(customer.gstin || '');
    const [profileVehicleNumber, setProfileVehicleNumber] = useState(customer.vehicleNumber || '');
    const [profileVehicleModel, setProfileVehicleModel] = useState(customer.vehicleModel || '');
    const [profileSaleCategory, setProfileSaleCategory] = useState(customer.saleCategory || '');
    const [profileNotes, setProfileNotes] = useState(customer.notes || '');
    const [phoneError, setPhoneError] = useState('');

    // Pricing & Credit form state
    const [creditLimit, setCreditLimit] = useState(customer.creditLimit?.toString() || '');
    const [defaultPaymentTermsDays, setDefaultPaymentTermsDays] = useState(customer.defaultPaymentTermsDays?.toString() ?? '');
    const [openingBalance, setOpeningBalance] = useState(customer.openingBalance?.toString() || '');
    const [openingBalanceDate, setOpeningBalanceDate] = useState(customer.openingBalanceDate || todayIso());
    const [customPrices, setCustomPrices] = useState<Record<string, string>>(() => {
        const map: Record<string, string> = {};
        customer.customPrices?.forEach(cp => { map[cp.productTypeId] = String(cp.price); });
        return map;
    });

    // Reset only when a different customer is opened: saving the profile tab must
    // not wipe unsaved edits on the pricing tab (and vice versa).
    useEffect(() => {
        setProfileName(customer.name);
        setProfilePhone(customer.phone || '');
        setProfileAddress(customer.address || '');
        setProfileGstin(customer.gstin || '');
        setProfileVehicleNumber(customer.vehicleNumber || '');
        setProfileVehicleModel(customer.vehicleModel || '');
        setProfileSaleCategory(customer.saleCategory || '');
        setProfileNotes(customer.notes || '');
        setCreditLimit(customer.creditLimit?.toString() || '');
        setDefaultPaymentTermsDays(customer.defaultPaymentTermsDays?.toString() ?? '');
        setOpeningBalance(customer.openingBalance?.toString() || '');
        setOpeningBalanceDate(customer.openingBalanceDate || todayIso());
        const map: Record<string, string> = {};
        customer.customPrices?.forEach(cp => { map[cp.productTypeId] = String(cp.price); });
        setCustomPrices(map);
        setPhoneError('');
    }, [customer.id]);

    const isProfileDirty = useMemo(() => (
        profileName.trim() !== customer.name ||
        normalizeCustomerPhone(profilePhone) !== normalizeCustomerPhone(customer.phone) ||
        profileAddress.trim() !== (customer.address || '') ||
        profileGstin.trim().toUpperCase() !== (customer.gstin || '') ||
        profileVehicleNumber.trim() !== (customer.vehicleNumber || '') ||
        profileVehicleModel.trim() !== (customer.vehicleModel || '') ||
        profileSaleCategory !== (customer.saleCategory || '') ||
        profileNotes.trim() !== (customer.notes || '')
    ), [
        profileName, profilePhone, profileAddress, profileGstin,
        profileVehicleNumber, profileVehicleModel, profileSaleCategory, profileNotes,
        customer,
    ]);

    const isPricingDirty = useMemo(() => {
        const initialCredit = customer.creditLimit?.toString() || '';
        if (creditLimit !== initialCredit) return true;
        const initialTerms = customer.defaultPaymentTermsDays?.toString() ?? '';
        if (defaultPaymentTermsDays.trim() !== initialTerms) return true;
        if (Number(openingBalance || 0) !== (customer.openingBalance ?? 0)) return true;
        if (Number(openingBalance || 0) !== 0 && openingBalanceDate !== (customer.openingBalanceDate || todayIso())) return true;
        const initialMap: Record<string, string> = {};
        customer.customPrices?.forEach(cp => { initialMap[cp.productTypeId] = String(cp.price); });
        const keys = new Set([...Object.keys(initialMap), ...Object.keys(customPrices)]);
        for (const key of keys) {
            if ((customPrices[key] || '') !== (initialMap[key] || '')) return true;
        }
        return false;
    }, [creditLimit, defaultPaymentTermsDays, openingBalance, openingBalanceDate, customPrices, customer]);

    const isDirty = isProfileDirty || isPricingDirty;

    const buildUpdatedMaster = (overrides: Partial<CustomerMaster>): CustomerMaster => ({
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        address: customer.address,
        gstin: customer.gstin,
        vehicleNumber: customer.vehicleNumber,
        vehicleModel: customer.vehicleModel,
        saleCategory: customer.saleCategory,
        creditLimit: customer.creditLimit,
        defaultPaymentTermsDays: customer.defaultPaymentTermsDays,
        openingBalance: customer.openingBalance,
        openingBalanceDate: customer.openingBalanceDate,
        customPrices: customer.customPrices,
        notes: customer.notes,
        createdAt: customer.createdAt,
        updatedAt: new Date().toISOString(),
        ...overrides,
    });

    const handleSaveProfile = (e: React.FormEvent) => {
        e.preventDefault();
        const trimmedName = profileName.trim();
        if (!trimmedName) {
            addToast('Customer name is required.', 'warning');
            return;
        }
        const normalizedPhone = normalizeCustomerPhone(profilePhone);
        if (normalizedPhone && !/^\d{10}$/.test(normalizedPhone)) {
            setPhoneError('Phone number must be 10 digits.');
            return;
        }
        if (normalizedPhone) {
            const duplicate = customers.find(c => c.id !== customer.id && normalizeCustomerPhone(c.phone) === normalizedPhone);
            if (duplicate) {
                setPhoneError(`Phone already assigned to ${duplicate.name}.`);
                return;
            }
        }
        setPhoneError('');
        updateCustomer(buildUpdatedMaster({
            name: trimmedName,
            phone: normalizedPhone,
            address: profileAddress.trim() || undefined,
            gstin: profileGstin.trim().toUpperCase() || undefined,
            vehicleNumber: profileVehicleNumber.trim() || undefined,
            vehicleModel: profileVehicleModel.trim() || undefined,
            saleCategory: profileSaleCategory || undefined,
            notes: profileNotes.trim() || undefined,
        }));
    };

    const handleSavePricing = () => {
        const trimmedTerms = defaultPaymentTermsDays.trim();
        const parsedTerms = trimmedTerms !== '' ? Number(trimmedTerms) : undefined;
        if (parsedTerms !== undefined && (!Number.isInteger(parsedTerms) || parsedTerms < 0)) {
            addToast('Default payment terms must be a whole number of days (0 or greater).', 'warning');
            return;
        }
        updateCustomer(buildUpdatedMaster({
            creditLimit: creditLimit ? Number(creditLimit) : undefined,
            defaultPaymentTermsDays: parsedTerms,
            ...openingBalanceFields(openingBalance, openingBalanceDate),
            customPrices: Object.entries(customPrices)
                .filter(([, v]) => v && Number(v) > 0)
                .map(([productTypeId, price]) => ({ productTypeId, price: Number(price) })),
        }));
    };

    const statement = useMemo(
        () =>
            computeCustomerStatement({
                customerId: customer.id,
                customerName: customer.name,
                customerPhone: customer.phone,
                openingBalance: customer.openingBalance,
                openingBalanceDate: customer.openingBalanceDate,
                transactions,
                paymentVouchers,
                from: fromDate || null,
                to: toDate || null,
                firmName: defaultFirm?.shopDetails.name,
                currencySymbol,
            }),
        [customer.id, customer.name, customer.phone, customer.openingBalance, customer.openingBalanceDate, transactions, paymentVouchers, fromDate, toDate, defaultFirm?.shopDetails.name, currencySymbol]
    );

    const applyStatementPreset = (preset: 'this_fy' | 'last_fy' | 'all') => {
        if (preset === 'all') {
            setFromDate('');
            setToDate('');
            return;
        }
        const range = getFinancialYearRange(preset === 'this_fy' ? 0 : -1);
        setFromDate(range.from);
        setToDate(range.to);
    };

    const handleDownloadCsv = async () => {
        setIsDownloadingCsv(true);
        try {
            await api.downloadPartyStatement({
                partyType: 'Customer',
                partyId: customer.id,
                format: 'csv',
                from: fromDate || undefined,
                to: toDate || undefined,
            });
            addToast('Customer statement (CSV) downloaded.', 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to download CSV statement.', 'error');
        } finally {
            setIsDownloadingCsv(false);
        }
    };

    const buildLedgerShareMessage = () => {
        const templates = mergeWhatsAppTemplates(config.preferences.whatsappTemplates);
        const currency = defaultFirm?.financials.currencySymbol || '₹';
        const amountDue = Math.max(0, customer.totalDue);
        const upiLink = buildUpiPayLink({
            upiId: defaultFirm?.financials.upiId,
            payeeName: defaultFirm?.shopDetails.name || 'SalEdge',
            amount: amountDue,
            note: `Account Ledger - ${customer.name}`,
            isQuotation: false,
        });
        return renderWhatsAppTemplate(templates.ledgerStatement, {
            customerName: customer.name,
            shopName: defaultFirm?.shopDetails.name || 'SalEdge',
            shopPhone: defaultFirm?.shopDetails.phone || '',
            date: new Date().toLocaleDateString('en-IN'),
            ledgerSummary: `${statement.entries.length} ledger entr${statement.entries.length === 1 ? 'y' : 'ies'} (${transactions.length} bill${transactions.length === 1 ? '' : 's'})`,
            amountDue: `${currency}${amountDue.toFixed(2)}`,
            totalAmount: `${currency}${customer.totalSpent.toFixed(2)}`,
            upiLink,
        });
    };

    const handleShareLedgerWhatsapp = () => {
        openWhatsApp(customer.phone, buildLedgerShareMessage());
    };

    const handleShareOrDownloadLedgerPdf = async () => {
        setIsSharingLedgerPdf(true);
        try {
            const ledgerRows = statement.openingBalance === 0 ? statement.entries : [
                { date: statement.from || statement.entries[0]?.date || new Date().toISOString(), description: 'Opening Balance b/f', debit: 0, credit: 0, balance: statement.openingBalance },
                ...statement.entries,
            ];
            const { pdf, file, filename } = createLedgerPdf(customer, ledgerRows, defaultFirm);
            const outcome = await shareFileOrDownload(
                file,
                `Account Ledger - ${customer.name}`,
                buildLedgerShareMessage(),
                () => pdf.save(filename)
            );
            if (outcome === 'downloaded') {
                addToast(`Saved ${filename}`, 'success');
            }
        } catch (err) {
            console.error('Ledger PDF failed:', err);
            addToast('Failed to generate ledger PDF.', 'error');
        } finally {
            setIsSharingLedgerPdf(false);
        }
    };

    const handleSendPaymentReminder = () => {
        if (customer.totalDue <= 0) return;
        if (inReminderCooldown && !confirmReminderCooldown) {
            setConfirmReminderCooldown(true);
            addToast(
                `Reminded ${formatRelativeReminderTime(latestReminder!.sentAt)} — click "Send Anyway" to message again.`,
                'warning'
            );
            return;
        }
        const templates = mergeWhatsAppTemplates(config.preferences.whatsappTemplates);
        const currency = defaultFirm?.financials.currencySymbol || '₹';
        const upiLink = buildUpiPayLink({
            upiId: defaultFirm?.financials.upiId,
            payeeName: defaultFirm?.shopDetails.name || 'SalEdge',
            amount: customer.totalDue,
            note: overdueMeta.oldestInvoiceNumber
                ? `Due ${overdueMeta.oldestInvoiceNumber}`
                : `Payment Due - ${customer.name}`,
            isQuotation: false,
        });
        const message = renderWhatsAppTemplate(templates.paymentReminder, {
            customerName: customer.name,
            shopName: defaultFirm?.shopDetails.name || 'SalEdge',
            shopPhone: defaultFirm?.shopDetails.phone || '',
            invoiceNumber: overdueMeta.oldestInvoiceNumber || 'Account Balance',
            date: new Date().toLocaleDateString('en-IN'),
            dueDate: overdueMeta.oldestDueDate ? new Date(overdueMeta.oldestDueDate).toLocaleDateString('en-IN') : 'Due',
            amountDue: `${currency}${customer.totalDue.toFixed(2)}`,
            totalAmount: `${currency}${customer.totalDue.toFixed(2)}`,
            overdueDays: overdueMeta.overdueDays > 0 ? `${overdueMeta.overdueDays} day${overdueMeta.overdueDays === 1 ? '' : 's'} overdue` : 'Due now',
            upiLink,
        });
        openWhatsApp(customer.phone, message);
        logReminder({
            customerId: customer.id,
            transactionId: overdueMeta.oldestDueTransactionId,
            amountDue: customer.totalDue,
            channel: 'whatsapp',
        });
        setConfirmReminderCooldown(false);
        addToast('WhatsApp launched and reminder logged (delivery not confirmed).', 'success');
    };

    const handlePrintStatement = () => {
        const printWindow = window.open('', '_blank');
        if (printWindow) {
            const periodLabel = statement.from || statement.to
                ? `${statement.from || 'Beginning'} to ${statement.to || 'Present'}`
                : 'All Time';
            const html = `
                <html>
                <head>
                    <title>Statement - ${escapeHtml(customer.name)}</title>
                    <style>
                        body { font-family: sans-serif; padding: 20px; }
                        table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 12px; }
                        th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
                        th { background-color: #f2f2f2; }
                        .text-right { text-align: right; }
                        .header { text-align: center; margin-bottom: 30px; }
                    </style>
                </head>
                <body>
                    <div class="header">
                        <h2>${escapeHtml(defaultFirm?.shopDetails.name)}</h2>
                        <p>${escapeHtml(defaultFirm?.shopDetails.address)}</p>
                        <h3>Statement of Account</h3>
                    </div>
                    <div>
                        <p><strong>Customer:</strong> ${escapeHtml(customer.name)}</p>
                        <p><strong>Phone:</strong> ${escapeHtml(customer.phone || '—')}</p>
                        ${customer.gstin ? `<p><strong>GSTIN:</strong> ${escapeHtml(customer.gstin)}</p>` : ''}
                        <p><strong>Period:</strong> ${periodLabel}</p>
                    </div>
                    <table>
                        <thead>
                            <tr>
                                <th>Date</th>
                                <th>Description</th>
                                <th class="text-right">Debit</th>
                                <th class="text-right">Credit</th>
                                <th class="text-right">Balance</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr>
                                <td>${statement.from ? new Date(statement.from).toLocaleDateString() : '-'}</td>
                                <td><em>Opening Balance b/f</em></td>
                                <td class="text-right">-</td>
                                <td class="text-right">-</td>
                                <td class="text-right"><strong>${statement.openingBalance.toFixed(2)}</strong></td>
                            </tr>
                            ${statement.entries.map(row => `
                                <tr>
                                    <td>${new Date(row.date).toLocaleDateString()}</td>
                                    <td>${escapeHtml(row.description)}</td>
                                    <td class="text-right">${row.debit > 0 ? row.debit.toFixed(2) : '-'}</td>
                                    <td class="text-right">${row.credit > 0 ? row.credit.toFixed(2) : '-'}</td>
                                    <td class="text-right"><strong>${row.balance.toFixed(2)}</strong></td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                    <div style="margin-top: 20px; text-align: right;">
                        <p><strong>Closing Balance: ${escapeHtml(currencySymbol)} ${statement.closingBalance.toFixed(2)}</strong></p>
                    </div>
                </body>
                </html>
            `;
            printWindow.document.write(html);
            printWindow.document.close();
            printWindow.onload = () => printWindow.print();
        }
    };

    return (
        <>
            <Modal
                onClose={onClose}
                size="xl"
                ariaLabel={`Customer: ${customer.name}`}
                isDirty={isDirty}
                dirtyTitle="Discard Customer Edits?"
                dirtyMessage="You have unsaved changes to this customer's profile or pricing. Discard them?"
            >
                <ModalHeader
                    title={customer.name}
                    subtitle={[customer.phone || 'No phone', customer.gstin ? `GSTIN: ${customer.gstin}` : null].filter(Boolean).join(' · ')}
                    onClose={onClose}
                />

                <div className="p-6 grid grid-cols-2 md:grid-cols-4 gap-4 border-b border-border-color">
                    <StatCard label="Total Spent" value={`${defaultFirm?.financials.currencySymbol || '₹'}${customer.totalSpent.toLocaleString('en-IN')}`} color="text-green-500" />
                    <StatCard label="Total Due" value={`${defaultFirm?.financials.currencySymbol || '₹'}${customer.totalDue.toLocaleString('en-IN')}`} color={customer.totalDue > 0 ? 'text-red-500' : 'text-text-primary'} />
                    <StatCard label="Transactions" value={customer.transactionIds.length.toString()} />
                    <StatCard label="Service Jobs" value={customer.serviceJobIds.length.toString()} />
                </div>

                <div className="flex-1 overflow-y-auto p-6 space-y-4">
                    <TabBar
                        tabs={[
                            { id: 'transactions' as const, label: `Transactions (${transactions.length})` },
                            { id: 'statement' as const, label: 'Statement (Ledger)' },
                            { id: 'services' as const, label: `Service Jobs (${serviceJobs.length})` },
                            { id: 'warranty' as const, label: `Warranties (${warrantyLogs.length})` },
                            { id: 'profile' as const, label: 'Profile' },
                            { id: 'pricing' as const, label: 'Pricing & Credit' },
                        ]}
                        activeTab={activeTab}
                        onChange={setActiveTab}
                        ariaLabel="Customer details"
                        className="overflow-x-auto"
                    />
                    
                    {activeTab === 'transactions' && (
                        <div className="space-y-2">
                            {transactions.length > 0 ? [...transactions].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()).map(t => {
                                const firm = config.firms.find(f => f.id === t.firmId);
                                return (
                                    <div key={t.id} className="p-3 bg-bg-tertiary rounded-lg flex justify-between items-center">
                                        <div>
                                            <div className="flex items-center gap-2 mb-1">
                                                <p className="font-mono text-xs text-text-muted">{t.invoiceNumber || t.id}</p>
                                                {t.saleCategory && (
                                                    <span className="px-1.5 py-0.5 bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200 text-[10px] rounded-full">{t.saleCategory}</span>
                                                )}
                                            </div>
                                            <p className="font-medium text-text-primary line-clamp-1">{t.items.map(i => i.name).join(', ')}</p>
                                            {(t.vehicleNumber || t.vehicleModel) && (
                                                <p className="text-xs text-text-muted mt-0.5">{[t.vehicleModel, t.vehicleNumber].filter(Boolean).join(' · ')}</p>
                                            )}
                                        </div>
                                        <div className="text-right">
                                            <p className="font-semibold text-text-primary">{firm?.financials.currencySymbol || '₹'}{t.total.toLocaleString()}</p>
                                            <p className="text-xs text-text-muted">{new Date(t.date).toLocaleDateString()}</p>
                                        </div>
                                    </div>
                                );
                            }) : (
                                <EmptyState icon={<IconBox />} title="No Transactions" message="This customer has no sales or returns on record." />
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
                                        <button type="button" onClick={() => applyStatementPreset('this_fy')} className="btn-secondary text-xs py-1.5 px-2.5">
                                            This FY
                                        </button>
                                        <button type="button" onClick={() => applyStatementPreset('last_fy')} className="btn-secondary text-xs py-1.5 px-2.5">
                                            Last FY
                                        </button>
                                        <button type="button" onClick={() => applyStatementPreset('all')} className="btn-secondary text-xs py-1.5 px-2.5">
                                            All Time
                                        </button>
                                    </div>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    {canExport && (
                                        <button type="button" onClick={() => void handleDownloadCsv()} disabled={isDownloadingCsv} className="btn-secondary btn-sm disabled:opacity-50">
                                            <IconDownload className="h-4 w-4" /> {isDownloadingCsv ? 'Downloading...' : 'CSV'}
                                        </button>
                                    )}
                                    <button type="button" onClick={handleShareLedgerWhatsapp} className="btn-success btn-sm">
                                        Share Ledger (WhatsApp)
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleShareOrDownloadLedgerPdf}
                                        disabled={isSharingLedgerPdf}
                                        className="btn-secondary btn-sm disabled:opacity-50"
                                    >
                                        <IconDownload className="h-4 w-4" /> {isSharingLedgerPdf ? 'Preparing...' : 'Share / Download PDF'}
                                    </button>
                                    <button onClick={handlePrintStatement} className="btn-secondary btn-sm text-blue-600">
                                        <IconPrint className="h-4 w-4" /> Print Statement
                                    </button>
                                </div>
                            </div>
                            <div className="overflow-x-auto border border-border-color rounded-lg">
                                <table className="w-full text-sm text-left">
                                    <thead className="bg-bg-tertiary text-text-muted text-xs uppercase font-semibold">
                                        <tr>
                                            <th className="p-3">Date</th>
                                            <th className="p-3">Description</th>
                                            <th className="p-3 text-right">Debit</th>
                                            <th className="p-3 text-right">Credit</th>
                                            <th className="p-3 text-right">Balance</th>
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
                                        {statement.entries.length > 0 ? statement.entries.map((row, idx) => (
                                            <tr key={`${row.ref || idx}-${idx}`} className="hover:bg-bg-tertiary/50">
                                                <td className="p-3 whitespace-nowrap">{new Date(row.date).toLocaleDateString('en-IN')}</td>
                                                <td className="p-3">{row.description}</td>
                                                <td className="p-3 text-right font-mono">{row.debit > 0 ? row.debit.toFixed(2) : '-'}</td>
                                                <td className="p-3 text-right font-mono text-green-600">{row.credit > 0 ? row.credit.toFixed(2) : '-'}</td>
                                                <td className="p-3 text-right font-mono font-bold">{row.balance.toFixed(2)}</td>
                                            </tr>
                                        )) : (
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
                                            <td className="p-3 text-right font-mono">{statement.totalDebit.toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono text-green-600">{statement.totalCredit.toFixed(2)}</td>
                                            <td className="p-3 text-right font-mono">{currencySymbol}{statement.closingBalance.toFixed(2)}</td>
                                        </tr>
                                    </tfoot>
                                </table>
                            </div>
                        </div>
                    )}

                    {activeTab === 'services' && (
                        <div className="space-y-2">
                            {serviceJobs.length > 0 ? [...serviceJobs].sort((a, b) => new Date(b.receivedDate).getTime() - new Date(a.receivedDate).getTime()).map(j => (
                                <div key={j.id} className="p-3 bg-bg-tertiary rounded-lg flex justify-between items-center">
                                    <div>
                                        <p className="font-mono text-xs text-text-muted">{j.id}</p>
                                        <p className="font-medium text-text-primary line-clamp-1">{j.issueDescription}</p>
                                    </div>
                                    <div className="text-right">
                                        <p className="font-semibold text-text-primary">{hasChargeAmount(j.chargeAmount) ? `${defaultFirm?.financials.currencySymbol || '₹'}${j.chargeAmount.toLocaleString()}` : 'N/A'}</p>
                                        <p className={`px-2 py-0.5 text-xs font-bold rounded-full inline-block mt-1 ${
                                            j.status === ServiceJobStatus.DELIVERED ? 'bg-status-green-bg text-status-green-text' :
                                            j.status === ServiceJobStatus.COMPLETED ? 'bg-status-blue-bg text-status-blue-text' :
                                            'bg-status-yellow-bg text-status-yellow-text'
                                        }`}>{j.status}</p>
                                    </div>
                                </div>
                            )) : (
                                <EmptyState icon={<IconTool />} title="No Service Jobs" message="No repair or service jobs linked to this customer." />
                            )}
                        </div>
                    )}

                    {activeTab === 'warranty' && (
                        <div className="space-y-2">
                            {warrantyLogs.length > 0 ? [...warrantyLogs].sort((a, b) => new Date(b.saleDate).getTime() - new Date(a.saleDate).getTime()).map(w => {
                                const status = getWarrantyStatus(w);
                                return (
                                    <div key={w.id} className="p-3 bg-bg-tertiary rounded-lg">
                                        <div className="flex justify-between items-start">
                                            <div>
                                                <p className="font-medium text-text-primary">{w.productName}</p>
                                                <p className="font-mono text-xs text-text-muted">SN: {w.serialNumber}</p>
                                                {(w.saleCategory || w.vehicleNumber) && (
                                                    <p className="text-xs text-text-muted mt-0.5">
                                                        {[w.saleCategory, w.vehicleModel, w.vehicleNumber].filter(Boolean).join(' · ')}
                                                    </p>
                                                )}
                                            </div>
                                            <span className={`px-2 py-1 text-xs font-bold rounded-full ${status.className}`}>
                                                {status.text}
                                            </span>
                                        </div>
                                        <div className="grid grid-cols-3 gap-2 text-xs mt-2 pt-2 border-t border-border-color/50">
                                            <div><span className="text-text-muted">Sale:</span> {new Date(w.saleDate).toLocaleDateString()}</div>
                                            <div><span className="text-text-muted">Guarantee End:</span> {new Date(w.guaranteeEndDate).toLocaleDateString()}</div>
                                            <div><span className="text-text-muted">Warranty End:</span> {new Date(w.warrantyEndDate).toLocaleDateString()}</div>
                                        </div>
                                    </div>
                                );
                            }) : (
                                <EmptyState icon={<IconShieldCheck />} title="No Warranty Records" message="Warranty logs appear when items with serial numbers are sold." />
                            )}
                        </div>
                    )}

                    {activeTab === 'profile' && (
                        <form onSubmit={handleSaveProfile} className="space-y-4 max-w-2xl">
                            <p className="text-xs text-text-muted">
                                Updating contact details here updates the master customer record while keeping all linked sales, service jobs, warranties, and vouchers attached. Historical printed invoices preserve the snapshot recorded at the time of sale.
                            </p>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-name">
                                        Customer Name <span className="text-red-500">*</span>
                                    </label>
                                    <input
                                        id="edit-cust-name"
                                        type="text"
                                        value={profileName}
                                        onChange={e => setProfileName(e.target.value)}
                                        className="form-input"
                                        required
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-phone">
                                        Phone Number (10 digits)
                                    </label>
                                    <input
                                        id="edit-cust-phone"
                                        type="tel"
                                        value={profilePhone}
                                        onChange={e => {
                                            setProfilePhone(e.target.value);
                                            if (phoneError) setPhoneError('');
                                        }}
                                        className={`form-input ${phoneError ? 'has-error' : ''}`}
                                        placeholder="10-digit mobile"
                                        maxLength={15}
                                    />
                                    {phoneError && <p className="text-xs text-red-500 mt-1">{phoneError}</p>}
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-gstin">
                                        GSTIN
                                    </label>
                                    <input
                                        id="edit-cust-gstin"
                                        type="text"
                                        value={profileGstin}
                                        onChange={e => setProfileGstin(e.target.value.toUpperCase())}
                                        className="form-input uppercase"
                                        placeholder="15-character GSTIN"
                                        maxLength={15}
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-cat">
                                        Default Category
                                    </label>
                                    <select
                                        id="edit-cust-cat"
                                        value={profileSaleCategory}
                                        onChange={e => setProfileSaleCategory(e.target.value)}
                                        className="form-input"
                                    >
                                        <option value="">Select Category</option>
                                        {saleCategories.map(cat => (
                                            <option key={cat} value={cat}>{cat}</option>
                                        ))}
                                    </select>
                                </div>
                            </div>

                            <div>
                                <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-address">
                                    Billing Address
                                </label>
                                <textarea
                                    id="edit-cust-address"
                                    value={profileAddress}
                                    onChange={e => setProfileAddress(e.target.value)}
                                    className="form-input"
                                    rows={2}
                                    placeholder="Billing address..."
                                />
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-vno">
                                        Vehicle / Equipment Number
                                    </label>
                                    <input
                                        id="edit-cust-vno"
                                        type="text"
                                        value={profileVehicleNumber}
                                        onChange={e => setProfileVehicleNumber(e.target.value)}
                                        className="form-input"
                                        placeholder="e.g. DL-01-AB-1234"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-vmodel">
                                        Vehicle / Model
                                    </label>
                                    <input
                                        id="edit-cust-vmodel"
                                        type="text"
                                        value={profileVehicleModel}
                                        onChange={e => setProfileVehicleModel(e.target.value)}
                                        className="form-input"
                                        placeholder="e.g. Maruti Swift"
                                    />
                                </div>
                            </div>

                            <div>
                                <label className="block text-xs font-medium text-text-muted mb-1" htmlFor="edit-cust-notes">
                                    Notes
                                </label>
                                <textarea
                                    id="edit-cust-notes"
                                    value={profileNotes}
                                    onChange={e => setProfileNotes(e.target.value)}
                                    className="form-input"
                                    rows={2}
                                    placeholder="Notes..."
                                />
                            </div>

                            <div className="flex items-center justify-between pt-2">
                                <button type="submit" className="btn-primary text-sm" disabled={!isProfileDirty}>
                                    Save Profile
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setShowDeleteConfirm(true)}
                                    className="btn-secondary text-sm text-negative flex items-center gap-1"
                                >
                                    <IconTrash className="h-4 w-4" /> Delete Customer
                                </button>
                            </div>
                        </form>
                    )}

                    {activeTab === 'pricing' && (
                        <div className="space-y-4 max-w-lg">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <FormField
                                    label="Credit Limit (₹)"
                                    labelClassName="text-sm font-semibold text-text-primary"
                                    hint="Sales on credit will warn when this limit is exceeded."
                                >
                                    <FormInput
                                        type="number"
                                        value={creditLimit}
                                        onChange={e => setCreditLimit(e.target.value)}
                                        className="form-input"
                                        placeholder="Leave empty for no limit"
                                    />
                                </FormField>
                                <FormField
                                    label="Default Payment Terms (Days)"
                                    labelClassName="text-sm font-semibold text-text-primary"
                                    hint="Auto-fills due date on credit sales (0 = due on receipt)."
                                >
                                    <FormInput
                                        type="number"
                                        min="0"
                                        step="1"
                                        value={defaultPaymentTermsDays}
                                        onChange={e => setDefaultPaymentTermsDays(e.target.value)}
                                        className="form-input"
                                        placeholder="e.g. 15"
                                    />
                                </FormField>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <FormField
                                    label="Opening Balance (₹)"
                                    labelClassName="text-sm font-semibold text-text-primary"
                                    hint="Positive: customer owes you. Negative: advance held."
                                >
                                    <FormInput
                                        type="number"
                                        step="0.01"
                                        value={openingBalance}
                                        onChange={e => setOpeningBalance(e.target.value)}
                                        className="form-input"
                                        placeholder="0"
                                    />
                                </FormField>
                                <FormField
                                    label="Opening Balance Date"
                                    labelClassName="text-sm font-semibold text-text-primary"
                                >
                                    <FormInput
                                        type="date"
                                        value={openingBalanceDate}
                                        onChange={e => setOpeningBalanceDate(e.target.value)}
                                        className="form-input"
                                    />
                                </FormField>
                            </div>
                            <div>
                                <h4 className="text-sm font-bold text-text-primary mb-2">Custom Product Prices</h4>
                                <div className="space-y-2 max-h-60 overflow-y-auto">
                                    {productTypes.map(pt => (
                                        <div key={pt.id} className="flex items-center gap-2">
                                            <span className="text-sm flex-1 truncate">{pt.brandName} {pt.name}</span>
                                            <input
                                                type="number"
                                                value={customPrices[pt.id] || ''}
                                                onChange={e => setCustomPrices(prev => ({ ...prev, [pt.id]: e.target.value }))}
                                                className="form-input w-28 text-right"
                                                placeholder="MRP"
                                            />
                                        </div>
                                    ))}
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={handleSavePricing}
                                className="btn-primary text-sm"
                                disabled={!isPricingDirty}
                            >
                                Save Customer Profile
                            </button>
                        </div>
                    )}
                </div>
                <ModalFooter className="flex-wrap">
                    {onStartSale && (
                        <button
                            type="button"
                            onClick={() => onStartSale(customer)}
                            className="btn-primary flex items-center gap-2"
                        >
                            <IconSales className="h-4 w-4" /> Start Sale
                        </button>
                    )}
                    {customer.totalDue > 0 && (
                        <button
                            type="button"
                            onClick={handleSendPaymentReminder}
                            className={confirmReminderCooldown ? 'btn-warning' : 'btn-success'}
                            title={
                                latestReminder
                                    ? `WhatsApp launched ${new Date(latestReminder.sentAt).toLocaleString()} (delivery not confirmed)`
                                    : 'Send WhatsApp payment reminder with UPI link'
                            }
                        >
                            {confirmReminderCooldown
                                ? 'Send Reminder Anyway'
                                : latestReminder
                                    ? <span className="inline-flex items-center gap-1.5"><IconClock className="h-4 w-4" /> Remind ({formatRelativeReminderTime(latestReminder.sentAt)})</span>
                                    : 'WhatsApp Reminder'}
                        </button>
                    )}
                    {customer.phone && (
                        <a href={`tel:${customer.phone}`} className="btn-secondary">Call</a>
                    )}
                    <button type="button" onClick={onClose} className="btn-secondary ml-auto">Close</button>
                </ModalFooter>
            </Modal>

            {showDeleteConfirm && (
                <ConfirmationModal
                    title="Delete Customer"
                    message={
                        transactions.length > 0 || serviceJobs.length > 0
                            ? `Delete ${customer.name} from the customer directory? Historical invoices (${transactions.length}) and service jobs (${serviceJobs.length}) will keep their recorded snapshot details.`
                            : `Delete ${customer.name} from the customer directory? This cannot be undone.`
                    }
                    confirmText="Delete Customer"
                    onConfirm={() => {
                        deleteCustomer(customer.id);
                        setShowDeleteConfirm(false);
                        onClose();
                    }}
                    onCancel={() => setShowDeleteConfirm(false)}
                />
            )}
        </>
    );
};
