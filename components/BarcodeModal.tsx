import React, { useEffect, useMemo, useState } from 'react';
import JsBarcode from 'jsbarcode';
import { IconMinus, IconPlus, IconPrint, IconTrash } from './icons.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import {
    BarcodeLabelEntry,
    buildBarcodePrintHtml,
    DEFAULT_LABEL_DISPLAY_OPTIONS,
    getPrintableLabelCount,
    LabelDisplayOptions,
    LabelLayoutPreset,
    MAX_COPIES_PER_ENTRY,
    normalizeCopyCount,
} from '../utils/barcodeLabels.ts';

interface BarcodeModalProps {
    entries: BarcodeLabelEntry[];
    onClose: () => void;
}

export const BarcodeModal: React.FC<BarcodeModalProps> = ({ entries, onClose }) => {
    const { defaultFirm } = useConfig();
    const currencySymbol = defaultFirm?.financials.currencySymbol || '₹';

    const [queue, setQueue] = useState<BarcodeLabelEntry[]>(entries);
    const [preset, setPreset] = useState<LabelLayoutPreset>('thermal-50x25');
    const [displayOptions, setDisplayOptions] = useState<LabelDisplayOptions>(DEFAULT_LABEL_DISPLAY_OPTIONS);
    const [selectedId, setSelectedId] = useState<string | null>(entries[0]?.id ?? null);
    const [barcodeDataUrls, setBarcodeDataUrls] = useState<Record<string, string>>({});

    useEffect(() => {
        setQueue(entries);
        setSelectedId(entries[0]?.id ?? null);
    }, [entries]);

    const uniqueCodesKey = useMemo(() => {
        const codes = Array.from(new Set(queue.map(e => e.code.trim()).filter(Boolean)));
        return codes.join('\u0000');
    }, [queue]);

    useEffect(() => {
        const uniqueCodes = uniqueCodesKey ? uniqueCodesKey.split('\u0000') : [];
        const generated: Record<string, string> = {};

        for (const code of uniqueCodes) {
            try {
                const canvas = document.createElement('canvas');
                JsBarcode(canvas, code, {
                    format: 'CODE128',
                    lineColor: '#000',
                    width: 2,
                    height: 44,
                    displayValue: true,
                    fontSize: 12,
                    margin: 4,
                });
                generated[code] = canvas.toDataURL('image/png');
            } catch (e) {
                console.error(`Barcode generation failed for "${code}"`, e);
            }
        }

        setBarcodeDataUrls(generated);
    }, [uniqueCodesKey]);

    const totalLabels = useMemo(() => getPrintableLabelCount(queue), [queue]);
    const activeItemsCount = useMemo(
        () => queue.filter(e => e.code.trim().length > 0 && normalizeCopyCount(e.copies) > 0).length,
        [queue],
    );

    const previewEntry = useMemo(
        () => queue.find(e => e.id === selectedId) ?? queue[0] ?? null,
        [queue, selectedId],
    );
    const previewDataUrl = previewEntry ? barcodeDataUrls[previewEntry.code.trim()] : undefined;

    const updateEntryCopies = (id: string, nextValue: number) => {
        const clamped = normalizeCopyCount(nextValue);
        setQueue(prev => prev.map(entry => (entry.id === id ? { ...entry, copies: clamped } : entry)));
    };

    const stepEntryCopies = (id: string, delta: number) => {
        setQueue(prev =>
            prev.map(entry =>
                entry.id === id
                    ? { ...entry, copies: normalizeCopyCount(entry.copies + delta) }
                    : entry,
            ),
        );
    };

    const removeEntry = (id: string) => {
        setQueue(prev => {
            const next = prev.filter(entry => entry.id !== id);
            if (selectedId === id) {
                setSelectedId(next[0]?.id ?? null);
            }
            return next;
        });
    };

    const setAllCopies = (count: number) => {
        const clamped = normalizeCopyCount(count);
        setQueue(prev => prev.map(entry => ({ ...entry, copies: clamped })));
    };

    const resetCopiesToStock = () => {
        setQueue(prev =>
            prev.map(entry => ({
                ...entry,
                copies: entry.item.stock > 0 ? normalizeCopyCount(entry.item.stock) : 1,
            })),
        );
    };

    const handlePrint = () => {
        if (totalLabels <= 0) return;
        const printWindow = window.open('', '_blank');
        if (!printWindow) return;

        const html = buildBarcodePrintHtml({
            entries: queue,
            barcodeDataUrls,
            preset,
            currencySymbol,
            options: displayOptions,
        });

        printWindow.document.write(html);
        printWindow.document.close();
        printWindow.onload = () => printWindow.print();
    };

    const isDirty = useMemo(() => {
        if (preset !== 'thermal-50x25') return true;
        if (
            displayOptions.showSpecs !== DEFAULT_LABEL_DISPLAY_OPTIONS.showSpecs ||
            displayOptions.showWarranty !== DEFAULT_LABEL_DISPLAY_OPTIONS.showWarranty ||
            displayOptions.showMrp !== DEFAULT_LABEL_DISPLAY_OPTIONS.showMrp
        ) {
            return true;
        }
        if (queue.length !== entries.length) return true;
        return queue.some((q, i) => q.id !== entries[i]?.id || q.copies !== entries[i]?.copies);
    }, [preset, displayOptions, queue, entries]);

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel="Barcode Label Generator"
            isDirty={isDirty}
            dirtyTitle="Discard Label Print Setup?"
            dirtyMessage="You have customized label layout or copy counts. Closing will discard these settings."
        >
            <ModalHeader
                title="Barcode / Label Generator"
                subtitle={`${queue.length} item${queue.length === 1 ? '' : 's'} queued · ${totalLabels} label${totalLabels === 1 ? '' : 's'} to print`}
                onClose={onClose}
            />

            <div className="p-5 max-h-[72vh] overflow-y-auto space-y-5">
                {/* Layout Preset & Field Toggles */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-text-muted mb-2">
                            Layout Preset
                        </p>
                        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Label layout preset">
                            <button
                                type="button"
                                role="radio"
                                aria-checked={preset === 'thermal-50x25'}
                                onClick={() => setPreset('thermal-50x25')}
                                className={`p-2.5 rounded-lg border text-left transition-colors ${
                                    preset === 'thermal-50x25'
                                        ? 'border-brand-red bg-brand-red/10 text-text-primary'
                                        : 'border-border-color bg-bg-secondary text-text-secondary hover:bg-bg-tertiary'
                                }`}
                            >
                                <div className="text-sm font-semibold">Thermal 50×25mm</div>
                                <div className="text-[11px] text-text-muted mt-0.5">Sticker roll (1/page)</div>
                            </button>
                            <button
                                type="button"
                                role="radio"
                                aria-checked={preset === 'a4-3col'}
                                onClick={() => setPreset('a4-3col')}
                                className={`p-2.5 rounded-lg border text-left transition-colors ${
                                    preset === 'a4-3col'
                                        ? 'border-brand-red bg-brand-red/10 text-text-primary'
                                        : 'border-border-color bg-bg-secondary text-text-secondary hover:bg-bg-tertiary'
                                }`}
                            >
                                <div className="text-sm font-semibold">A4 Sheet (3-Col)</div>
                                <div className="text-[11px] text-text-muted mt-0.5">3-column label grid</div>
                            </button>
                        </div>
                    </div>

                    <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-text-muted mb-2">
                            Label Fields
                        </p>
                        <div className="flex flex-wrap gap-2">
                            <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-border-color bg-bg-secondary text-sm text-text-primary cursor-pointer select-none">
                                <input
                                    type="checkbox"
                                    checked={displayOptions.showSpecs}
                                    onChange={(e) => setDisplayOptions(prev => ({ ...prev, showSpecs: e.target.checked }))}
                                    className="rounded border-border-color"
                                />
                                Battery Specs
                            </label>
                            <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-border-color bg-bg-secondary text-sm text-text-primary cursor-pointer select-none">
                                <input
                                    type="checkbox"
                                    checked={displayOptions.showWarranty}
                                    onChange={(e) => setDisplayOptions(prev => ({ ...prev, showWarranty: e.target.checked }))}
                                    className="rounded border-border-color"
                                />
                                Warranty
                            </label>
                            <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-border-color bg-bg-secondary text-sm text-text-primary cursor-pointer select-none">
                                <input
                                    type="checkbox"
                                    checked={displayOptions.showMrp}
                                    onChange={(e) => setDisplayOptions(prev => ({ ...prev, showMrp: e.target.checked }))}
                                    className="rounded border-border-color"
                                />
                                MRP
                            </label>
                        </div>
                    </div>
                </div>

                {/* Live Label Preview */}
                {previewEntry && (
                    <div className="rounded-xl border border-border-color bg-bg-tertiary/40 p-4 flex flex-col items-center">
                        <div className="w-full flex items-center justify-between mb-3">
                            <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                                Label Preview ({preset === 'thermal-50x25' ? '50mm × 25mm Thermal' : 'A4 3-Column Cell'})
                            </span>
                            <span className="text-xs font-mono text-text-muted">
                                {previewEntry.code || 'No barcode'}
                            </span>
                        </div>
                        <div
                            className={`bg-white text-gray-900 rounded border border-dashed border-gray-300 shadow-sm text-center flex flex-col items-center justify-between ${
                                preset === 'thermal-50x25'
                                    ? 'w-[240px] px-3 py-2 gap-0.5'
                                    : 'w-[280px] px-4 py-3 gap-1'
                            }`}
                        >
                            <div className={`font-bold text-gray-900 leading-tight truncate max-w-full ${preset === 'thermal-50x25' ? 'text-xs' : 'text-sm'}`}>
                                {previewEntry.productName}
                            </div>
                            <div className="text-[11px] text-gray-600 font-mono">
                                SKU: {previewEntry.sku}
                            </div>
                            {displayOptions.showSpecs && previewEntry.specsText && (
                                <div className="text-[11px] text-gray-700 truncate max-w-full">
                                    {previewEntry.specsText}
                                </div>
                            )}
                            {previewDataUrl ? (
                                <img
                                    src={previewDataUrl}
                                    alt={`Barcode ${previewEntry.code}`}
                                    className={`max-w-full object-contain ${preset === 'thermal-50x25' ? 'max-h-12' : 'max-h-16'}`}
                                />
                            ) : (
                                <div className="py-3 px-4 text-xs text-red-600 bg-red-50 rounded my-1">
                                    Cannot generate barcode (empty code)
                                </div>
                            )}
                            {displayOptions.showWarranty && previewEntry.warrantyText && (
                                <div className="text-[10px] text-gray-600 truncate max-w-full">
                                    {previewEntry.warrantyText}
                                </div>
                            )}
                            {displayOptions.showMrp && (
                                <div className={`font-bold text-gray-900 ${preset === 'thermal-50x25' ? 'text-xs' : 'text-sm'}`}>
                                    MRP: {currencySymbol}{previewEntry.item.mrp.toLocaleString('en-IN')}
                                </div>
                            )}
                        </div>
                    </div>
                )}

                {/* Queue List */}
                <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                            Print Queue ({queue.length})
                        </p>
                        {queue.length > 1 && (
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => setAllCopies(1)}
                                    className="text-xs font-medium text-text-secondary hover:text-text-primary px-2 py-1 rounded border border-border-color bg-bg-secondary"
                                >
                                    Set all to 1
                                </button>
                                <button
                                    type="button"
                                    onClick={resetCopiesToStock}
                                    className="text-xs font-medium text-text-secondary hover:text-text-primary px-2 py-1 rounded border border-border-color bg-bg-secondary"
                                >
                                    Reset to stock
                                </button>
                            </div>
                        )}
                    </div>

                    <div className="border border-border-color rounded-lg divide-y divide-border-color max-h-56 overflow-y-auto bg-bg-secondary">
                        {queue.map(entry => {
                            const isSelected = previewEntry?.id === entry.id;
                            const hasCode = entry.code.trim().length > 0;
                            const isSkipped = !hasCode || normalizeCopyCount(entry.copies) === 0;

                            return (
                                <div
                                    key={entry.id}
                                    className={`p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                                        isSelected ? 'bg-brand-red/5' : 'hover:bg-bg-tertiary/50'
                                    }`}
                                >
                                    <button
                                        type="button"
                                        onClick={() => setSelectedId(entry.id)}
                                        aria-pressed={isSelected}
                                        className="min-w-0 flex-1 text-left"
                                    >
                                        <span className="flex items-center gap-2 flex-wrap">
                                            <span className="font-mono text-sm font-semibold text-text-primary truncate">
                                                {entry.code || 'No serial / code'}
                                            </span>
                                            <span className="text-[11px] px-1.5 py-0.5 rounded bg-bg-tertiary text-text-secondary font-medium">
                                                Stock: {entry.item.stock}
                                            </span>
                                            {isSkipped && (
                                                <span className="text-[11px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                                                    {!hasCode ? 'Empty code · skipped' : '0 copies · skipped'}
                                                </span>
                                            )}
                                        </span>
                                        <span className="block text-xs text-text-muted truncate mt-0.5">
                                            {entry.productName} · SKU: {entry.sku}
                                            {entry.specsText ? ` · ${entry.specsText}` : ''}
                                        </span>
                                    </button>

                                    <div
                                        className="flex items-center gap-1.5 flex-shrink-0"
                                    >
                                        <span className="text-xs text-text-muted mr-1">Copies:</span>
                                        <button
                                            type="button"
                                            onClick={() => stepEntryCopies(entry.id, -1)}
                                            disabled={entry.copies <= 0}
                                            className="btn-icon p-1.5 border border-border-color bg-bg-primary"
                                            aria-label={`Decrease copies for ${entry.code || entry.id}`}
                                        >
                                            <IconMinus className="h-3.5 w-3.5" />
                                        </button>
                                        <input
                                            type="number"
                                            min={0}
                                            max={MAX_COPIES_PER_ENTRY}
                                            value={entry.copies}
                                            onChange={(e) => {
                                                const parsed = e.target.value === '' ? 0 : Number(e.target.value);
                                                updateEntryCopies(entry.id, parsed);
                                            }}
                                            aria-label={`Copies for ${entry.code || entry.id}`}
                                            className="form-input w-16 text-center py-1 px-2 text-sm font-mono"
                                        />
                                        <button
                                            type="button"
                                            onClick={() => stepEntryCopies(entry.id, 1)}
                                            disabled={entry.copies >= MAX_COPIES_PER_ENTRY}
                                            className="btn-icon p-1.5 border border-border-color bg-bg-primary"
                                            aria-label={`Increase copies for ${entry.code || entry.id}`}
                                        >
                                            <IconPlus className="h-3.5 w-3.5" />
                                        </button>
                                        {queue.length > 1 && (
                                            <button
                                                type="button"
                                                onClick={() => removeEntry(entry.id)}
                                                className="btn-icon p-1.5 text-red-500 hover:bg-red-500/10 ml-1"
                                                title="Remove from queue"
                                                aria-label={`Remove ${entry.code || entry.id} from print queue`}
                                            >
                                                <IconTrash className="h-4 w-4" />
                                            </button>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            <ModalFooter>
                <div className="text-xs text-text-muted">
                    {totalLabels > 0 ? (
                        <>
                            Printing <strong className="text-text-primary">{totalLabels}</strong> label{totalLabels === 1 ? '' : 's'} across{' '}
                            <strong className="text-text-primary">{activeItemsCount}</strong> item{activeItemsCount === 1 ? '' : 's'}
                        </>
                    ) : (
                        <span className="text-amber-600 font-medium">Set at least 1 copy on a valid item to print</span>
                    )}
                </div>
                <div className="flex gap-3 ml-auto">
                    <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Close</ModalCloseButton>
                    <button
                        type="button"
                        onClick={handlePrint}
                        disabled={totalLabels <= 0}
                        className="btn-primary"
                    >
                        <IconPrint className="h-4 w-4" /> Print Labels ({totalLabels})
                    </button>
                </div>
            </ModalFooter>
        </Modal>
    );
};
