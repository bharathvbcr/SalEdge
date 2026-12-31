import React, { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { ProductType } from '../../types.ts';
import { getProductName } from '../../utils/inventoryLookup.ts';
import { IconPlus, IconX } from '../icons.tsx';
import { useOverlayDialog } from '../../hooks/useOverlayDialog.ts';
import { FormField, FormInput, FormSelect } from '../FormField.tsx';
import { mobileNewModelSchema, MobileNewModelFormValues } from '../../utils/formSchemas.ts';

export interface NewModelDraft {
    brandName: string;
    name: string;
    category: string;
    capacity: string;
    voltage: string;
}

interface MobileModelPickerSheetProps {
    serial: string;
    productTypes: ProductType[];
    categories: string[];
    onSelect: (productId: string) => void;
    onCreateModel: (data: Omit<ProductType, 'id'>) => void;
    onClose: () => void;
}

export const MobileModelPickerSheet: React.FC<MobileModelPickerSheetProps> = ({
    serial,
    productTypes,
    categories,
    onSelect,
    onCreateModel,
    onClose,
}) => {
    const [search, setSearch] = useState('');
    const { dialogProps } = useOverlayDialog<HTMLDivElement>({
        isOpen: true,
        onClose,
        ariaLabel: 'Select product model',
        lockScroll: true,
    });
    const [showNewForm, setShowNewForm] = useState(productTypes.length === 0);

    const {
        register,
        handleSubmit,
        formState: { errors },
    } = useForm<MobileNewModelFormValues>({
        resolver: zodResolver(mobileNewModelSchema),
        mode: 'onBlur',
        defaultValues: {
            brandName: '',
            name: '',
            category: categories[0] ?? 'Other',
            capacity: '',
            voltage: '12V',
        },
    });

    useEffect(() => {
        if (productTypes.length === 0) setShowNewForm(true);
    }, [productTypes.length]);

    const filtered = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return productTypes;
        return productTypes.filter(pt => getProductName(pt).toLowerCase().includes(q));
    }, [productTypes, search]);

    const onValid = (values: MobileNewModelFormValues) => {
        onCreateModel({
            brandName: values.brandName.trim(),
            name: values.name.trim(),
            category: values.category,
            specifications: {
                capacity: values.capacity.trim(),
                voltage: values.voltage.trim() || '12V',
                technology: 'Tubular',
                cRating: 'C20',
            },
            lowStockThreshold: 5,
        });
    };

    return (
        <div className="fixed inset-0 z-50 flex flex-col justify-end md:hidden">
            <button type="button" className="absolute inset-0 bg-black/50" onClick={onClose} aria-label="Close" tabIndex={-1} />
            <div
                {...dialogProps}
                className="relative bg-bg-secondary rounded-t-2xl border-t border-border-color shadow-2xl max-h-[85vh] flex flex-col safe-bottom animate-slide-up"
            >
                <div className="flex items-start justify-between gap-3 p-4 border-b border-border-color">
                    <div className="min-w-0">
                        <h3 className="font-bold text-text-primary">Which model?</h3>
                        <p className="text-xs text-text-muted mt-0.5">
                            Serial · {productTypes.length === 0 ? 'No models yet — create one' : `${productTypes.length} model${productTypes.length === 1 ? '' : 's'}`}
                        </p>
                        <p className="font-mono text-sm font-medium truncate">{serial}</p>
                    </div>
                    <button type="button" onClick={onClose} className="p-2 rounded-lg bg-bg-tertiary flex-shrink-0" aria-label="Close">
                        <IconX className="h-5 w-5" />
                    </button>
                </div>

                {!showNewForm ? (
                    <>
                        <div className="p-4 pb-2">
                            <input
                                type="search"
                                value={search}
                                onChange={e => setSearch(e.target.value)}
                                placeholder="Search models..."
                                className="form-input"
                                aria-label="Search models"
                                autoFocus
                            />
                        </div>
                        <button
                            type="button"
                            onClick={() => setShowNewForm(true)}
                            className="mx-4 mb-2 flex items-center gap-2 w-[calc(100%-2rem)] btn-outline py-3 text-sm"
                        >
                            <IconPlus className="h-4 w-4" /> Add new model
                        </button>
                        <div className="flex-1 overflow-y-auto px-4 pb-4 space-y-1">
                            {productTypes.length === 0 ? (
                                <p className="text-sm text-text-muted text-center py-4">No product models yet. Use the form below to create the first one.</p>
                            ) : filtered.length === 0 ? (
                                <p className="text-sm text-text-muted text-center py-6">No models match &ldquo;{search.trim()}&rdquo;. Add a new one above.</p>
                            ) : (
                                filtered.map(pt => (
                                    <button
                                        key={pt.id}
                                        type="button"
                                        onClick={() => onSelect(pt.id)}
                                        className="w-full text-left p-3 rounded-xl bg-bg-tertiary active:bg-brand-red/10 border border-transparent active:border-brand-red/20 transition-colors min-h-[52px] touch-manipulation"
                                    >
                                        <p className="font-semibold text-text-primary text-sm">{getProductName(pt)}</p>
                                        <p className="text-xs text-text-muted mt-0.5">
                                            {pt.specifications.capacity} · {pt.specifications.voltage}
                                            {pt.category ? ` · ${pt.category}` : ''}
                                        </p>
                                    </button>
                                ))
                            )}
                        </div>
                    </>
                ) : (
                    <form onSubmit={handleSubmit(onValid)} className="flex-1 overflow-y-auto p-4 space-y-3" noValidate>
                        <button type="button" onClick={() => setShowNewForm(false)} className="text-sm text-brand-red font-medium">
                            ← Back to model list
                        </button>
                        <div className="grid grid-cols-2 gap-3">
                            <FormField
                                label="Brand"
                                required
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.brandName?.message}
                            >
                                <FormInput
                                    type="text"
                                    {...register('brandName')}
                                    className="form-input"
                                    placeholder="Amaron"
                                />
                            </FormField>
                            <FormField
                                label="Category"
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.category?.message}
                            >
                                <FormSelect {...register('category')} className="form-input">
                                    {categories.map(c => <option key={c} value={c}>{c}</option>)}
                                </FormSelect>
                            </FormField>
                        </div>
                        <FormField
                            label="Model name"
                            required
                            labelClassName="text-xs font-medium text-text-muted"
                            error={errors.name?.message}
                        >
                            <FormInput
                                type="text"
                                {...register('name')}
                                className="form-input"
                                placeholder="150Ah Tubular"
                            />
                        </FormField>
                        <div className="grid grid-cols-2 gap-3">
                            <FormField
                                label="Capacity"
                                required
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.capacity?.message}
                            >
                                <FormInput
                                    type="text"
                                    {...register('capacity')}
                                    className="form-input"
                                    placeholder="150Ah"
                                />
                            </FormField>
                            <FormField
                                label="Voltage"
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.voltage?.message}
                            >
                                <FormInput
                                    type="text"
                                    {...register('voltage')}
                                    className="form-input"
                                    placeholder="12V"
                                />
                            </FormField>
                        </div>
                        <button type="submit" className="w-full btn-primary py-3">
                            Save model &amp; assign
                        </button>
                    </form>
                )}
            </div>
        </div>
    );
};
