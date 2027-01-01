import React from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { ServiceJob } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormTextarea } from './FormField.tsx';
import { setChargeSchema, SetChargeFormValues } from '../utils/formSchemas.ts';
import { hasChargeAmount } from '../utils/serviceJobGuards.ts';

interface SetChargeModalProps {
    job: ServiceJob;
    onClose: () => void;
    onUpdate: (updatedJob: ServiceJob) => void;
}

export const SetChargeModal: React.FC<SetChargeModalProps> = ({ job, onClose, onUpdate }) => {
    const { defaultFirm } = useConfig();
    const {
        register,
        handleSubmit,
        formState: { errors, isDirty },
    } = useForm<SetChargeFormValues>({
        resolver: zodResolver(setChargeSchema),
        mode: 'onBlur',
        defaultValues: {
            chargeAmount: job.chargeAmount != null ? String(job.chargeAmount) : '',
            notes: job.notes || '',
        },
    });

    const onValid = (values: SetChargeFormValues) => {
        const parsedCharge = Number(values.chargeAmount);
        if (!hasChargeAmount(parsedCharge)) return;
        onUpdate({
            ...job,
            chargeAmount: parsedCharge,
            notes: values.notes,
        });
        onClose();
    };

    return (
        <Modal
            onClose={onClose}
            size="md"
            ariaLabel="Set Service Charge"
            isDirty={isDirty}
            dirtyTitle="Discard Service Charge?"
            dirtyMessage="You have unsaved charge amount or notes. Closing will discard them."
        >
            <ModalHeader title={`Set Service Charge — ${job.id}`} onClose={onClose} />
            <form onSubmit={handleSubmit(onValid)} className="p-6 space-y-4" noValidate>
                <FormField
                    label={`Charge Amount (${defaultFirm?.financials.currencySymbol || '₹'})`}
                    required
                    error={errors.chargeAmount?.message}
                >
                    <FormInput
                        type="number"
                        {...register('chargeAmount')}
                        className="form-input"
                        placeholder="e.g., 500 (or 0 for warranty)"
                        min="0"
                        step="0.01"
                    />
                </FormField>
                <FormField label="Notes (Optional)" error={errors.notes?.message}>
                    <FormTextarea
                        {...register('notes')}
                        rows={3}
                        placeholder="e.g., Battery fluid topped up."
                        className="form-input"
                    />
                </FormField>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                        <button type="submit" className="btn-primary">Save</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
