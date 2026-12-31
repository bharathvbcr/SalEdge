import React, { useState } from 'react';
import { ServiceJob } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { FormField } from './FormField.tsx';
import { validateChargeAmount } from '../utils/serviceJobValidation.ts';

interface SetChargeModalProps {
    job: ServiceJob;
    onClose: () => void;
    onUpdate: (updatedJob: ServiceJob) => void;
}

export const SetChargeModal: React.FC<SetChargeModalProps> = ({ job, onClose, onUpdate }) => {
    const { defaultFirm } = useConfig();
    const [charge, setCharge] = useState(
        job.chargeAmount !== undefined && job.chargeAmount !== null ? String(job.chargeAmount) : ''
    );
    const [notes, setNotes] = useState(job.notes || '');
    const [chargeError, setChargeError] = useState<string | undefined>(undefined);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const validation = validateChargeAmount(charge, { required: true });
        if (!validation.valid || validation.value === undefined) {
            setChargeError(validation.error || 'Please enter a valid charge amount.');
            return;
        }
        setChargeError(undefined);
        onUpdate({
            ...job,
            chargeAmount: validation.value,
            notes: notes,
        });
        onClose();
    };

    return (
        <Modal onClose={onClose} size="md" ariaLabel="Set Service Charge">
            <ModalHeader title={`Set Service Charge — ${job.id}`} onClose={onClose} />
            <form onSubmit={handleSubmit} noValidate className="p-6 space-y-4">
                <FormField
                    label={`Charge Amount (${defaultFirm?.financials.currencySymbol || '₹'})`}
                    required
                    error={chargeError}
                >
                    <input
                        type="number"
                        min="0"
                        step="any"
                        value={charge}
                        onChange={e => {
                            setCharge(e.target.value);
                            if (chargeError) setChargeError(undefined);
                        }}
                        className="form-input"
                        placeholder="e.g., 500 (or 0 for warranty)"
                        required
                    />
                </FormField>
                <FormField label="Notes (Optional)">
                    <textarea
                        value={notes}
                        onChange={e => setNotes(e.target.value)}
                        rows={3}
                        placeholder="e.g., Battery fluid topped up."
                        className="form-input"
                    />
                </FormField>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
                        <button type="submit" className="btn-primary">Save</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
