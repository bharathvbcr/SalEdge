import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IconPlus, IconTrash, IconAlertTriangle } from '../icons.tsx';
import { Payment, CustomerData, SaleTotals, PricingMode } from './types.ts';
import { FormField, FormInput, FormTextarea } from '../FormField.tsx';
import { useTerminology } from '../../context/TerminologyContext.tsx';
import { generateUpiQrDataUrl } from '../../utils/upiQr.ts';
import { addDaysToDateKey, todayKeyLocal } from '../../utils/localDate.ts';

const METHODS_WITH_REF = new Set<Payment['method']>(['UPI', 'Bank Transfer', 'Cheque']);
const DUE_DATE_PRESETS = [7, 15, 30] as const;

function getRefPlaceholder(method: Payment['method']): string {
    if (method === 'Cheque') return 'Cheque No. (optional)';
    if (method === 'Bank Transfer') return 'UTR / Transaction Ref (optional)';
    return 'UTR / UPI Ref (optional)';
}

interface LoyaltySettings {
    enabled: boolean;
    redemptionValue: number;
}

interface SalesFormPaymentSectionProps {
    overallDiscount: { type: 'percentage' | 'fixed'; value: number };
    setOverallDiscount: React.Dispatch<React.SetStateAction<{ type: 'percentage' | 'fixed'; value: number }>>;
    pointsToRedeem: number;
    setPointsToRedeem: (v: number) => void;
    selectedCustomerData: CustomerData | null;
    loyaltySettings: LoyaltySettings;
    taxRegime: 'Regular' | 'Composition';
    notes: string;
    setNotes: (v: string) => void;
    payments: Payment[];
    onAddPayment: () => void;
    onRemovePayment: (id: number) => void;
    onUpdatePayment: (id: number, field: 'method' | 'amount' | 'referenceNumber', value: string | number) => void;
    onSetFullPayment: (id: number) => void;
    isCreditMode: boolean;
    onToggleCreditMode: () => void;
    returnSettlementMode?: 'ledger' | 'refund';
    onReturnSettlementModeChange?: (mode: 'ledger' | 'refund') => void;
    customerName?: string;
    saleDate: string;
    firmUpiId?: string;
    firmName: string;
    invoiceNote?: string;
    paymentDueDate: string;
    setPaymentDueDate: (v: string) => void;
    amountDue: number;
    totalPaid: number;
    totals: SaleTotals;
    additionalCharges: { description: string; amount: number };
    setAdditionalCharges: React.Dispatch<React.SetStateAction<{ description: string; amount: number }>>;
    currencySymbol: string;
    viewMode: boolean;
    isReturnMode: boolean;
    paymentDueDateError?: string;
    focusField?: string | null;
    onFocusHandled?: () => void;
    gstRate: number;
    isInterstate?: boolean;
    pricingMode: PricingMode;
    finalPriceLocked: boolean;
    finalPriceOverride: number | null;
    onFinalPriceChange: (value: number) => void;
    onRoundFinal: () => void;
    onResetFinal: () => void;
    onEditDiscountManually: () => void;
    clubBuybackWithDiscount: boolean;
    setClubBuybackWithDiscount: (v: boolean) => void;
    validUntil?: string;
    setValidUntil?: (v: string) => void;
    showValidUntil?: boolean;
}

export const SalesFormPaymentSection: React.FC<SalesFormPaymentSectionProps> = ({
    overallDiscount, setOverallDiscount, pointsToRedeem, setPointsToRedeem,
    selectedCustomerData, loyaltySettings, taxRegime, notes, setNotes,
    payments, onAddPayment, onRemovePayment, onUpdatePayment, onSetFullPayment,
    isCreditMode, onToggleCreditMode,
    returnSettlementMode = 'ledger', onReturnSettlementModeChange, customerName,
    saleDate, firmUpiId, firmName, invoiceNote,
    paymentDueDate, setPaymentDueDate, amountDue, totalPaid, totals, additionalCharges,
    setAdditionalCharges, currencySymbol, viewMode, isReturnMode, paymentDueDateError,
    focusField, onFocusHandled,
    gstRate, isInterstate = false, pricingMode, finalPriceLocked, finalPriceOverride,
    onFinalPriceChange, onRoundFinal, onResetFinal, onEditDiscountManually,
    clubBuybackWithDiscount, setClubBuybackWithDiscount,
    validUntil = '', setValidUntil, showValidUntil = false,
}) => {
    const { t, subtitle } = useTerminology();
    const paymentDueDateRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (focusField === 'paymentDueDate') {
            const timer = setTimeout(() => {
                paymentDueDateRef.current?.focus();
                onFocusHandled?.();
            }, 0);
            return () => clearTimeout(timer);
        }
    }, [focusField, onFocusHandled]);
    const {
        itemsTotal, buybackTotal, totalItemDiscount, subtotal, overallDiscountAmount,
        pointsDiscountValue, taxAmount, total, estimatedProfit, taxableAmount, combinedConcession,
        totalCgst, totalSgst, totalIgst,
    } = totals;

    const regularItemsTotal = itemsTotal - buybackTotal;
    const baseBeforeDisc = subtotal - pointsDiscountValue;

    const finalBelowBaseWarning = finalPriceLocked && finalPriceOverride !== null
        && finalPriceOverride > baseBeforeDisc + 0.01;

    const displayFinalPrice = finalPriceOverride ?? total;

    const upiAmount = useMemo(
        () => payments.reduce((sum, p) => (p.method === 'UPI' && Number(p.amount) > 0 ? sum + Number(p.amount) : sum), 0),
        [payments]
    );
    const hasPositiveUpi = !isReturnMode && upiAmount > 0;
    const trimmedUpiId = firmUpiId?.trim() ?? '';
    const [upiQrDataUrl, setUpiQrDataUrl] = useState<string | null>(null);

    useEffect(() => {
        if (!hasPositiveUpi || !trimmedUpiId) {
            setUpiQrDataUrl(null);
            return;
        }
        let cancelled = false;
        generateUpiQrDataUrl({
            upiId: trimmedUpiId,
            payeeName: firmName,
            amount: upiAmount,
            note: invoiceNote,
            width: 140,
        }).then(url => {
            if (!cancelled) setUpiQrDataUrl(url);
        }).catch(() => {
            if (!cancelled) setUpiQrDataUrl(null);
        });
        return () => { cancelled = true; };
    }, [hasPositiveUpi, trimmedUpiId, firmName, upiAmount, invoiceNote]);

    return (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-4 pt-4 border-t border-border-color">
            <div className="space-y-4">
                <FormField
                    label="Overall Discount:"
                    layout="horizontal"
                    className="!grid grid-cols-3 gap-2 items-center"
                    labelClassName="font-medium text-text-secondary col-span-1"
                >
                    <div className="col-span-2 flex gap-2">
                        <FormInput
                            disabled={isReturnMode || (finalPriceLocked && !viewMode)}
                            type="number"
                            value={overallDiscount.value}
                            min="0"
                            onChange={e => setOverallDiscount(d => ({ ...d, value: parseFloat(e.target.value) || 0 }))}
                            className="w-2/3"
                        />
                        <select
                            aria-label="Overall discount type"
                            disabled={isReturnMode || (finalPriceLocked && !viewMode)}
                            value={overallDiscount.type}
                            onChange={e => setOverallDiscount(d => ({ ...d, type: e.target.value as 'percentage' | 'fixed' }))}
                            className="form-input w-1/3"
                        >
                            <option value="percentage">%</option>
                            <option value="fixed">{currencySymbol}</option>
                        </select>
                    </div>
                </FormField>
                {finalPriceLocked && !viewMode && (
                    <p className="text-xs text-text-muted">
                        Calculated from Final Price.{' '}
                        <button type="button" onClick={onEditDiscountManually} className="btn-link-danger text-xs font-semibold">
                            Edit discount manually
                        </button>
                    </p>
                )}

                {loyaltySettings.enabled && selectedCustomerData && !isReturnMode && (
                    <FormField
                        label="Redeem Points:"
                        layout="horizontal"
                        className="!grid grid-cols-3 gap-2 items-center"
                        labelClassName="font-medium text-text-secondary col-span-1"
                    >
                        <div className="col-span-2 flex gap-2 items-center">
                            <div className="relative w-2/3">
                                <FormInput
                                    type="number"
                                    value={pointsToRedeem}
                                    min="0"
                                    max={selectedCustomerData.loyaltyPoints}
                                    onChange={e => setPointsToRedeem(Math.min(parseInt(e.target.value) || 0, selectedCustomerData.loyaltyPoints))}
                                    disabled={selectedCustomerData.loyaltyPoints === 0 || viewMode}
                                    className="w-full pr-12"
                                />
                                <button
                                    type="button"
                                    onClick={() => setPointsToRedeem(selectedCustomerData.loyaltyPoints)}
                                    disabled={selectedCustomerData.loyaltyPoints === 0 || viewMode}
                                    className="absolute right-1 top-1/2 -translate-y-1/2 text-xs badge badge-blue px-2 py-0.5 hover:opacity-80"
                                >
                                    Max
                                </button>
                            </div>
                            <span className="text-xs text-text-muted w-1/3">Avail: {selectedCustomerData.loyaltyPoints}</span>
                        </div>
                    </FormField>
                )}

                <div className="space-y-1">
                    <div className="grid grid-cols-3 gap-2 items-center">
                        <span className="font-medium text-text-secondary col-span-1">Tax Regime:</span>
                        <div className="col-span-2 flex items-center justify-between px-3 py-2 rounded-lg bg-bg-tertiary border border-border-color text-sm">
                            <span className="font-semibold text-text-primary">
                                {taxRegime === 'Composition' ? `${t('taxRegimeComposition')} (Bill of Supply)` : 'Regular GST'}
                            </span>
                            <span className="text-[11px] text-text-muted">Locked to firm</span>
                        </div>
                    </div>
                    {taxRegime === 'Composition' && (
                        <p className="text-xs text-text-muted md:pl-[33.333%]">{subtitle('taxRegimeComposition')}</p>
                    )}
                </div>
                {showValidUntil && setValidUntil && !isReturnMode && (
                    <FormField
                        label="Quote Valid Until:"
                        htmlFor="quotation-valid-until"
                        layout="horizontal"
                        className="!grid grid-cols-3 gap-2 items-center"
                        labelClassName="font-medium text-text-secondary col-span-1"
                    >
                        <FormInput
                            type="date"
                            value={validUntil}
                            onChange={e => setValidUntil(e.target.value)}
                            disabled={viewMode}
                            className="form-input w-full"
                        />
                    </FormField>
                )}
                <FormField label="Invoice Notes" labelClassName="font-medium text-text-secondary mb-2 block">
                    <FormTextarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} placeholder="e.g., Delivery required by 5 PM." />
                </FormField>
                <div>
                    <div className="flex items-center justify-between mb-2">
                        <span className="font-medium text-text-secondary">{isReturnMode ? 'Refund Settlement' : 'Payments'}</span>
                        {!isReturnMode && !viewMode && (
                            <button
                                type="button"
                                onClick={onToggleCreditMode}
                                aria-pressed={isCreditMode}
                                className={`px-2.5 py-1 rounded-md text-xs font-semibold border transition-colors ${
                                    isCreditMode
                                        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/40'
                                        : 'bg-bg-tertiary text-text-secondary border-border-color hover:border-text-muted'
                                }`}
                            >
                                {isCreditMode ? '✓ Credit / Udhaar' : 'Credit / Udhaar'}
                            </button>
                        )}
                    </div>
                    {isReturnMode && (
                        <div className="mb-3 space-y-2">
                            <div className="grid grid-cols-2 gap-2" role="group" aria-label="Return settlement mode">
                                <button
                                    type="button"
                                    disabled={viewMode}
                                    aria-pressed={returnSettlementMode === 'ledger'}
                                    onClick={() => onReturnSettlementModeChange?.('ledger')}
                                    className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors text-center ${
                                        returnSettlementMode === 'ledger'
                                            ? 'bg-brand-red/10 text-brand-red border-brand-red/50'
                                            : 'bg-bg-tertiary text-text-secondary border-border-color hover:border-text-muted'
                                    }`}
                                >
                                    Adjust in Party Ledger
                                </button>
                                <button
                                    type="button"
                                    disabled={viewMode}
                                    aria-pressed={returnSettlementMode === 'refund'}
                                    onClick={() => onReturnSettlementModeChange?.('refund')}
                                    className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors text-center ${
                                        returnSettlementMode === 'refund'
                                            ? 'bg-brand-red/10 text-brand-red border-brand-red/50'
                                            : 'bg-bg-tertiary text-text-secondary border-border-color hover:border-text-muted'
                                    }`}
                                >
                                    Immediate Refund
                                </button>
                            </div>
                            {returnSettlementMode === 'ledger' && (
                                <p className="text-xs text-text-secondary bg-bg-tertiary/70 border border-border-color rounded-lg px-3 py-2">
                                    Zero cash payout — {currencySymbol}{Math.abs(total).toFixed(2)} will be credited to {customerName?.trim() || 'the customer'}&apos;s party ledger balance.
                                </p>
                            )}
                        </div>
                    )}
                    {(!isReturnMode || returnSettlementMode === 'refund') && (
                        <>
                            <div className="space-y-2">
                                {payments.map(payment => (
                                    <div key={payment.id} className="space-y-1.5">
                                        <div className="grid grid-cols-12 gap-2 items-center">
                                            <select aria-label="Payment method" value={payment.method} onChange={e => onUpdatePayment(payment.id, 'method', e.target.value as Payment['method'])} className="form-input col-span-4">
                                                <option value="Cash">Cash</option>
                                                <option value="Card">Card</option>
                                                <option value="UPI">UPI</option>
                                                <option value="Bank Transfer">Bank Transfer</option>
                                                <option value="Cheque">Cheque</option>
                                            </select>
                                            <input aria-label="Payment amount" type="number" placeholder="0.00" value={payment.amount} onChange={e => onUpdatePayment(payment.id, 'amount', e.target.value ? parseFloat(e.target.value) : '')} className="form-input col-span-5 text-right" />
                                            {!viewMode && (
                                                <div className="col-span-3 flex justify-end gap-1">
                                                    <button type="button" onClick={() => onSetFullPayment(payment.id)} title="Set Full Amount" className="px-2 py-1 badge badge-green text-xs hover:opacity-80">Full</button>
                                                    <button type="button" onClick={() => onRemovePayment(payment.id)} className="btn-icon text-negative hover:opacity-80 disabled:opacity-50" disabled={payments.length <= 1} aria-label="Remove payment"><IconTrash /></button>
                                                </div>
                                            )}
                                        </div>
                                        {METHODS_WITH_REF.has(payment.method) && (
                                            <input
                                                type="text"
                                                value={payment.referenceNumber ?? ''}
                                                onChange={e => onUpdatePayment(payment.id, 'referenceNumber', e.target.value)}
                                                placeholder={getRefPlaceholder(payment.method)}
                                                className="form-input text-xs py-1.5"
                                                aria-label={`${payment.method} reference number`}
                                            />
                                        )}
                                    </div>
                                ))}
                            </div>
                            {!viewMode && (
                                <button type="button" onClick={onAddPayment} className="btn-link-danger text-sm font-semibold mt-2 flex items-center gap-1"><IconPlus /> {isReturnMode ? 'Add Refund Method' : 'Add Payment Method'}</button>
                            )}
                        </>
                    )}
                    {hasPositiveUpi && (
                        trimmedUpiId ? (
                            upiQrDataUrl && (
                                <div className="mt-3 flex items-center gap-3 p-3 rounded-lg border border-border-color bg-bg-tertiary/60">
                                    <img
                                        src={upiQrDataUrl}
                                        alt="Checkout UPI QR"
                                        className="h-24 w-24 rounded bg-white p-1 border border-border-color flex-shrink-0"
                                    />
                                    <div className="text-xs space-y-0.5 min-w-0">
                                        <p className="font-bold text-text-primary text-sm">Scan to Pay via UPI</p>
                                        <p className="text-text-secondary truncate">UPI ID: <span className="font-mono">{trimmedUpiId}</span></p>
                                        <p className="text-text-primary font-semibold">Amount: {currencySymbol}{upiAmount.toFixed(2)}</p>
                                    </div>
                                </div>
                            )
                        ) : (
                            <p className="mt-2 text-xs text-text-muted">
                                Tip: Configure your UPI ID in Settings to display a checkout QR code.
                            </p>
                        )
                    )}
                </div>
                {amountDue > 0.01 && !isReturnMode && (
                    <FormField
                        label="Payment Due Date"
                        error={paymentDueDateError}
                        required
                    >
                        <div className="flex items-center gap-2">
                            <IconAlertTriangle className="h-4 w-4 text-negative animate-pulse flex-shrink-0" aria-hidden="true" />
                            <FormInput
                                ref={paymentDueDateRef}
                                type="date"
                                value={paymentDueDate}
                                onChange={e => setPaymentDueDate(e.target.value)}
                            />
                        </div>
                        {!viewMode && (
                            <div className="flex items-center gap-1.5 mt-2">
                                <span className="text-xs text-text-muted mr-1">Quick set:</span>
                                {DUE_DATE_PRESETS.map(days => {
                                    const presetDate = addDaysToDateKey(saleDate || todayKeyLocal(), days);
                                    const isSelected = paymentDueDate === presetDate;
                                    return (
                                        <button
                                            key={days}
                                            type="button"
                                            onClick={() => setPaymentDueDate(presetDate)}
                                            className={`px-2 py-0.5 rounded text-xs font-semibold border transition-colors ${
                                                isSelected
                                                    ? 'bg-brand-red/15 text-brand-red border-brand-red/40'
                                                    : 'bg-bg-tertiary text-text-secondary border-border-color hover:border-text-muted'
                                            }`}
                                        >
                                            +{days}d
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </FormField>
                )}
            </div>

            <div className="space-y-2 text-right font-medium text-text-secondary pr-2">
                <div className="text-right">
                    <label className="inline-flex items-center justify-end gap-2 text-sm text-text-muted cursor-pointer">
                        <input
                            type="checkbox"
                            checked={clubBuybackWithDiscount}
                            onChange={e => setClubBuybackWithDiscount(e.target.checked)}
                            disabled={viewMode}
                            className="rounded border-border-color"
                        />
                        {t('clubBuybackDiscount')}
                    </label>
                    <p className="text-[11px] text-text-muted mt-0.5">{subtitle('clubBuybackDiscount')}</p>
                </div>

                <div className="flex justify-between items-center">
                    <span className="text-text-muted">{taxRegime === 'Composition' ? 'Items Total:' : 'Items Total (Incl. GST):'}</span>
                    <span className={isReturnMode ? 'text-negative' : ''}>{currencySymbol}{regularItemsTotal.toFixed(2)}</span>
                </div>
                <div className="flex justify-between items-center">
                    <span className="text-text-muted">Item Discounts:</span>
                    <span className="text-negative">- {currencySymbol}{totalItemDiscount.toFixed(2)}</span>
                </div>
                <div className="flex justify-between items-center py-2 border-y border-border-color border-dashed">
                    <span className="text-text-muted text-sm flex items-center gap-2">Installation / Service Charge:</span>
                    <div className="flex items-center justify-end gap-2 w-1/3">
                        <span className="text-xs text-text-muted">{currencySymbol}</span>
                        <input disabled={viewMode} type="number" value={additionalCharges.amount} onChange={e => setAdditionalCharges(prev => ({ ...prev, amount: parseFloat(e.target.value) || 0 }))} className="form-input h-8 text-right py-1" />
                    </div>
                </div>

                {clubBuybackWithDiscount ? (
                    (buybackTotal < 0 || overallDiscountAmount > 0) && (
                        <div className="flex justify-between items-center font-bold">
                            <span className="text-text-muted">Buyback &amp; Discount:</span>
                            <span className="text-negative">- {currencySymbol}{combinedConcession.toFixed(2)}</span>
                        </div>
                    )
                ) : (
                    <>
                        {buybackTotal < 0 && (
                            <div className="flex justify-between items-center">
                                <span className="text-text-muted">Buyback Credit:</span>
                                <span className="text-positive">- {currencySymbol}{Math.abs(buybackTotal).toFixed(2)}</span>
                            </div>
                        )}
                        {overallDiscountAmount > 0 && (
                            <div className="flex justify-between items-center">
                                <span className="text-text-muted">
                                    Overall Discount:
                                    {pricingMode === 'final-drives' && finalPriceLocked && (
                                        <span className="block text-[10px] font-normal italic">Calculated from Final Price</span>
                                    )}
                                </span>
                                <span className="text-negative">- {currencySymbol}{overallDiscountAmount.toFixed(2)}</span>
                            </div>
                        )}
                    </>
                )}

                {pointsDiscountValue > 0 && !isReturnMode && (
                    <div className="flex justify-between items-center text-info">
                        <span className="flex items-center gap-1 justify-end">Points Redeemed ({pointsToRedeem})</span>
                        <span>- {currencySymbol}{pointsDiscountValue.toFixed(2)}</span>
                    </div>
                )}

                <div className="pt-2 border-t border-border-color">
                    <div className="flex justify-between items-center font-bold">
                        <span className="text-text-primary">{taxRegime === 'Composition' ? 'Final Price:' : 'Final Price (Incl. GST):'}</span>
                        <div className="flex items-center gap-2">
                            <span className="text-xs text-text-muted">{currencySymbol}</span>
                            <input
                                disabled={viewMode}
                                type="number"
                                value={displayFinalPrice}
                                onChange={e => onFinalPriceChange(parseFloat(e.target.value) || 0)}
                                className="form-input h-9 w-32 text-right font-bold text-lg"
                            />
                        </div>
                    </div>
                    {!viewMode && (
                        <div className="flex justify-end gap-2 mt-1">
                            <button type="button" onClick={onRoundFinal} className="text-xs badge badge-blue px-2 py-0.5 hover:opacity-80">Round</button>
                            {finalPriceLocked && (
                                <button type="button" onClick={onResetFinal} className="text-xs text-text-muted hover:text-text-primary underline">Reset</button>
                            )}
                        </div>
                    )}
                    {finalBelowBaseWarning && (
                        <p className="text-xs text-negative mt-1 flex items-center justify-end gap-1">
                            <IconAlertTriangle className="h-3 w-3" />
                            Final price exceeds cart total
                        </p>
                    )}
                </div>

                {taxRegime === 'Regular' ? (
                    <div className="pt-2 mt-2 border-t border-dashed border-border-color space-y-1">
                        <p className="text-[10px] uppercase tracking-wide text-text-muted text-right mb-1">Tax breakup (from Final Price)</p>
                        <div className="flex justify-between items-center text-sm">
                            <span className="text-text-muted">Taxable Value:</span>
                            <span>{currencySymbol}{taxableAmount.toFixed(2)}</span>
                        </div>
                        {(gstRate > 0 || taxAmount !== 0) && (
                            isInterstate ? (
                                <div className="flex justify-between items-center text-sm">
                                    <span className="text-text-muted">IGST:</span>
                                    <span>{currencySymbol}{(totalIgst ?? taxAmount).toFixed(2)}</span>
                                </div>
                            ) : (
                                <>
                                    <div className="flex justify-between items-center text-sm">
                                        <span className="text-text-muted">CGST:</span>
                                        <span>{currencySymbol}{(totalCgst ?? 0).toFixed(2)}</span>
                                    </div>
                                    <div className="flex justify-between items-center text-sm">
                                        <span className="text-text-muted">SGST:</span>
                                        <span>{currencySymbol}{(totalSgst ?? 0).toFixed(2)}</span>
                                    </div>
                                </>
                            )
                        )}
                    </div>
                ) : (
                    <div className="pt-2 mt-2 border-t border-dashed border-border-color space-y-1">
                        <div className="flex justify-between items-center text-sm">
                            <span className="text-text-muted">{t('taxCompositionLine')}</span>
                            <span>{currencySymbol}0.00</span>
                        </div>
                        <p className="text-xs text-text-muted italic text-right">
                            Bill of Supply — Composition taxable person, not eligible to collect tax on supplies
                        </p>
                    </div>
                )}

                <div className={`flex justify-between items-center text-xl font-bold border-t-2 border-text-primary pt-2 mt-2 ${isReturnMode ? 'text-negative' : 'text-text-primary'}`}>
                    <span>{isReturnMode ? 'Refund Total:' : 'Invoice Total:'}</span>
                    <span>{currencySymbol}{total.toFixed(2)}</span>
                </div>
                <div className="flex justify-between items-center"><span className="text-text-muted">{isReturnMode ? 'Refunded:' : 'Total Paid:'}</span><span className="text-positive">{currencySymbol}{totalPaid.toFixed(2)}</span></div>
                {!isReturnMode && (
                    <div className={`flex justify-between items-center text-lg font-bold pt-1 mt-1 ${amountDue > 0.01 ? 'text-negative' : 'text-text-primary'}`}>
                        <span>{amountDue > 0.01 ? 'Balance Due:' : 'Change:'}</span>
                        <span>{currencySymbol}{Math.abs(amountDue).toFixed(2)}</span>
                    </div>
                )}
                {!isReturnMode && (
                    <div className="mt-4 pt-3 border-t border-border-color border-dashed">
                        <div className="flex justify-between items-center text-sm font-semibold">
                            <span className="text-text-muted">Estimated Profit:</span>
                            <span className={estimatedProfit >= 0 ? 'text-positive' : 'text-negative'}>
                                {currencySymbol}{estimatedProfit.toFixed(2)}
                            </span>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};
