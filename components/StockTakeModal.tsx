import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import {
    clearStockTakeDraft,
    loadValidatedStockTakeDraft,
    saveStockTakeDraft,
    type StockTakeDraft,
} from '../utils/stockTakeDraft.ts';

import { isSerialTrackedItem } from '../utils/serialNumbers.ts';
import {
    buildStockTakeAdjustments,
    buildStockTakeRows,
    filterStockTakeRows,
} from '../utils/inventoryForms.ts';

interface StockTakeModalProps {
    onClose: () => void;
    restoreDraft?: boolean;
}

export const StockTakeModal: React.FC<StockTakeModalProps> = ({ onClose, restoreDraft = false }) => {
    const { inventory, performStockTake } = useAppData();
    const { productTypes } = useMasterData();
    const { config } = useConfig();

    const stockInventory = useMemo(
        () => inventory.filter(i => i.stock >= 0),
        [inventory]
    );

    const restoredDraft = useMemo(
        () => (restoreDraft ? loadValidatedStockTakeDraft() : null),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );

    // Only rows the user counted. Every other row follows live stock, so a battery
    // sold while the count is open (or parked as a draft) is not added back.
    const [counts, setCounts] = useState<Record<string, string>>(() => restoredDraft?.counts ?? {});
    const [stockAtCount, setStockAtCount] = useState<Record<string, number>>(() => restoredDraft?.stockAtCount ?? {});
    const [search, setSearch] = useState(() => restoredDraft?.search ?? '');
    const [confirmState, setConfirmState] = useState<{
        title: string;
        message: string;
        onConfirm: () => void;
    } | null>(null);

    const submittedRef = useRef(false);
    const draftSnapshotRef = useRef<StockTakeDraft | null>(null);

    const currencySymbol = config.firms[0]?.financials.currencySymbol || '₹';

    const allRows = useMemo(
        () => buildStockTakeRows(stockInventory, productTypes, counts),
        [stockInventory, productTypes, counts]
    );

    const filteredRows = useMemo(
        () => filterStockTakeRows(allRows, search),
        [allRows, search]
    );

    const varianceCount = useMemo(
        () => allRows.filter(r => r.variance !== 0).length,
        [allRows]
    );
    const visibleVarianceCount = useMemo(
        () => filteredRows.filter(r => r.variance !== 0).length,
        [filteredRows]
    );
    const hiddenVarianceCount = varianceCount - visibleVarianceCount;

    useEffect(() => {
        if (varianceCount > 0) {
            draftSnapshotRef.current = {
                savedAt: new Date().toISOString(),
                counts,
                stockAtCount,
                search,
            };
        } else {
            draftSnapshotRef.current = null;
        }
    }, [varianceCount, counts, stockAtCount, search]);

    useEffect(() => {
        const flush = () => {
            if (submittedRef.current) return;
            if (draftSnapshotRef.current) {
                saveStockTakeDraft({
                    ...draftSnapshotRef.current,
                    savedAt: new Date().toISOString(),
                });
            }
        };
        const id = window.setInterval(flush, 15000);
        const onVis = () => {
            if (document.visibilityState === 'hidden') flush();
        };
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', onVis);
        return () => {
            window.clearInterval(id);
            window.removeEventListener('pagehide', flush);
            document.removeEventListener('visibilitychange', onVis);
            flush();
        };
    }, []);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const adjustments = buildStockTakeAdjustments(allRows)
            .map(a => ({ ...a, stockAtCount: stockAtCount[a.inventoryItemId] }));

        if (adjustments.length === 0) {
            setConfirmState({
                title: 'No Variances',
                message: 'No variances found. Close stock take?',
                onConfirm: () => {
                    submittedRef.current = true;
                    clearStockTakeDraft();
                    onClose();
                },
            });
            return;
        }

        setConfirmState({
            title: 'Apply Adjustments',
            message: `Apply ${adjustments.length} stock adjustment(s)?`,
            onConfirm: () => {
                void performStockTake(adjustments).then(ok => {
                    if (!ok) return;
                    submittedRef.current = true;
                    clearStockTakeDraft();
                    onClose();
                });
            },
        });
    };

    return (
        <>
        <Modal
            onClose={onClose}
            size="xl"
            ariaLabel="Stock Take"
            isDirty={varianceCount > 0}
            dirtyTitle="Close Unfinished Stock Take?"
            dirtyMessage="You have entered physical count adjustments. They will be kept as a draft so you can resume later."
        >
            <ModalHeader
                title="Stock Take / Cycle Count"
                subtitle="Enter physical counts for all stock"
                onClose={onClose}
            />

                <div className="p-4 border-b border-border-color">
                    <input
                        type="text"
                        placeholder="Filter by product, serial, batch..."
                        value={search}
                        onChange={e => setSearch(e.target.value)}
                        className="form-input"
                    />
                    {varianceCount > 0 && (
                        <p className="text-sm text-orange-600 mt-2 font-medium">
                            {varianceCount} variance(s) detected
                            {hiddenVarianceCount > 0 && ` (${hiddenVarianceCount} hidden by filter)`}
                        </p>
                    )}
                </div>

                <form onSubmit={handleSubmit} className="flex-1 flex flex-col overflow-hidden">
                    <div className="flex-1 overflow-y-auto">
                        <table className="w-full text-sm text-left">
                            <thead className="sticky top-0 bg-bg-tertiary text-text-muted font-semibold">
                                <tr>
                                    <th className="p-3">Product</th>
                                    <th className="p-3">Serial / Batch</th>
                                    <th className="p-3 text-center">System Qty</th>
                                    <th className="p-3 text-center">Counted Qty</th>
                                    <th className="p-3 text-center">Variance</th>
                                </tr>
                            </thead>
                            <tbody>
                                {filteredRows.length === 0 ? (
                                    <tr>
                                        <td colSpan={5} className="p-8 text-center text-text-muted">No inventory batches found.</td>
                                    </tr>
                                ) : filteredRows.map(({ item, name, variance }) => (
                                    <tr key={item.id} className={`border-b border-border-color ${variance !== 0 ? 'bg-orange-50 dark:bg-orange-900/10' : ''}`}>
                                        <td className="p-3 font-medium text-text-primary">{name}</td>
                                        <td className="p-3 text-text-muted text-xs">
                                            {item.serialNumber || item.batchNumber || '—'}
                                        </td>
                                        <td className="p-3 text-center font-mono">{item.stock}</td>
                                        <td className="p-3 text-center">
                                            <input
                                                type="number"
                                                min="0"
                                                aria-label={`Counted quantity for ${name} ${item.serialNumber || item.batchNumber || ''}`.trim()}
                                                max={isSerialTrackedItem(item) ? 1 : undefined}
                                                value={counts[item.id] ?? item.stock.toString()}
                                                onChange={e => {
                                                    const { value } = e.target;
                                                    setCounts(prev => ({ ...prev, [item.id]: value }));
                                                    setStockAtCount(prev => ({ ...prev, [item.id]: item.stock }));
                                                }}
                                                className="form-input w-20 text-center mx-auto"
                                            />
                                        </td>
                                        <td className={`p-3 text-center font-bold ${variance > 0 ? 'text-green-600' : variance < 0 ? 'text-red-600' : 'text-text-muted'}`}>
                                            {variance > 0 ? `+${variance}` : variance}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    <ModalFooter>
                        <p className="text-sm text-text-muted">
                            {filteredRows.length === allRows.length
                                ? `${allRows.length} batch(es)`
                                : `${filteredRows.length} of ${allRows.length} batch(es)`}{' '}
                            • {varianceCount} variance(s)
                        </p>
                        <div className="flex gap-3 ml-auto">
                            <ModalCloseButton onFallbackClose={onClose} />
                            <button type="submit" className="btn-primary">Complete Stock Take</button>
                        </div>
                    </ModalFooter>
                </form>
        </Modal>

        {confirmState && (
            <ConfirmationModal
                title={confirmState.title}
                message={confirmState.message}
                confirmText="Confirm"
                variant="default"
                onConfirm={() => { confirmState.onConfirm(); setConfirmState(null); }}
                onCancel={() => setConfirmState(null)}
            />
        )}
        </>
    );
};
