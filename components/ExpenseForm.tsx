import React, { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Expense, PaymentMethod } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { expenseFormSchema, ExpenseFormValues } from '../utils/formSchemas.ts';
import type { ExpenseFormPrefill } from '../utils/pageActions.ts';

interface ExpenseFormProps {
    expense?: Expense | null;
    initialData?: ExpenseFormPrefill;
    onSave: (data: Omit<Expense, 'id'> | Expense) => void;
    onClose: () => void;
}

function toDateInputValue(date?: string): string {
    if (date) {
        const parsed = new Date(date);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed.toISOString().split('T')[0];
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    }
    return new Date().toISOString().split('T')[0];
}

export const ExpenseForm: React.FC<ExpenseFormProps> = ({ expense, initialData, onSave, onClose }) => {
    const { defaultFirm } = useConfig();

    const defaultValues: ExpenseFormValues = {
        date: toDateInputValue(expense?.date ?? initialData?.date),
        category: (expense?.category || initialData?.category || 'Other') as ExpenseFormValues['category'],
        description: expense?.description || initialData?.description || '',
        amount: expense?.amount != null ? String(expense.amount) : initialData?.amount != null ? String(initialData.amount) : '',
        method: (expense?.method || initialData?.method || 'Cash') as ExpenseFormValues['method'],
    };
    const {
        register,
        handleSubmit,
        reset,
        formState: { errors, isDirty },
    } = useForm<ExpenseFormValues>({
        resolver: zodResolver(expenseFormSchema),
        mode: 'onBlur',
        defaultValues,
    });

    useEffect(() => {
        if (initialData?.intentId == null) return;
        reset(defaultValues);
        // Only a new intent may refill the form: background data syncs must not wipe what the user has typed.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [initialData?.intentId]);

    const onValid = (values: ExpenseFormValues) => {
        const saveData = {
            date: new Date(values.date).toISOString(),
            category: values.category as Expense['category'],
            description: values.description.trim(),
            amount: Number(values.amount),
            method: values.method as PaymentMethod,
        };
        onSave(expense ? { ...saveData, id: expense.id } : saveData);
    };

    const categories: Expense['category'][] = ['Rent', 'Salaries', 'Utilities', 'Marketing', 'Supplies', 'Other'];
    const paymentMethods: PaymentMethod[] = ['Cash', 'UPI', 'Card', 'Bank Transfer'];

    return (
        <Modal
            onClose={onClose}
            size="md"
            ariaLabel={expense ? 'Edit Expense' : 'Log New Expense'}
            isDirty={isDirty}
            dirtyTitle={expense ? 'Discard Expense Changes?' : 'Discard New Expense?'}
            dirtyMessage="You have unsaved expense details. Closing will discard them."
        >
            <ModalHeader title={expense ? 'Edit Expense' : 'Log New Expense'} onClose={onClose} />
            <form onSubmit={handleSubmit(onValid)} className="p-6 space-y-4" noValidate>
                <div className="grid grid-cols-2 gap-4">
                    <FormField label="Date" required error={errors.date?.message}>
                        <FormInput type="date" {...register('date')} className="form-input" />
                    </FormField>
                    <FormField label="Category" required error={errors.category?.message}>
                        <FormSelect {...register('category')} className="form-input">
                            {categories.map(c => <option key={c} value={c}>{c}</option>)}
                        </FormSelect>
                    </FormField>
                </div>
                <FormField label="Description" required error={errors.description?.message}>
                    <FormInput type="text" placeholder="e.g., Monthly Shop Rent" {...register('description')} className="form-input" />
                </FormField>
                <FormField label={`Amount (${defaultFirm?.financials.currencySymbol || '₹'})`} required error={errors.amount?.message}>
                    <FormInput type="number" placeholder="0.00" {...register('amount')} className="form-input" min="0" step="0.01" />
                </FormField>
                <FormField label="Payment Method" required error={errors.method?.message}>
                    <FormSelect {...register('method')} className="form-input">
                        {paymentMethods.map(m => <option key={m} value={m}>{m}</option>)}
                    </FormSelect>
                </FormField>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                        <button type="submit" className="btn-primary">Save Expense</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
