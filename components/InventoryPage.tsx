import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { AddStockModal } from './AddStockModal.tsx';
import { IconPlus, IconChevronDown, IconTrash, IconBox, IconHistory, IconAdjustments, IconChevronUp, IconTrendingUp, IconAlertTriangle, IconPrint } from './icons.tsx';
import { InventoryItem, Page, ProductType, ScrapItem } from '../types.ts';
import { COMMON_HSN_CODES, DEFAULT_BATTERY_HSN } from '../indianGST.ts';
import { EmptyState } from './EmptyState.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { StockAdjustmentModal } from './StockAdjustmentModal.tsx';
import { InventoryHistoryModal } from './InventoryHistoryModal.tsx';
import { SuppliersView } from './SuppliersPage.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { BarcodeModal } from './BarcodeModal.tsx';
import { StockTakeModal } from './StockTakeModal.tsx';
import { PageHeader } from './PageHeader.tsx';
import { TabBar } from './TabBar.tsx';
import { SearchInput } from './SearchInput.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { DraftRestoreBanner } from './DraftRestoreBanner.tsx';
import { useModalDraft } from '../hooks/useModalDraft.ts';
import { computeRecordVersion } from '../utils/modalDraft.ts';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { isSerialTrackedItem } from '../utils/serialNumbers.ts';
import { BarcodeLabelEntry, buildBarcodeLabelEntry } from '../utils/barcodeLabels.ts';
import { sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { consumeInventorySearchRequest, requestOpenMigrationWizard } from '../utils/pageActions.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { useBarcodeWedge } from '../hooks/useBarcodeWedge.ts';
import { filterInventoryProducts, isBatterySpecRequired } from '../utils/inventoryForms.ts';
import { productFormSchema, ProductFormValues } from '../utils/formSchemas.ts';
import { clearStockTakeDraft, hasStockTakeDraft } from '../utils/stockTakeDraft.ts';

// --- Product Form Modal Component ---
const ProductFormModal: React.FC<{
    product?: ProductType | null;
    onSave: (data: Omit<ProductType, 'id'> | ProductType, options?: { openAddStock?: boolean }) => void;
    onClose: () => void;
}> = ({ product, onSave, onClose }) => {
    const { config } = useConfig();
    const { t, subtitle, formatTechnology } = useTerminology();
    const openAddStockOnSubmitRef = useRef(false);
    const productCategories = config.preferences.saleCategories?.length
        ? config.preferences.saleCategories
        : ['Inverter', '2-Wheeler', '3-Wheeler', '4-Wheeler', 'Truck', 'Generator', 'Solar', 'E-Rickshaw', 'Other'];

    const {
        register,
        handleSubmit,
        watch,
        reset,
        formState: { errors, isDirty },
    } = useForm<ProductFormValues>({
        resolver: zodResolver(productFormSchema),
        mode: 'onBlur',
        defaultValues: {
            brandName: product?.brandName || '',
            name: product?.name || '',
            category: product?.category || productCategories[0] || 'Inverter',
            capacity: product?.specifications.capacity || '',
            voltage: product?.specifications.voltage || '',
            technology: product?.specifications.technology || 'Tubular',
            cRating: product?.specifications.cRating || 'C20',
            lowStockThreshold: String(product?.lowStockThreshold ?? config.preferences.defaultLowStockAlert ?? 0),
            barcode: product?.barcode || '',
            hsnCode: product?.hsnCode || DEFAULT_BATTERY_HSN,
            defaultGuaranteeMonths: String(product?.defaultGuaranteeMonths ?? 0),
            defaultWarrantyMonths: String(product?.defaultWarrantyMonths ?? 0),
        },
    });

    const [restoredFromDraft, setRestoredFromDraft] = useState(false);
    const watchedValues = watch();
    const modalIsDirty = isDirty || restoredFromDraft;
    const recordVersion = useMemo(() => (product ? computeRecordVersion(product) : undefined), [product]);

    const {
        hasDraft,
        savedAt: draftSavedAt,
        isStale: isDraftStale,
        staleReason: draftStaleReason,
        restoreDraft,
        discardDraft,
        clearDraft,
    } = useModalDraft<ProductFormValues>({
        modalId: 'product-form',
        entityId: product?.id ?? 'new',
        data: watchedValues,
        isDirty: modalIsDirty,
        recordVersion,
    });

    const handleRestoreDraft = () => {
        const d = restoreDraft();
        if (!d) return;
        reset(d, { keepDefaultValues: true });
        setRestoredFromDraft(true);
    };

    const onValid = (values: ProductFormValues) => {
        const saveData = {
            brandName: values.brandName.trim(),
            name: values.name.trim(),
            category: values.category,
            specifications: {
                capacity: values.capacity.trim(),
                voltage: values.voltage.trim(),
                technology: values.technology as ProductType['specifications']['technology'],
                cRating: values.cRating as ProductType['specifications']['cRating'],
            },
            lowStockThreshold: Number(values.lowStockThreshold || 0),
            barcode: values.barcode.trim() || undefined,
            hsnCode: values.hsnCode.trim() || undefined,
            defaultGuaranteeMonths: Number(values.defaultGuaranteeMonths || 0),
            defaultWarrantyMonths: Number(values.defaultWarrantyMonths || 0),
        };
        const openAddStock = openAddStockOnSubmitRef.current;
        openAddStockOnSubmitRef.current = false;
        clearDraft();
        onSave(product ? { ...saveData, id: product.id } : saveData, { openAddStock });
    };

    const selectedTechnology = watch('technology');
    const categories = productCategories;
    const technologies = ['Tubular', 'Flat Plate', 'SMF', 'Gel', 'Lithium'];
    const cRatings = ['C20', 'C10', 'C5', 'N/A'];
    const specsRequired = isBatterySpecRequired(watch('category'));

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel={product ? 'Edit Product Type' : 'Add New Product Type'}
            isDirty={modalIsDirty}
            dirtyTitle={product ? 'Discard Product Changes?' : 'Discard New Product?'}
            dirtyMessage="You have unsaved product details. Closing will discard them."
            onDiscard={clearDraft}
        >
            <ModalHeader title={product ? 'Edit Product Type' : 'Add New Product Type'} onClose={onClose} />
                <form onSubmit={handleSubmit(onValid)} className="p-6 max-h-[70vh] overflow-y-auto" noValidate>
                    {hasDraft && (
                        <DraftRestoreBanner
                            savedAt={draftSavedAt}
                            isStale={isDraftStale}
                            staleReason={draftStaleReason}
                            onRestore={handleRestoreDraft}
                            onDiscard={discardDraft}
                            className="mb-4"
                        />
                    )}
                    <div className="space-y-4">
                        <h4 className="text-base font-semibold text-text-primary">Basic Information</h4>
                        <div className="grid grid-cols-2 gap-4">
                            <FormField label="Brand Name" required error={errors.brandName?.message}>
                                <FormInput type="text" placeholder="e.g., Amaron" {...register('brandName')} className="form-input" />
                            </FormField>
                            <FormField label="Category" required error={errors.category?.message}>
                                <FormSelect {...register('category')} className="form-input">
                                    {categories.map(c => <option key={c} value={c}>{c}</option>)}
                                </FormSelect>
                            </FormField>
                        </div>
                        <FormField label="Product Name / Model" required error={errors.name?.message}>
                            <FormInput type="text" placeholder="e.g., 150Ah Solar Battery" {...register('name')} className="form-input" />
                        </FormField>
                        <FormField label="Barcode / SKU (optional)" error={errors.barcode?.message}>
                            <FormInput type="text" placeholder="Product-level barcode for scanning" {...register('barcode')} className="form-input font-mono" />
                        </FormField>
                        <FormField label={t('hsnCodeLabel')} hint={subtitle('hsnCodeLabel')} error={errors.hsnCode?.message}>
                            <FormInput
                                type="text"
                                list="common-hsn-codes"
                                placeholder="e.g. 8507"
                                {...register('hsnCode')}
                                className="form-input font-mono"
                            />
                            <datalist id="common-hsn-codes">
                                {COMMON_HSN_CODES.map(h => (
                                    <option key={h.code} value={h.code}>{h.description} ({h.gstRate}%)</option>
                                ))}
                            </datalist>
                        </FormField>
                    </div>

                     <div className="space-y-4 pt-4 mt-4 border-t border-border-color">
                        <h4 className="text-base font-semibold text-text-primary">Technical Specs</h4>
                        <div className="grid grid-cols-2 gap-4">
                            <FormField label="Technology" hint={selectedTechnology === 'SMF' ? subtitle('smf') : undefined} error={errors.technology?.message}>
                                <FormSelect {...register('technology')} className="form-input">
                                    {technologies.map(tech => <option key={tech} value={tech}>{formatTechnology(tech)}</option>)}
                                </FormSelect>
                            </FormField>
                             <FormField label={t('cRatingSolarLabel')} hint={subtitle('cRatingSolarLabel')} error={errors.cRating?.message}>
                                <FormSelect {...register('cRating')} className="form-input">
                                    {cRatings.map(r => <option key={r} value={r}>{r}</option>)}
                                </FormSelect>
                            </FormField>
                            <FormField label={specsRequired ? 'Capacity' : 'Capacity (Optional)'} required={specsRequired} error={errors.capacity?.message}>
                                <FormInput type="text" placeholder="e.g. 150Ah" {...register('capacity')} className="form-input" />
                            </FormField>
                            <FormField label={specsRequired ? 'Voltage' : 'Voltage (Optional)'} required={specsRequired} error={errors.voltage?.message}>
                                <FormInput type="text" placeholder="e.g. 12V" {...register('voltage')} className="form-input" />
                            </FormField>
                        </div>
                    </div>

                    <div className="space-y-4 pt-4 mt-4 border-t border-border-color">
                        <h4 className="text-base font-semibold text-text-primary">Stock & Warranty Defaults</h4>
                         <FormField label="Low Stock Threshold" error={errors.lowStockThreshold?.message}>
                           <FormInput type="number" placeholder="e.g. 5" {...register('lowStockThreshold')} className="form-input" min="0" />
                        </FormField>
                         <div className="grid grid-cols-2 gap-4">
                            <FormField label="Free Replacement (Months)" error={errors.defaultGuaranteeMonths?.message}>
                                <FormInput type="number" placeholder="0" {...register('defaultGuaranteeMonths')} className="form-input" min="0" />
                            </FormField>
                            <FormField label={t('proRataWarrantyMonths')} hint={subtitle('proRataWarrantyMonths')} error={errors.defaultWarrantyMonths?.message}>
                                <FormInput type="number" placeholder="0" {...register('defaultWarrantyMonths')} className="form-input" min="0" />
                            </FormField>
                        </div>
                    </div>

                    <ModalFooter>
                        <div className="flex gap-3 ml-auto">
                            <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                            <button
                                type="submit"
                                onClick={() => { openAddStockOnSubmitRef.current = false; }}
                                className={product ? 'btn-primary' : 'btn-secondary'}
                            >
                                Save Product
                            </button>
                            {!product && (
                                <button
                                    type="submit"
                                    onClick={() => { openAddStockOnSubmitRef.current = true; }}
                                    className="btn-primary"
                                >
                                    Save &amp; Add Stock
                                </button>
                            )}
                        </div>
                    </ModalFooter>
                </form>
        </Modal>
    );
};


const InventoryStatCard: React.FC<{ title: string; value: string; icon: React.ReactElement; onClick?: () => void }> = ({ title, value, icon, onClick }) => (
    <div
        role={onClick ? 'button' : undefined}
        tabIndex={onClick ? 0 : undefined}
        onClick={onClick}
        onKeyDown={onClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } } : undefined}
        className={`bg-bg-secondary p-4 rounded-xl shadow-lg border border-border-color flex items-center space-x-4 ${onClick ? 'cursor-pointer hover:border-brand-red/40 transition-colors' : ''}`}
    >
        <div className="p-3 bg-brand-red/10 rounded-lg text-brand-red">
            {icon}
        </div>
        <div>
            <p className="text-sm text-text-muted font-medium">{title}</p>
            <p className="text-2xl font-bold text-text-primary">{value}</p>
        </div>
    </div>
);

type SortKey = 'name' | 'category' | 'totalStock' | 'dealerPrice' | 'mrp';

export const InventoryPage: React.FC<{ onNavigate?: (page: Page) => void }> = ({ onNavigate }) => {
    const { inventory, addStock, updateStockQuantity, updateBatchDetails, deleteBatch, scrapInventory, markScrapSold } = useAppData();
    const { productTypes, addProductType, updateProductType, deleteProductType } = useMasterData();
    const { config } = useConfig();
    const { userRole } = useAuth();
    const { formatTechnology } = useTerminology();
    
    const defaultFirm = config.firms.find(f => f.id === config.preferences.defaultFirmId) || config.firms[0];
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';
    const [isManageStockModalOpen, setManageStockModalOpen] = useState(false);
    const [isProductFormOpen, setProductFormOpen] = useState(false);
    const [productToEdit, setProductToEdit] = useState<ProductType | null>(null);
    const [productForStock, setProductForStock] = useState<ProductType | null>(null);
    const [productToDelete, setProductToDelete] = useState<ProductType | null>(null);
    const [scrapToMarkSold, setScrapToMarkSold] = useState<ScrapItem | null>(null);

    const [searchQuery, setSearchQuery] = useState('');
    const [lowStockOnly, setLowStockOnly] = useState(false);
    const [expandedProductId, setExpandedProductId] = useState<string | null>(null);
    const [sortConfig, setSortConfig] = useState<{ key: SortKey; direction: 'asc' | 'desc' }>({ key: 'name', direction: 'asc' });
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(25);
    const [itemToAdjust, setItemToAdjust] = useState<InventoryItem | null>(null);
    const [itemForHistory, setItemForHistory] = useState<InventoryItem | null>(null);
    const [barcodePrintQueue, setBarcodePrintQueue] = useState<BarcodeLabelEntry[] | null>(null);
    const [selectedBatchIds, setSelectedBatchIds] = useState<Set<string>>(() => new Set());
    const [isStockTakeOpen, setStockTakeOpen] = useState(false);
    const [pendingStockTakeDraftPrompt, setPendingStockTakeDraftPrompt] = useState(false);
    const [restoreStockTakeDraft, setRestoreStockTakeDraft] = useState(false);
    const [activeTab, setActiveTab] = useState<'stock' | 'scrap' | 'suppliers'>('stock');

    const tryOpenStockTake = () => {
        if (hasStockTakeDraft()) {
            setPendingStockTakeDraftPrompt(true);
        } else {
            setRestoreStockTakeDraft(false);
            setStockTakeOpen(true);
        }
    };
    const { addToast } = useToast();

    const applyInventorySearchIntent = useCallback(() => {
        const prefill = consumeInventorySearchRequest();
        if (prefill) {
            setActiveTab('stock');
            setSearchQuery(prefill.query ?? '');
            setLowStockOnly(Boolean(prefill.lowStockOnly));
            setCurrentPage(1);
        }
    }, []);

    usePageIntent(applyInventorySearchIntent);

    useBarcodeWedge(activeTab === 'stock' && !isManageStockModalOpen && !isProductFormOpen && !isStockTakeOpen && !barcodePrintQueue, (code) => {
        setSearchQuery(code);
        addToast(`Looking up: ${code}`, 'info');
    });

    useEffect(() => {
        setSelectedBatchIds(new Set());
    }, [expandedProductId, activeTab]);

    const openBarcodePrintQueue = useCallback((items: InventoryItem[], product?: ProductType) => {
        const entries = items.map(item =>
            buildBarcodeLabelEntry(
                item,
                product ?? productTypes.find(pt => pt.id === item.productTypeId),
            ),
        );
        if (entries.length === 0) return;
        setBarcodePrintQueue(entries);
    }, [productTypes]);

    const toggleBatchSelection = useCallback((itemId: string) => {
        setSelectedBatchIds(prev => {
            const next = new Set(prev);
            if (next.has(itemId)) {
                next.delete(itemId);
            } else {
                next.add(itemId);
            }
            return next;
        });
    }, []);

    const toggleSelectAllBatches = useCallback((items: InventoryItem[]) => {
        const itemIds = items.map(i => i.id);
        setSelectedBatchIds(prev => {
            const allSelected = itemIds.length > 0 && itemIds.every(id => prev.has(id));
            const next = new Set(prev);
            if (allSelected) {
                itemIds.forEach(id => next.delete(id));
            } else {
                itemIds.forEach(id => next.add(id));
            }
            return next;
        });
    }, []);

    const stockInventory = useMemo(() => inventory, [inventory]);

     const { totalCostValue, totalMrpValue, lowStockCount } = useMemo(() => {
        const cost = stockInventory.reduce((sum, item) => sum + item.purchasePrice * item.stock, 0);
        const mrp = stockInventory.reduce((sum, item) => sum + (item.mrp * item.stock), 0);
        
        const lowStockProducts = productTypes.filter(pt => {
            if (!pt.lowStockThreshold || pt.lowStockThreshold <= 0) return false;
            const totalStock = stockInventory
                .filter(inv => inv.productTypeId === pt.id)
                .reduce((sum, item) => sum + item.stock, 0);
            return totalStock <= pt.lowStockThreshold;
        });

        return {
            totalCostValue: cost,
            totalMrpValue: mrp,
            lowStockCount: lowStockProducts.length
        };
    }, [stockInventory, productTypes]);

    const filteredAndSortedProducts = useMemo(() => {
        let products = filterInventoryProducts(productTypes, stockInventory, searchQuery);

        if (lowStockOnly) {
            products = products.filter(p =>
                p.lowStockThreshold > 0 && p.totalStock <= p.lowStockThreshold
            );
        }

        products.sort((a, b) => {
            let aValue: any = a[sortConfig.key as keyof typeof a];
            let bValue: any = b[sortConfig.key as keyof typeof b];

            if (sortConfig.key === 'name') {
                aValue = `${a.brandName} ${a.name}`;
                bValue = `${b.brandName} ${b.name}`;
            } else if (sortConfig.key === 'dealerPrice') {
                 const aPrices = a.inventoryItems.map(i => i.purchasePrice);
                 const bPrices = b.inventoryItems.map(i => i.purchasePrice);
                 aValue = aPrices.length ? Math.min(...aPrices) : 0;
                 bValue = bPrices.length ? Math.min(...bPrices) : 0;
            } else if (sortConfig.key === 'mrp') {
                 const aPrices = a.inventoryItems.map(i => i.mrp);
                 const bPrices = b.inventoryItems.map(i => i.mrp);
                 aValue = aPrices.length ? Math.min(...aPrices) : 0;
                 bValue = bPrices.length ? Math.min(...bPrices) : 0;
            }

            if (aValue < bValue) return sortConfig.direction === 'asc' ? -1 : 1;
            if (aValue > bValue) return sortConfig.direction === 'asc' ? 1 : -1;
            return 0;
        });

        return products;
    }, [productTypes, stockInventory, searchQuery, sortConfig, lowStockOnly]);

    const totalPages = Math.ceil(filteredAndSortedProducts.length / itemsPerPage) || 1;

    useEffect(() => {
        setCurrentPage(1);
    }, [searchQuery, lowStockOnly, sortConfig, activeTab, itemsPerPage]);

    useEffect(() => {
        if (currentPage > totalPages) {
            setCurrentPage(totalPages);
        }
    }, [currentPage, totalPages]);

    const paginatedProducts = useMemo(() => {
        const startIndex = (currentPage - 1) * itemsPerPage;
        return filteredAndSortedProducts.slice(startIndex, startIndex + itemsPerPage);
    }, [filteredAndSortedProducts, currentPage, itemsPerPage]);


    const getPriceRange = (items: InventoryItem[], key: 'purchasePrice' | 'mrp') => {
        if (items.length === 0) return 'N/A';
        const prices = items.map(item => item[key]);
        const min = Math.min(...prices);
        const max = Math.max(...prices);
        const currency = currencySymbol;

        if (min === max) return `${currency}${min.toLocaleString('en-IN')}`;
        return `${currency}${min.toLocaleString('en-IN')} - ${currency}${max.toLocaleString('en-IN')}`;
    };

    const handleSaveProduct = (
        data: Omit<ProductType, 'id'> | ProductType,
        options?: { openAddStock?: boolean }
    ) => {
        let savedProduct: ProductType;
        if ('id' in data) {
            updateProductType(data);
            savedProduct = data;
        } else {
            savedProduct = addProductType(data);
        }
        setProductFormOpen(false);
        setProductToEdit(null);
        if (options?.openAddStock) {
            handleOpenManageStock(savedProduct);
        }
    };

    const handleOpenProductForm = (product?: ProductType) => {
        setProductToEdit(product || null);
        setProductFormOpen(true);
    };

    const handleOpenManageStock = (product: ProductType) => {
        setProductForStock(product);
        setManageStockModalOpen(true);
    };
    
    const handleDeleteConfirm = () => {
        if (productToDelete) {
            deleteProductType(productToDelete.id);
            setProductToDelete(null);
        }
    };
    
    const handleOpenAdjustModal = (item: InventoryItem) => setItemToAdjust(item);
    const handleOpenHistoryModal = (item: InventoryItem) => setItemForHistory(item);


    const SortableHeader: React.FC<{ sortKey: SortKey; children: React.ReactNode; className?: string }> = ({ sortKey, children, className }) => {
        const isSorted = sortConfig.key === sortKey;
        const direction = sortConfig.direction;

        const requestSort = () => {
            let newDirection: 'asc' | 'desc' = 'asc';
            if (isSorted && direction === 'asc') {
                newDirection = 'desc';
            }
            setSortConfig({ key: sortKey, direction: newDirection });
        };

        return (
            <th className={`p-4 ${className || ''}`}>
                <button onClick={requestSort} className="group flex items-center gap-2 uppercase text-xs font-bold tracking-wider">
                    {children}
                    <div className="w-4 h-4">
                        {isSorted ? (direction === 'asc' ? <IconChevronUp /> : <IconChevronDown />) : <IconChevronUp className="opacity-0 group-hover:opacity-50 transition-opacity" />}
                    </div>
                </button>
            </th>
        );
    };
    
    const getStockStatus = (product: { totalStock: number; lowStockThreshold: number }) => {
        if (product.totalStock === 0) return { level: 100, color: 'bg-red-500/80', textColor: 'text-red-500' };
        const threshold = product.lowStockThreshold;
        if (threshold === 0) return { level: 100, color: 'bg-green-500/80', textColor: 'text-green-500' };
        
        if (product.totalStock <= threshold) return { level: (product.totalStock / threshold) * 50, color: 'bg-red-500/80', textColor: 'text-red-500' };
        if (product.totalStock <= threshold * 1.5) return { level: 50 + ((product.totalStock - threshold) / (threshold * 0.5)) * 25, color: 'bg-yellow-500/80', textColor: 'text-yellow-500' };
        return { level: 75 + Math.min(25, ((product.totalStock - threshold * 1.5) / threshold) * 25), color: 'bg-green-500/80', textColor: 'text-green-500' };
    };


    return (
        <div className="page-shell">
            <PageHeader title="Products & Inventory" subtitle="One stock pool for the whole shop">
                    {activeTab !== 'suppliers' && (
                        <>
                            <SearchInput
                              value={searchQuery}
                              onChange={setSearchQuery}
                              placeholder="Search by name, barcode, serial..."
                            />
                            <button
                                type="button"
                                onClick={() => setLowStockOnly(v => !v)}
                                className={`filter-pill flex-shrink-0 ${lowStockOnly ? 'active' : ''}`}
                            >
                                Low Stock
                            </button>
                            <button onClick={tryOpenStockTake} className="btn-secondary flex-shrink-0">
                                <IconAdjustments className="h-4 w-4" /> Stock Take
                            </button>
                            {userRole === 'admin' && (
                                <button onClick={() => handleOpenProductForm()} className="btn-primary flex-shrink-0">
                                    <IconPlus className="h-4 w-4" /> Add Product
                                </button>
                            )}
                        </>
                    )}
            </PageHeader>

            {activeTab !== 'suppliers' && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {userRole === 'admin' && (
                        <InventoryStatCard title="Total Inventory Value (Cost)" value={`${currencySymbol}${totalCostValue.toLocaleString('en-IN')}`} icon={<IconBox />} />
                    )}
                    <InventoryStatCard title="Total Inventory Value (MRP)" value={`${currencySymbol}${totalMrpValue.toLocaleString('en-IN')}`} icon={<IconTrendingUp />} />
                    <InventoryStatCard
                        title="Low Stock Items"
                        value={lowStockCount.toString()}
                        icon={<IconAlertTriangle />}
                        onClick={() => setLowStockOnly(v => !v)}
                    />
                </div>
            )}
            
            <TabBar
                tabs={[
                    { id: 'stock' as const, label: 'Current Stock' },
                    { id: 'scrap' as const, label: `Scrap / Old Batteries (${scrapInventory.filter(s => s.status === 'In Stock').length})` },
                    ...(userRole === 'admin' ? [{ id: 'suppliers' as const, label: 'Suppliers' }] : []),
                ]}
                activeTab={activeTab}
                onChange={setActiveTab}
                ariaLabel="Inventory views"
                className="mt-2"
            />

            {activeTab === 'stock' && (
                <div className="card-section">
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm text-left text-text-secondary">
                            <thead className="text-xs text-text-primary uppercase bg-bg-tertiary sticky top-0 z-10">
                                <tr>
                                    <th className="p-4 w-8"></th>
                                    <SortableHeader sortKey="name">Product Name</SortableHeader>
                                    <SortableHeader sortKey="category">Category</SortableHeader>
                                    <th className="p-4">Tech & Specs</th>
                                    {userRole === 'admin' && <SortableHeader sortKey="dealerPrice" className="text-right">Dealer Price</SortableHeader>}
                                    <SortableHeader sortKey="mrp" className="text-right">MRP</SortableHeader>
                                    <SortableHeader sortKey="totalStock" className="w-48">Total Stock</SortableHeader>
                                    <th className="p-4 text-center">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {paginatedProducts.length > 0 ? paginatedProducts.map((p) => {
                                    const stockStatus = getStockStatus(p);
                                    const isExpanded = expandedProductId === p.id || (searchQuery.length > 0 && p.inventoryItems.length > 0);
                                    
                                    return (
                                    <React.Fragment key={p.id}>
                                        <tr
                                            tabIndex={0}
                                            aria-expanded={isExpanded}
                                            className="border-b border-border-color hover:bg-bg-tertiary cursor-pointer"
                                            onClick={() => setExpandedProductId(expandedProductId === p.id ? null : p.id)}
                                            onKeyDown={(e) => {
                                                if (e.target !== e.currentTarget) return;
                                                if (e.key === 'Enter' || e.key === ' ') {
                                                    e.preventDefault();
                                                    setExpandedProductId(expandedProductId === p.id ? null : p.id);
                                                }
                                            }}
                                        >
                                            <td className="p-4"><IconChevronDown className={`transition-transform ${isExpanded ? 'rotate-180' : ''}`} /></td>
                                            <td className="p-4 font-medium text-text-primary">
                                                {p.brandName} {p.name}
                                            </td>
                                            <td className="p-4"><span className="px-2 py-1 bg-blue-100 text-blue-800 text-xs rounded-full">{p.category}</span></td>
                                            <td className="p-4 text-xs text-text-muted">
                                                <div>{[p.specifications.capacity, p.specifications.voltage].filter(Boolean).join(' / ') || '—'}</div>
                                                {p.specifications.technology && <div>{formatTechnology(p.specifications.technology)}</div>}
                                                {p.specifications.cRating && p.specifications.cRating !== 'N/A' && <div className="font-semibold text-brand-red">{p.specifications.cRating}</div>}
                                            </td>
                                            {userRole === 'admin' && (
                                                <td className="p-4 text-right font-mono text-xs">{getPriceRange(p.inventoryItems, 'purchasePrice')}</td>
                                            )}
                                            <td className="p-4 text-right font-mono">{getPriceRange(p.inventoryItems, 'mrp')}</td>
                                            <td className="p-4">
                                                <div className="flex items-center gap-3">
                                                    <span className={`font-bold text-lg w-10 text-right ${stockStatus.textColor}`}>{p.totalStock}</span>
                                                    <div className="w-full bg-bg-tertiary rounded-full h-2"><div className={`${stockStatus.color} h-2 rounded-full`} style={{ width: `${stockStatus.level}%` }}></div></div>
                                                </div>
                                            </td>
                                            <td className="p-4">
                                                <div className="flex justify-center items-center gap-2">
                                                    {userRole === 'admin' && (
                                                        <>
                                                            <button onClick={(e) => { e.stopPropagation(); handleOpenManageStock(p); }} className="btn-info btn-sm">Manage Stock</button>
                                                            <button onClick={(e) => { e.stopPropagation(); handleOpenProductForm(p); }} className="btn-secondary btn-sm">Edit</button>
                                                            <button onClick={(e) => { e.stopPropagation(); setProductToDelete(p); }} className="btn-icon text-red-500 hover:bg-red-500/10" aria-label={`Delete ${p.brandName} ${p.name}`}><IconTrash /></button>
                                                        </>
                                                    )}
                                                    {userRole !== 'admin' && (
                                                        <span className="text-xs text-text-muted">Expand for stock</span>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                        {isExpanded && (() => {
                                            const inStockItems = p.inventoryItems.filter(i => i.stock > 0);
                                            const selectedInStockItems = inStockItems.filter(i => selectedBatchIds.has(i.id));
                                            const allInStockSelected = inStockItems.length > 0 && selectedInStockItems.length === inStockItems.length;

                                            return (
                                            <tr className="bg-bg-primary/50 shadow-inner">
                                                <td colSpan={userRole === 'admin' ? 8 : 7} className="p-0">
                                                    <div className="p-4 md:p-6">
                                                        <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-4 gap-4">
                                                            <div>
                                                                <h4 className="font-bold text-lg text-text-primary flex items-center gap-2">
                                                                    <IconBox className="h-5 w-5 text-text-muted"/>
                                                                    Batch Inventory
                                                                </h4>
                                                                <p className="text-sm text-text-muted mt-1">
                                                                    In stock: <span className="font-medium text-text-secondary">{inStockItems.length}</span>
                                                                    {p.inventoryItems.some(i => i.stock === 0 && i.serialNumber) && (
                                                                        <> · Sold: <span className="font-medium text-text-secondary">{p.inventoryItems.filter(i => i.stock === 0 && i.serialNumber).length}</span></>
                                                                    )}
                                                                </p>
                                                                <p className="text-xs text-text-muted mt-0.5">
                                                                    {p.defaultGuaranteeMonths ? `${p.defaultGuaranteeMonths} mo guarantee` : 'No guarantee'}
                                                                    {p.defaultWarrantyMonths ? ` + ${p.defaultWarrantyMonths} mo warranty` : ''}
                                                                </p>
                                                            </div>
                                                            <div className="flex flex-wrap gap-2">
                                                                {inStockItems.length > 0 && (
                                                                    <>
                                                                        <button
                                                                            type="button"
                                                                            onClick={(e) => { e.stopPropagation(); openBarcodePrintQueue(selectedInStockItems, p); }}
                                                                            disabled={selectedInStockItems.length === 0}
                                                                            className="btn-secondary"
                                                                        >
                                                                            <IconPrint className="h-4 w-4" />
                                                                            Print Selected{selectedInStockItems.length > 0 ? ` (${selectedInStockItems.length})` : ''}
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            onClick={(e) => { e.stopPropagation(); openBarcodePrintQueue(inStockItems, p); }}
                                                                            className="btn-secondary"
                                                                        >
                                                                            <IconPrint className="h-4 w-4" />
                                                                            Print All In-Stock Serials
                                                                        </button>
                                                                    </>
                                                                )}
                                                                {userRole === 'admin' && (
                                                                    <button onClick={(e) => { e.stopPropagation(); handleOpenManageStock(p); }} className="btn-info">
                                                                        <IconPlus className="h-4 w-4" /> Add Stock
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </div>

                                                        {inStockItems.length > 0 ? (
                                                            <div className="bg-bg-secondary rounded-lg border border-border-color overflow-hidden">
                                                                <table className="w-full text-sm">
                                                                    <thead className="bg-bg-tertiary border-b border-border-color text-xs uppercase text-text-muted font-semibold tracking-wider">
                                                                        <tr>
                                                                            <th className="p-4 w-10 text-center">
                                                                                <input
                                                                                    type="checkbox"
                                                                                    checked={allInStockSelected}
                                                                                    onChange={() => toggleSelectAllBatches(inStockItems)}
                                                                                    onClick={(e) => e.stopPropagation()}
                                                                                    aria-label={`Select all in-stock items for ${p.brandName} ${p.name}`}
                                                                                    className="rounded border-border-color cursor-pointer"
                                                                                />
                                                                            </th>
                                                                            <th className="p-4 text-left">Serial / Batch</th>
                                                                            <th className="p-4 text-left">Dates & Age</th>
                                                                            {userRole === 'admin' && <th className="p-4 text-right">Cost Price</th>}
                                                                            <th className="p-4 text-right">MRP</th>
                                                                            <th className="p-4 text-center">Stock Level</th>
                                                                            <th className="p-4 text-center">Actions</th>
                                                                        </tr>
                                                                    </thead>
                                                                    <tbody className="divide-y divide-border-color">
                                                                        {inStockItems.map(item => {
                                                                            const ageInDays = Math.floor((Date.now() - new Date(item.purchaseDate).getTime()) / (1000 * 60 * 60 * 24));
                                                                            const isRowSelected = selectedBatchIds.has(item.id);
                                                                            return (
                                                                            <tr key={item.id} className={`hover:bg-bg-tertiary/40 transition-colors group ${isRowSelected ? 'bg-brand-red/5' : ''}`}>
                                                                                <td className="p-4 w-10 text-center">
                                                                                    <input
                                                                                        type="checkbox"
                                                                                        checked={isRowSelected}
                                                                                        onChange={() => toggleBatchSelection(item.id)}
                                                                                        onClick={(e) => e.stopPropagation()}
                                                                                        aria-label={`Select ${item.serialNumber || item.batchNumber || item.id}`}
                                                                                        className="rounded border-border-color cursor-pointer"
                                                                                    />
                                                                                </td>
                                                                                <td className="p-4">
                                                                                    <div className="flex flex-col gap-1">
                                                                                        <div className="font-mono font-medium text-text-primary">
                                                                                            {item.serialNumber || <span className="text-text-muted italic">No serial</span>}
                                                                                        </div>
                                                                                        {item.batchNumber && (
                                                                                            <div className="text-xs text-text-secondary">
                                                                                                Batch: {item.batchNumber}
                                                                                            </div>
                                                                                        )}
                                                                                        <span className={`self-start text-[10px] px-1.5 py-0.5 rounded border ${item.type === 'New' ? 'bg-green-50 text-green-700 border-green-200' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
                                                                                            {item.type}
                                                                                        </span>
                                                                                    </div>
                                                                                </td>
                                                                                <td className="p-4">
                                                                                    <div className="text-text-primary font-medium">{new Date(item.purchaseDate).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}</div>
                                                                                    <div className={`text-xs mt-0.5 font-medium ${ageInDays > 180 ? 'text-red-500' : ageInDays > 90 ? 'text-yellow-600' : 'text-green-600'}`}>
                                                                                        {ageInDays} days old
                                                                                    </div>
                                                                                </td>
                                                                                {userRole === 'admin' && (
                                                                                    <td className="p-4 text-right font-mono text-text-secondary text-xs">
                                                                                        {currencySymbol}{item.purchasePrice.toLocaleString('en-IN')}
                                                                                    </td>
                                                                                )}
                                                                                <td className="p-4 text-right font-mono font-medium text-text-primary">
                                                                                    {currencySymbol}{item.mrp.toLocaleString('en-IN')}
                                                                                </td>
                                                                                <td className="p-4 text-center">
                                                                                     <span className={`inline-flex items-center justify-center px-2.5 py-1 rounded-md text-sm font-bold ${item.stock > 0 ? 'bg-blue-50 text-blue-700' : 'bg-gray-100 text-gray-500'}`}>
                                                                                        {item.stock}
                                                                                     </span>
                                                                                </td>
                                                                                <td className="p-4">
                                                                                    <div className="flex justify-center items-center gap-2 opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity">
                                                                                         <button onClick={(e) => {e.stopPropagation(); openBarcodePrintQueue([item], p)}} title="Print Barcodes" className="btn-icon" aria-label="Print barcodes">
                                                                                             <IconPrint className="h-4 w-4"/>
                                                                                         </button>
                                                                                        <button onClick={(e) => {e.stopPropagation(); handleOpenAdjustModal(item)}} title="Adjust Stock" className="btn-icon text-yellow-600 hover:bg-yellow-500/10" aria-label="Adjust stock"><IconAdjustments className="h-4 w-4" /></button>
                                                                                        <button onClick={(e) => {e.stopPropagation(); handleOpenHistoryModal(item)}} title="View History" className="btn-icon text-purple-600 hover:bg-purple-500/10" aria-label="View history"><IconHistory className="h-4 w-4" /></button>
                                                                                    </div>
                                                                                </td>
                                                                            </tr>
                                                                        )})}
                                                                    </tbody>
                                                                </table>
                                                            </div>
                                                        ) : (
                                                            <div className="text-center py-8 bg-bg-secondary rounded-lg border border-border-color border-dashed">
                                                                <IconBox className="h-10 w-10 text-text-muted mx-auto mb-2 opacity-50" />
                                                                <p className="text-text-muted font-medium">No stock available for this product.</p>
                                                                {userRole === 'admin' && (
                                                                    <button onClick={(e) => { e.stopPropagation(); handleOpenManageStock(p); }} className="mt-4 text-blue-600 hover:text-blue-800 text-sm font-bold">
                                                                        + Add Initial Stock
                                                                    </button>
                                                                )}
                                                            </div>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                            );
                                        })()}
                                    </React.Fragment>
                                )}) : (
                                    <tr><td colSpan={userRole === 'admin' ? 8 : 7}>
                                        <EmptyState
                                            icon={<IconBox/>}
                                            title="No Products Found"
                                            message={userRole === 'admin' ? 'Add your first product or import your catalog and opening stock from Excel, CSV, or Tally XML.' : 'No products found matching your search.'}
                                            action={userRole === 'admin' ? {label: 'Add New Product', onClick: () => handleOpenProductForm()} : undefined}
                                            secondaryAction={userRole === 'admin' && onNavigate ? {
                                                label: 'Import via Migration Wizard',
                                                onClick: () => {
                                                    requestOpenMigrationWizard();
                                                    onNavigate('Settings');
                                                }
                                            } : undefined}
                                        />
                                    </td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                    <PaginationBar
                        currentPage={currentPage}
                        totalPages={totalPages}
                        onPageChange={setCurrentPage}
                        itemsPerPage={itemsPerPage}
                        onItemsPerPageChange={setItemsPerPage}
                    />
                </div>
            )}

            {activeTab === 'scrap' && (
                <div className="card-section-padded">
                     <h3 className="text-lg font-bold text-text-primary mb-4">Old / Scrap Batteries</h3>
                     <div className="overflow-x-auto">
                        <table className="w-full text-sm text-left text-text-secondary">
                            <thead className="text-xs text-text-primary uppercase bg-bg-tertiary">
                                <tr>
                                    <th className="p-3">Date Received</th>
                                    <th className="p-3">Product Name</th>
                                    <th className="p-3">Category</th>
                                    {userRole === 'admin' && <th className="p-3 text-right">Cost (Purchase Price)</th>}
                                    <th className="p-3 text-center">Status</th>
                                    <th className="p-3">Notes</th>
                                    <th className="p-3 text-center">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {scrapInventory.length > 0 ? scrapInventory.map(item => (
                                    <tr key={item.id} className="border-b border-border-color hover:bg-bg-tertiary">
                                        <td className="p-3">{new Date(item.date).toLocaleDateString()}</td>
                                        <td className="p-3 font-medium text-text-primary">{item.productName}</td>
                                        <td className="p-3">{item.category}</td>
                                        {userRole === 'admin' && <td className="p-3 text-right font-mono">{currencySymbol}{item.purchasePrice}</td>}
                                        <td className="p-3 text-center">
                                            <span className={`px-2 py-1 text-xs font-bold rounded-full ${item.status === 'In Stock' ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-800'}`}>
                                                {item.status}
                                            </span>
                                        </td>
                                        <td className="p-3 text-xs text-text-muted max-w-xs truncate">{item.notes}</td>
                                        <td className="p-3 text-center">
                                            {item.status === 'In Stock' && (
                                                <button onClick={() => setScrapToMarkSold(item)} className="btn-link text-xs font-bold">Mark Sold</button>
                                            )}
                                        </td>
                                    </tr>
                                )) : (
                                    <tr><td colSpan={userRole === 'admin' ? 7 : 6}><EmptyState icon={<IconBox />} title="No Scrap Inventory" message="Old batteries received as buybacks will appear here." /></td></tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {userRole === 'admin' && activeTab === 'suppliers' && <SuppliersView onNavigate={onNavigate} />}

            {isProductFormOpen && <ProductFormModal product={productToEdit} onSave={handleSaveProduct} onClose={() => setProductFormOpen(false)} />}
            {isManageStockModalOpen && productForStock && (
                <AddStockModal
                    productType={productForStock}
                    existingBatches={inventory.filter(i => i.productTypeId === productForStock.id)}
                    onClose={() => setManageStockModalOpen(false)}
                    onAddBatch={(newItem) => addStock({ ...newItem, firmId: sharedInventoryFirmId() })}
                    onUpdateBatchDetails={updateBatchDetails}
                    onDeleteBatch={deleteBatch}
                />
            )}
            {productToDelete && <ConfirmationModal title="Delete Product" message={`Are you sure you want to delete ${productToDelete.brandName} ${productToDelete.name}? This cannot be undone.`} confirmText="Delete" onConfirm={handleDeleteConfirm} onCancel={() => setProductToDelete(null)} />}
            {scrapToMarkSold && (
                <ConfirmationModal
                    title="Mark Scrap as Sold"
                    message={`Are you sure you want to mark "${scrapToMarkSold.productName}" as sold?`}
                    confirmText="Mark Sold"
                    variant="default"
                    onConfirm={async () => {
                        await markScrapSold(scrapToMarkSold.id);
                        setScrapToMarkSold(null);
                    }}
                    onCancel={() => setScrapToMarkSold(null)}
                />
            )}
            
            {itemToAdjust && <StockAdjustmentModal item={itemToAdjust} productType={productTypes.find(p => p.id === itemToAdjust.productTypeId)!} onClose={() => setItemToAdjust(null)} />}
            {itemForHistory && <InventoryHistoryModal item={itemForHistory} productType={productTypes.find(p => p.id === itemForHistory.productTypeId)!} onClose={() => setItemForHistory(null)} />}
            {barcodePrintQueue && barcodePrintQueue.length > 0 && (
                <BarcodeModal
                    entries={barcodePrintQueue}
                    onClose={() => setBarcodePrintQueue(null)}
                />
            )}
            {isStockTakeOpen && (
                <StockTakeModal
                    restoreDraft={restoreStockTakeDraft}
                    onClose={() => {
                        setStockTakeOpen(false);
                        setRestoreStockTakeDraft(false);
                    }}
                />
            )}
            {pendingStockTakeDraftPrompt && (
                <ConfirmationModal
                    title="Resume Unfinished Stock Take?"
                    message="You have an unfinished stock take draft. Resume where you left off or start fresh?"
                    variant="default"
                    confirmText="Resume Draft"
                    cancelText="Start Fresh"
                    onConfirm={() => {
                        setPendingStockTakeDraftPrompt(false);
                        setRestoreStockTakeDraft(true);
                        setStockTakeOpen(true);
                    }}
                    onCancel={() => {
                        clearStockTakeDraft();
                        setPendingStockTakeDraftPrompt(false);
                        setRestoreStockTakeDraft(false);
                        setStockTakeOpen(true);
                    }}
                    onDismiss={() => setPendingStockTakeDraftPrompt(false)}
                />
            )}
        </div>
    );
};