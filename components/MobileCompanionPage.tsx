import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { BrandMark } from './BrandMark.tsx';
import { Page, InventoryItem, ProductType, WarrantyClaim, WarrantyLog } from '../types.ts';
import { useAppData } from '../context/AppDataContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { BarcodeScanner } from './BarcodeScanner.tsx';
import { MobileInstallBanner } from './MobileInstallBanner.tsx';
import { lookupByBarcode, selectAvailableInventoryUnit, searchInventory, getProductName, InventoryLookupResult } from '../utils/inventoryLookup.ts';
import { lookupWarrantyBySerial, getWarrantyStatus } from '../utils/warrantyLookup.ts';
import { requestWarrantySearch, requestViewReceipt } from '../utils/pageActions.ts';
import { WarrantyClaimModal } from './warranty/WarrantyClaimModal.tsx';
import { getMobilePrefs, setMobilePrefs, MobilePrefs } from '../utils/mobilePrefs.ts';
import {
    requestOpenSale,
    MobileSaleQueueItem,
} from '../utils/mobileSaleQueue.ts';
import { api, ApiError } from '../utils/api.ts';
import { useSaleQueue } from '../hooks/useSaleQueue.ts';
import { hapticError, hapticSuccess, playScanBeep, playScanErrorBeep } from '../utils/haptics.ts';
import { isSerialInInventory, isSerialTrackedItem, findSerialInventoryRecord } from '../utils/serialNumbers.ts';
import { sharedInventoryFirmId } from '../utils/sharedInventory.ts';
import { IconPlus, IconMinus, IconAlertTriangle, IconTrash, IconSales, IconSettings, IconUpload } from './icons.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { FormField, FormInput, FormTextarea, FormSelect } from './FormField.tsx';

import { readMobileInvoiceImage } from '../utils/imageFile.ts';
import { requestOpenPurchase } from '../utils/mobilePurchaseQueue.ts';
import { MobileModelPickerSheet } from './mobile/MobileModelPickerSheet.tsx';
import { OfflineSyncDrawer } from './mobile/OfflineSyncDrawer.tsx';
import { MobileConnectPanel } from './MobileConnectPanel.tsx';
import { SharedStockHint } from './SharedStockHint.tsx';
import { DEFAULT_SALE_CATEGORIES } from '../constants.ts';
import { getGstRateForHsn, INDIAN_STATES, resolveGstMetadata, splitTaxAmount } from '../indianGST.ts';
import { computeQuickSaleTaxAndMetadata } from '../utils/posGstMetadata.ts';
import { validateTransactionGstCompliance } from '../utils/gstCompliance.ts';
import { isStorageHydrated } from '../hooks/useApiStorage.tsx';
import { CartItem } from './sales/types.ts';
import {
    COUNT_BASELINE_KEY,
    clearAddBatteryDraft,
    clearCountMapDraft,
    clearOfflineStockQueue,
    enqueueOfflineStock,
    loadAddBatteryDraft,
    loadCountMapDraft,
    loadOfflineStockQueue,
    MAX_OFFLINE_STOCK_QUEUE,
    PendingOfflineStockItem,
    removeOfflineStockItem,
    saveAddBatteryDraft,
    saveCountMapDraft,
    saveOfflineStockQueue,
    updateOfflineStockItem,
    validateQueuedStockAgainstInventory,
} from '../utils/offlineDraftStore.ts';

type MobileMode = 'scan' | 'sale' | 'add' | 'count' | 'inventory' | 'warranty' | 'purchase';

const SALE_MATCH_TYPES = new Set(['serial', 'inventory_id', 'batch']);
const COUNT_MATCH_TYPES = new Set(['serial', 'inventory_id', 'batch']);

interface ScanHistoryEntry {
    code: string;
    label: string;
    at: string;
}

interface MobileCompanionPageProps {
    onNavigate?: (page: Page) => void;
}

const SCAN_HISTORY_KEY = 'bsms_mobile_scan_history';
const MAX_HISTORY = 15;

function loadScanHistory(): ScanHistoryEntry[] {
    try {
        const raw = sessionStorage.getItem(SCAN_HISTORY_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
}

function saveScanHistory(entries: ScanHistoryEntry[]) {
    sessionStorage.setItem(SCAN_HISTORY_KEY, JSON.stringify(entries.slice(0, MAX_HISTORY)));
}

const ModeTab: React.FC<{ label: string; active: boolean; onClick: () => void; badge?: number }> = ({ label, active, onClick, badge }) => (
    <button
        onClick={onClick}
        className={`relative flex-shrink-0 px-3 py-2 text-sm font-semibold rounded-lg transition-colors ${
            active ? 'btn-primary shadow-md' : 'bg-bg-tertiary text-text-muted'
        }`}
    >
        {label}
        {badge !== undefined && badge > 0 && (
            <span className="absolute -top-1 -right-1 bg-white text-brand-red text-[10px] font-bold w-4 h-4 rounded-full flex items-center justify-center">
                {badge > 9 ? '9+' : badge}
            </span>
        )}
    </button>
);

const ResultCard: React.FC<{
    result: InventoryLookupResult;
    currencySymbol: string;
    onAdjust?: (item: InventoryItem, delta: number) => void;
    onUpdateMrp?: (item: InventoryItem, mrp: number) => void;
    onAssignBarcode?: (product: ProductType, barcode: string) => void;
    onAddToSale?: (item: InventoryItem) => void;
    scannedCode?: string;
    compact?: boolean;
}> = ({ result, currencySymbol, onAdjust, onUpdateMrp, onAssignBarcode, onAddToSale, scannedCode, compact }) => {
    const item = result.inventoryItem;
    const product = result.productType;
    const name = getProductName(product);
    const [mrpEdit, setMrpEdit] = useState(item?.mrp?.toString() ?? '');
    const [showBatches, setShowBatches] = useState(false);

    useEffect(() => {
        setMrpEdit(item?.mrp?.toString() ?? '');
    }, [item?.id, item?.mrp]);

    const matchLabel = {
        serial: 'Serial',
        batch: 'Batch',
        inventory_id: 'ID',
        product_barcode: 'Barcode',
        product_id: 'SKU',
    }[result.matchType];

    const margin = item && item.mrp > 0
        ? Math.round(((item.mrp - item.purchasePrice) / item.mrp) * 100)
        : null;

    return (
        <div className={`bg-bg-secondary rounded-xl border border-border-color shadow-sm ${compact ? 'p-3' : 'p-4 space-y-3'}`}>
            <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                    <span className="text-[10px] uppercase font-bold tracking-wide text-brand-red">{matchLabel}</span>
                    <h3 className={`font-bold text-text-primary leading-tight ${compact ? 'text-sm' : 'text-lg'}`}>{name}</h3>
                    {product && !compact && (
                        <p className="text-xs text-text-muted mt-0.5">
                            {product.specifications.capacity} · {product.specifications.voltage}
                            {product.specifications.technology ? ` · ${product.specifications.technology}` : ''}
                        </p>
                    )}
                </div>
                <div className={`flex-shrink-0 px-2.5 py-1 rounded-full text-xs font-bold ${
                    result.totalStock <= 0 ? 'bg-status-red-bg text-status-red-text' :
                    result.totalStock <= (product?.lowStockThreshold ?? 5) ? 'bg-status-yellow-bg text-status-yellow-text' :
                    'bg-status-green-bg text-status-green-text'
                }`}>
                    {result.totalStock}
                </div>
            </div>

            {item && !compact && (
                <div className="grid grid-cols-2 gap-2 text-sm">
                    <div className={`bg-bg-tertiary rounded-lg p-2 ${item.serialNumber ? 'col-span-2' : ''}`}>
                        <p className="text-[10px] text-text-muted uppercase">Serial</p>
                        <p className="font-mono font-medium text-text-primary truncate">
                            {item.serialNumber || <span className="text-text-muted italic">Not set</span>}
                        </p>
                    </div>
                    {item.batchNumber && (
                        <div className="bg-bg-tertiary rounded-lg p-2">
                            <p className="text-[10px] text-text-muted uppercase">Batch</p>
                            <p className="font-mono font-medium text-text-primary truncate">{item.batchNumber}</p>
                        </div>
                    )}
                    <div className="bg-bg-tertiary rounded-lg p-2">
                        <p className="text-[10px] text-text-muted uppercase">Cost</p>
                        <p className="font-medium">{currencySymbol}{item.purchasePrice.toLocaleString()}</p>
                    </div>
                    <div className="bg-bg-tertiary rounded-lg p-2">
                        <p className="text-[10px] text-text-muted uppercase">MRP</p>
                        <p className="font-bold text-brand-red">{currencySymbol}{item.mrp.toLocaleString()}</p>
                        {margin !== null && <p className="text-[10px] text-status-green-text">{margin}% margin</p>}
                    </div>
                </div>
            )}

            {compact && item?.serialNumber && (
                <p className="text-xs font-mono text-text-muted mt-1 truncate">SN: {item.serialNumber}</p>
            )}

            {!item && product && result.batches.length > 1 && (
                <button
                    onClick={() => setShowBatches(!showBatches)}
                    className="text-xs text-brand-red font-medium"
                >
                    {showBatches ? 'Hide' : 'Show'} {result.batches.length} batches
                </button>
            )}
            {showBatches && result.batches.map(b => (
                <div key={b.id} className="text-xs bg-bg-tertiary rounded p-2 flex justify-between">
                    <span className="font-mono truncate">{b.serialNumber || b.batchNumber || b.id}</span>
                    <span className="font-bold ml-2">{b.stock} · {currencySymbol}{b.mrp}</span>
                </div>
            ))}

            {item && onAdjust && !isSerialTrackedItem(item) && (
                <div className="flex items-center gap-3">
                    <span className="text-sm text-text-muted">Adjust:</span>
                    <button
                        type="button"
                        onClick={() => onAdjust(item, -1)}
                        className="p-2 rounded-lg bg-bg-tertiary hover:bg-status-red-bg text-status-red-text"
                        aria-label="Decrease stock"
                    >
                        <IconMinus className="h-5 w-5" />
                    </button>
                    <span className="font-bold text-lg w-8 text-center">{item.stock}</span>
                    <button
                        type="button"
                        onClick={() => onAdjust(item, 1)}
                        className="p-2 rounded-lg bg-bg-tertiary hover:bg-status-green-bg text-status-green-text"
                        aria-label="Increase stock"
                    >
                        <IconPlus className="h-5 w-5" />
                    </button>
                </div>
            )}

            {item && onUpdateMrp && (
                <div className="flex gap-2 items-center">
                    <input type="number" value={mrpEdit} onChange={e => setMrpEdit(e.target.value)} className="form-input flex-1" placeholder="MRP" />
                    <button
                        onClick={() => { const v = parseFloat(mrpEdit); if (!isNaN(v) && v >= 0) onUpdateMrp(item, v); }}
                        className="btn-primary btn-sm"
                    >
                        Save
                    </button>
                </div>
            )}

            {item && onAddToSale && item.stock > 0 && (
                <button
                    onClick={() => onAddToSale(item)}
                    className="w-full btn-info py-2.5 text-sm"
                >
                    <IconSales className="h-4 w-4" /> Add to Sale
                </button>
            )}

            {product && onAssignBarcode && scannedCode && !product.barcode && (
                <button
                    onClick={() => onAssignBarcode(product, scannedCode)}
                    className="w-full btn-outline py-2 text-sm"
                >
                    Assign barcode "{scannedCode}"
                </button>
            )}
            {product?.barcode && (
                <p className="text-xs text-text-muted">Barcode: <span className="font-mono">{product.barcode}</span></p>
            )}
        </div>
    );
};

const WarrantyCard: React.FC<{
    log: WarrantyLog;
    activeClaim?: WarrantyClaim;
    onStartClaim?: () => void;
    onViewClaim?: () => void;
    onViewInvoice?: () => void;
    onViewWarranty?: () => void;
}> = ({ log, activeClaim, onStartClaim, onViewClaim, onViewInvoice, onViewWarranty }) => {
    const status = getWarrantyStatus(log);
    const isReplacedOrActive = log.claimStatus === 'Replaced' || log.claimStatus === 'Active' || Boolean(activeClaim);
    return (
        <div className="bg-bg-secondary rounded-xl border border-border-color p-4 space-y-3 shadow-sm">
            <div className="flex items-start justify-between gap-2">
                <div>
                    <span className="text-[10px] uppercase font-bold tracking-wide text-brand-red">Warranty</span>
                    <h3 className="text-lg font-bold text-text-primary">{log.productName}</h3>
                    <p className="text-xs font-mono text-text-muted mt-1">{log.serialNumber}</p>
                    {(log.saleCategory || log.vehicleNumber) && (
                        <p className="text-xs text-text-muted mt-1">
                            {[log.saleCategory, log.vehicleModel, log.vehicleNumber].filter(Boolean).join(' · ')}
                        </p>
                    )}
                </div>
                <span className={`px-3 py-1 rounded-full text-xs font-bold ${status.className}`}>{status.text}</span>
            </div>
            {(activeClaim || log.replacedBySerialNumber) && (
                <div className="p-2.5 rounded-lg bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-purple-800 dark:text-purple-200">
                            {activeClaim ? `Claim ${activeClaim.id} · ${activeClaim.status}` : 'Already Replaced'}
                        </span>
                        {activeClaim && <span className="font-semibold text-text-muted">{activeClaim.claimType}</span>}
                    </div>
                    {log.replacedBySerialNumber && (
                        <p className="font-mono text-purple-700 dark:text-purple-300">
                            Replaced by SN: {log.replacedBySerialNumber}
                        </p>
                    )}
                </div>
            )}
            <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="bg-bg-tertiary rounded-lg p-2">
                    <p className="text-[10px] text-text-muted uppercase">Customer</p>
                    <p className="font-medium">{log.customerName}</p>
                    <p className="text-xs text-text-muted">{log.customerPhone}</p>
                </div>
                <div className="bg-bg-tertiary rounded-lg p-2">
                    <p className="text-[10px] text-text-muted uppercase">Sale Date</p>
                    <p className="font-medium">{new Date(log.saleDate).toLocaleDateString()}</p>
                </div>
                <div className="bg-bg-tertiary rounded-lg p-2">
                    <p className="text-[10px] text-text-muted uppercase">Guarantee Until</p>
                    <p className="font-medium">{new Date(log.guaranteeEndDate).toLocaleDateString()}</p>
                </div>
                <div className="bg-bg-tertiary rounded-lg p-2">
                    <p className="text-[10px] text-text-muted uppercase">Warranty Until</p>
                    <p className="font-medium">{new Date(log.warrantyEndDate).toLocaleDateString()}</p>
                </div>
            </div>
            {status.daysRemaining !== null && status.phase !== 'expired' && status.phase !== 'replaced' && (
                <p className="text-sm text-center font-semibold text-status-green-text">
                    {status.daysRemaining} days remaining in {status.phase}
                </p>
            )}
            <div className="grid grid-cols-1 gap-2">
                {isReplacedOrActive && onViewClaim ? (
                    <button type="button" onClick={onViewClaim} className="w-full btn-primary py-2.5 text-sm">
                        View Active / Existing Claim
                    </button>
                ) : onStartClaim ? (
                    <button type="button" onClick={onStartClaim} className="w-full btn-primary py-2.5 text-sm">
                        Start RMA Claim ({status.phase === 'warranty' ? 'Pro-Rata' : 'Free Replacement'})
                    </button>
                ) : null}
                <div className="grid grid-cols-2 gap-2">
                    {onViewInvoice && (
                        <button type="button" onClick={onViewInvoice} className="btn-secondary py-2 text-xs">
                            View Invoice
                        </button>
                    )}
                    {onViewWarranty && (
                        <button type="button" onClick={onViewWarranty} className="btn-secondary py-2 text-xs">
                            Open Warranty Hub
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
};

export const MobileCompanionPage: React.FC<MobileCompanionPageProps> = ({ onNavigate }) => {
    const { userRole } = useAuth();
    // Stock-in, vendor bills and price edits write admin-only data.
    const isAdmin = userRole === 'admin';
    const { inventory, addStock, addTransaction, updateStockQuantity, updateBatchDetails, performStockTake, warrantyLogs, warrantyClaims, addPurchaseInvoiceUpload } = useAppData();
    const { productTypes, addProductType, updateProductType } = useMasterData();
    const { config } = useConfig();
    const { addToast } = useToast();

    const [mode, setMode] = useState<MobileMode>('scan');
    const [desktopView, setDesktopView] = useState<'companion' | 'pair'>('companion');
    const [firmId, setFirmId] = useState(config.firms[0]?.id ?? '');
    const [manualCode, setManualCode] = useState('');
    const [lastCode, setLastCode] = useState('');
    const [lookupResult, setLookupResult] = useState<InventoryLookupResult | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [showScanner, setShowScanner] = useState(true);
    const [scanHistory, setScanHistory] = useState<ScanHistoryEntry[]>(loadScanHistory);
    const {
        items: allQueueItems,
        pendingItems: saleQueue,
        claimedCount,
        applySnapshot: applyQueueSnapshot,
    } = useSaleQueue();
    const [countMap, setCountMap] = useState<Record<string, number>>(loadCountMapDraft);
    // Stock on hand when each row was counted: a sale made since then must not be undone.
    const [stockAtCount, setStockAtCount] = useState<Record<string, number>>(() => loadCountMapDraft(COUNT_BASELINE_KEY));
    const [editingCountId, setEditingCountId] = useState<string | null>(null);
    const [editingCountValue, setEditingCountValue] = useState('');
    const [warrantyLog, setWarrantyLog] = useState<WarrantyLog | null>(null);
    const [claimModalState, setClaimModalState] = useState<{ log: WarrantyLog; claim?: WarrantyClaim } | null>(null);
    const [prefs, setPrefs] = useState<MobilePrefs>(getMobilePrefs);
    const [showSettings, setShowSettings] = useState(false);
    const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
    const [offlineQueue, setOfflineQueue] = useState<PendingOfflineStockItem[]>(loadOfflineStockQueue);
    const [showSyncDrawer, setShowSyncDrawer] = useState(false);
    const [isSyncingOffline, setIsSyncingOffline] = useState(false);
    const [countConfirm, setCountConfirm] = useState<{ count: number; onConfirm: () => void } | null>(null);
    const [quickSaleConfirm, setQuickSaleConfirm] = useState<{
        count: number;
        total: number;
        taxAmount: number;
        taxRegime: 'Regular' | 'Composition';
        placeOfSupply: string;
    } | null>(null);
    const [lastSaleScan, setLastSaleScan] = useState<{ serial: string; label: string } | null>(null);

    const initialAddDraftRef = useRef(loadAddBatteryDraft());
    const [addProductId, setAddProductId] = useState(initialAddDraftRef.current?.productId ?? '');
    const [addSerial, setAddSerial] = useState(initialAddDraftRef.current?.serial ?? '');
    const [addBatch, setAddBatch] = useState(initialAddDraftRef.current?.batch ?? '');
    const [addMrp, setAddMrp] = useState(initialAddDraftRef.current?.mrp ?? '');
    const [addCost, setAddCost] = useState(initialAddDraftRef.current?.cost ?? '');
    const [addErrors, setAddErrors] = useState<{
        productId?: string;
        serial?: string;
        batch?: string;
        cost?: string;
        mrp?: string;
        form?: string;
    }>({});
    const [addSessionCount, setAddSessionCount] = useState(0);
    const [addSessionSerials, setAddSessionSerials] = useState<{ serial: string; name: string }[]>([]);
    const [addModelLocked, setAddModelLocked] = useState(initialAddDraftRef.current?.modelLocked ?? false);
    const [pendingAddSerial, setPendingAddSerial] = useState('');
    const [showModelPicker, setShowModelPicker] = useState(false);
    const [purchaseSerials, setPurchaseSerials] = useState<string[]>([]);
    const [purchaseInvoiceNo, setPurchaseInvoiceNo] = useState('');
    const [purchaseNotes, setPurchaseNotes] = useState('');
    const [purchasePreview, setPurchasePreview] = useState<string | null>(null);
    const [pendingDiscardAction, setPendingDiscardAction] = useState<'saleQueue' | 'purchaseSerials' | 'stockCount' | 'offlineQueue' | null>(null);
    const purchaseImageRef = useRef<HTMLInputElement>(null);
    const serialInputRef = useRef<HTMLInputElement>(null);
    const manualInputRef = useRef<HTMLInputElement>(null);
    const prevAddProductIdRef = useRef(addProductId);
    const syncingOfflineRef = useRef(false);
    const wasOfflineRef = useRef(!isOnline);

    const activeFirm = config.firms.find(f => f.id === firmId) ?? config.firms[0];
    const currencySymbol = activeFirm?.financials.currencySymbol ?? '₹';
    const productCategories = config.preferences.saleCategories?.length
        ? config.preferences.saleCategories
        : DEFAULT_SALE_CATEGORIES;
    const queuedInventoryIds = useMemo(() => new Set(allQueueItems.map(q => q.inventoryItemId)), [allQueueItems]);

    const searchResults = useMemo(
        () => searchInventory(searchQuery, inventory, productTypes),
        [searchQuery, inventory, productTypes]
    );

    const lowStockProducts = useMemo(() => {
        return productTypes
            .filter(pt => pt.lowStockThreshold && pt.lowStockThreshold > 0)
            .map(pt => {
                const stock = inventory.filter(i => i.productTypeId === pt.id).reduce((s, i) => s + i.stock, 0);
                return { product: pt, stock, threshold: pt.lowStockThreshold! };
            })
            .filter(x => x.stock <= x.threshold)
            .sort((a, b) => a.stock - b.stock);
    }, [productTypes, inventory]);

    const countRows = useMemo(() => {
        return Object.entries(countMap).map(([id, counted]) => {
            const item = inventory.find(i => i.id === id);
            const pt = item ? productTypes.find(p => p.id === item.productTypeId) : undefined;
            const countedQty = Number(counted);
            return {
                item: item!,
                name: getProductName(pt),
                system: item?.stock ?? 0,
                counted: countedQty,
                variance: countedQty - (item?.stock ?? 0),
            };
        }).filter(r => r.item);
    }, [countMap, inventory, productTypes]);

    // Auto-fill prices from most recent batch when product changes (preserve hydrated draft values)
    useEffect(() => {
        if (!addProductId || prevAddProductIdRef.current === addProductId) {
            prevAddProductIdRef.current = addProductId;
            return;
        }
        prevAddProductIdRef.current = addProductId;
        const batches = inventory
            .filter(i => i.productTypeId === addProductId)
            .sort((a, b) => new Date(b.purchaseDate).getTime() - new Date(a.purchaseDate).getTime());
        const last = batches[0];
        if (last) {
            setAddMrp(last.mrp.toString());
            setAddCost(last.purchasePrice.toString());
        }
    }, [addProductId, inventory]);

    // Persist Add Battery form draft in localStorage
    useEffect(() => {
        saveAddBatteryDraft({
            productId: addProductId,
            serial: addSerial,
            batch: addBatch,
            cost: addCost,
            mrp: addMrp,
            modelLocked: addModelLocked,
        });
    }, [addProductId, addSerial, addBatch, addCost, addMrp, addModelLocked]);

    // Persist Count map in localStorage until applied or cleared
    useEffect(() => {
        saveCountMapDraft(countMap);
        saveCountMapDraft(stockAtCount, COUNT_BASELINE_KEY);
    }, [countMap, stockAtCount]);

    useEffect(() => {
        const on = () => setIsOnline(true);
        const off = () => {
            wasOfflineRef.current = true;
            setIsOnline(false);
        };
        window.addEventListener('online', on);
        window.addEventListener('offline', off);
        return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
    }, []);

    const updatePrefs = (partial: Partial<MobilePrefs>) => setPrefs(setMobilePrefs(partial));

    const pauseOnScan = !(prefs.continuousScan && (mode === 'sale' || mode === 'count' || mode === 'add' || mode === 'purchase'));

    const feedbackSuccess = useCallback(() => {
        hapticSuccess();
        if (prefs.scanSound) playScanBeep();
    }, [prefs.scanSound]);

    const focusScanInput = useCallback(() => {
        setTimeout(() => {
            if (mode === 'add' && !prefs.continuousScan) {
                serialInputRef.current?.focus();
            } else {
                manualInputRef.current?.focus();
            }
        }, 50);
    }, [mode, prefs.continuousScan]);

    const clearScanInput = useCallback(() => {
        setManualCode('');
    }, []);

    const describeSerialStockConflict = useCallback((serial: string, activeProductId?: string): string | null => {
        const existing = findSerialInventoryRecord(serial, inventory);
        if (!existing || existing.stock <= 0) return null;
        const modelName = getProductName(productTypes.find(p => p.id === existing.productTypeId));
        if (activeProductId && existing.productTypeId !== activeProductId) {
            return `Serial "${serial}" is already in stock as ${modelName}.`;
        }
        return `Serial "${serial}" is already in stock${modelName ? ` (${modelName})` : ''}.`;
    }, [inventory, productTypes]);

    const describeSoldSerial = useCallback((serial: string): string | null => {
        const wLog = lookupWarrantyBySerial(serial, warrantyLogs);
        if (!wLog) return null;
        const soldDate = new Date(wLog.saleDate).toLocaleDateString();
        return `Already sold to ${wLog.customerName} on ${soldDate}${wLog.productName ? ` (${wLog.productName})` : ''}.`;
    }, [warrantyLogs]);

    useEffect(() => {
        if ((mode === 'add' || mode === 'sale') && prefs.continuousScan) {
            focusScanInput();
        }
    }, [mode, prefs.continuousScan, focusScanInput]);

    const pushHistory = useCallback((code: string, label: string) => {
        const entry: ScanHistoryEntry = { code, label, at: new Date().toISOString() };
        setScanHistory(prev => {
            const next = [entry, ...prev.filter(e => e.code !== code)].slice(0, MAX_HISTORY);
            saveScanHistory(next);
            return next;
        });
    }, []);

    const queueSaleItem = useCallback(async (item: InventoryItem, code: string) => {
        if (!isOnline) {
            hapticError();
            playScanErrorBeep();
            addToast('You appear offline. Connect to add items to the sale queue.', 'error');
            return;
        }
        const pt = productTypes.find(p => p.id === item.productTypeId);
        const label = getProductName(pt);
        const serialNumber = item.serialNumber || code;
        try {
            const res = await api.addSaleQueueItem({
                inventoryItemId: item.id,
                firmId: item.firmId,
                scannedCode: code,
                label,
                serialNumber: serialNumber || undefined,
            });
            applyQueueSnapshot(res);
            feedbackSuccess();
            setLastSaleScan({ serial: serialNumber || code, label });
            addToast(`Added ${label}${serialNumber ? ` · ${serialNumber}` : ''}`, 'success');
            if (prefs.continuousScan && mode === 'sale') {
                clearScanInput();
                focusScanInput();
            }
        } catch (err) {
            hapticError();
            playScanErrorBeep();
            if (err instanceof ApiError && err.status === 409) {
                addToast('This battery is already in the sale queue.', 'warning');
                return;
            }
            addToast(err instanceof Error ? err.message : 'Failed to add item to sale queue.', 'error');
        }
    }, [isOnline, productTypes, applyQueueSnapshot, addToast, feedbackSuccess, prefs.continuousScan, mode, clearScanInput, focusScanInput]);

    const syncOfflineQueue = useCallback(async (includeConflicts = true) => {
        if (!isOnline || syncingOfflineRef.current) return;
        const current = loadOfflineStockQueue();
        if (current.length === 0) {
            setOfflineQueue([]);
            return;
        }
        if (!isStorageHydrated()) {
            addToast('Stock has not loaded from the server yet. Queued batteries are kept; try again shortly.', 'warning');
            return;
        }

        syncingOfflineRef.current = true;
        setIsSyncingOffline(true);

        const remaining: PendingOfflineStockItem[] = [];
        const committedSerials = new Set<string>();
        let syncedCount = 0;
        let conflictCount = 0;
        let failedCount = 0;

        for (const item of current) {
            if (!includeConflicts && item.status === 'conflict') {
                remaining.push(item);
                continue;
            }
            const serialKey = item.serialNumber.trim().toLowerCase();
            if (committedSerials.has(serialKey)) {
                remaining.push({
                    ...item,
                    status: 'conflict',
                    errorMessage: `Duplicate serial "${item.serialNumber}" already synced in this batch.`,
                });
                conflictCount += 1;
                continue;
            }
            const liveConflict = validateQueuedStockAgainstInventory(item, inventory, productTypes);
            if (liveConflict) {
                remaining.push({
                    ...item,
                    status: 'conflict',
                    errorMessage: liveConflict,
                });
                conflictCount += 1;
                continue;
            }
            const ok = await addStock({
                firmId: sharedInventoryFirmId(),
                productTypeId: item.productId,
                type: 'New',
                serialNumber: item.serialNumber,
                batchNumber: item.batchNumber,
                purchaseDate: item.queuedAt.split('T')[0],
                purchasePrice: item.purchasePrice,
                mrp: item.mrp,
                stock: 1,
            }, { reason: 'Synced from mobile offline queue' });
            if (ok) {
                committedSerials.add(serialKey);
                syncedCount += 1;
            } else {
                remaining.push({
                    ...item,
                    status: 'failed',
                    errorMessage: 'Failed to save battery to inventory. Tap Retry to try again.',
                });
                failedCount += 1;
            }
        }

        // Keep anything queued while this batch was being saved.
        const attempted = new Set(current.map(item => item.id));
        remaining.push(...loadOfflineStockQueue().filter(item => !attempted.has(item.id)));
        saveOfflineStockQueue(remaining);
        setOfflineQueue(remaining);
        syncingOfflineRef.current = false;
        setIsSyncingOffline(false);

        if (syncedCount > 0) {
            feedbackSuccess();
            addToast(`Synced ${syncedCount} queued batter${syncedCount === 1 ? 'y' : 'ies'}.`, 'success');
        }
        if (conflictCount > 0 || failedCount > 0) {
            setShowSyncDrawer(true);
            addToast(
                `${conflictCount > 0 ? `${conflictCount} duplicate conflict(s)` : ''}${conflictCount > 0 && failedCount > 0 ? ' and ' : ''}${failedCount > 0 ? `${failedCount} failed item(s)` : ''} need review.`,
                'warning',
            );
        }
    }, [isOnline, inventory, productTypes, addStock, feedbackSuccess, addToast]);

    const retryOfflineItem = useCallback(async (item: PendingOfflineStockItem) => {
        if (!isOnline || syncingOfflineRef.current) return;
        syncingOfflineRef.current = true;
        setIsSyncingOffline(true);

        const liveConflict = validateQueuedStockAgainstInventory(item, inventory, productTypes);
        if (liveConflict) {
            const next = updateOfflineStockItem(item.id, { status: 'conflict', errorMessage: liveConflict });
            setOfflineQueue(next);
            syncingOfflineRef.current = false;
            setIsSyncingOffline(false);
            hapticError();
            playScanErrorBeep();
            addToast(liveConflict, 'error');
            return;
        }

        const ok = await addStock({
            firmId: sharedInventoryFirmId(),
            productTypeId: item.productId,
            type: 'New',
            serialNumber: item.serialNumber,
            batchNumber: item.batchNumber,
            purchaseDate: item.queuedAt.split('T')[0],
            purchasePrice: item.purchasePrice,
            mrp: item.mrp,
            stock: 1,
        }, { reason: 'Synced from mobile offline queue' });

        if (ok) {
            const next = removeOfflineStockItem(item.id);
            setOfflineQueue(next);
            feedbackSuccess();
            addToast(`Synced ${item.productName} (${item.serialNumber}).`, 'success');
        } else {
            const next = updateOfflineStockItem(item.id, {
                status: 'failed',
                errorMessage: 'Failed to save battery to inventory. Tap Retry to try again.',
            });
            setOfflineQueue(next);
            hapticError();
            playScanErrorBeep();
            addToast(`Could not sync ${item.serialNumber}.`, 'error');
        }

        syncingOfflineRef.current = false;
        setIsSyncingOffline(false);
    }, [isOnline, inventory, productTypes, addStock, feedbackSuccess, addToast]);

    const handleRemoveOfflineItem = useCallback((id: string) => {
        setOfflineQueue(prev => removeOfflineStockItem(id, prev));
    }, []);

    const handleClearOfflineQueue = useCallback(() => {
        setOfflineQueue(clearOfflineStockQueue());
    }, []);

    // Automatically flush pending offline items when connectivity returns
    useEffect(() => {
        if (isOnline && wasOfflineRef.current) {
            wasOfflineRef.current = false;
            if (isAdmin && offlineQueue.some(item => item.status === 'pending')) {
                syncOfflineQueue(false);
            }
        }
    }, [isAdmin, isOnline, offlineQueue, syncOfflineQueue]);

    const clearAddDraftForm = useCallback(() => {
        setAddProductId('');
        setAddSerial('');
        setAddBatch('');
        setAddCost('');
        setAddMrp('');
        setAddModelLocked(false);
        setAddErrors({});
        clearAddBatteryDraft();
    }, []);

    const submitAddStock = useCallback(async (overrides?: { productId?: string; serial?: string; batch?: string; cost?: number; mrp?: number }) => {
        const productId = overrides?.productId ?? addProductId;
        const serial = (overrides?.serial ?? addSerial).trim();
        const batch = (overrides?.batch ?? addBatch).trim();
        const mrp = overrides?.mrp ?? parseFloat(addMrp);
        const cost = overrides?.cost ?? parseFloat(addCost);

        const nextErrors: {
            productId?: string;
            serial?: string;
            batch?: string;
            cost?: string;
            mrp?: string;
            form?: string;
        } = {};

        if (!productId) {
            nextErrors.productId = 'Select a battery model.';
        }
        if (!serial) {
            nextErrors.serial = 'Serial number is required for each battery.';
        }
        if (isNaN(cost) || cost < 0) {
            nextErrors.cost = 'Enter a valid cost price (0 or more).';
        }
        if (isNaN(mrp) || mrp < 0) {
            nextErrors.mrp = 'Enter a valid MRP (0 or more).';
        }

        if (serial && !nextErrors.serial) {
            const liveConflict = describeSerialStockConflict(serial, productId);
            if (liveConflict) {
                nextErrors.serial = liveConflict;
            }
        }

        if (Object.keys(nextErrors).length > 0) {
            setAddErrors(nextErrors);
            hapticError();
            playScanErrorBeep();
            return false;
        }

        setAddErrors({});
        const pt = productTypes.find(p => p.id === productId);
        const name = getProductName(pt);

        if (!isOnline) {
            const queued = enqueueOfflineStock({
                productId,
                productName: name,
                serialNumber: serial,
                batchNumber: batch || undefined,
                purchasePrice: cost,
                mrp,
            }, offlineQueue);
            if (!queued.ok) {
                const msg = queued.reason === 'duplicate_in_queue'
                    ? `Serial "${serial}" is already in the offline sync queue.`
                    : queued.reason === 'queue_full'
                        ? `Offline queue limit (${MAX_OFFLINE_STOCK_QUEUE}) reached. Connect and sync before adding more.`
                        : 'Serial number is required for each battery.';
                setAddErrors(queued.reason === 'queue_full' ? { form: msg } : { serial: msg });
                hapticError();
                playScanErrorBeep();
                addToast(msg, 'error');
                return false;
            }
            setOfflineQueue(queued.queue);
            feedbackSuccess();
            addToast(`Queued ${name} (${serial}) offline`, 'info');
            setAddSessionSerials(prev => [{ serial, name }, ...prev].slice(0, 20));
            setAddSerial('');
            setAddBatch('');
            if (!prefs.continuousScan || mode !== 'add') {
                setLookupResult(null);
                setShowScanner(true);
            } else {
                clearScanInput();
                focusScanInput();
            }
            return true;
        }

        const added = await addStock({
            firmId: sharedInventoryFirmId(), productTypeId: productId, type: 'New',
            serialNumber: serial, batchNumber: batch || undefined,
            purchaseDate: new Date().toISOString().split('T')[0],
            purchasePrice: cost, mrp, stock: 1,
        }, { reason: 'Added via mobile companion' });
        if (!added) return false;
        feedbackSuccess();
        addToast(`Added ${name} (${serial})`, 'success');
        setAddSessionCount(c => c + 1);
        setAddSessionSerials(prev => [{ serial, name }, ...prev].slice(0, 20));
        setAddSerial('');
        setAddBatch('');
        if (!prefs.continuousScan || mode !== 'add') {
            setLookupResult(null);
            setShowScanner(true);
        } else {
            clearScanInput();
            focusScanInput();
        }
        return true;
    }, [addProductId, addSerial, addBatch, addMrp, addCost, addStock, productTypes, addToast, prefs.continuousScan, mode, isOnline, offlineQueue, describeSerialStockConflict, feedbackSuccess, clearScanInput, focusScanInput]);

    const getPricesForProduct = useCallback((productId: string) => {
        const batches = inventory
            .filter(i => i.productTypeId === productId)
            .sort((a, b) => new Date(b.purchaseDate).getTime() - new Date(a.purchaseDate).getTime());
        const last = batches[0];
        if (last) {
            return { cost: last.purchasePrice, mrp: last.mrp, costStr: last.purchasePrice.toString(), mrpStr: last.mrp.toString() };
        }
        const cost = parseFloat(addCost);
        const mrp = parseFloat(addMrp);
        return {
            cost: isNaN(cost) ? NaN : cost,
            mrp: isNaN(mrp) ? NaN : mrp,
            costStr: addCost,
            mrpStr: addMrp,
        };
    }, [inventory, addCost, addMrp]);

    const tryProcessAddSerial = useCallback((serial: string, overrides?: { productId?: string; batch?: string }) => {
        const trimmed = serial.trim();
        if (!trimmed) return false;

        if (addSessionSerials.some(e => e.serial.toLowerCase() === trimmed.toLowerCase())) {
            hapticError();
            playScanErrorBeep();
            const msg = `Serial "${trimmed}" was already added this session.`;
            setAddErrors(prev => ({ ...prev, serial: msg }));
            addToast(msg, 'warning');
            if (prefs.continuousScan && mode === 'add') {
                clearScanInput();
                focusScanInput();
            }
            return false;
        }

        if (offlineQueue.some(e => e.serialNumber.trim().toLowerCase() === trimmed.toLowerCase())) {
            hapticError();
            playScanErrorBeep();
            const msg = `Serial "${trimmed}" is already in the offline sync queue.`;
            setAddErrors(prev => ({ ...prev, serial: msg }));
            addToast(msg, 'warning');
            if (prefs.continuousScan && mode === 'add') {
                clearScanInput();
                focusScanInput();
            }
            return false;
        }

        const stockConflict = describeSerialStockConflict(trimmed, overrides?.productId ?? addProductId);
        if (stockConflict) {
            hapticError();
            playScanErrorBeep();
            setAddErrors(prev => ({ ...prev, serial: stockConflict }));
            addToast(stockConflict, 'error');
            if (prefs.continuousScan && mode === 'add') {
                clearScanInput();
                focusScanInput();
            }
            return false;
        }

        const productId = overrides?.productId ?? addProductId;
        if (!productId) {
            setPendingAddSerial(trimmed);
            setShowModelPicker(true);
            addToast('Select which model this serial belongs to.', 'info');
            return false;
        }

        const prices = getPricesForProduct(productId);
        if (isNaN(prices.cost) || prices.cost < 0 || isNaN(prices.mrp) || prices.mrp < 0) {
            setPendingAddSerial(trimmed);
            setAddSerial(trimmed);
            addToast('Enter cost and MRP for this model first.', 'warning');
            return false;
        }

        if (prices.costStr !== addCost || prices.mrpStr !== addMrp) {
            setAddCost(prices.costStr);
            setAddMrp(prices.mrpStr);
        }

        return submitAddStock({
            productId,
            serial: trimmed,
            batch: overrides?.batch ?? addBatch,
            cost: prices.cost,
            mrp: prices.mrp,
        });
    }, [addSessionSerials, offlineQueue, describeSerialStockConflict, addProductId, addBatch, addCost, addMrp, getPricesForProduct, submitAddStock, addToast, prefs.continuousScan, mode, clearScanInput, focusScanInput]);

    const assignModelForSerial = useCallback((productId: string, serial?: string) => {
        setAddProductId(productId);
        setAddModelLocked(true);
        setShowModelPicker(false);

        const prices = getPricesForProduct(productId);
        if (!isNaN(prices.cost) && !isNaN(prices.mrp)) {
            setAddCost(prices.costStr);
            setAddMrp(prices.mrpStr);
        }

        const targetSerial = (serial ?? pendingAddSerial).trim();
        setPendingAddSerial('');
        if (targetSerial) {
            setTimeout(() => tryProcessAddSerial(targetSerial, { productId }), 0);
        }
    }, [getPricesForProduct, pendingAddSerial, tryProcessAddSerial]);

    const handleCreateModel = useCallback((data: Omit<ProductType, 'id'>) => {
        const created = addProductType(data);
        assignModelForSerial(created.id);
    }, [addProductType, assignModelForSerial]);

    const computeQuickSaleTotals = useCallback((queue: MobileSaleQueueItem[]) => {
        const cart: CartItem[] = [];
        for (const q of queue) {
            const inv = inventory.find(i => i.id === q.inventoryItemId);
            if (!inv || inv.stock <= 0) continue;
            const pt = productTypes.find(p => p.id === inv.productTypeId);
            const serial = q.serialNumber ?? q.scannedCode ?? inv.serialNumber ?? '';
            cart.push({
                itemId: inv.id,
                name: q.label,
                quantity: 1,
                price: inv.mrp,
                purchasePrice: inv.purchasePrice,
                serialNumbers: serial ? [serial] : [''],
                discount: { type: 'fixed', value: 0 },
                hsnCode: pt?.hsnCode,
                gstRate: getGstRateForHsn(pt?.hsnCode),
                guaranteePeriodMonths: pt?.defaultGuaranteeMonths ?? 0,
                warrantyPeriodMonths: pt?.defaultWarrantyMonths ?? 0,
            });
        }
        const taxRegime = activeFirm?.financials.taxRegime ?? 'Regular';
        const gstRate = activeFirm?.financials.gstRate ?? 0;
        const { totals } = computeQuickSaleTaxAndMetadata({
            items: cart,
            taxRegime,
            fallbackGstRate: gstRate,
            sellerGstin: activeFirm?.shopDetails.gstin,
        });
        return {
            subtotal: totals.itemsTotal,
            total: totals.total,
            taxAmount: totals.taxAmount,
            taxRegime,
            totals,
        };
    }, [inventory, productTypes, activeFirm]);

    const executeQuickSale = useCallback(async (selectedPlaceOfSupply?: string) => {
        if (saleQueue.length === 0) {
            addToast('Scan items first', 'warning');
            return;
        }

        let claimToken = '';
        let claimedItems: MobileSaleQueueItem[] = [];
        try {
            const claimed = await api.claimSaleQueue(saleQueue.map(q => q.inventoryItemId));
            claimToken = claimed.claimToken;
            claimedItems = claimed.items;
        } catch (err) {
            hapticError();
            playScanErrorBeep();
            addToast(err instanceof Error ? err.message : 'Could not lock queued items for Quick Sale.', 'error');
            return;
        }

        if (!claimToken || claimedItems.length === 0) {
            addToast('Queued items are already claimed on another counter.', 'warning');
            return;
        }

        const cart: CartItem[] = [];
        const skipped: string[] = [];
        for (const q of claimedItems) {
            const inv = inventory.find(i => i.id === q.inventoryItemId);
            if (!inv || inv.stock <= 0) {
                skipped.push(q.label);
                continue;
            }
            const pt = productTypes.find(p => p.id === inv.productTypeId);
            const serial = q.serialNumber ?? q.scannedCode ?? inv.serialNumber ?? '';
            cart.push({
                itemId: inv.id,
                name: q.label,
                quantity: 1,
                price: inv.mrp,
                purchasePrice: inv.purchasePrice,
                serialNumbers: serial ? [serial] : [''],
                discount: { type: 'fixed', value: 0 },
                hsnCode: pt?.hsnCode,
                gstRate: getGstRateForHsn(pt?.hsnCode),
                guaranteePeriodMonths: pt?.defaultGuaranteeMonths ?? 0,
                warrantyPeriodMonths: pt?.defaultWarrantyMonths ?? 0,
            });
        }

        if (skipped.length > 0) {
            hapticError();
            playScanErrorBeep();
            addToast(`${skipped.length} item(s) no longer in stock and were skipped.`, 'warning');
        }

        if (cart.length === 0) {
            try {
                const completed = await api.completeSaleQueue(claimToken);
                applyQueueSnapshot(completed);
            } catch { /* the live queue feed reconciles */ }
            setLastSaleScan(null);
            return;
        }

        const taxRegime = activeFirm?.financials.taxRegime ?? 'Regular';
        const gstRate = activeFirm?.financials.gstRate ?? 0;
        const { totals, placeOfSupply, isInterstate } = computeQuickSaleTaxAndMetadata({
            items: cart,
            taxRegime,
            fallbackGstRate: gstRate,
            placeOfSupply: selectedPlaceOfSupply,
            sellerGstin: activeFirm?.shopDetails.gstin,
        });

        const compliance = validateTransactionGstCompliance(
            { firmId, taxRegime, placeOfSupply, isInterstate, type: 'Sale', status: 'Paid' },
            activeFirm,
        );
        if (!compliance.valid) {
            void api.releaseSaleQueue(claimToken).then(applyQueueSnapshot).catch(() => { /* claim expires on its own */ });
            hapticError();
            addToast(compliance.error || 'Transaction violates GST compliance rules.', 'error');
            return;
        }

        const items: Parameters<typeof addTransaction>[0]['items'] = cart.map((c, idx) => {
            const breakdown = totals.lineBreakdowns?.[idx];
            return {
                id: c.itemId,
                name: c.name,
                quantity: c.quantity,
                price: c.price,
                purchasePrice: c.purchasePrice,
                serialNumbers: c.serialNumbers.join(', '),
                discount: c.discount,
                hsnCode: breakdown?.hsnCode ?? c.hsnCode,
                gstRate: breakdown?.gstRate ?? c.gstRate,
                cgstRate: breakdown?.cgstRate,
                sgstRate: breakdown?.sgstRate,
                igstRate: breakdown?.igstRate,
                taxableValue: breakdown?.taxableValue,
                cgstAmount: breakdown?.cgstAmount,
                sgstAmount: breakdown?.sgstAmount,
                igstAmount: breakdown?.igstAmount,
                lineTotal: breakdown?.lineTotal,
                guaranteePeriodMonths: c.guaranteePeriodMonths,
                warrantyPeriodMonths: c.warrantyPeriodMonths,
            };
        });

        const total = totals.total;
        const created = await addTransaction({
            firmId,
            type: 'Sale',
            date: new Date().toISOString(),
            customerName: 'Walk-in',
            customerPhone: '',
            items,
            subtotal: totals.itemsTotal,
            discount: { type: 'percentage', value: 0 },
            taxRegime,
            taxAmount: totals.taxAmount,
            total,
            placeOfSupply,
            isInterstate,
            totalCgst: totals.totalCgst,
            totalSgst: totals.totalSgst,
            totalIgst: totals.totalIgst ?? 0,
            taxBuckets: totals.taxBuckets,
            priceIncludesTax: true,
            payments: [{ method: 'Cash', amount: total }],
            status: 'Paid',
            notes: 'Mobile quick sale',
        });
        if (!created) {
            // Put the items back in the queue so staff can review or retry.
            void api.releaseSaleQueue(claimToken).then(applyQueueSnapshot).catch(() => { /* claim expires on its own */ });
            hapticError();
            playScanErrorBeep();
            return;
        }

        try {
            applyQueueSnapshot(await api.completeSaleQueue(claimToken));
        } catch { /* the live queue feed reconciles */ }
        setLastSaleScan(null);
        feedbackSuccess();
        addToast(`Sold ${items.length} battery(ies) (${created.invoiceNumber || created.id}) for ${currencySymbol}${total.toLocaleString()}.`, 'success');
    }, [saleQueue, inventory, productTypes, firmId, activeFirm, addTransaction, addToast, currencySymbol, feedbackSuccess, applyQueueSnapshot]);

    const handleQuickSale = useCallback(() => {
        if (!isOnline) {
            addToast('You appear offline. Connect to record the sale.', 'error');
            return;
        }
        if (saleQueue.length === 0) {
            addToast('Scan items first', 'warning');
            return;
        }

        let inStockCount = 0;
        for (const q of saleQueue) {
            const inv = inventory.find(i => i.id === q.inventoryItemId);
            if (inv && inv.stock > 0) inStockCount += 1;
        }
        if (inStockCount === 0) {
            addToast('No queued items are still in stock.', 'error');
            return;
        }

        const { total, taxAmount, taxRegime } = computeQuickSaleTotals(saleQueue);
        const defaultPlaceOfSupply = resolveGstMetadata({
            sellerGstin: activeFirm?.shopDetails.gstin,
        }).placeOfSupply ?? '';
        setQuickSaleConfirm({
            count: inStockCount,
            total,
            taxAmount,
            taxRegime,
            placeOfSupply: defaultPlaceOfSupply,
        });
    }, [saleQueue, inventory, addToast, isOnline, computeQuickSaleTotals, activeFirm]);

    const processCode = useCallback((code: string) => {
        const trimmed = code.trim();
        if (!trimmed) return;
        setLastCode(trimmed);
        setManualCode(trimmed);
        setWarrantyLog(null);

        if (mode === 'warranty') {
            const log = lookupWarrantyBySerial(trimmed, warrantyLogs);
            setWarrantyLog(log);
            if (log) {
                pushHistory(trimmed, log.productName);
            } else {
                hapticError();
                playScanErrorBeep();
                addToast('No warranty record for this serial.', 'warning');
            }
            setShowScanner(false);
            return;
        }

        if (mode === 'purchase') {
            if (isSerialInInventory(trimmed, inventory)) {
                hapticError();
                playScanErrorBeep();
                addToast(`Serial "${trimmed}" is already in stock.`, 'warning');
                return;
            }
            setPurchaseSerials(prev => {
                if (prev.some(s => s.toLowerCase() === trimmed.toLowerCase())) {
                    hapticError();
                    playScanErrorBeep();
                    addToast('Serial already captured for this bill.', 'warning');
                    return prev;
                }
                addToast(`Captured serial #${prev.length + 1}`, 'success');
                return [...prev, trimmed];
            });
            pushHistory(trimmed, 'Purchase serial');
            if (!prefs.continuousScan) setShowScanner(false);
            return;
        }

        const result = lookupByBarcode(trimmed, inventory, productTypes);
        setLookupResult(result);

        if (result) {
            pushHistory(trimmed, getProductName(result.productType));

            if (mode === 'sale') {
                if (!SALE_MATCH_TYPES.has(result.matchType)) {
                    hapticError();
                    playScanErrorBeep();
                    addToast('Scan a battery serial to add to sale.', 'warning');
                    if (!prefs.continuousScan) setShowScanner(true);
                    return;
                }
                const availableUnit = selectAvailableInventoryUnit(result, queuedInventoryIds);
                const modelName = getProductName(result.productType);
                if (availableUnit) {
                    queueSaleItem(availableUnit, trimmed);
                } else {
                    const queuedUnit = result.batches.find(b => b.stock > 0 && queuedInventoryIds.has(b.id));
                    if (queuedUnit) {
                        hapticError();
                        playScanErrorBeep();
                        addToast(`Already in queue: ${modelName}${queuedUnit.serialNumber ? ` (${queuedUnit.serialNumber})` : ''}.`, 'warning');
                        if (prefs.continuousScan) {
                            clearScanInput();
                            focusScanInput();
                        }
                    } else {
                        hapticError();
                        playScanErrorBeep();
                        const soldMsg = describeSoldSerial(trimmed);
                        addToast(soldMsg ?? `No stock for ${modelName}.`, soldMsg ? 'warning' : 'error');
                        if (prefs.continuousScan) {
                            clearScanInput();
                            focusScanInput();
                        }
                    }
                }
                if (!prefs.continuousScan) setShowScanner(true);
                return;
            }

            if (mode === 'count') {
                const item = result.inventoryItem;
                if (!item || !COUNT_MATCH_TYPES.has(result.matchType)) {
                    hapticError();
                    playScanErrorBeep();
                    addToast('Scan a battery serial to count.', 'warning');
                    return;
                }
                setStockAtCount(prev => ({ ...prev, [item.id]: prev[item.id] ?? item.stock }));
                setCountMap(prev => ({
                    ...prev,
                    [item.id]: isSerialTrackedItem(item) ? 1 : (prev[item.id] ?? item.stock) + 1,
                }));
                addToast(`Counted: ${getProductName(result.productType)}${item.serialNumber ? ` (${item.serialNumber})` : ''}`, 'info');
                if (!prefs.continuousScan) setShowScanner(true);
                return;
            }

            if (mode === 'add') {
                if (result.matchType === 'serial' && result.inventoryItem && result.inventoryItem.stock > 0) {
                    hapticError();
                    playScanErrorBeep();
                    const conflict = describeSerialStockConflict(trimmed, addProductId);
                    addToast(conflict ?? `Serial "${trimmed}" is already in stock.`, 'error');
                    if (prefs.continuousScan) {
                        clearScanInput();
                        focusScanInput();
                    }
                    return;
                }

                if (result.matchType === 'product_barcode' || result.matchType === 'product_id') {
                    setAddProductId(result.productType!.id);
                    setAddModelLocked(true);
                    addToast(`Model set: ${getProductName(result.productType)}. Scan serials to add.`, 'info');
                    if (!prefs.continuousScan) setShowScanner(false);
                    return;
                }

                if (result.matchType === 'batch') {
                    hapticError();
                    playScanErrorBeep();
                    addToast('Scan each battery serial, not the batch number.', 'warning');
                    return;
                }

                if (addModelLocked && addProductId) {
                    tryProcessAddSerial(trimmed, { batch: result.inventoryItem?.batchNumber ?? addBatch });
                    return;
                }

                setPendingAddSerial(trimmed);
                setShowModelPicker(true);
                addToast('Which model is this battery?', 'info');
                return;
            }
        } else {
            hapticError();
            playScanErrorBeep();
            if (mode === 'add') {
                const conflict = describeSerialStockConflict(trimmed, addProductId);
                if (conflict) {
                    addToast(conflict, 'error');
                    if (prefs.continuousScan) {
                        clearScanInput();
                        focusScanInput();
                    }
                    return;
                }
                if (addModelLocked && addProductId) {
                    tryProcessAddSerial(trimmed);
                } else {
                    setPendingAddSerial(trimmed);
                    setShowModelPicker(true);
                    addToast('Which model is this battery?', 'info');
                }
            } else if (mode === 'sale') {
                const soldMsg = describeSoldSerial(trimmed);
                addToast(soldMsg ?? 'Serial not found in stock. Scan a battery serial on hand.', 'warning');
                if (prefs.continuousScan) {
                    clearScanInput();
                    focusScanInput();
                }
            } else {
                addToast('No match found.', 'warning');
            }
        }

        if (mode === 'scan') setShowScanner(false);
    }, [inventory, productTypes, firmId, mode, pushHistory, addToast, queueSaleItem, warrantyLogs, prefs.continuousScan, addProductId, addBatch, addModelLocked, tryProcessAddSerial, queuedInventoryIds, describeSerialStockConflict, describeSoldSerial, clearScanInput, focusScanInput]);

    const handleAdjust = async (item: InventoryItem, delta: number) => {
        if (item.stock + delta < 0) { addToast('Cannot reduce below zero.', 'error'); return; }
        const ok = await updateStockQuantity(item.id, delta);
        if (!ok) return;
        const newStock = item.stock + delta;
        setLookupResult(prev => {
            if (!prev) return prev;
            if (prev.inventoryItem?.id === item.id) {
                const updated = { ...prev.inventoryItem, stock: newStock };
                return { ...prev, inventoryItem: updated, batches: prev.batches.map(b => b.id === item.id ? updated : b), totalStock: newStock };
            }
            return {
                ...prev,
                batches: prev.batches.map(b => b.id === item.id ? { ...b, stock: newStock } : b),
                totalStock: prev.batches.reduce((s, b) => s + (b.id === item.id ? newStock : b.stock), 0),
            };
        });
    };

    const handleUpdateMrp = (item: InventoryItem, mrp: number) => {
        updateBatchDetails(item.id, { mrp });
    };

    const handleAssignBarcode = (product: ProductType, barcode: string) => {
        updateProductType({ ...product, barcode });
        addToast(`Barcode assigned`, 'success');
    };

    const handleAddStock = (e: React.FormEvent) => {
        e.preventDefault();
        submitAddStock();
    };

    const handleStartEditCount = (itemId: string, currentCount: number) => {
        setEditingCountId(itemId);
        setEditingCountValue(String(currentCount));
    };

    const handleSaveEditCount = (item: InventoryItem) => {
        const parsed = parseInt(editingCountValue, 10);
        if (isNaN(parsed) || parsed < 0) {
            addToast('Enter a valid non-negative count.', 'error');
            return;
        }
        const bounded = isSerialTrackedItem(item) ? Math.min(1, parsed) : parsed;
        setCountMap(prev => ({ ...prev, [item.id]: bounded }));
        setStockAtCount(prev => ({ ...prev, [item.id]: item.stock }));
        setEditingCountId(null);
        setEditingCountValue('');
    };

    const handleUndoCountRow = (itemId: string) => {
        const withoutRow = (prev: Record<string, number>) => {
            const next = { ...prev };
            delete next[itemId];
            return next;
        };
        setCountMap(withoutRow);
        setStockAtCount(withoutRow);
        if (editingCountId === itemId) {
            setEditingCountId(null);
            setEditingCountValue('');
        }
    };

    const handleResetCount = () => {
        setCountMap({});
        setStockAtCount({});
        setEditingCountId(null);
        setEditingCountValue('');
        clearCountMapDraft();
    };

    const handleCheckout = () => {
        if (saleQueue.length === 0) { addToast('Scan items first', 'warning'); return; }
        requestOpenSale();
        addToast('Opening sale form with scanned items', 'info');
        onNavigate?.('Sales');
    };

    const handleApplyCount = () => {
        const adjustments = countRows.filter(r => r.variance !== 0).map(r => ({ inventoryItemId: r.item.id, countedQty: r.counted, stockAtCount: stockAtCount[r.item.id] }));
        if (adjustments.length === 0) { addToast('No variances to apply', 'info'); return; }
        setCountConfirm({
            count: adjustments.length,
            onConfirm: () => {
                void performStockTake(adjustments).then(ok => {
                    if (ok) handleResetCount();
                });
            },
        });
    };

    const switchMode = (m: MobileMode) => {
        setMode(m);
        setShowScanner(m !== 'inventory');
        setLookupResult(null);
        setWarrantyLog(null);
        if (m !== 'add') {
            setAddSessionCount(0);
            setAddSessionSerials([]);
            setAddModelLocked(false);
            setPendingAddSerial('');
            setShowModelPicker(false);
        }
        if (m !== 'sale') {
            setLastSaleScan(null);
        }
        if (m !== 'purchase') {
            setPurchasePreview(null);
            setPurchaseSerials([]);
        }
    };

    const handlePurchaseImageSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            setPurchasePreview(await readMobileInvoiceImage(file));
        } catch (error) {
            addToast(error instanceof Error ? error.message : 'Failed to read image.', 'error');
        }
        e.target.value = '';
    };

    const handleSubmitPurchasePhoto = (goToPurchases = false) => {
        if (!purchasePreview) {
            addToast('Capture or choose an invoice photo first.', 'warning');
            return;
        }
        const uploadId = addPurchaseInvoiceUpload({
            firmId,
            image: purchasePreview,
            supplierInvoiceNumber: purchaseInvoiceNo.trim() || undefined,
            notes: purchaseNotes.trim() || undefined,
            scannedSerials: purchaseSerials.length > 0 ? purchaseSerials : undefined,
        });
        setPurchasePreview(null);
        setPurchaseInvoiceNo('');
        setPurchaseNotes('');
        setPurchaseSerials([]);
        if (goToPurchases) {
            requestOpenPurchase(uploadId);
            onNavigate?.('Purchases');
        }
    };

    const conflictQueueCount = offlineQueue.filter(item => item.status === 'conflict' || item.status === 'failed').length;
    const hasAddDraft = Boolean(addProductId || addSerial.trim() || addBatch.trim() || addCost.trim() || addMrp.trim());

    return (
        <div className="min-h-full bg-bg-primary">
            <header className="sticky top-0 z-20 bg-glass-bg backdrop-blur-md border-b border-glass-border px-4 py-3">
                <div className="max-w-3xl mx-auto">
                    <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                        <div>
                            <div className="flex items-center gap-2 flex-wrap">
                                <BrandMark className="h-6 w-6" />
                                <h1 className="text-lg font-bold text-text-primary">Mobile Companion</h1>
                                <span
                                    role="status"
                                    className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-0.5 rounded-full ${
                                        isOnline
                                            ? 'bg-status-green-bg text-status-green-text'
                                            : 'bg-status-red-bg text-status-red-text'
                                    }`}
                                >
                                    <span className={`w-2 h-2 rounded-full ${isOnline ? 'bg-green-500' : 'bg-red-500'}`} aria-hidden="true" />
                                    {isOnline ? 'Online' : 'Offline'}
                                </span>
                            </div>
                            <p className="text-xs text-text-muted">Bill as: {activeFirm?.shopDetails.name}</p>
                            {config.firms.length > 1 && <SharedStockHint />}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                            <div
                                role="group"
                                aria-label="Companion view switcher"
                                className="hidden md:inline-flex rounded-lg bg-bg-tertiary p-0.5 border border-border-color"
                            >
                                <button
                                    type="button"
                                    aria-pressed={desktopView === 'companion'}
                                    onClick={() => setDesktopView('companion')}
                                    className={`text-xs font-semibold px-3 py-1.5 rounded-md transition-colors ${
                                        desktopView === 'companion'
                                            ? 'bg-brand-red text-white'
                                            : 'text-text-muted hover:text-text-primary'
                                    }`}
                                >
                                    Companion
                                </button>
                                <button
                                    type="button"
                                    aria-pressed={desktopView === 'pair'}
                                    onClick={() => setDesktopView('pair')}
                                    className={`text-xs font-semibold px-3 py-1.5 rounded-md transition-colors ${
                                        desktopView === 'pair'
                                            ? 'bg-brand-red text-white'
                                            : 'text-text-muted hover:text-text-primary'
                                    }`}
                                >
                                    Pair Phone
                                </button>
                            </div>
                            {config.firms.length > 1 && (
                                <select value={firmId} onChange={e => setFirmId(e.target.value)} className="form-input w-auto text-sm py-1.5" aria-label="Billing firm">
                                    {config.firms.map(f => <option key={f.id} value={f.id}>{f.shopDetails.name}</option>)}
                                </select>
                            )}
                            <button type="button" onClick={() => setShowSettings(s => !s)} className="p-2 rounded-lg bg-bg-tertiary" aria-label="Settings">
                                <IconSettings className="h-5 w-5" />
                            </button>
                        </div>
                    </div>
                    {showSettings && (
                        <div className="mb-3 p-3 bg-bg-secondary rounded-lg border border-border-color space-y-2 text-sm">
                            <label className="flex items-center justify-between">
                                <span>Continuous scan (Sale/Count/Add/Vendor Bill)</span>
                                <input type="checkbox" checked={prefs.continuousScan} onChange={e => updatePrefs({ continuousScan: e.target.checked })} />
                            </label>
                            <label className="flex items-center justify-between">
                                <span>Scan beep sound</span>
                                <input type="checkbox" checked={prefs.scanSound} onChange={e => updatePrefs({ scanSound: e.target.checked })} />
                            </label>
                            <label className="flex items-center justify-between">
                                <span>Fullscreen scanner</span>
                                <input type="checkbox" checked={prefs.fullscreenScanner} onChange={e => updatePrefs({ fullscreenScanner: e.target.checked })} />
                            </label>
                        </div>
                    )}
                    {desktopView === 'companion' && (
                        <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-hide">
                            <ModeTab label="Scan" active={mode === 'scan'} onClick={() => switchMode('scan')} />
                            <ModeTab label="Sale" active={mode === 'sale'} onClick={() => switchMode('sale')} badge={saleQueue.length} />
                            {isAdmin && <ModeTab label="Vendor Bill" active={mode === 'purchase'} onClick={() => switchMode('purchase')} />}
                            <ModeTab label="Warranty" active={mode === 'warranty'} onClick={() => switchMode('warranty')} />
                            {isAdmin && <ModeTab label="Add" active={mode === 'add'} onClick={() => switchMode('add')} badge={(addSessionCount + offlineQueue.length) || undefined} />}
                            <ModeTab label="Count" active={mode === 'count'} onClick={() => switchMode('count')} badge={countRows.length} />
                            <ModeTab label="Stock" active={mode === 'inventory'} onClick={() => switchMode('inventory')} badge={lowStockProducts.length || undefined} />
                        </div>
                    )}
                </div>
            </header>

            {desktopView === 'pair' ? (
                <div className="hidden md:block">
                    <MobileCompanionDesktopHint />
                </div>
            ) : null}

            <div className={`p-4 space-y-4 pb-28 max-w-3xl mx-auto ${desktopView === 'pair' ? 'md:hidden' : ''}`}>
                {(!isOnline || offlineQueue.length > 0) && (
                    <div
                        role="status"
                        aria-live="polite"
                        className={`rounded-xl border px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-sm ${
                            !isOnline
                                ? 'bg-amber-50 dark:bg-amber-900/20 border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200'
                                : conflictQueueCount > 0
                                    ? 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
                                    : 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200'
                        }`}
                    >
                        <div className="space-y-0.5">
                            {!isOnline ? (
                                <>
                                    <p className="font-semibold">You are offline — entries are saved locally</p>
                                    <p className="text-xs opacity-90">
                                        {offlineQueue.length > 0
                                            ? `${offlineQueue.length} battery addition${offlineQueue.length === 1 ? '' : 's'} queued and ready to sync when Wi‑Fi returns.`
                                            : 'New batteries added in Add mode will be queued locally until Wi‑Fi returns.'}
                                    </p>
                                </>
                            ) : (
                                <>
                                    <p className="font-semibold">
                                        {offlineQueue.length} queued offline batter{offlineQueue.length === 1 ? 'y' : 'ies'}
                                        {conflictQueueCount > 0 ? ` (${conflictQueueCount} need review)` : ' ready to sync'}
                                    </p>
                                    <p className="text-xs opacity-90">
                                        Serials are validated against live inventory before saving to prevent duplicates.
                                    </p>
                                </>
                            )}
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                            {isOnline && offlineQueue.length > 0 && (
                                <button
                                    type="button"
                                    onClick={() => syncOfflineQueue(true)}
                                    disabled={isSyncingOffline}
                                    className="btn-primary btn-sm text-xs"
                                >
                                    {isSyncingOffline ? 'Syncing…' : 'Sync now'}
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => setShowSyncDrawer(open => !open)}
                                className="btn-secondary btn-sm text-xs"
                            >
                                {showSyncDrawer ? 'Hide queue' : `View queue (${offlineQueue.length})`}
                            </button>
                        </div>
                    </div>
                )}

                {showSyncDrawer && (
                    <OfflineSyncDrawer
                        items={offlineQueue}
                        isOnline={isOnline}
                        isSyncing={isSyncingOffline}
                        currencySymbol={currencySymbol}
                        onSyncAll={() => syncOfflineQueue(true)}
                        onRetryItem={retryOfflineItem}
                        onRemoveItem={handleRemoveOfflineItem}
                        onClearAll={() => setPendingDiscardAction('offlineQueue')}
                        onClose={() => setShowSyncDrawer(false)}
                    />
                )}

                <MobileInstallBanner />
                {/* Sale queue */}
                {mode === 'sale' && claimedCount > 0 && saleQueue.length === 0 && (
                    <div className="bg-status-blue-bg border border-status-blue-text/25 rounded-xl px-3 py-2 text-xs text-status-blue-text">
                        {claimedCount} item{claimedCount !== 1 ? 's' : ''} currently being billed on desktop.
                    </div>
                )}
                {mode === 'sale' && saleQueue.length > 0 && (
                    <div className="bg-bg-secondary rounded-xl border border-border-color p-3 space-y-2">
                        <div className="flex justify-between items-center">
                            <h3 className="font-bold text-sm">Sale Queue ({saleQueue.length})</h3>
                            <button type="button" onClick={() => setPendingDiscardAction('saleQueue')} className="text-xs text-text-muted">Clear</button>
                        </div>
                        {claimedCount > 0 && (
                            <p className="text-xs text-text-muted">
                                {claimedCount} other item{claimedCount !== 1 ? 's' : ''} currently claimed on desktop
                            </p>
                        )}
                        {lastSaleScan && (
                            <p className="text-xs text-status-green-text bg-status-green-bg/40 rounded-lg px-3 py-2 truncate">
                                Last scan: {lastSaleScan.label} · <span className="font-mono">{lastSaleScan.serial}</span>
                            </p>
                        )}
                        {saleQueue.map(q => (
                            <div key={q.inventoryItemId} className="flex justify-between items-center text-sm bg-bg-tertiary rounded-lg px-3 py-2 gap-2">
                                <div className="min-w-0 flex-1">
                                    <p className="truncate font-medium">{q.label}</p>
                                    {q.serialNumber && (
                                        <p className="text-xs font-mono text-text-muted truncate">{q.serialNumber}</p>
                                    )}
                                </div>
                                <button
                                    onClick={() => {
                                        void api.removeSaleQueueItem(q.inventoryItemId)
                                            .then(res => applyQueueSnapshot(res))
                                            .catch(err => addToast(err instanceof Error ? err.message : 'Failed to remove item.', 'error'));
                                    }}
                                    className="p-1 text-status-red-text flex-shrink-0"
                                    aria-label={`Remove ${q.label} from queue`}
                                >
                                    <IconTrash className="h-4 w-4" />
                                </button>
                            </div>
                        ))}
                        <button onClick={handleQuickSale} className="w-full btn-primary py-3">
                            <IconSales className="h-5 w-5" /> Quick Sale — {currencySymbol}{computeQuickSaleTotals(saleQueue).total.toLocaleString()} ({saleQueue.length})
                        </button>
                        <button onClick={handleCheckout} className="w-full btn-secondary py-2.5 text-sm">
                            Full sale (customer & payment details)
                        </button>
                    </div>
                )}

                {mode !== 'inventory' && showScanner && (
                    <BarcodeScanner
                        onScan={processCode}
                        onClose={prefs.fullscreenScanner ? () => setShowScanner(false) : undefined}
                        pauseOnScan={pauseOnScan}
                        scanSound={prefs.scanSound}
                        fullscreen={prefs.fullscreenScanner}
                        active={showScanner}
                        className="shadow-lg"
                    />
                )}

                {mode !== 'inventory' && (
                    <div className="flex gap-2">
                        <input
                            ref={manualInputRef}
                            type="text" value={manualCode}
                            onChange={e => setManualCode(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') processCode(manualCode); }}
                            placeholder={
                                mode === 'sale' ? 'Scan battery serial...' :
                                mode === 'add' ? 'Scan serial to add...' :
                                mode === 'count' ? 'Scan serial to count...' :
                                mode === 'purchase' ? 'Scan serial on invoice...' :
                                mode === 'warranty' ? 'Enter serial number...' :
                                'Serial / barcode...'
                            }
                            className="form-input flex-1 font-mono" autoComplete="off"
                        />
                        <button onClick={() => processCode(manualCode)} className="btn-primary">Go</button>
                        {!showScanner && (
                            <button onClick={() => setShowScanner(true)} className="btn-secondary px-3" aria-label="Open camera scanner">📷</button>
                        )}
                    </div>
                )}

                {lookupResult && mode === 'scan' && (
                    <>
                        <ResultCard
                            result={lookupResult} currencySymbol={currencySymbol}
                            onAdjust={handleAdjust} onUpdateMrp={isAdmin ? handleUpdateMrp : undefined}
                            onAssignBarcode={isAdmin ? handleAssignBarcode : undefined} onAddToSale={(item) => queueSaleItem(item, lastCode)}
                            scannedCode={lastCode}
                        />
                        {lookupResult.inventoryItem?.serialNumber && (() => {
                            const wLog = lookupWarrantyBySerial(lookupResult.inventoryItem!.serialNumber, warrantyLogs);
                            if (!wLog) return null;
                            const existingClaim = (wLog.activeClaimId ? warrantyClaims.find(c => c.id === wLog.activeClaimId) : undefined)
                                ?? warrantyClaims.find(c => c.warrantyLogId === wLog.id && c.status !== 'Closed' && c.status !== 'OEM Rejected');
                            return (
                                <WarrantyCard
                                    log={wLog}
                                    activeClaim={existingClaim}
                                    onStartClaim={() => setClaimModalState({ log: wLog })}
                                    onViewClaim={existingClaim ? () => setClaimModalState({ log: wLog, claim: existingClaim }) : undefined}
                                    onViewInvoice={() => { requestViewReceipt(wLog.transactionId); onNavigate?.('Sales'); }}
                                    onViewWarranty={() => { requestWarrantySearch(wLog.serialNumber); onNavigate?.('Warranty'); }}
                                />
                            );
                        })()}
                    </>
                )}

                {warrantyLog && mode === 'warranty' && (() => {
                    const liveLog = warrantyLogs.find(w => w.id === warrantyLog.id) ?? warrantyLog;
                    const existingClaim = (liveLog.activeClaimId ? warrantyClaims.find(c => c.id === liveLog.activeClaimId) : undefined)
                        ?? warrantyClaims.find(c => c.warrantyLogId === liveLog.id && c.status !== 'Closed' && c.status !== 'OEM Rejected');
                    return (
                        <WarrantyCard
                            log={liveLog}
                            activeClaim={existingClaim}
                            onStartClaim={() => setClaimModalState({ log: liveLog })}
                            onViewClaim={existingClaim ? () => setClaimModalState({ log: liveLog, claim: existingClaim }) : undefined}
                            onViewInvoice={() => { requestViewReceipt(liveLog.transactionId); onNavigate?.('Sales'); }}
                            onViewWarranty={() => { requestWarrantySearch(liveLog.serialNumber); onNavigate?.('Warranty'); }}
                        />
                    );
                })()}

                {mode === 'purchase' && (
                    <div className="bg-bg-secondary rounded-xl border border-border-color p-4 space-y-4">
                        <div>
                            <h3 className="font-bold text-text-primary">Vendor Invoice Photo</h3>
                            <p className="text-sm text-text-muted mt-1">
                                Capture the bill and scan battery serials from the delivery. Serials sync to Purchase Management on desktop.
                            </p>
                        </div>
                        {purchaseSerials.length > 0 && (
                            <div className="bg-bg-tertiary rounded-lg p-3 space-y-2">
                                <div className="flex items-center justify-between">
                                    <h4 className="text-sm font-bold">Scanned Serials ({purchaseSerials.length})</h4>
                                    <button type="button" onClick={() => setPendingDiscardAction('purchaseSerials')} className="text-xs text-text-muted">Clear</button>
                                </div>
                                <div className="max-h-32 overflow-y-auto space-y-1">
                                    {purchaseSerials.map((serial, idx) => (
                                        <div key={`${serial}-${idx}`} className="flex items-center justify-between text-sm bg-bg-secondary rounded px-2 py-1.5">
                                            <span className="font-mono truncate">{serial}</span>
                                            <button
                                                type="button"
                                                onClick={() => setPurchaseSerials(prev => prev.filter((_, i) => i !== idx))}
                                                className="text-status-red-text p-1"
                                                aria-label={`Remove serial ${serial}`}
                                            >
                                                <IconTrash className="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                        <input
                            ref={purchaseImageRef}
                            type="file"
                            accept="image/*"
                            capture="environment"
                            className="hidden"
                            onChange={handlePurchaseImageSelect}
                        />
                        {purchasePreview ? (
                            <img src={purchasePreview} alt="Invoice preview" className="w-full max-h-64 object-contain rounded-lg border border-border-color bg-bg-tertiary" />
                        ) : (
                            <button
                                type="button"
                                onClick={() => purchaseImageRef.current?.click()}
                                className="w-full border-2 border-dashed border-border-color rounded-xl py-10 text-text-muted"
                            >
                                <IconUpload className="h-8 w-8 mx-auto mb-2" />
                                Tap to capture invoice
                            </button>
                        )}
                        <div className="space-y-3">
                            <FormField label="Invoice No. (optional)" labelClassName="text-xs font-medium text-text-muted">
                                <FormInput
                                    type="text"
                                    value={purchaseInvoiceNo}
                                    onChange={e => setPurchaseInvoiceNo(e.target.value)}
                                    className="form-input"
                                    placeholder="Supplier invoice number"
                                />
                            </FormField>
                            <FormField label="Notes (optional)" labelClassName="text-xs font-medium text-text-muted">
                                <FormTextarea
                                    value={purchaseNotes}
                                    onChange={e => setPurchaseNotes(e.target.value)}
                                    className="form-input min-h-[72px]"
                                    placeholder="Supplier name, delivery details..."
                                />
                            </FormField>
                        </div>
                        <div className="flex flex-col gap-2">
                            {purchasePreview && (
                                <button type="button" onClick={() => setPurchasePreview(null)} className="btn-secondary w-full">Retake</button>
                            )}
                            <button type="button" onClick={() => handleSubmitPurchasePhoto(false)} className="btn-primary w-full">
                                Upload to Purchases
                            </button>
                            <button type="button" onClick={() => handleSubmitPurchasePhoto(true)} className="btn-secondary w-full">
                                Upload & Open Purchases
                            </button>
                        </div>
                    </div>
                )}

                {mode === 'add' && (
                    <form onSubmit={handleAddStock} noValidate className="bg-bg-secondary rounded-xl border border-border-color p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                            <h3 className="font-bold">Add Batteries</h3>
                            <div className="flex items-center gap-2">
                                {addSessionCount > 0 && (
                                    <span className="text-xs font-semibold text-status-green-text">{addSessionCount} added</span>
                                )}
                                {hasAddDraft && (
                                    <button
                                        type="button"
                                        onClick={clearAddDraftForm}
                                        className="text-xs text-text-muted hover:text-text-primary underline"
                                    >
                                        Clear draft
                                    </button>
                                )}
                            </div>
                        </div>
                        {addModelLocked && addProductId ? (
                            <div className="flex items-center justify-between gap-2 bg-status-green-bg/40 border border-status-green-text/20 rounded-lg px-3 py-2.5">
                                <div className="min-w-0">
                                    <p className="text-[10px] uppercase font-bold text-status-green-text">Active model</p>
                                    <p className="text-sm font-semibold truncate">{getProductName(productTypes.find(p => p.id === addProductId))}</p>
                                    {addMrp && !isNaN(parseFloat(addMrp)) && (
                                        <p className="text-xs text-text-muted mt-0.5">MRP {currencySymbol}{parseFloat(addMrp).toLocaleString()} · Cost {currencySymbol}{(parseFloat(addCost || '0') || 0).toLocaleString()}</p>
                                    )}
                                </div>
                                <button
                                    type="button"
                                    onClick={() => { setAddModelLocked(false); setAddProductId(''); }}
                                    className="text-xs text-brand-red font-medium flex-shrink-0"
                                >
                                    Change
                                </button>
                            </div>
                        ) : (
                            <p className="text-xs text-text-muted">Scan a serial — you will pick the model, then keep scanning more of the same type.</p>
                        )}
                        {prefs.continuousScan && addModelLocked && (
                            <p className="text-xs text-text-muted">Continuous scan on — each serial is added automatically.</p>
                        )}
                        {addSessionSerials.length > 0 && (
                            <div className="bg-bg-tertiary rounded-lg p-2 space-y-1 max-h-28 overflow-y-auto">
                                <p className="text-[10px] uppercase font-bold text-text-muted">Added this session</p>
                                {addSessionSerials.map((entry, idx) => (
                                    <p key={`${entry.serial}-${idx}`} className="text-xs font-mono truncate">
                                        {entry.serial} · {entry.name}
                                    </p>
                                ))}
                            </div>
                        )}
                        {addErrors.form && (
                            <p role="alert" className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg px-3 py-2">
                                {addErrors.form}
                            </p>
                        )}
                        {!addModelLocked && (
                            <FormField label="Battery Model" required error={addErrors.productId}>
                                <FormSelect
                                    value={addProductId}
                                    onChange={e => {
                                        setAddProductId(e.target.value);
                                        if (e.target.value) setAddModelLocked(true);
                                        if (addErrors.productId) setAddErrors(prev => ({ ...prev, productId: undefined }));
                                    }}
                                    className="form-input"
                                >
                                    <option value="">Or pick model manually...</option>
                                    {productTypes.map(pt => <option key={pt.id} value={pt.id}>{getProductName(pt)}</option>)}
                                </FormSelect>
                            </FormField>
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <FormField label="Serial Number" required error={addErrors.serial}>
                                <FormInput
                                    ref={serialInputRef}
                                    value={addSerial}
                                    onChange={e => {
                                        setAddSerial(e.target.value);
                                        if (addErrors.serial) setAddErrors(prev => ({ ...prev, serial: undefined }));
                                    }}
                                    className="form-input font-mono"
                                    placeholder="Enter battery serial"
                                    autoComplete="off"
                                />
                            </FormField>
                            <FormField label="Batch Number" hint="Optional" error={addErrors.batch}>
                                <FormInput
                                    value={addBatch}
                                    onChange={e => {
                                        setAddBatch(e.target.value);
                                        if (addErrors.batch) setAddErrors(prev => ({ ...prev, batch: undefined }));
                                    }}
                                    className="form-input"
                                    placeholder="Batch (optional)"
                                />
                            </FormField>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <FormField label="Cost Price" required error={addErrors.cost}>
                                <FormInput
                                    type="number"
                                    min="0"
                                    step="any"
                                    value={addCost}
                                    onChange={e => {
                                        setAddCost(e.target.value);
                                        if (addErrors.cost) setAddErrors(prev => ({ ...prev, cost: undefined }));
                                    }}
                                    className="form-input"
                                    placeholder="Cost"
                                />
                            </FormField>
                            <FormField label="MRP" required error={addErrors.mrp}>
                                <FormInput
                                    type="number"
                                    min="0"
                                    step="any"
                                    value={addMrp}
                                    onChange={e => {
                                        setAddMrp(e.target.value);
                                        if (addErrors.mrp) setAddErrors(prev => ({ ...prev, mrp: undefined }));
                                    }}
                                    className="form-input"
                                    placeholder="MRP"
                                />
                            </FormField>
                        </div>
                        <button type="submit" className="w-full btn-primary py-3">
                            {isOnline ? 'Add Battery' : 'Queue Battery Offline'}
                        </button>
                    </form>
                )}

                {mode === 'count' && (
                    <div className="space-y-3">
                        <p className="text-sm text-text-muted">Scan each battery serial to confirm it is physically present. Progress is saved locally until applied or reset.</p>
                        {countRows.length > 0 && (
                            <div className="bg-bg-secondary rounded-xl border border-border-color overflow-hidden">
                                <div className="overflow-x-auto">
                                    <table className="w-full text-xs sm:text-sm">
                                        <thead className="bg-bg-tertiary text-text-muted text-[10px] sm:text-xs">
                                            <tr>
                                                <th className="px-1.5 sm:px-2 py-2 text-left">Serial</th>
                                                <th className="px-1 sm:px-1.5 py-2 text-center">System</th>
                                                <th className="px-1 sm:px-1.5 py-2 text-center">Counted</th>
                                                <th className="px-1 sm:px-1.5 py-2 text-center">Difference</th>
                                                <th className="px-1.5 sm:px-2 py-2 text-right">Actions</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {countRows.map(r => {
                                                const isEditing = editingCountId === r.item.id;
                                                const rowLabel = r.item.serialNumber || r.name;
                                                return (
                                                    <tr key={r.item.id} className="border-t border-border-color">
                                                        <td className="px-1.5 sm:px-2 py-2 max-w-[82px] sm:max-w-[180px]">
                                                            <p className="font-mono text-[11px] sm:text-xs truncate">{rowLabel}</p>
                                                        </td>
                                                        <td className="px-1 sm:px-1.5 py-2 text-center">{r.system}</td>
                                                        <td className="px-1 sm:px-1.5 py-2 text-center font-bold">
                                                            {isEditing ? (
                                                                <input
                                                                    type="number"
                                                                    min={0}
                                                                    max={isSerialTrackedItem(r.item) ? 1 : undefined}
                                                                    value={editingCountValue}
                                                                    onChange={e => setEditingCountValue(e.target.value)}
                                                                    onKeyDown={e => {
                                                                        if (e.key === 'Enter') handleSaveEditCount(r.item);
                                                                        if (e.key === 'Escape') {
                                                                            setEditingCountId(null);
                                                                            setEditingCountValue('');
                                                                        }
                                                                    }}
                                                                    aria-label={`Edit counted quantity for ${rowLabel}`}
                                                                    className="form-input w-12 sm:w-14 text-center text-xs py-1 px-1 mx-auto"
                                                                    autoFocus
                                                                />
                                                            ) : (
                                                                r.counted
                                                            )}
                                                        </td>
                                                        <td className={`px-1 sm:px-1.5 py-2 text-center font-bold ${r.variance !== 0 ? 'text-orange-600' : ''}`}>
                                                            {r.variance > 0 ? '+' : ''}{r.variance || '—'}
                                                        </td>
                                                        <td className="px-1.5 sm:px-2 py-2 text-right whitespace-nowrap">
                                                            {isEditing ? (
                                                                <div className="inline-flex items-center gap-0.5 sm:gap-1">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleSaveEditCount(r.item)}
                                                                        className="text-[11px] sm:text-xs font-semibold text-status-green-text px-1 py-0.5 sm:py-1 rounded hover:bg-bg-tertiary"
                                                                    >
                                                                        Save
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => { setEditingCountId(null); setEditingCountValue(''); }}
                                                                        className="text-[11px] sm:text-xs text-text-muted px-1 py-0.5 sm:py-1 rounded hover:bg-bg-tertiary"
                                                                    >
                                                                        Cancel
                                                                    </button>
                                                                </div>
                                                            ) : (
                                                                <div className="inline-flex items-center gap-0.5 sm:gap-1">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleStartEditCount(r.item.id, r.counted)}
                                                                        aria-label={`Edit count for ${rowLabel}`}
                                                                        className="text-[11px] sm:text-xs font-semibold text-brand-red px-1 py-0.5 sm:py-1 rounded hover:bg-bg-tertiary"
                                                                    >
                                                                        Edit
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleUndoCountRow(r.item.id)}
                                                                        aria-label={`Undo count for ${rowLabel}`}
                                                                        className="text-[11px] sm:text-xs text-text-muted hover:text-status-red-text px-1 py-0.5 sm:py-1 rounded hover:bg-bg-tertiary"
                                                                    >
                                                                        Undo
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                                <div className="p-3 flex gap-2">
                                    <button type="button" onClick={() => setPendingDiscardAction('stockCount')} className="flex-1 btn-secondary py-2 text-sm">Reset</button>
                                    <button type="button" onClick={handleApplyCount} className="flex-1 btn-primary py-2 text-sm">Apply</button>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {mode === 'inventory' && (
                    <>
                        <input type="text" value={searchQuery} onChange={e => setSearchQuery(e.target.value)}
                            placeholder="Search..." className="form-input" />
                        {lowStockProducts.length > 0 && !searchQuery && (
                            <div className="space-y-2">
                                <h3 className="text-sm font-bold flex items-center gap-2">
                                    <IconAlertTriangle className="h-4 w-4 text-status-yellow-text" /> Low Stock
                                </h3>
                                {lowStockProducts.map(({ product, stock, threshold }) => (
                                    <button key={product.id} onClick={() => {
                                        setSearchQuery(getProductName(product));
                                        setLookupResult(lookupByBarcode(product.id, inventory, productTypes));
                                    }} className="w-full text-left bg-status-yellow-bg/50 border border-status-yellow-text/20 rounded-lg p-3 flex justify-between">
                                        <span className="font-medium text-sm">{getProductName(product)}</span>
                                        <span className="text-sm font-bold text-status-yellow-text">{stock}/{threshold}</span>
                                    </button>
                                ))}
                            </div>
                        )}
                        <div className="space-y-2">
                            {(searchQuery ? searchResults : []).map((r, i) => (
                                <button key={i} onClick={() => setLookupResult(r)} className="w-full text-left">
                                    <ResultCard result={r} currencySymbol={currencySymbol} compact />
                                </button>
                            ))}
                        </div>
                        {lookupResult && (
                            <ResultCard result={lookupResult} currencySymbol={currencySymbol}
                                onAdjust={handleAdjust} onUpdateMrp={isAdmin ? handleUpdateMrp : undefined}
                                onAssignBarcode={isAdmin ? handleAssignBarcode : undefined} scannedCode={lastCode} />
                        )}
                    </>
                )}

                {scanHistory.length > 0 && mode !== 'inventory' && mode !== 'count' && (
                    <div>
                        <h3 className="text-xs font-bold text-text-muted uppercase mb-2">Recent</h3>
                        <div className="flex gap-2 overflow-x-auto pb-1">
                            {scanHistory.map(e => (
                                <button key={e.code} onClick={() => processCode(e.code)}
                                    className="flex-shrink-0 px-3 py-2 bg-bg-secondary border border-border-color rounded-lg min-w-[100px]">
                                    <p className="text-xs font-mono truncate">{e.code}</p>
                                    <p className="text-[10px] text-text-muted truncate">{e.label}</p>
                                </button>
                            ))}
                        </div>
                    </div>
                )}
            </div>

            {countConfirm && (
                <ConfirmationModal
                    title="Apply Adjustments"
                    message={`Apply ${countConfirm.count} stock adjustment(s)?`}
                    confirmText="Apply"
                    variant="default"
                    onConfirm={() => { countConfirm.onConfirm(); setCountConfirm(null); }}
                    onCancel={() => setCountConfirm(null)}
                />
            )}

            {quickSaleConfirm && (() => {
                const confirmGst = resolveGstMetadata({
                    placeOfSupply: quickSaleConfirm.placeOfSupply,
                    sellerGstin: activeFirm?.shopDetails.gstin,
                });
                const confirmSplit = splitTaxAmount(quickSaleConfirm.taxAmount, confirmGst.isInterstate);
                return (
                    <ConfirmationModal
                        title="Confirm Quick Sale"
                        message={`Sell ${quickSaleConfirm.count} battery(ies) to Walk-in for ${currencySymbol}${quickSaleConfirm.total.toLocaleString()} (cash)? Inventory will be deducted.`}
                        confirmText="Complete Sale"
                        cancelText="Cancel"
                        variant="default"
                        onConfirm={() => {
                            const selectedPos = quickSaleConfirm.placeOfSupply;
                            setQuickSaleConfirm(null);
                            executeQuickSale(selectedPos);
                        }}
                        onCancel={() => setQuickSaleConfirm(null)}
                    >
                        <div className="space-y-2">
                            <label htmlFor="quick-sale-place-of-supply" className="block text-xs font-semibold text-text-secondary">
                                Place of Supply
                            </label>
                            <select
                                id="quick-sale-place-of-supply"
                                value={quickSaleConfirm.placeOfSupply}
                                onChange={e => setQuickSaleConfirm(prev => prev ? { ...prev, placeOfSupply: e.target.value } : prev)}
                                className="form-input text-sm"
                            >
                                <option value="">Firm State (Default)</option>
                                {INDIAN_STATES.map(state => (
                                    <option key={state.code} value={state.code}>{state.code} - {state.name}</option>
                                ))}
                            </select>
                            {quickSaleConfirm.taxRegime === 'Regular' && quickSaleConfirm.taxAmount > 0 && (
                                <p className="text-xs text-text-muted">
                                    {confirmGst.isInterstate
                                        ? `IGST: ${currencySymbol}${confirmSplit.igst.toFixed(2)}`
                                        : `CGST: ${currencySymbol}${confirmSplit.cgst.toFixed(2)} + SGST: ${currencySymbol}${confirmSplit.sgst.toFixed(2)}`}
                                </p>
                            )}
                        </div>
                    </ConfirmationModal>
                );
            })()}

            {pendingDiscardAction === 'saleQueue' && (
                <ConfirmationModal
                    title="Clear Sale Queue"
                    message={`Remove all ${saleQueue.length} item(s) from the sale queue?`}
                    confirmText="Clear Queue"
                    onConfirm={() => {
                        void api.clearSaleQueue()
                            .then(res => { applyQueueSnapshot(res); setLastSaleScan(null); })
                            .catch(err => addToast(err instanceof Error ? err.message : 'Failed to clear queue.', 'error'));
                        setPendingDiscardAction(null);
                    }}
                    onCancel={() => setPendingDiscardAction(null)}
                />
            )}

            {pendingDiscardAction === 'purchaseSerials' && (
                <ConfirmationModal
                    title="Clear Scanned Serials"
                    message={`Discard all ${purchaseSerials.length} scanned serial number(s)?`}
                    confirmText="Clear Serials"
                    onConfirm={() => {
                        setPurchaseSerials([]);
                        setPendingDiscardAction(null);
                    }}
                    onCancel={() => setPendingDiscardAction(null)}
                />
            )}

            {pendingDiscardAction === 'stockCount' && (
                <ConfirmationModal
                    title="Reset Stock Count"
                    message={`Discard all ${countRows.length} counted item(s) and reset the current stock count?`}
                    confirmText="Reset Count"
                    onConfirm={() => {
                        handleResetCount();
                        setPendingDiscardAction(null);
                    }}
                    onCancel={() => setPendingDiscardAction(null)}
                />
            )}

            {pendingDiscardAction === 'offlineQueue' && (
                <ConfirmationModal
                    title="Clear Offline Queue"
                    message={`Discard all ${offlineQueue.length} queued batter${offlineQueue.length === 1 ? 'y' : 'ies'} that have not been added to stock yet?`}
                    confirmText="Clear Queue"
                    onConfirm={() => {
                        handleClearOfflineQueue();
                        setPendingDiscardAction(null);
                    }}
                    onCancel={() => setPendingDiscardAction(null)}
                />
            )}

            {showModelPicker && pendingAddSerial && (
                <MobileModelPickerSheet
                    serial={pendingAddSerial}
                    productTypes={productTypes}
                    categories={productCategories}
                    onSelect={assignModelForSerial}
                    onCreateModel={handleCreateModel}
                    onClose={() => {
                        if (pendingAddSerial) setAddSerial(pendingAddSerial);
                        setShowModelPicker(false);
                        setPendingAddSerial('');
                    }}
                />
            )}

            {claimModalState && (
                <WarrantyClaimModal
                    warrantyLog={claimModalState.log}
                    existingClaim={claimModalState.claim}
                    onClose={() => setClaimModalState(null)}
                    onNavigate={onNavigate}
                    onOpenExistingClaim={(claimId) => {
                        const existing = warrantyClaims.find(c => c.id === claimId);
                        if (existing) {
                            const log = warrantyLogs.find(w => w.id === existing.warrantyLogId);
                            if (log) setClaimModalState({ log, claim: existing });
                        }
                    }}
                />
            )}
        </div>
    );
};

export const MobileCompanionDesktopHint: React.FC = () => (
        <div className="flex flex-col items-center justify-center p-6 md:p-8 text-center">
            <div className="max-w-xl w-full space-y-5">
                <div className="text-6xl">📱</div>
                <h2 className="text-2xl font-bold text-text-primary">Pair a Phone or Tablet</h2>
                <p className="text-text-muted">
                    Scan with your phone for camera scanning, sales checkout, stock counts, inventory lookup, and vendor invoice photos.
                </p>
                <MobileConnectPanel />
            </div>
        </div>
    );
