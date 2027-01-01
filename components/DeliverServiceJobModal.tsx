import React, { useMemo, useState } from 'react';
import { ServiceJob } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import {
    computeServiceTaxBreakdown,
    DEFAULT_SERVICE_SAC,
    getHeldServiceDeposit,
    SERVICE_SAC_OPTIONS,
    ServiceDeliveryConfirmation,
    ServicePaymentMethod,
    ServicePaymentStatus,
} from '../utils/serviceDelivery.ts';

interface DeliverServiceJobModalProps {
    job: ServiceJob;
    loanerReturned?: boolean;
    onClose: () => void;
    onConfirm: (data: ServiceDeliveryConfirmation) => void;
}

const PAYMENT_METHODS: ServicePaymentMethod[] = ['Cash', 'UPI', 'Card'];

export const DeliverServiceJobModal: React.FC<DeliverServiceJobModalProps> = ({
    job,
    loanerReturned = false,
    onClose,
    onConfirm,
}) => {
    const { config, defaultFirm } = useConfig();
    const { transactions } = useAppData();

    const initialFirmId = job.firmId || defaultFirm?.id || config.firms[0]?.id || '';
    const initialChargeStr = job.chargeAmount !== undefined && job.chargeAmount !== null ? String(job.chargeAmount) : '0';
    const [chargeAmountStr, setChargeAmountStr] = useState<string>(initialChargeStr);
    const [firmId, setFirmId] = useState<string>(initialFirmId);
    const [paymentStatus, setPaymentStatus] = useState<ServicePaymentStatus>(job.paymentStatus || 'Paid');
    const [paymentMethod, setPaymentMethod] = useState<ServicePaymentMethod>(job.paymentMethod || 'Cash');
    const [paymentDueDate, setPaymentDueDate] = useState<string>('');
    const [sacCode, setSacCode] = useState<string>(job.sacCode ?? DEFAULT_SERVICE_SAC);

    const isDirty = useMemo(() => {
        return (
            chargeAmountStr !== initialChargeStr ||
            firmId !== initialFirmId ||
            paymentStatus !== (job.paymentStatus || 'Paid') ||
            paymentMethod !== (job.paymentMethod || 'Cash') ||
            paymentDueDate !== '' ||
            sacCode !== (job.sacCode ?? DEFAULT_SERVICE_SAC)
        );
    }, [chargeAmountStr, initialChargeStr, firmId, initialFirmId, paymentStatus, job.paymentStatus, paymentMethod, job.paymentMethod, paymentDueDate, sacCode, job.sacCode]);

    const selectedFirm = useMemo(
        () => config.firms.find(f => f.id === firmId) || defaultFirm || config.firms[0],
        [config.firms, firmId, defaultFirm]
    );
    const currency = selectedFirm?.financials.currencySymbol || '₹';

    const linkedTransaction = useMemo(
        () => (job.transactionId ? transactions.find(t => t.id === job.transactionId) : undefined),
        [job.transactionId, transactions]
    );
    const hasExistingTransaction = Boolean(job.transactionId);

    const parsedAmount = Math.max(0, Number(chargeAmountStr) || 0);
    const isZeroCharge = parsedAmount <= 0;
    const heldDeposit = hasExistingTransaction ? 0 : getHeldServiceDeposit(job);
    const depositApplied = Math.min(heldDeposit, parsedAmount);
    const depositExcess = heldDeposit - depositApplied;
    const balanceDue = parsedAmount - depositApplied;

    const taxBreakdown = useMemo(() => {
        if (!selectedFirm || isZeroCharge) return null;
        return computeServiceTaxBreakdown(parsedAmount, selectedFirm, sacCode || undefined);
    }, [selectedFirm, isZeroCharge, parsedAmount, sacCode]);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedFirm) return;
        onConfirm({
            chargeAmount: parsedAmount,
            firmId: selectedFirm.id,
            paymentMethod,
            paymentStatus,
            paymentDueDate: paymentStatus === 'Due' && paymentDueDate ? paymentDueDate : undefined,
            sacCode: selectedFirm.financials.taxRegime === 'Regular' ? (sacCode || undefined) : undefined,
            loanerReturned,
        });
    };

    return (
        <Modal
            onClose={onClose}
            size="md"
            ariaLabel={`Deliver Service Job ${job.id}`}
            isDirty={isDirty}
            dirtyTitle="Discard Delivery Details?"
            dirtyMessage="You have modified delivery charge or payment details. Closing will discard them."
        >
            <ModalHeader title={`Deliver Service Job — ${job.id}`} onClose={onClose} />
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
                <div className="p-3 rounded-lg bg-bg-tertiary border border-border-color/60 text-sm space-y-1">
                    <div className="flex justify-between items-center gap-2">
                        <span className="font-bold text-text-primary">{job.customerName}</span>
                        <span className="font-mono text-xs text-text-muted">{job.customerPhone}</span>
                    </div>
                    <p className="text-xs text-text-secondary line-clamp-2">{job.issueDescription}</p>
                    {loanerReturned && (
                        <p className="text-xs font-semibold text-status-green-text pt-1">
                            Standby battery marked as returned
                        </p>
                    )}
                </div>

                {hasExistingTransaction ? (
                    <div className="p-3 rounded-lg bg-status-blue-bg text-status-blue-text border border-status-blue-text/20 text-sm space-y-1">
                        <p className="font-semibold">
                            Already billed under Invoice #{linkedTransaction?.invoiceNumber || job.transactionId}
                        </p>
                        <p className="text-xs opacity-90">
                            Confirming will mark this job Delivered and open the receipt without creating a duplicate transaction.
                        </p>
                    </div>
                ) : (
                    <>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div className="form-group">
                                <label htmlFor="deliver-charge-amount">Service Charge ({currency})</label>
                                <input
                                    id="deliver-charge-amount"
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    value={chargeAmountStr}
                                    onChange={e => setChargeAmountStr(e.target.value)}
                                    className="form-input font-semibold"
                                    required
                                />
                            </div>
                            <div className="form-group">
                                <label htmlFor="deliver-firm">Billing Firm</label>
                                <select
                                    id="deliver-firm"
                                    value={firmId}
                                    onChange={e => setFirmId(e.target.value)}
                                    className="form-input"
                                >
                                    {config.firms.map(firm => (
                                        <option key={firm.id} value={firm.id}>
                                            {firm.shopDetails.name} ({firm.financials.taxRegime})
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>

                        {heldDeposit > 0 && (
                            <div className="p-3 rounded-lg bg-status-blue-bg text-status-blue-text border border-status-blue-text/20 text-sm space-y-1">
                                <p className="font-semibold">Standby deposit applied: {currency}{depositApplied.toFixed(2)}</p>
                                <p className="text-xs">Balance to collect: {currency}{balanceDue.toFixed(2)}</p>
                                {depositExcess > 0 && (
                                    <p className="text-xs">
                                        Refund {currency}{depositExcess.toFixed(2)} of the held deposit to the customer by {job.standbyLoaner?.refundPaymentMethod ?? job.standbyLoaner?.depositPaymentMethod}.
                                    </p>
                                )}
                            </div>
                        )}

                        {isZeroCharge ? (
                            <div className="p-3 rounded-lg bg-bg-tertiary border border-border-color text-xs text-text-secondary">
                                Zero-charge warranty or courtesy delivery — job will be marked Delivered without creating a zero-rupee invoice.
                            </div>
                        ) : (
                            <>
                                {balanceDue > 0 && (<>
                                <div className="form-group">
                                    <label>Payment Status</label>
                                    <div className="grid grid-cols-2 gap-2">
                                        {(['Paid', 'Due'] as ServicePaymentStatus[]).map(status => (
                                            <button
                                                key={status}
                                                type="button"
                                                onClick={() => setPaymentStatus(status)}
                                                className={`py-2 px-3 rounded-lg text-sm font-semibold border transition-colors ${
                                                    paymentStatus === status
                                                        ? status === 'Paid'
                                                            ? 'bg-status-green-bg text-status-green-text border-status-green-text/40'
                                                            : 'bg-status-yellow-bg text-status-yellow-text border-status-yellow-text/40'
                                                        : 'bg-bg-tertiary text-text-secondary border-border-color hover:text-text-primary'
                                                }`}
                                            >
                                                {status === 'Paid' ? 'Paid Now' : 'Due (Udhaar)'}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                {paymentStatus === 'Paid' ? (
                                    <div className="form-group">
                                        <label>Payment Method</label>
                                        <div className="grid grid-cols-3 gap-2">
                                            {PAYMENT_METHODS.map(method => (
                                                <button
                                                    key={method}
                                                    type="button"
                                                    onClick={() => setPaymentMethod(method)}
                                                    className={`py-2 px-3 rounded-lg text-sm font-semibold border transition-colors ${
                                                        paymentMethod === method
                                                            ? 'bg-brand-red text-white border-brand-red'
                                                            : 'bg-bg-tertiary text-text-secondary border-border-color hover:text-text-primary'
                                                    }`}
                                                >
                                                    {method}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                ) : (
                                    <div className="form-group">
                                        <label htmlFor="deliver-due-date">Payment Due Date (Optional)</label>
                                        <input
                                            id="deliver-due-date"
                                            type="date"
                                            value={paymentDueDate}
                                            onChange={e => setPaymentDueDate(e.target.value)}
                                            className="form-input"
                                        />
                                    </div>
                                )}
                                </>)}

                                {selectedFirm?.financials.taxRegime === 'Regular' && (
                                    <div className="form-group">
                                        <label htmlFor="deliver-sac">Service SAC Code (Optional)</label>
                                        <select
                                            id="deliver-sac"
                                            value={sacCode}
                                            onChange={e => setSacCode(e.target.value)}
                                            className="form-input"
                                        >
                                            {SERVICE_SAC_OPTIONS.map(opt => (
                                                <option key={opt.code} value={opt.code}>
                                                    {opt.code} — {opt.description} ({opt.gstRate}%)
                                                </option>
                                            ))}
                                            <option value="">None (Use firm default {selectedFirm.financials.gstRate}% GST)</option>
                                        </select>
                                    </div>
                                )}

                                {taxBreakdown && (
                                    <div className="p-3 rounded-lg bg-bg-tertiary border border-border-color/60 text-xs text-text-secondary flex flex-wrap justify-between gap-2">
                                        {taxBreakdown.taxRegime === 'Regular' && taxBreakdown.taxAmount > 0 ? (
                                            <>
                                                <span>
                                                    Taxable: <strong className="text-text-primary">{currency}{taxBreakdown.taxableAmount.toFixed(2)}</strong>
                                                </span>
                                                <span>
                                                    GST ({taxBreakdown.gstRate}%): <strong className="text-text-primary">{currency}{taxBreakdown.taxAmount.toFixed(2)}</strong>
                                                    {' '}(CGST {currency}{taxBreakdown.cgst.toFixed(2)} + SGST {currency}{taxBreakdown.sgst.toFixed(2)})
                                                </span>
                                            </>
                                        ) : (
                                            <span>
                                                {taxBreakdown.taxRegime} regime — No GST breakdown applied.
                                            </span>
                                        )}
                                    </div>
                                )}
                            </>
                        )}
                    </>
                )}

                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                        <button type="submit" className="btn-success">
                            {hasExistingTransaction
                                ? 'Mark Delivered & Reprint'
                                : isZeroCharge
                                    ? 'Confirm Delivery'
                                    : `Confirm & Deliver (${currency}${parsedAmount.toFixed(2)})`}
                        </button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
