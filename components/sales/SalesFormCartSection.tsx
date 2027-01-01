import React, { RefObject, useState } from 'react';
import { IconPlus, IconScan, IconAlertTriangle } from '../icons.tsx';
import { CartItem, InventorySuggestion } from './types.ts';
import { CartItemCard, BuybackItemCard } from './CartItemCards.tsx';
import { useSuggestionList } from '../../hooks/useSuggestionList.ts';
import { useScanConsumer } from '../../context/ScanDispatcherContext.tsx';
import { HeldBillSerialConflict } from '../../utils/saleDraft.ts';

interface SalesFormCartSectionProps {
    cart: CartItem[];
    isReturnMode: boolean;
    viewMode: boolean;
    showValidation: boolean;
    currencySymbol: string;
    gstRate: number;
    itemSearchQuery: string;
    onItemSearchChange: (value: string) => void;
    itemSuggestions: InventorySuggestion[];
    showItemSuggestions: boolean;
    setShowItemSuggestions: (v: boolean) => void;
    onSelectItemSuggestion: (item: InventorySuggestion) => void;
    onAddItem: () => void;
    onAddBuyback: () => void;
    onScanClick: () => void;
    onBarcodeScan: (code: string) => void;
    onUpdateCart: (itemId: string, field: string, value: unknown) => void;
    onRemoveItem: (itemId: string) => void;
    searchInputRef: RefObject<HTMLInputElement | null>;
    scanInputRef: RefObject<HTMLInputElement | null>;
    serialConflicts?: HeldBillSerialConflict[];
}

export const SalesFormCartSection: React.FC<SalesFormCartSectionProps> = ({
    cart, isReturnMode, viewMode, showValidation, currencySymbol, gstRate,
    itemSearchQuery, onItemSearchChange, itemSuggestions, showItemSuggestions,
    setShowItemSuggestions, onSelectItemSuggestion, onAddItem, onAddBuyback,
    onScanClick, onBarcodeScan, onUpdateCart, onRemoveItem, searchInputRef,
    scanInputRef, serialConflicts = [],
}) => {
    const [scanCode, setScanCode] = useState('');
    const { highlightIndex, setHighlightIndex, resetHighlight, handleKeyDown } = useSuggestionList(
        itemSuggestions,
        (item) => { if (item) { onSelectItemSuggestion(item); resetHighlight(); } }
    );

    useScanConsumer(!viewMode && !isReturnMode, onBarcodeScan);

    const submitScanCode = () => {
        const trimmed = scanCode.trim();
        if (!trimmed) return;
        setScanCode('');
        onBarcodeScan(trimmed);
        scanInputRef.current?.focus();
    };

    return (
        <div className="space-y-4">
            {isReturnMode && (
                <div className="p-2 alert-panel-warning text-sm rounded font-semibold text-center">
                    Select items to return and specify quantity. Remove items not being returned.
                </div>
            )}
            {serialConflicts.length > 0 && (
                <div className="p-3 alert-panel-warning text-sm rounded-lg flex items-start gap-2" role="alert">
                    <IconAlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                    <div className="space-y-1">
                        <p className="font-semibold">
                            Serial number reserved in another active held bill
                        </p>
                        <ul className="text-xs list-disc list-inside space-y-0.5">
                            {serialConflicts.map(c => (
                                <li key={`${c.serial}-${c.heldBillId}`}>
                                    <span className="font-mono font-semibold">{c.serial}</span> is already parked in{' '}
                                    <span className="font-semibold">{c.heldBillLabel}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                </div>
            )}
            {cart.map(item =>
                item.isBuyback ? (
                    <BuybackItemCard key={item.itemId} item={item} onUpdate={onUpdateCart} onRemove={onRemoveItem} currencySymbol={currencySymbol} readOnly={viewMode} />
                ) : (
                    <CartItemCard key={item.itemId} item={item} onUpdate={onUpdateCart} onRemove={onRemoveItem} currencySymbol={currencySymbol} gstRate={gstRate} readOnly={viewMode} showValidation={showValidation} isReturnMode={isReturnMode} />
                )
            )}

            {!viewMode && !isReturnMode && (
                <div className="space-y-3 pt-3 border-t border-border-color">
                    <div className="flex flex-wrap sm:flex-nowrap gap-2 items-stretch p-2.5 rounded-lg bg-bg-secondary/70 border border-border-color">
                        <button
                            type="button"
                            onClick={onScanClick}
                            className="btn-primary p-2.5 flex-shrink-0"
                            aria-label="Scan barcode with camera"
                            title="Open camera scanner"
                        >
                            <IconScan className="h-5 w-5" />
                        </button>
                        <div className="relative flex-1 min-w-[200px]">
                            <input
                                type="text"
                                ref={scanInputRef}
                                data-scan-input="true"
                                value={scanCode}
                                onChange={e => setScanCode(e.target.value)}
                                placeholder="Scan barcode or serial (Enter / Tab)..."
                                aria-label="Scan barcode or serial number"
                                className="form-input w-full font-mono"
                                autoComplete="off"
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' || (e.key === 'Tab' && scanCode.trim().length > 0)) {
                                        e.preventDefault();
                                        submitScanCode();
                                    }
                                }}
                            />
                        </div>
                        <button
                            type="button"
                            onClick={submitScanCode}
                            disabled={!scanCode.trim()}
                            className="btn-primary btn-sm px-3 disabled:opacity-50"
                        >
                            Scan
                        </button>
                    </div>
                    <div className="flex gap-2 items-stretch">
                        <div className="relative flex-1" onBlur={() => setTimeout(() => setShowItemSuggestions(false), 200)}>
                            <input
                                type="text"
                                ref={searchInputRef}
                                value={itemSearchQuery}
                                onChange={e => onItemSearchChange(e.target.value)}
                                placeholder="Search inventory or type custom item..."
                                aria-label="Search inventory or type custom item"
                                className="form-input w-full"
                                autoComplete="off"
                                onKeyDown={(e) => {
                                    if (showItemSuggestions && itemSuggestions.length > 0) {
                                        handleKeyDown(e);
                                    } else if (e.key === 'Enter') {
                                        e.preventDefault();
                                        onAddItem();
                                    }
                                }}
                            />
                            {showItemSuggestions && itemSuggestions.length > 0 && (
                                <ul className="absolute z-10 w-full bg-bg-tertiary border border-border-color rounded-md mt-1 max-h-40 overflow-y-auto shadow-lg">
                                    {itemSuggestions.map((item, i) => (
                                        <li
                                            key={item.id}
                                            onMouseDown={() => onSelectItemSuggestion(item)}
                                            onMouseEnter={() => setHighlightIndex(i)}
                                            className={`px-4 py-2 cursor-pointer ${i === highlightIndex ? 'bg-bg-secondary' : 'hover:bg-bg-secondary'}`}
                                        >
                                            <p className="font-medium text-text-primary">{item.fullName}</p>
                                            <p className="text-xs text-text-muted font-mono">
                                                {item.serialNumber ? `SN: ${item.serialNumber}` : item.batchNumber ? `Batch: ${item.batchNumber}` : `Stock: ${item.stock}`}
                                            </p>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                        <button type="button" onClick={onAddItem} disabled={!itemSearchQuery} className="btn-info p-2.5 disabled:opacity-50" aria-label="Add item to cart"><IconPlus /></button>
                        <button type="button" onClick={onAddBuyback} className="btn-success btn-sm">Add Buyback</button>
                    </div>
                </div>
            )}
        </div>
    );
};
