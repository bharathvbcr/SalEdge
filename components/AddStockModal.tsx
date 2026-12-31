
import React, { useState, useEffect, useMemo } from 'react';
import { InventoryItem, ProductType } from '../types.ts';
import { IconPlus, IconTrash, IconChevronDown, IconScan } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { BarcodeScanner } from './BarcodeScanner.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { filterVisibleBatches, validateBatchPrices } from '../utils/inventoryForms.ts';

interface ManageStockModalProps {
    productType: ProductType;
    existingBatches: InventoryItem[];
    onClose: () => void;
    onAddBatch: (newItem: Omit<InventoryItem, 'id'>) => boolean;
    onUpdateBatchDetails: (inventoryItemId: string, updatedDetails: Partial<Omit<InventoryItem, 'id' | 'stock' | 'productTypeId'>>) => void;
    onDeleteBatch: (inventoryItemId: string) => void;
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
            <td className="p-2 align-middle"><input type="text" name="batchNumber" value={details.batchNumber} onChange={handleDetailChange} className="form-input text-xs p-1"/></td>
            <td className="p-2 align-middle"><input type="number" min="0" step="any" name="purchasePrice" value={details.purchasePrice} onChange={handleDetailChange} className="form-input text-xs p-1 w-24 text-right" /></td>
            <td className="p-2 align-middle"><input type="number" min="0" step="any" name="mrp" value={details.mrp} onChange={handleDetailChange} className="form-input text-xs p-1 w-24 text-right" /></td>
            <td className="p-2 align-middle text-center font-bold">{batch.stock}</td>
             <td className="p-2 align-middle">
                <div className="flex items-center justify-center gap-1">
                    <button onClick={handleSaveDetails} className="btn-success btn-sm disabled:opacity-50" disabled={!isChanged}>Save</button>
                    <button onClick={() => onDelete(batch.id)} className="btn-icon text-red-500 hover:bg-red-500/10 disabled:opacity-50" disabled={batch.stock > 0} title={batch.stock > 0 ? "Cannot delete while in stock" : "Delete empty record"} aria-label="Delete record"><IconTrash /></button>
                </div>
            </td>
        </tr>
    );
};

export const AddStockModal: React.FC<ManageStockModalProps> = ({ productType, existingBatches, onClose, onAddBatch, onUpdateBatchDetails, onDeleteBatch }) => {
    const { suppliers } = useMasterData();
    const { addToast } = useToast();
    const mostRecentBatch = useMemo(() => {
        return [...existingBatches].sort((a,b) => new Date(b.purchaseDate).getTime() - new Date(a.purchaseDate).getTime())[0];
    }, [existingBatches]);

    const firmId = sharedInventoryFirmId();

    const [newBatchData, setNewBatchData] = useState({
        productTypeId: productType.id,
        type: 'New' as 'New' | 'Refurbished',
        serialNumber: '',
        batchNumber: '',
        purchaseDate: new Date().toISOString().split('T')[0],
        purchasePrice: mostRecentBatch?.purchasePrice.toString() || '',
        mrp: mostRecentBatch?.mrp.toString() || '',
        supplierId: '',
    });
    const [addedCount, setAddedCount] = useState(0);
    const [showSoldRows, setShowSoldRows] = useState(false);
    const [isScannerOpen, setIsScannerOpen] = useState(false);
    
    const [supplierSearch, setSupplierSearch] = useState('');
    const [showSupplierDropdown, setShowSupplierDropdown] = useState(false);

    useEffect(() => {
        if (mostRecentBatch) {
            setNewBatchData(prev => ({
                ...prev,
                purchasePrice: mostRecentBatch.purchasePrice.toString(),
                mrp: mostRecentBatch.mrp.toString(),
            }));
        }
    }, [mostRecentBatch]);

    const filteredSuppliers = useMemo(() => {
        if (!supplierSearch) return suppliers;
        return suppliers.filter(s => s.name.toLowerCase().includes(supplierSearch.toLowerCase()));
    }, [suppliers, supplierSearch]);

    const handleSelectSupplier = (supplier: any) => {
        setNewBatchData(prev => ({ ...prev, supplierId: supplier.id }));
        setSupplierSearch(supplier.name);
        setShowSupplierDropdown(false);
    };

    const handleNewBatchInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
        const { name, value } = e.target;
        setNewBatchData(prev => ({ ...prev, [name]: value }));
    };

    const canRapidScan = useMemo(
        () => validateBatchPrices(newBatchData.purchasePrice, newBatchData.mrp).ok,
        [newBatchData.purchasePrice, newBatchData.mrp]
    );

    const handleCameraScan = (scannedCode: string) => {
        const serial = scannedCode.trim();
        if (!serial) return;
        const validation = validateBatchPrices(newBatchData.purchasePrice, newBatchData.mrp);
        if ('error' in validation) {
            setNewBatchData(prev => ({ ...prev, serialNumber: serial }));
            addToast('Serial scanned. Enter dealer price and MRP to add.', 'info');
            return;
        }
        const added = onAddBatch({
            ...newBatchData,
            serialNumber: serial,
            firmId,
            purchasePrice: validation.purchasePrice,
            mrp: validation.mrp,
            stock: 1,
        });
        if (!added) {
            setNewBatchData(prev => ({ ...prev, serialNumber: serial }));
            return;
        }
        setAddedCount(c => c + 1);
        setNewBatchData(prev => ({
            ...prev,
            serialNumber: '',
            batchNumber: '',
        }));
    };

    const handleNewBatchSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const serial = newBatchData.serialNumber.trim();
        if (!serial) {
            addToast('Enter the battery serial number.', 'warning');
            return;
        }
        const validation = validateBatchPrices(newBatchData.purchasePrice, newBatchData.mrp);
        if ('error' in validation) {
            addToast(validation.error, 'warning');
            return;
        }
        const added = onAddBatch({
            ...newBatchData,
            serialNumber: serial,
            firmId,
            purchasePrice: validation.purchasePrice,
            mrp: validation.mrp,
            stock: 1,
        });
        if (!added) return;
        setAddedCount(c => c + 1);
        setNewBatchData(prev => ({
            ...prev,
            serialNumber: '',
            batchNumber: '',
        }));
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
        <Modal onClose={onClose} size="xl" ariaLabel="Manage Stock">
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
                                        {visibleBatches.length > 0 ? visibleBatches.map(batch => (
                                            <ExistingBatchRow
                                                key={batch.id}
                                                batch={batch}
                                                onUpdateDetails={onUpdateBatchDetails}
                                                onDelete={onDeleteBatch}
                                            />
                                        )) : (
                                            <tr>
                                                <td colSpan={7} className="p-4 text-center text-xs text-text-muted">
                                                    No units currently in stock. Toggle &ldquo;Show sold&rdquo; to view or delete sold records.
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}

                    <div>
                        <h3 className="font-bold text-text-primary mb-1">Add Battery by Serial</h3>
                        <p className="text-sm text-text-muted mb-3">Each battery is tracked individually by its serial number.</p>
                        <form onSubmit={handleNewBatchSubmit} className="space-y-4 p-4 border border-border-color rounded-lg bg-bg-primary/50">
                             <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">Purchase Date</label>
                                    <input type="date" name="purchaseDate" value={newBatchData.purchaseDate} onChange={handleNewBatchInputChange} className="form-input" required />
                                </div>
                                <div className="relative">
                                    <label className="block text-xs font-medium text-text-muted mb-1">Supplier (Optional)</label>
                                    <div className="relative">
                                        <input
                                            type="text"
                                            placeholder="Search Supplier..."
                                            value={supplierSearch}
                                            onChange={(e) => {
                                                setSupplierSearch(e.target.value);
                                                setShowSupplierDropdown(true);
                                                if(newBatchData.supplierId) setNewBatchData(prev => ({...prev, supplierId: ''}));
                                            }}
                                            onFocus={() => setShowSupplierDropdown(true)}
                                            onBlur={() => setTimeout(() => setShowSupplierDropdown(false), 200)}
                                            className="form-input pr-8"
                                        />
                                        <IconChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 h-4 w-4 text-text-muted pointer-events-none" />
                                    </div>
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
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">Batch Number</label>
                                    <input type="text" name="batchNumber" placeholder="Optional" value={newBatchData.batchNumber} onChange={handleNewBatchInputChange} className="form-input" />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">Type</label>
                                    <select name="type" value={newBatchData.type} onChange={handleNewBatchInputChange} className="form-input">
                                        <option value="New">New</option>
                                        <option value="Refurbished">Refurbished</option>
                                    </select>
                                </div>
                            </div>
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 items-end">
                                <div className="md:col-span-2">
                                    <label className="block text-xs font-medium text-text-muted mb-1">Serial Number *</label>
                                    <div className="flex gap-2">
                                        <input type="text" name="serialNumber" placeholder="Scan or enter serial" value={newBatchData.serialNumber} onChange={handleNewBatchInputChange} className="form-input font-mono flex-1" required autoFocus />
                                        <button
                                            type="button"
                                            onClick={() => setIsScannerOpen(v => !v)}
                                            className={`btn-secondary flex-shrink-0 ${isScannerOpen ? 'border-brand-red text-brand-red' : ''}`}
                                            aria-label={isScannerOpen ? 'Close camera scanner' : 'Scan serial with camera'}
                                            title={isScannerOpen ? 'Close camera scanner' : 'Scan serial with camera'}
                                        >
                                            <IconScan className="h-4 w-4" />
                                            <span>{isScannerOpen ? 'Close' : 'Scan'}</span>
                                        </button>
                                    </div>
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">Dealer Price (Cost)</label>
                                    <input type="number" min="0" step="any" name="purchasePrice" placeholder="e.g., 11500" value={newBatchData.purchasePrice} onChange={handleNewBatchInputChange} className="form-input" required />
                                </div>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">MRP</label>
                                    <input type="number" min="0" step="any" name="mrp" placeholder="e.g., 14500" value={newBatchData.mrp} onChange={handleNewBatchInputChange} className="form-input" required />
                                </div>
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
                             <div className="flex justify-end pt-2">
                                <button type="submit" className="btn-primary"><IconPlus className="h-4 w-4"/> Add Battery</button>
                            </div>
                        </form>
                    </div>
                </main>
                <ModalFooter>
                    <button type="button" onClick={onClose} className="btn-primary ml-auto">Done</button>
                </ModalFooter>
        </Modal>
    );
};
