import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { PaymentVoucher, VoucherAllocation } from '../types.ts';
import { IconCheckCircle, IconChevronDown, IconDownload, IconPrint } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormSelect, FormTextarea } from './FormField.tsx';
import { resolveParty } from '../utils/aiActions.ts';
import { voucherFormSchema, VoucherFormValues } from '../utils/formSchemas.ts';
import type { VoucherFormPrefill } from '../utils/pageActions.ts';
import { roundPaise } from '../indianGST.ts';
import { legacyCustomerKey } from '../utils/customerMigration.ts';
import {
    autoAllocateFifo,
    formatVoucherAllocationSummary,
    getOpenBillsForParty,
} from '../utils/voucherAllocations.ts';
import { createPaymentReceiptPdf } from '../utils/documentPdf.ts';
import { buildPaymentReceiptWhatsAppMessage, openWhatsApp } from '../utils/whatsappShare.ts';

export const VoucherForm: React.FC<{
    type: 'Receipt' | 'Payment';
    initialData?: VoucherFormPrefill;
    /** Returns the saved voucher (or null/false when rejected, which keeps the form open). */
    onSave: (voucher: Omit<PaymentVoucher, 'id'>) => Promise<PaymentVoucher | null> | PaymentVoucher | null | boolean;
    onClose: () => void;
}> = ({ type, initialData, onSave, onClose }) => {
    const { suppliers, customers } = useMasterData();
    const { config, defaultFirm } = useConfig();
    const { transactions, purchases, paymentVouchers } = useAppData();
    const { addToast } = useToast();

    const partyType = initialData?.partyType ?? (type === 'Receipt' ? 'Customer' : 'Supplier');
    const resolvedParty = useMemo(() => {
        if (!initialData?.partyName && !initialData?.partyId) return null;
        const result = resolveParty(partyType, initialData.partyName ?? '', suppliers, transactions, initialData.partyId, customers);
        return result.status === 'matched' ? result.party : null;
    }, [initialData?.partyId, initialData?.partyName, partyType, suppliers, transactions, customers]);

    const [searchTerm, setSearchTerm] = useState(() => {
        if (resolvedParty) return resolvedParty.partyName;
        return initialData?.partyName ?? '';
    });
    const [showSuggestions, setShowSuggestions] = useState(false);
    const [billAllocations, setBillAllocations] = useState<Record<string, string>>({});
    const [remainderType, setRemainderType] = useState<'On Account' | 'Advance'>('On Account');
    const [allocationError, setAllocationError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);
    const [savedVoucher, setSavedVoucher] = useState<PaymentVoucher | null>(null);
    const searchWrapperRef = useRef<HTMLDivElement>(null);
    const partyInputRef = useRef<HTMLInputElement>(null);

    const customerList = useMemo(() => {
        const unique = new Map<string, { id?: string; name: string; phone: string }>();
        const seenLegacyKeys = new Set<string>();
        customers.forEach(c => {
            unique.set(c.id, { id: c.id, name: c.name, phone: c.phone || '' });
            seenLegacyKeys.add(`${c.name.trim().toLowerCase()}|${(c.phone || '').trim()}`);
        });
        transactions.forEach(t => {
            if (t.customerName && t.customerName !== 'Walk-in') {
                if (t.customerId && unique.has(t.customerId)) return;
                const legacyKey = `${t.customerName.trim().toLowerCase()}|${(t.customerPhone || '').trim()}`;
                if (seenLegacyKeys.has(legacyKey)) return;
                const key = t.customerId || `${t.customerName}|${t.customerPhone || ''}`;
                if (!unique.has(key)) {
                    unique.set(key, { id: t.customerId, name: t.customerName, phone: t.customerPhone || '' });
                }
            }
        });
        return Array.from(unique.values());
    }, [customers, transactions]);

    const defaultValues: VoucherFormValues = {
        date: initialData?.date ?? new Date().toISOString().split('T')[0],
        firmId: config.preferences.defaultFirmId,
        partyType,
        partyId: resolvedParty?.partyId ?? '',
        partyName: resolvedParty?.partyName ?? initialData?.partyName ?? '',
        amount: initialData?.amount != null ? String(initialData.amount) : '',
        method: (initialData?.method ?? 'Cash') as VoucherFormValues['method'],
        referenceNumber: initialData?.referenceNumber ?? '',
        notes: initialData?.notes ?? '',
    };
    const {
        register,
        handleSubmit,
        reset,
        watch,
        setValue,
        formState: { errors, isDirty: isFormDirty },
    } = useForm<VoucherFormValues>({
        resolver: zodResolver(voucherFormSchema),
        mode: 'onBlur',
        defaultValues,
    });

    useEffect(() => {
        if (initialData?.intentId == null) return;
        setSearchTerm(resolvedParty?.partyName ?? initialData.partyName ?? '');
        setBillAllocations({});
        setAllocationError(null);
        setSavedVoucher(null);
        reset(defaultValues);
        // Only a new intent may refill the form: background data syncs must not wipe what the user has typed.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [initialData?.intentId]);

    // Prefilled (assistant/modal) vouchers count as unsaved work until saved.
    const isDirty = !savedVoucher && (isFormDirty || Boolean(initialData));
    const watchedPartyType = watch('partyType');
    const watchedPartyId = watch('partyId');
    const watchedAmount = watch('amount');
    const watchedFirmId = watch('firmId');

    const activeFirm = useMemo(
        () => config.firms.find(f => f.id === (savedVoucher?.firmId || watchedFirmId)) || defaultFirm,
        [config.firms, savedVoucher?.firmId, watchedFirmId, defaultFirm],
    );
    const currencySymbol = activeFirm?.financials.currencySymbol || '₹';

    const selectedCustomerMaster = useMemo(() => {
        if (watchedPartyType !== 'Customer' || !watchedPartyId) return undefined;
        return customers.find(c =>
            c.id === watchedPartyId ||
            legacyCustomerKey(c.name, c.phone) === watchedPartyId.toLowerCase().trim(),
        );
    }, [watchedPartyType, watchedPartyId, customers]);

    const selectedSupplierMaster = useMemo(() => {
        if (watchedPartyType !== 'Supplier' || !watchedPartyId) return undefined;
        return suppliers.find(s => s.id === watchedPartyId);
    }, [watchedPartyType, watchedPartyId, suppliers]);

    const openBills = useMemo(() => {
        if (!watchedPartyId) return [];
        const canAllocate =
            (type === 'Receipt' && watchedPartyType === 'Customer') ||
            (type === 'Payment' && watchedPartyType === 'Supplier');
        if (!canAllocate) return [];
        return getOpenBillsForParty({
            partyType: watchedPartyType,
            partyId: watchedPartyId,
            customerLegacyKey: selectedCustomerMaster
                ? legacyCustomerKey(selectedCustomerMaster.name, selectedCustomerMaster.phone)
                : undefined,
            transactions,
            purchases,
            paymentVouchers,
        });
    }, [type, watchedPartyType, watchedPartyId, selectedCustomerMaster, transactions, purchases, paymentVouchers]);

    // Reset manual allocations when switching parties
    useEffect(() => {
        setBillAllocations({});
        setAllocationError(null);
    }, [watchedPartyId, watchedPartyType]);

    const numericVoucherAmount = useMemo(() => {
        const parsed = Number(watchedAmount);
        return Number.isFinite(parsed) && parsed > 0 ? roundPaise(parsed) : 0;
    }, [watchedAmount]);

    const allocatedToBills = useMemo(() => {
        let sum = 0;
        for (const bill of openBills) {
            const val = Number(billAllocations[bill.billId] || 0);
            if (Number.isFinite(val) && val > 0) sum += val;
        }
        return roundPaise(sum);
    }, [openBills, billAllocations]);

    const unallocatedAmount = useMemo(
        () => roundPaise(numericVoucherAmount - allocatedToBills),
        [numericVoucherAmount, allocatedToBills],
    );

    const totalOpenDue = useMemo(
        () => roundPaise(openBills.reduce((sum, b) => sum + b.remainingBalance, 0)),
        [openBills],
    );

    const handleAutoFillFifo = () => {
        if (openBills.length === 0) return;
        let targetAmount = numericVoucherAmount;
        if (targetAmount <= 0 && totalOpenDue > 0) {
            targetAmount = totalOpenDue;
            setValue('amount', String(totalOpenDue), { shouldValidate: true, shouldDirty: true });
        }
        const auto = autoAllocateFifo(targetAmount, openBills, remainderType);
        const nextMap: Record<string, string> = {};
        for (const alloc of auto) {
            if (alloc.type === 'Against Bill' && alloc.billId) {
                nextMap[alloc.billId] = String(alloc.amount);
            }
        }
        setBillAllocations(nextMap);
        setAllocationError(null);
    };

    const handleClearAllocations = () => {
        setBillAllocations({});
        setAllocationError(null);
    };

    const handleBillAllocationChange = (billId: string, rawValue: string) => {
        setBillAllocations(prev => ({ ...prev, [billId]: rawValue }));
        setAllocationError(null);
    };

    const handleFillSingleBill = (billId: string, remaining: number) => {
        const currentBillVal = Number(billAllocations[billId] || 0);
        const otherAllocated = roundPaise(allocatedToBills - (Number.isFinite(currentBillVal) && currentBillVal > 0 ? currentBillVal : 0));
        const availableFromVoucher = numericVoucherAmount > 0 ? Math.max(0, roundPaise(numericVoucherAmount - otherAllocated)) : remaining;
        const fill = numericVoucherAmount > 0 ? roundPaise(Math.min(remaining, availableFromVoucher)) : remaining;
        setBillAllocations(prev => ({ ...prev, [billId]: fill > 0 ? String(fill) : '' }));
        if (numericVoucherAmount <= 0 && fill > 0) {
            setValue('amount', String(roundPaise(otherAllocated + fill)), { shouldValidate: true, shouldDirty: true });
        }
        setAllocationError(null);
    };

    const filteredParties = useMemo(() => {
        const query = searchTerm.toLowerCase();
        if (watchedPartyType === 'Supplier') {
            return suppliers.filter(s => s.name.toLowerCase().includes(query));
        }
        return customerList.filter(c =>
            c.name.toLowerCase().includes(query) ||
            (c.phone && c.phone.includes(query)),
        );
    }, [searchTerm, watchedPartyType, suppliers, customerList]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (searchWrapperRef.current && !searchWrapperRef.current.contains(event.target as Node)) {
                setShowSuggestions(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const onValid = async (values: VoucherFormValues) => {
        const voucherAmount = roundPaise(Number(values.amount));
        const allocations: VoucherAllocation[] = [];
        let billsSum = 0;

        for (const bill of openBills) {
            const raw = (billAllocations[bill.billId] || '').trim();
            if (!raw) continue;
            const amt = roundPaise(Number(raw));
            if (!Number.isFinite(amt) || amt < 0) {
                setAllocationError(`Enter a valid allocation amount for bill #${bill.billNumber}.`);
                return;
            }
            if (amt === 0) continue;
            if (amt > bill.remainingBalance + 0.005) {
                setAllocationError(
                    `Allocation for #${bill.billNumber} (${currencySymbol}${amt.toFixed(2)}) exceeds remaining balance (${currencySymbol}${bill.remainingBalance.toFixed(2)}).`,
                );
                return;
            }
            billsSum = roundPaise(billsSum + amt);
            allocations.push({
                type: 'Against Bill',
                billType: bill.billType,
                billId: bill.billId,
                billNumber: bill.billNumber,
                amount: amt,
            });
        }

        if (billsSum > voucherAmount + 0.005) {
            setAllocationError(
                `Allocated total (${currencySymbol}${billsSum.toFixed(2)}) exceeds voucher amount (${currencySymbol}${voucherAmount.toFixed(2)}).`,
            );
            return;
        }

        const leftover = roundPaise(voucherAmount - billsSum);
        if (leftover > 0.005 && (allocations.length > 0 || remainderType === 'Advance')) {
            allocations.push({
                type: remainderType,
                amount: leftover,
            });
        }

        setAllocationError(null);
        setIsSaving(true);
        try {
            const result = await onSave({
                date: values.date,
                firmId: values.firmId,
                partyType: values.partyType as NonNullable<PaymentVoucher['partyType']>,
                partyId: values.partyId,
                partyName: values.partyName,
                type,
                amount: voucherAmount,
                method: values.method as PaymentVoucher['method'],
                referenceNumber: values.referenceNumber.trim() || undefined,
                notes: values.notes.trim() || undefined,
                ...(allocations.length > 0 ? { allocations } : {}),
            });
            if (!result) return;
            if (typeof result === 'object') {
                setSavedVoucher(result);
            } else {
                onClose();
            }
        } finally {
            setIsSaving(false);
        }
    };

    const onInvalid = (fieldErrors: typeof errors) => {
        if (fieldErrors.partyId && !fieldErrors.date && !fieldErrors.firmId) {
            partyInputRef.current?.focus();
        }
    };

    const handleSelectParty = (party: { id?: string; name: string; phone?: string }) => {
        if (watchedPartyType === 'Supplier') {
            setValue('partyId', party.id!, { shouldValidate: true, shouldDirty: true });
            setValue('partyName', party.name);
            setSearchTerm(party.name);
        } else {
            setValue('partyId', party.id || `${party.name}|${party.phone ?? ''}`, { shouldValidate: true, shouldDirty: true });
            setValue('partyName', party.name);
            setSearchTerm(party.phone ? `${party.name} (${party.phone})` : party.name);
        }
        setShowSuggestions(false);
    };

    const partyError =
        errors.partyId?.message ||
        (!watchedPartyId && searchTerm && !showSuggestions
            ? `Please select a valid ${watchedPartyType.toLowerCase()} from the list.`
            : undefined);

    const resolvedPartyPhone = savedVoucher?.partyType === 'Supplier'
        ? selectedSupplierMaster?.phone
        : selectedCustomerMaster?.phone;

    const resolvedPartyAddress = savedVoucher?.partyType === 'Supplier'
        ? selectedSupplierMaster?.address
        : selectedCustomerMaster?.address;

    const resolvedPartyGstin = savedVoucher?.partyType === 'Supplier'
        ? selectedSupplierMaster?.gstin
        : selectedCustomerMaster?.gstin;

    const handleDownloadSavedPdf = () => {
        if (!savedVoucher) return;
        const generated = createPaymentReceiptPdf(savedVoucher, activeFirm, {
            partyPhone: resolvedPartyPhone,
            partyAddress: resolvedPartyAddress,
            partyGstin: resolvedPartyGstin,
        });
        generated.pdf.save(generated.filename);
        addToast('Payment receipt PDF downloaded.', 'success');
    };

    const handlePrintSavedReceipt = () => {
        if (!savedVoucher) return;
        const generated = createPaymentReceiptPdf(savedVoucher, activeFirm, {
            partyPhone: resolvedPartyPhone,
            partyAddress: resolvedPartyAddress,
            partyGstin: resolvedPartyGstin,
        });
        generated.pdf.autoPrint();
        const blobUrl = generated.pdf.output('bloburl');
        const win = window.open(String(blobUrl), '_blank', 'noopener,noreferrer');
        if (!win) {
            generated.pdf.save(generated.filename);
            addToast('Popup blocked — downloaded receipt PDF instead.', 'info');
        }
    };

    const handleShareSavedWhatsApp = () => {
        if (!savedVoucher) return;
        const message = buildPaymentReceiptWhatsAppMessage(
            savedVoucher,
            activeFirm,
            config.preferences.whatsappTemplates,
        );
        openWhatsApp(resolvedPartyPhone, message);
    };

    if (savedVoucher) {
        return (
            <Modal
                onClose={onClose}
                size="md"
                ariaLabel={`${savedVoucher.type} Saved`}
            >
                <ModalHeader
                    title={savedVoucher.type === 'Receipt' ? 'Receipt Recorded' : 'Payment Recorded'}
                    onClose={onClose}
                />
                <div className="p-6 space-y-4">
                    <div className="flex items-start gap-3 p-4 rounded-xl bg-status-green-bg/40 border border-status-green-text/20">
                        <IconCheckCircle className="h-6 w-6 text-positive shrink-0 mt-0.5" />
                        <div className="min-w-0">
                            <p className="font-bold text-text-primary">
                                {currencySymbol}{savedVoucher.amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })} {savedVoucher.type === 'Receipt' ? 'received from' : 'paid to'} {savedVoucher.partyName}
                            </p>
                            <p className="text-xs text-text-muted mt-1">
                                Voucher #{savedVoucher.id} · {savedVoucher.method}
                                {savedVoucher.referenceNumber ? ` · Ref: ${savedVoucher.referenceNumber}` : ''}
                            </p>
                            <p className="text-xs text-text-secondary mt-1.5">
                                <span className="font-semibold">Settlement:</span> {formatVoucherAllocationSummary(savedVoucher, currencySymbol)}
                            </p>
                        </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <button
                            type="button"
                            onClick={handlePrintSavedReceipt}
                            className="btn-secondary flex items-center justify-center gap-2"
                        >
                            <IconPrint className="h-4 w-4" /> Print Receipt
                        </button>
                        <button
                            type="button"
                            onClick={handleDownloadSavedPdf}
                            className="btn-secondary flex items-center justify-center gap-2"
                        >
                            <IconDownload className="h-4 w-4" /> Download PDF
                        </button>
                        <button
                            type="button"
                            onClick={handleShareSavedWhatsApp}
                            className="btn-success flex items-center justify-center gap-2"
                        >
                            WhatsApp Receipt
                        </button>
                    </div>
                </div>
                <ModalFooter>
                    <button type="button" onClick={onClose} className="btn-primary ml-auto">
                        Done
                    </button>
                </ModalFooter>
            </Modal>
        );
    }

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel={type === 'Receipt' ? 'Receive Payment' : 'Make Payment'}
            isDirty={isDirty}
            dirtyTitle={`Discard ${type}?`}
            dirtyMessage={`You have unsaved ${type.toLowerCase()} details. Closing will discard them.`}
        >
            <ModalHeader title={type === 'Receipt' ? 'Receive Payment (Money In)' : 'Make Payment (Money Out)'} onClose={onClose} />
            <form onSubmit={handleSubmit(onValid, onInvalid)} className="p-6 space-y-4" noValidate>
                <input type="hidden" {...register('partyId')} />
                <div className="grid grid-cols-2 gap-4">
                    <FormField
                        label="Date"
                        required
                        labelClassName="text-xs font-medium text-text-muted"
                        error={errors.date?.message}
                    >
                        <FormInput type="date" {...register('date')} className="form-input" />
                    </FormField>
                    <FormField
                        label="Firm"
                        labelClassName="text-xs font-medium text-text-muted"
                        error={errors.firmId?.message}
                    >
                        <FormSelect {...register('firmId')} className="form-input">
                            {config.firms.map(f => <option key={f.id} value={f.id}>{f.shopDetails.name}</option>)}
                        </FormSelect>
                    </FormField>
                </div>

                <div ref={searchWrapperRef} className="relative">
                    <FormField
                        label={watchedPartyType}
                        required
                        labelClassName="text-xs font-medium text-text-muted"
                        error={partyError}
                    >
                        <div className="relative">
                            <FormInput
                                ref={partyInputRef}
                                type="text"
                                placeholder={`Search ${watchedPartyType}...`}
                                value={searchTerm}
                                onChange={(e) => {
                                    setSearchTerm(e.target.value);
                                    setShowSuggestions(true);
                                    if (watchedPartyId) {
                                        setValue('partyId', '');
                                        setValue('partyName', '');
                                    }
                                }}
                                onFocus={() => setShowSuggestions(true)}
                                className={`form-input pr-8 ${!watchedPartyId && searchTerm ? 'border-yellow-500' : ''}`}
                                autoComplete="off"
                            />
                            <IconChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 h-4 w-4 text-text-muted pointer-events-none" />
                        </div>
                    </FormField>

                    {showSuggestions && (
                        <ul className="absolute z-10 w-full bg-bg-secondary border border-border-color rounded-md mt-1 max-h-48 overflow-y-auto shadow-xl">
                            {filteredParties.length > 0 ? (
                                filteredParties.map((party) => {
                                    const partyId = 'id' in party ? (party as { id?: string }).id : undefined;
                                    const partyPhone = 'phone' in party ? (party as { phone?: string }).phone : undefined;
                                    const key = watchedPartyType === 'Supplier'
                                        ? (partyId ?? party.name)
                                        : (partyId ?? `${party.name}|${partyPhone ?? ''}`);
                                    const display = watchedPartyType === 'Supplier'
                                        ? party.name
                                        : (partyPhone ? `${party.name} (${partyPhone})` : party.name);
                                    return (
                                        <li key={key}>
                                            <button
                                                type="button"
                                                onClick={() => handleSelectParty(party as { id?: string; name: string; phone?: string })}
                                                className="w-full text-left px-4 py-2 hover:bg-bg-tertiary cursor-pointer text-sm text-text-primary"
                                            >
                                                {display}
                                            </button>
                                        </li>
                                    );
                                })
                            ) : (
                                <li className="px-4 py-2 text-sm text-text-muted italic">
                                    No {watchedPartyType.toLowerCase()}s found.
                                </li>
                            )}
                        </ul>
                    )}
                </div>

                <FormField
                    label="Amount"
                    required
                    labelClassName="text-xs font-medium text-text-muted"
                    error={errors.amount?.message}
                >
                    <FormInput type="number" {...register('amount')} className="form-input text-lg font-bold" placeholder="0.00" min="0.01" step="0.01" />
                </FormField>

                {/* Bill-by-Bill Settlement Section */}
                {watchedPartyId && (
                    <div className="rounded-xl border border-border-color bg-bg-tertiary/40 p-3.5 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                                <h4 className="text-xs font-bold uppercase tracking-wider text-text-primary">
                                    Bill-by-Bill Allocation
                                </h4>
                                <p className="text-xs text-text-muted">
                                    {openBills.length > 0
                                        ? `${openBills.length} open ${openBills.length === 1 ? 'bill' : 'bills'} · Total due ${currencySymbol}${totalOpenDue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`
                                        : 'No open due bills for this party. Payment will be recorded as Advance or On Account.'}
                                </p>
                            </div>
                            {openBills.length > 0 && (
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        onClick={handleAutoFillFifo}
                                        className="btn-secondary text-xs py-1 px-2.5"
                                    >
                                        Auto-Fill FIFO
                                    </button>
                                    {allocatedToBills > 0 && (
                                        <button
                                            type="button"
                                            onClick={handleClearAllocations}
                                            className="btn-secondary text-xs py-1 px-2.5"
                                        >
                                            Clear
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>

                        {openBills.length > 0 && (
                            <div className="max-h-52 overflow-y-auto rounded-lg border border-border-color bg-bg-secondary">
                                <table className="w-full text-xs">
                                    <thead className="bg-bg-tertiary text-text-muted uppercase sticky top-0">
                                        <tr>
                                            <th scope="col" className="text-left px-2.5 py-1.5">Bill #</th>
                                            <th scope="col" className="text-left px-2 py-1.5">Date</th>
                                            <th scope="col" className="text-right px-2 py-1.5">Remaining</th>
                                            <th scope="col" className="text-right px-2.5 py-1.5 w-36">Allocate</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border-color">
                                        {openBills.map(bill => {
                                            const val = billAllocations[bill.billId] ?? '';
                                            const numVal = Number(val || 0);
                                            const overBill = Number.isFinite(numVal) && numVal > bill.remainingBalance + 0.005;
                                            return (
                                                <tr key={bill.billId}>
                                                    <td className="px-2.5 py-1.5 font-mono font-semibold text-text-primary">
                                                        {bill.billNumber}
                                                    </td>
                                                    <td className="px-2 py-1.5 text-text-muted whitespace-nowrap">
                                                        {new Date(bill.date).toLocaleDateString('en-IN')}
                                                    </td>
                                                    <td className="px-2 py-1.5 text-right font-mono text-text-primary">
                                                        {currencySymbol}{bill.remainingBalance.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                                    </td>
                                                    <td className="px-2.5 py-1.5">
                                                        <div className="flex items-center justify-end gap-1">
                                                            <input
                                                                type="number"
                                                                aria-label={`Allocate amount for bill ${bill.billNumber}`}
                                                                value={val}
                                                                onChange={e => handleBillAllocationChange(bill.billId, e.target.value)}
                                                                min="0"
                                                                max={bill.remainingBalance}
                                                                step="0.01"
                                                                placeholder="0.00"
                                                                className={`form-input py-1 px-2 text-right font-mono text-xs w-24 ${overBill ? 'border-red-500' : ''}`}
                                                            />
                                                            <button
                                                                type="button"
                                                                onClick={() => handleFillSingleBill(bill.billId, bill.remainingBalance)}
                                                                className="text-[11px] font-semibold px-1.5 py-1 rounded bg-bg-tertiary hover:bg-border-color text-text-primary"
                                                                aria-label={`Fill remaining balance for bill ${bill.billNumber}`}
                                                            >
                                                                Full
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        )}

                        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs">
                            <div className="flex flex-wrap items-center gap-4">
                                <span>
                                    <span className="text-text-muted">Allocated:</span>{' '}
                                    <span className="font-mono font-bold text-text-primary">
                                        {currencySymbol}{allocatedToBills.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                    </span>
                                </span>
                                <span>
                                    <span className="text-text-muted">Unallocated:</span>{' '}
                                    <span className={`font-mono font-bold ${unallocatedAmount < -0.005 ? 'text-negative' : 'text-text-primary'}`}>
                                        {currencySymbol}{unallocatedAmount.toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                                    </span>
                                </span>
                            </div>

                            {(unallocatedAmount > 0.005 || openBills.length === 0) && (
                                <label className="flex items-center gap-2 text-text-muted">
                                    <span>Treat remainder as:</span>
                                    <select
                                        value={remainderType}
                                        onChange={e => setRemainderType(e.target.value as 'On Account' | 'Advance')}
                                        className="form-input py-1 px-2 text-xs w-auto"
                                    >
                                        <option value="On Account">On Account</option>
                                        <option value="Advance">Advance</option>
                                    </select>
                                </label>
                            )}
                        </div>

                        {allocationError && (
                            <p className="text-xs text-negative font-medium" role="alert">{allocationError}</p>
                        )}
                    </div>
                )}

                <div className="grid grid-cols-2 gap-4">
                    <FormField
                        label="Method"
                        labelClassName="text-xs font-medium text-text-muted"
                        error={errors.method?.message}
                    >
                        <FormSelect {...register('method')} className="form-input">
                            <option value="Cash">Cash</option>
                            <option value="Bank Transfer">Bank Transfer</option>
                            <option value="UPI">UPI</option>
                            <option value="Card">Card</option>
                            <option value="Cheque">Cheque</option>
                        </FormSelect>
                    </FormField>
                    <FormField
                        label="Ref No. (Optional)"
                        labelClassName="text-xs font-medium text-text-muted"
                        error={errors.referenceNumber?.message}
                    >
                        <FormInput type="text" {...register('referenceNumber')} className="form-input" placeholder="Cheque/Txn ID" />
                    </FormField>
                </div>

                <FormField
                    label="Notes"
                    labelClassName="text-xs font-medium text-text-muted"
                    error={errors.notes?.message}
                >
                    <FormTextarea {...register('notes')} className="form-input" rows={2} placeholder="e.g. Advance payment, Settling Oct bill" />
                </FormField>

                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} />
                        <button type="submit" disabled={isSaving} className={type === 'Receipt' ? 'btn-success' : 'btn-danger'}>
                            {isSaving ? 'Saving...' : `Save ${type}`}
                        </button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
