import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { PaymentVoucher } from '../types.ts';
import { IconChevronDown } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormSelect, FormTextarea } from './FormField.tsx';
import { resolveParty } from '../utils/aiActions.ts';
import { voucherFormSchema, VoucherFormValues } from '../utils/formSchemas.ts';
import type { VoucherFormPrefill } from '../utils/pageActions.ts';

export const VoucherForm: React.FC<{
    type: 'Receipt' | 'Payment';
    initialData?: VoucherFormPrefill;
    /** Returns false when the voucher was rejected, which keeps the form open. */
    onSave: (voucher: Omit<PaymentVoucher, 'id'>) => boolean;
    onClose: () => void;
}> = ({ type, initialData, onSave, onClose }) => {
    const { suppliers, customers } = useMasterData();
    const { config } = useConfig();
    const { transactions } = useAppData();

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
        reset(defaultValues);
        // Only a new intent may refill the form: background data syncs must not wipe what the user has typed.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [initialData?.intentId]);

    // Prefilled (assistant) vouchers count as unsaved work too.
    const isDirty = isFormDirty || Boolean(initialData);
    const watchedPartyType = watch('partyType');
    const watchedPartyId = watch('partyId');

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

    const onValid = (values: VoucherFormValues) => {
        const saved = onSave({
            date: values.date,
            firmId: values.firmId,
            partyType: values.partyType as NonNullable<PaymentVoucher['partyType']>,
            partyId: values.partyId,
            partyName: values.partyName,
            type,
            amount: Number(values.amount),
            method: values.method as PaymentVoucher['method'],
            referenceNumber: values.referenceNumber.trim(),
            notes: values.notes.trim(),
        });
        if (saved) onClose();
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

    return (
        <Modal
            onClose={onClose}
            size="md"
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
                    <FormInput type="number" {...register('amount')} className="form-input text-lg font-bold" placeholder="0.00" min="1" step="0.01" />
                </FormField>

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
                        <button type="submit" className={type === 'Receipt' ? 'btn-success' : 'btn-danger'}>
                            Save {type}
                        </button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
