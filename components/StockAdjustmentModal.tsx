import React, { useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { InventoryItem, ProductType } from '../types.ts';
import { useAppData } from '../context/AppDataContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { isSerialTrackedItem } from '../utils/serialNumbers.ts';
import { createStockAdjustmentSchema, StockAdjustmentFormValues } from '../utils/formSchemas.ts';

interface StockAdjustmentModalProps {
    item: InventoryItem;
    productType: ProductType;
    onClose: () => void;
}

export const StockAdjustmentModal: React.FC<StockAdjustmentModalProps> = ({ item, productType, onClose }) => {
    const { adjustStock } = useAppData();
    const serialTracked = isSerialTrackedItem(item);
    const schema = useMemo(() => createStockAdjustmentSchema(serialTracked), [serialTracked]);

    const {
        register,
        handleSubmit,
        formState: { errors, isDirty },
    } = useForm<StockAdjustmentFormValues>({
        resolver: zodResolver(schema),
        mode: 'onBlur',
        defaultValues: {
            newQuantity: item.stock.toString(),
            reason: '',
        },
    });

    const onValid = async (values: StockAdjustmentFormValues) => {
        const qty = parseInt(values.newQuantity, 10);
        if (await adjustStock(item.id, qty, values.reason.trim())) onClose();
    };

    return (
        <Modal
            onClose={onClose}
            size="md"
            ariaLabel="Adjust Stock"
            isDirty={isDirty}
            dirtyTitle="Discard Stock Adjustment?"
            dirtyMessage="You have unsaved stock quantity or reason changes. Closing will discard them."
        >
            <ModalHeader title="Adjust Stock" onClose={onClose} />
            <form onSubmit={handleSubmit(onValid)} className="p-6 space-y-4" noValidate>
                <div>
                    <p className="font-bold text-text-primary">{productType.brandName} {productType.name}</p>
                    {item.serialNumber && (
                        <p className="text-sm font-mono text-text-muted mt-1">Serial: {item.serialNumber}</p>
                    )}
                    <p className="text-sm text-text-secondary">Current Stock: {item.stock}</p>
                </div>
                <FormField label="New Stock Quantity" required error={errors.newQuantity?.message}>
                    {serialTracked ? (
                        <FormSelect {...register('newQuantity')} className="form-input">
                            <option value="1">1 — In stock</option>
                            <option value="0">0 — Sold / missing</option>
                        </FormSelect>
                    ) : (
                        <FormInput
                            type="number"
                            {...register('newQuantity')}
                            className="form-input"
                            min="0"
                        />
                    )}
                </FormField>
                <FormField label="Reason for Adjustment" required error={errors.reason?.message}>
                    <FormInput
                        type="text"
                        {...register('reason')}
                        className="form-input"
                        placeholder="e.g., Stock count correction, Damaged item"
                    />
                </FormField>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                        <button type="submit" className="btn-primary">Save Adjustment</button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
