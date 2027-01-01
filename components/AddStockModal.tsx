import React, { useState, useEffect, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { InventoryItem, ProductType } from '../types.ts';
import { IconPlus, IconTrash, IconChevronDown, IconScan } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { BarcodeScanner } from './BarcodeScanner.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { filterVisibleBatches, validateBatchPrices } from '../utils/inventoryForms.ts';
import { addStockFormSchema, AddStockFormValues } from '../utils/formSchemas.ts';

interface ManageStockModalProps {
    productType: ProductType;
    existingBatches: InventoryItem[];
    onClose: () => void;
    onAddBatch: (newItem: Omit<InventoryItem, 'id'>) => Promise<boolean> | boolean;
    onUpdateBatchDetails: (inventoryItemId: string, updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>) => Promise<boolean> | void;
    onDeleteBatch: (inventoryItemId: string) => Promise<boolean> | void;
}

const ExistingBatchRow: React.FC<{
    batch: InventoryItem;
    onUpdateDetails: ManageStockModalProps['onUpdateBatchDetails'];
    onDelete: ManageStockModalProps['onDeleteBatch'];
}> = ({ batch, onUpdateDetails, onDelete }) => {
    const { addToast } = useToast();
    const [details, setDetails] = useState({
        batchNumber: batch.batchNumber || '',
        purchasePrice: batch.purchasePrice.toString(),
        mrp: batch.mrp.toString(),
    });

    const handleDetailChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        setDetails(prev => ({ ...prev, [e.target.name]: e.target.value }));
    };

    const handleSaveDetails = () => {
        const validation = validateBatchPrices(details.purchasePrice, details.mrp);
        if ('error' in validation) {
            addToast(validation.error, 'warning');
            return;
        }
        onUpdateDetails(batch.id, {
            batchNumber: details.batchNumber,
            purchasePrice: validation.purchasePrice,
            mrp: validation.mrp
        });
    };

    const isChanged = details.batchNumber !== (batch.batchNumber || '') ||
                      details.purchasePrice !== batch.purchasePrice.toString() ||
                      details.mrp !== batch.mrp.toString();

    return (
        <tr className="border-b border-border-color last:border-b-0">
            <td className="p-2 align-middle font-mono text-xs">{batch.serialNumber || '—'}</td>
            <td className="p-2 align-middle">{new Date(batch.purchaseDate).toLocaleDateString()}</td>
            <td className="p-2 align-middle"><input type="text" name="batchNumber" aria-label="Batch number" value={details.batchNumber} onChange={handleDetailChange} className="form-input text-xs p-1" /></td>
            <td className="p-2 align-middle"><input type="number" min="0" step="any" name="purchasePrice" aria-label="Dealer price" value={details.purchasePrice} onChange={handleDetailChange} className="form-input text-xs p-1 w-24 text-right" /></td>
            <td className="p-2 align-middle"><input type="number" min="0" step="any" name="mrp" aria-label="MRP" value={details.mrp} onChange={handleDetailChange} className="form-input text-xs p-1 w-24 text-right" /></td>
            <td className="p-2 align-middle text-center font-bold">{batch.stock}</td>
            <td className="p-2 align-middle">
                <div className="flex items-center justify-center gap-1">
                    <button type="button" onClick={handleSaveDetails} className="btn-success btn-sm disabled:opacity-50" disabled={!isChanged}>Save</button>
                    <button type="button" onClick={() => onDelete(batch.id)} className="btn-icon text-red-500 hover:bg-red-500/10 disabled:opacity-50" disabled={batch.stock > 0} title={batch.stock > 0 ? 'Cannot delete while in stock' : 'Delete empty record'} aria-label="Delete record"><IconTrash /></button>
                </div>
            </td>
        </tr>
    );
};

export const AddStockModal: React.FC<ManageStockModalProps> = ({ productType, existingBatches, onClose, onAddBatch, onUpdateBatchDetails, onDeleteBatch }) => {
    const { suppliers } = useMasterData();
    const mostRecentBatch = useMemo(() => {
        return [...existingBatches].sort((a, b) => new Date(b.purchaseDate).getTime() - new Date(a.purchaseDate).getTime())[0];
    }, [existingBatches]);

    const firmId = sharedInventoryFirmId();
    const { addToast } = useToast();
    const [addedCount, setAddedCount] = useState(0);
    const [showSoldRows, setShowSoldRows] = useState(false);
    const [isScannerOpen, setIsScannerOpen] = useState(false);
    const [batchToDelete, setBatchToDelete] = useState<InventoryItem | null>(null);
    
    const [supplierSearch, setSupplierSearch] = useState('');
    const [showSupplierDropdown, setShowSupplierDropdown] = useState(false);

    const {
        register,
        handleSubmit,
        setValue,
        watch,
        setFocus,
        reset,
        formState: { errors, isDirty },
    } = useForm<AddStockFormValues>({
        resolver: zodResolver(addStockFormSchema),
        mode: 'onBlur',
        defaultValues: {
            purchaseDate: new Date().toISOString().split('T')[0],
            supplierId: '',
            batchNumber: '',
            type: 'New',
            serialNumber: '',
            purchasePrice: mostRecentBatch?.purchasePrice.toString() || '',
            mrp: mostRecentBatch?.mrp.toString() || '',
        },
    });

    const watchedSupplierId = watch('supplierId');

    useEffect(() => {
        if (mostRecentBatch) {
            setValue('purchasePrice', mostRecentBatch.purchasePrice.toString());
            setValue('mrp', mostRecentBatch.mrp.toString());
        }
    }, [mostRecentBatch, setValue]);

    const filteredSuppliers = useMemo(() => {
        if (!supplierSearch) return suppliers;
        return suppliers.filter(s => s.name.toLowerCase().includes(supplierSearch.toLowerCase()));
    }, [suppliers, supplierSearch]);

    const handleSelectSupplier = (supplier: { id: string; name: string }) => {
        setValue('supplierId', supplier.id);
        setSupplierSearch(supplier.name);
        setShowSupplierDropdown(false);
    };

    const watchedPurchasePrice = watch('purchasePrice');
    const watchedMrp = watch('mrp');
    const canRapidScan = useMemo(
        () => validateBatchPrices(watchedPurchasePrice, watchedMrp).ok,
        [watchedPurchasePrice, watchedMrp]
    );

    const handleCameraScan = (scannedCode: string) => {
        const serial = scannedCode.trim();
        if (!serial) return;
        setValue('serialNumber', serial, { shouldDirty: true });
        if (!canRapidScan) {
            addToast('Serial scanned. Enter dealer price and MRP to add.', 'info');
            return;
        }
        void handleSubmit(onValid)();
    };

    const onValid = async (values: AddStockFormValues) => {
        const added = await onAddBatch({
            productTypeId: productType.id,
            firmId,
            type: values.type,
            serialNumber: values.serialNumber.trim(),
            batchNumber: values.batchNumber.trim(),
            purchaseDate: values.purchaseDate,
            purchasePrice: parseFloat(values.purchasePrice),
            mrp: parseFloat(values.mrp),
            supplierId: values.supplierId,
            stock: 1,
        });
        if (!added) return;
        setAddedCount(c => c + 1);
        reset({ ...values, serialNumber: '', batchNumber: '' });
        setFocus('serialNumber');
    };

    const inStockCount = useMemo(
        () => existingBatches.filter(b => b.stock > 0).length,
        [existingBatches]
    );
    const soldCount = existingBatches.length - inStockCount;
    const visibleBatches = useMemo(
        () => filterVisibleBatches(existingBatches, showSoldRows),
        [existingBatches, showSoldRows]
    );

    return (
        <>
        <Modal
            onClose={onClose}
            size="xl"
            ariaLabel="Manage Stock"
            isDirty={isDirty}
            dirtyTitle="Discard Unsaved Stock Entry?"
            dirtyMessage="You have entered serial or stock details that have not been added yet. Closing will discard them."
        >
            <ModalHeader title={`Manage Stock: ${productType.brandName} ${productType.name}`} onClose={onClose} />

            <main className="p-6 space-y-6 flex-1 overflow-y-auto max-h-[70vh]">
                {existingBatches.length > 0 && (
                    <div className="space-y-3">
                        <div className="flex items-center justify-between gap-3 flex-wrap">
                            <div className="flex items-center gap-3">
                                <h3 className="font-bold text-text-primary">In Stock ({inStockCount})</h3>
                                {soldCount > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => setShowSoldRows(v => !v)}
                                        className="text-xs font-medium text-text-muted hover:text-text-primary underline"
                                    >
                                        {showSoldRows ? 'Hide sold (0 stock)' : `Show sold (${soldCount})`}
                                    </button>
                                )}
                            </div>
                            {addedCount > 0 && (
                                <span className="text-sm text-green-600 font-medium">{addedCount} added this session</span>
                            )}
                        </div>
                        <div className="max-h-64 overflow-y-auto border border-border-color rounded-lg">
                            <table className="w-full text-sm">
                                <thead className="text-xs text-text-muted uppercase bg-bg-tertiary sticky top-0">
                                    <tr>
                                        <th className="p-2 text-left">Serial No.</th>
                                        <th className="p-2 text-left">Purchased</th>
                                        <th className="p-2 text-left">Batch No.</th>
                                        <th className="p-2 text-right">Dealer Price</th>
                                        <th className="p-2 text-right">MRP</th>
                                        <th className="p-2 text-center">Stock</th>
                                        <th className="p-2 text-center">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visibleBatches.length === 0 && (
                                        <tr>
                                            <td colSpan={7} className="p-4 text-center text-xs text-text-muted">
                                                No units currently in stock. Toggle &ldquo;Show sold&rdquo; to view or delete sold records.
                                            </td>
                                        </tr>
                                    )}
                                    {visibleBatches.map(batch => (
                                        <ExistingBatchRow
                                            key={batch.id}
                                            batch={batch}
                                            onUpdateDetails={onUpdateBatchDetails}
                                            onDelete={(id) => {
                                                const found = existingBatches.find(b => b.id === id);
                                                if (found) setBatchToDelete(found);
                                            }}
                                        />
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                <div>
                    <h3 className="font-bold text-text-primary mb-1">Add Battery by Serial</h3>
                    <p className="text-sm text-text-muted mb-3">Each battery is tracked individually by its serial number.</p>
                    <form onSubmit={handleSubmit(onValid)} className="space-y-4 p-4 border border-border-color rounded-lg bg-bg-primary/50" noValidate>
                        <input type="hidden" {...register('supplierId')} />
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                            <FormField
                                label="Purchase Date"
                                required
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.purchaseDate?.message}
                            >
                                <FormInput type="date" {...register('purchaseDate')} className="form-input" />
                            </FormField>
                            <div className="relative">
                                <FormField
                                    label="Supplier (Optional)"
                                    labelClassName="text-xs font-medium text-text-muted"
                                >
                                    <div className="relative">
                                        <FormInput
                                            type="text"
                                            placeholder="Search Supplier..."
                                            value={supplierSearch}
                                            onChange={(e) => {
                                                setSupplierSearch(e.target.value);
                                                setShowSupplierDropdown(true);
                                                if (watchedSupplierId) setValue('supplierId', '');
                                            }}
                                            onFocus={() => setShowSupplierDropdown(true)}
                                            onBlur={() => setTimeout(() => setShowSupplierDropdown(false), 200)}
                                            className="form-input pr-8"
                                            autoComplete="off"
                                        />
                                        <IconChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 h-4 w-4 text-text-muted pointer-events-none" />
                                    </div>
                                </FormField>
                                {showSupplierDropdown && (
                                    <ul className="absolute z-10 w-full bg-bg-secondary border border-border-color rounded-md mt-1 max-h-48 overflow-y-auto shadow-xl">
                                        {filteredSuppliers.length > 0 ? (
                                            filteredSuppliers.map(s => (
                                                <li key={s.id} onMouseDown={() => handleSelectSupplier(s)} className="px-4 py-2 hover:bg-bg-tertiary cursor-pointer text-sm text-text-primary">
                                                    {s.name}
                                                </li>
                                            ))
                                        ) : (
                                            <li className="px-4 py-2 text-sm text-text-muted italic">No suppliers found</li>
                                        )}
                                    </ul>
                                )}
                            </div>
                            <FormField
                                label="Batch Number"
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.batchNumber?.message}
                            >
                                <FormInput type="text" {...register('batchNumber')} placeholder="Optional" className="form-input" />
                            </FormField>
                            <FormField
                                label="Type"
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.type?.message}
                            >
                                <FormSelect {...register('type')} className="form-input">
                                    <option value="New">New</option>
                                    <option value="Refurbished">Refurbished</option>
                                </FormSelect>
                            </FormField>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 items-start">
                            <FormField
                                label="Serial Number"
                                required
                                className="md:col-span-2"
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.serialNumber?.message}
                            >
                                <FormInput type="text" {...register('serialNumber')} placeholder="Scan or enter serial" className="form-input font-mono" autoFocus />
                            </FormField>
                            <FormField
                                label="Dealer Price (Cost)"
                                required
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.purchasePrice?.message}
                            >
                                <FormInput type="number" {...register('purchasePrice')} placeholder="e.g., 11500" className="form-input" min="0" step="0.01" />
                            </FormField>
                            <FormField
                                label="MRP"
                                required
                                labelClassName="text-xs font-medium text-text-muted"
                                error={errors.mrp?.message}
                            >
                                <FormInput type="number" {...register('mrp')} placeholder="e.g., 14500" className="form-input" min="0" step="0.01" />
                            </FormField>
                        </div>
                        {isScannerOpen && (
                            <div className="space-y-2">
                                <BarcodeScanner
                                    onScan={handleCameraScan}
                                    onClose={() => setIsScannerOpen(false)}
                                    pauseOnScan={!canRapidScan}
                                />
                                <p className="text-xs text-text-muted">
                                    {canRapidScan
                                        ? 'Rapid scan active: each scanned serial is added immediately.'
                                        : 'Enter Dealer Price and MRP for rapid consecutive scanning, or scan once to fill the serial.'}
                                </p>
                            </div>
                        )}
                        <div className="flex justify-end gap-2 pt-2">
                            <button
                                type="button"
                                onClick={() => setIsScannerOpen(v => !v)}
                                className={`btn-secondary ${isScannerOpen ? 'border-brand-red text-brand-red' : ''}`}
                                aria-label={isScannerOpen ? 'Close camera scanner' : 'Scan serial with camera'}
                            >
                                <IconScan className="h-4 w-4" />
                                <span>{isScannerOpen ? 'Close scanner' : 'Scan'}</span>
                            </button>
                            <button type="submit" className="btn-primary"><IconPlus className="h-4 w-4" /> Add Battery</button>
                        </div>
                    </form>
                </div>
            </main>
            <ModalFooter>
                <ModalCloseButton onFallbackClose={onClose} className="btn-primary ml-auto">Done</ModalCloseButton>
            </ModalFooter>
        </Modal>
        {batchToDelete && (
            <ConfirmationModal
                title="Delete Stock Record"
                message={`Are you sure you want to delete this empty stock record${batchToDelete.serialNumber ? ` (Serial: ${batchToDelete.serialNumber})` : ''}? This cannot be undone.`}
                confirmText="Delete"
                onConfirm={() => {
                    onDeleteBatch(batchToDelete.id);
                    setBatchToDelete(null);
                }}
                onCancel={() => setBatchToDelete(null)}
            />
        )}
        </>
    );
};
