import React, { useMemo } from 'react';
import { HeldBill } from '../../types.ts';
import { Modal } from '../Modal.tsx';
import { IconX, IconTrash, IconClock, IconAlertTriangle } from '../icons.tsx';
import { extractHeldBillSerials, isHeldBillExpired } from '../../utils/saleDraft.ts';

interface HeldBillsDrawerProps {
    heldBills: HeldBill[];
    currencySymbol: string;
    onResume: (bill: HeldBill) => void;
    onDelete: (id: string) => void;
    onClearExpired: () => void;
    onClearAll: () => void;
    onClose: () => void;
}

function estimateHeldBillTotal(bill: HeldBill): number {
    if (bill.finalPriceLocked && typeof bill.finalPriceOverride === 'number' && Number.isFinite(bill.finalPriceOverride)) {
        return bill.finalPriceOverride;
    }
    if (!Array.isArray(bill.cart)) return 0;
    return bill.cart.reduce<number>((sum, rawItem) => {
        if (!rawItem || typeof rawItem !== 'object') return sum;
        const item = rawItem as { price?: number; quantity?: number; discount?: { type?: string; value?: number } };
        const price = Number(item.price) || 0;
        const qty = Number(item.quantity) || 1;
        const gross = price * qty;
        const disc = item.discount
            ? item.discount.type === 'percentage'
                ? gross * ((Number(item.discount.value) || 0) / 100)
                : (Number(item.discount.value) || 0) * qty
            : 0;
        return sum + (gross - disc);
    }, 0);
}

function formatTimeRemaining(expiresAt: string): { label: string; expired: boolean } {
    const expiryMs = Date.parse(expiresAt);
    if (Number.isNaN(expiryMs)) return { label: '24h expiry', expired: false };
    const diffMs = expiryMs - Date.now();
    if (diffMs <= 0) return { label: 'Expired', expired: true };
    const hours = Math.floor(diffMs / (1000 * 60 * 60));
    const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
    if (hours >= 1) return { label: `Expires in ${hours}h ${minutes}m`, expired: false };
    return { label: `Expires in ${Math.max(1, minutes)}m`, expired: false };
}

export const HeldBillsDrawer: React.FC<HeldBillsDrawerProps> = ({
    heldBills,
    currencySymbol,
    onResume,
    onDelete,
    onClearExpired,
    onClearAll,
    onClose,
}) => {
    const expiredCount = useMemo(
        () => heldBills.filter(b => isHeldBillExpired(b)).length,
        [heldBills],
    );

    // Detect duplicate serials across multiple active held bills
    const duplicateSerials = useMemo(() => {
        const counts = new Map<string, number>();
        for (const bill of heldBills) {
            if (isHeldBillExpired(bill)) continue;
            const uniqueInBill = new Set(extractHeldBillSerials(bill));
            uniqueInBill.forEach(s => counts.set(s, (counts.get(s) || 0) + 1));
        }
        return new Set(Array.from(counts.entries()).filter(([, c]) => c > 1).map(([s]) => s));
    }, [heldBills]);

    return (
        <Modal onClose={onClose} size="lg" ariaLabel="Held Bills">
            <header className="flex items-center justify-between gap-3 p-4 border-b border-border-color">
                <div>
                    <h2 className="text-lg font-bold text-text-primary flex items-center gap-2">
                        <IconClock className="h-5 w-5 text-brand-red" />
                        Held Bills ({heldBills.length})
                    </h2>
                    <p className="text-xs text-text-muted mt-0.5">
                        Synced across billing terminals. Parked bills auto-expire after 24 hours.
                    </p>
                </div>
                <button type="button" onClick={onClose} className="btn-icon" aria-label="Close held bills">
                    <IconX className="h-5 w-5" />
                </button>
            </header>

            <main className="p-4 max-h-[65vh] overflow-y-auto space-y-3">
                {duplicateSerials.size > 0 && (
                    <div className="p-3 alert-panel-warning text-xs rounded-lg flex items-start gap-2">
                        <IconAlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                        <div>
                            <span className="font-semibold">Duplicate serials across held bills:</span>{' '}
                            <span className="font-mono">{Array.from(duplicateSerials).join(', ')}</span>
                        </div>
                    </div>
                )}

                {heldBills.length === 0 ? (
                    <div className="py-12 text-center text-text-muted text-sm">
                        No held bills right now. Use <span className="font-semibold text-text-primary">Hold Bill</span> inside the sales form to park a customer&apos;s bill and resume it on any counter.
                    </div>
                ) : (
                    heldBills.map(bill => {
                        const itemCount = Array.isArray(bill.cart) ? bill.cart.length : 0;
                        const estTotal = estimateHeldBillTotal(bill);
                        const serials = extractHeldBillSerials(bill);
                        const expiry = formatTimeRemaining(bill.expiresAt);
                        const hasDuplicate = serials.some(s => duplicateSerials.has(s));

                        return (
                            <div
                                key={bill.id}
                                className={`p-4 rounded-lg border bg-bg-primary/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                                    expiry.expired
                                        ? 'border-status-red-text/50 opacity-75'
                                        : hasDuplicate
                                            ? 'border-amber-400/70'
                                            : 'border-border-color'
                                }`}
                            >
                                <div className="space-y-1 min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="font-bold text-text-primary truncate">
                                            {bill.label || bill.customerName || 'Walk-in Draft'}
                                        </span>
                                        {bill.customerPhone && (
                                            <span className="text-xs text-text-muted">{bill.customerPhone}</span>
                                        )}
                                        <span className={`badge text-[10px] ${expiry.expired ? 'badge-red' : 'badge-yellow'}`}>
                                            {expiry.label}
                                        </span>
                                        {hasDuplicate && (
                                            <span className="badge badge-red text-[10px]">Serial Conflict</span>
                                        )}
                                    </div>
                                    <div className="text-xs text-text-muted flex flex-wrap items-center gap-x-3 gap-y-1">
                                        <span>{itemCount} item{itemCount === 1 ? '' : 's'}</span>
                                        <span className="font-semibold text-text-primary">
                                            {currencySymbol}{estTotal.toFixed(2)}
                                        </span>
                                        <span>Saved {new Date(bill.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                                        {bill.heldBy && <span>by {bill.heldBy}</span>}
                                    </div>
                                    {serials.length > 0 && (
                                        <p className="text-[11px] font-mono text-text-muted truncate" title={serials.join(', ')}>
                                            SN: {serials.join(', ')}
                                        </p>
                                    )}
                                </div>

                                <div className="flex items-center gap-2 flex-shrink-0">
                                    <button
                                        type="button"
                                        onClick={() => onResume(bill)}
                                        className="btn-primary btn-sm whitespace-nowrap"
                                    >
                                        Resume
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => onDelete(bill.id)}
                                        className="btn-icon text-negative hover:opacity-80"
                                        title="Delete held bill"
                                        aria-label={`Delete held bill ${bill.label || bill.id}`}
                                    >
                                        <IconTrash className="h-4 w-4" />
                                    </button>
                                </div>
                            </div>
                        );
                    })
                )}
            </main>

            <footer className="flex flex-wrap items-center justify-between gap-2 p-4 bg-bg-tertiary border-t border-border-color rounded-b-xl">
                <div className="flex items-center gap-2">
                    {expiredCount > 0 && (
                        <button type="button" onClick={onClearExpired} className="btn-secondary btn-sm">
                            Clear Expired ({expiredCount})
                        </button>
                    )}
                    {heldBills.length > 0 && (
                        <button type="button" onClick={onClearAll} className="btn-danger btn-sm">
                            Clear All
                        </button>
                    )}
                </div>
                <button type="button" onClick={onClose} className="btn-secondary">
                    Close
                </button>
            </footer>
        </Modal>
    );
};
