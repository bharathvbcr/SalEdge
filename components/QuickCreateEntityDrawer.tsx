import React, { useEffect, useRef, useState } from 'react';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { ProductType, Supplier } from '../types.ts';
import { DEFAULT_SALE_CATEGORIES } from '../constants.ts';
import { parseProductFromDescription } from '../utils/purchaseOcrHelpers.ts';
import { IconX, IconPlus } from './icons.tsx';

export type QuickCreateEntityRequest =
    | {
          kind: 'supplier';
          initialName?: string;
          initialGstin?: string;
          initialContactPerson?: string;
          initialPhone?: string;
          initialAddress?: string;
          subtitle?: string;
          onCreated: (supplier: Supplier) => void;
      }
    | {
          kind: 'product';
          initialBrandName?: string;
          initialName?: string;
          initialDescription?: string;
          initialCategory?: string;
          initialHsnCode?: string;
          initialCapacity?: string;
          initialVoltage?: string;
          subtitle?: string;
          onCreated: (product: ProductType) => void;
      };

interface QuickCreateEntityDrawerProps {
    request: QuickCreateEntityRequest | null;
    onClose: () => void;
}

const TECHNOLOGIES: NonNullable<ProductType['specifications']['technology']>[] = [
    'Tubular',
    'Flat Plate',
    'SMF',
    'Gel',
    'Lithium',
];

export const QuickCreateEntityDrawer: React.FC<QuickCreateEntityDrawerProps> = ({
    request,
    onClose,
}) => {
    const { addSupplier, addProductType } = useMasterData();
    const firstInputRef = useRef<HTMLInputElement>(null);

    // Supplier fields
    const [supplierName, setSupplierName] = useState('');
    const [gstin, setGstin] = useState('');
    const [contactPerson, setContactPerson] = useState('');
    const [phone, setPhone] = useState('');
    const [address, setAddress] = useState('');

    // Product fields
    const [brandName, setBrandName] = useState('');
    const [productName, setProductName] = useState('');
    const [category, setCategory] = useState('Inverter');
    const [hsnCode, setHsnCode] = useState('');
    const [capacity, setCapacity] = useState('');
    const [voltage, setVoltage] = useState('12V');
    const [technology, setTechnology] = useState<NonNullable<ProductType['specifications']['technology']>>('Tubular');

    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!request) return;
        setError(null);
        if (request.kind === 'supplier') {
            setSupplierName(request.initialName?.trim() || '');
            setGstin(request.initialGstin?.trim().toUpperCase() || '');
            setContactPerson(request.initialContactPerson?.trim() || '');
            setPhone(request.initialPhone?.trim() || '');
            setAddress(request.initialAddress?.trim() || '');
        } else {
            const parsed = request.initialDescription
                ? parseProductFromDescription(request.initialDescription)
                : null;
            setBrandName(request.initialBrandName?.trim() || (parsed && parsed.brandName !== 'Unknown' ? parsed.brandName : ''));
            setProductName(request.initialName?.trim() || (parsed && parsed.name !== 'Unnamed Product' ? parsed.name : ''));
            setCategory(request.initialCategory || 'Inverter');
            setHsnCode(request.initialHsnCode?.trim() || parsed?.hsnCode || '');
            setCapacity(request.initialCapacity?.trim() || '');
            setVoltage(request.initialVoltage?.trim() || '12V');
            setTechnology('Tubular');
        }
        // Focus the first field on mount
        const timer = window.setTimeout(() => {
            firstInputRef.current?.focus();
            firstInputRef.current?.select();
        }, 40);
        return () => window.clearTimeout(timer);
    }, [request]);

    // Capture-phase Escape so closing the drawer never closes an underlying Modal
    useEffect(() => {
        if (!request) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                onClose();
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [request, onClose]);

    if (!request) return null;

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        e.stopPropagation();

        if (request.kind === 'supplier') {
            const trimmedName = supplierName.trim();
            if (!trimmedName) {
                setError('Supplier name is required.');
                return;
            }
            const created = addSupplier({
                name: trimmedName,
                gstin: gstin.trim().toUpperCase() || undefined,
                contactPerson: contactPerson.trim() || '—',
                phone: phone.trim() || '—',
                address: address.trim() || undefined,
            });
            request.onCreated(created);
            onClose();
            return;
        }

        const trimmedBrand = brandName.trim();
        const trimmedName = productName.trim();
        if (!trimmedBrand || !trimmedName) {
            setError('Both brand name and product name are required.');
            return;
        }
        const created = addProductType({
            brandName: trimmedBrand,
            name: trimmedName,
            category: category || 'Other',
            hsnCode: hsnCode.trim() || undefined,
            specifications: {
                capacity: capacity.trim(),
                voltage: voltage.trim() || '12V',
                technology,
                cRating: category === 'Solar' ? 'C10' : 'C20',
            },
            lowStockThreshold: 5,
        });
        request.onCreated(created);
        onClose();
    };

    const title = request.kind === 'supplier' ? 'Quick-Create Supplier' : 'Quick-Create Product';
    const subtitle =
        request.subtitle ||
        (request.kind === 'supplier'
            ? 'Confirm supplier name and GSTIN to save it to your catalog immediately.'
            : 'Confirm brand, model name, and category to add this product immediately.');

    return (
        <div
            className="fixed inset-0 z-[60] flex justify-end bg-black/50 backdrop-blur-[2px] animate-fade-in"
            onClick={(e) => {
                if (e.target === e.currentTarget) onClose();
            }}
            role="dialog"
            aria-modal="true"
            aria-label={title}
        >
            <div className="w-full max-w-md h-full bg-bg-secondary border-l border-border-color shadow-2xl flex flex-col animate-slide-in">
                <div className="flex items-start justify-between gap-3 p-4 border-b border-border-color">
                    <div>
                        <h3 className="text-lg font-bold text-text-primary">{title}</h3>
                        <p className="text-xs text-text-muted mt-0.5">{subtitle}</p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="btn-icon flex-shrink-0"
                        aria-label="Close drawer"
                    >
                        <IconX className="h-5 w-5" />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
                    <div className="flex-1 overflow-y-auto p-5 space-y-4">
                        {error && (
                            <div className="rounded-lg bg-status-red-bg text-status-red-text px-3 py-2 text-sm">
                                {error}
                            </div>
                        )}

                        {request.kind === 'supplier' ? (
                            <>
                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">
                                        Supplier Name <span className="text-brand-red">*</span>
                                    </label>
                                    <input
                                        ref={firstInputRef}
                                        type="text"
                                        required
                                        value={supplierName}
                                        onChange={e => setSupplierName(e.target.value)}
                                        placeholder="e.g., Exide Industries Distributor"
                                        className="form-input w-full"
                                    />
                                </div>

                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">
                                        GSTIN (optional)
                                    </label>
                                    <input
                                        type="text"
                                        value={gstin}
                                        onChange={e => setGstin(e.target.value.toUpperCase())}
                                        placeholder="e.g., 27AABCE1234F1Z5"
                                        maxLength={15}
                                        className="form-input w-full font-mono uppercase"
                                    />
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Contact Person
                                        </label>
                                        <input
                                            type="text"
                                            value={contactPerson}
                                            onChange={e => setContactPerson(e.target.value)}
                                            placeholder="Optional"
                                            className="form-input w-full"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Phone
                                        </label>
                                        <input
                                            type="text"
                                            value={phone}
                                            onChange={e => setPhone(e.target.value)}
                                            placeholder="Optional"
                                            className="form-input w-full"
                                        />
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">
                                        Address
                                    </label>
                                    <textarea
                                        rows={2}
                                        value={address}
                                        onChange={e => setAddress(e.target.value)}
                                        placeholder="Optional"
                                        className="form-input w-full"
                                    />
                                </div>
                            </>
                        ) : (
                            <>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Brand <span className="text-brand-red">*</span>
                                        </label>
                                        <input
                                            ref={firstInputRef}
                                            type="text"
                                            required
                                            value={brandName}
                                            onChange={e => setBrandName(e.target.value)}
                                            placeholder="e.g., Exide, Amaron"
                                            className="form-input w-full"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Category
                                        </label>
                                        <select
                                            value={category}
                                            onChange={e => setCategory(e.target.value)}
                                            className="form-input w-full"
                                        >
                                            {DEFAULT_SALE_CATEGORIES.map(cat => (
                                                <option key={cat} value={cat}>{cat}</option>
                                            ))}
                                        </select>
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-xs font-medium text-text-muted mb-1">
                                        Product / Model Name <span className="text-brand-red">*</span>
                                    </label>
                                    <input
                                        type="text"
                                        required
                                        value={productName}
                                        onChange={e => setProductName(e.target.value)}
                                        placeholder="e.g., 150Ah Tubular Battery"
                                        className="form-input w-full"
                                    />
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            HSN Code
                                        </label>
                                        <input
                                            type="text"
                                            value={hsnCode}
                                            onChange={e => setHsnCode(e.target.value)}
                                            placeholder="e.g., 8507"
                                            className="form-input w-full font-mono"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Technology
                                        </label>
                                        <select
                                            value={technology}
                                            onChange={e => setTechnology(e.target.value as NonNullable<ProductType['specifications']['technology']>)}
                                            className="form-input w-full"
                                        >
                                            {TECHNOLOGIES.map(tech => (
                                                <option key={tech} value={tech}>{tech}</option>
                                            ))}
                                        </select>
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Capacity
                                        </label>
                                        <input
                                            type="text"
                                            value={capacity}
                                            onChange={e => setCapacity(e.target.value)}
                                            placeholder="e.g., 150Ah"
                                            className="form-input w-full"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-text-muted mb-1">
                                            Voltage
                                        </label>
                                        <input
                                            type="text"
                                            value={voltage}
                                            onChange={e => setVoltage(e.target.value)}
                                            placeholder="12V"
                                            className="form-input w-full"
                                        />
                                    </div>
                                </div>
                            </>
                        )}
                    </div>

                    <div className="flex items-center justify-end gap-3 p-4 border-t border-border-color bg-bg-tertiary/50">
                        <button type="button" onClick={onClose} className="btn-secondary">
                            Cancel
                        </button>
                        <button type="submit" className="btn-primary inline-flex items-center gap-1.5">
                            <IconPlus className="h-4 w-4" />
                            {request.kind === 'supplier' ? 'Save Supplier' : 'Save Product'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};
