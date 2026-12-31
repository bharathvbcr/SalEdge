import React from 'react';
import { ServiceJob } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';

interface PrintReceiptModalProps {
    job: ServiceJob;
    onClose: () => void;
}

export const PrintReceiptModal: React.FC<PrintReceiptModalProps> = ({ job, onClose }) => {
    const { config, defaultFirm } = useConfig();
    const { transactions } = useAppData();

    const billingFirm = (job.firmId ? config.firms.find(f => f.id === job.firmId) : undefined) || defaultFirm;
    const linkedTransaction = job.transactionId
        ? transactions.find(t => t.id === job.transactionId)
        : undefined;
    const invoiceRef = linkedTransaction?.invoiceNumber || job.transactionId;
    const currency = billingFirm?.financials.currencySymbol || '₹';
    const deliveryDateStr = job.deliveredDate
        ? new Date(job.deliveredDate).toLocaleDateString()
        : new Date().toLocaleDateString();

    const loaner = job.standbyLoaner;
    const serviceCharge = job.chargeAmount ?? 0;
    const rentalFee = loaner?.rentalFeeCharged ?? 0;
    const damageDeduction = loaner?.damageDeduction ?? 0;
    const appliedToService = loaner?.depositAppliedToService ?? 0;
    const refundedAmount = loaner?.depositRefundedAmount ?? 0;
    const netServiceDue = Math.max(0, serviceCharge - appliedToService);

    const paymentLabel = (() => {
        if (serviceCharge <= 0) return 'No Charge';
        if (appliedToService >= serviceCharge) return 'Paid from deposit';
        if (job.paymentStatus === 'Due') return 'Due (Udhaar)';
        if (job.paymentMethod) {
            return job.paymentStatus ? `${job.paymentMethod} (${job.paymentStatus})` : job.paymentMethod;
        }
        return job.paymentStatus || 'N/A';
    })();

    const handlePrint = () => {
        window.print();
    };

    return (
        <Modal onClose={onClose} size="sm" ariaLabel="Service Receipt">
            <ModalHeader title="Service Receipt" onClose={onClose} className="print-hidden" />
            <div className="p-6">
                <div className="text-center mb-6">
                    <h3 className="text-2xl font-bold text-text-primary">{billingFirm?.shopDetails.name}</h3>
                    <p className="text-sm text-text-muted">{billingFirm?.shopDetails.address}</p>
                    {billingFirm?.shopDetails.gstin && (
                        <p className="text-xs text-text-muted mt-0.5">GSTIN: {billingFirm.shopDetails.gstin}</p>
                    )}
                </div>
                <div className="grid grid-cols-2 gap-y-2 text-sm mb-4">
                    <p className="font-semibold">Job ID:</p><p className="font-mono">{job.id}</p>
                    {invoiceRef && (
                        <>
                            <p className="font-semibold">Invoice Ref:</p><p className="font-mono">{invoiceRef}</p>
                        </>
                    )}
                    <p className="font-semibold">Customer:</p><p>{job.customerName}</p>
                    <p className="font-semibold">Phone:</p><p>{job.customerPhone}</p>
                    <p className="font-semibold">Vehicle:</p><p>{job.vehicleDetails || 'N/A'}</p>
                    <p className="font-semibold">Delivery Date:</p><p>{deliveryDateStr}</p>
                    <p className="font-semibold">Payment:</p><p>{paymentLabel}</p>
                </div>
                <div className="border-t border-b border-border-color py-2.5 my-2 space-y-1.5 text-sm">
                    <div className="flex justify-between font-semibold text-text-primary">
                        <span>Service Description</span>
                        <span>Amount</span>
                    </div>
                    <div className="flex justify-between gap-3 mt-1 text-text-primary">
                        <span>{job.issueDescription}</span>
                        <span className="font-mono flex-shrink-0">{currency}{serviceCharge.toFixed(2)}</span>
                    </div>
                    {rentalFee > 0 && (
                        <div className="flex justify-between gap-3 text-text-secondary">
                            <span>Standby Rental Fee</span>
                            <span className="font-mono flex-shrink-0">{currency}{rentalFee.toFixed(2)}</span>
                        </div>
                    )}
                    {damageDeduction > 0 && (
                        <div className="flex justify-between gap-3 text-text-secondary">
                            <span>Standby Damage Deduction</span>
                            <span className="font-mono flex-shrink-0">{currency}{damageDeduction.toFixed(2)}</span>
                        </div>
                    )}
                    {job.notes && <p className="text-xs text-text-muted mt-1">Notes: {job.notes}</p>}
                </div>

                {(loaner || job.loanerItemDetails) && (
                    <div className="border-b border-border-color py-2.5 my-2 text-xs space-y-1.5">
                        <p className="font-bold uppercase text-text-secondary">Standby Battery & Deposit Settlement</p>
                        <div className="flex justify-between gap-3">
                            <span className="text-text-muted flex-shrink-0">Unit</span>
                            <span className="font-mono font-medium text-text-primary text-right">
                                {loaner ? `${loaner.label} (SN: ${loaner.serialNumber})` : job.loanerItemDetails}
                            </span>
                        </div>
                        <div className="flex justify-between gap-3">
                            <span className="text-text-muted">Return Status</span>
                            <span className="font-semibold text-text-primary">
                                {job.loanerStatus || 'Given'}
                                {loaner?.returnCondition ? ` · ${loaner.returnCondition}` : ''}
                            </span>
                        </div>
                        {loaner?.chargesTransactionId && (
                            <div className="flex justify-between gap-3">
                                <span className="text-text-muted flex-shrink-0">Standby Charges Invoice</span>
                                <span className="font-mono text-text-primary">{loaner.chargesTransactionId}</span>
                            </div>
                        )}
                        {loaner && (
                            <>
                                <div className="flex justify-between gap-3">
                                    <span className="text-text-muted">Deposit Collected ({loaner.depositPaymentMethod})</span>
                                    <span className="font-mono text-text-primary">{currency}{loaner.depositAmount.toFixed(2)}</span>
                                </div>
                                {appliedToService > 0 && (
                                    <div className="flex justify-between gap-3 text-positive">
                                        <span>{loaner.depositAppliedTransactionId ? 'Deposit Applied to Service' : 'Deposit Held for Service'}</span>
                                        <span className="font-mono">-{currency}{appliedToService.toFixed(2)}</span>
                                    </div>
                                )}
                                {loaner.depositStatus === 'Forfeited' ? (
                                    <div className="flex justify-between gap-3 font-bold text-negative">
                                        <span>Deposit Status</span>
                                        <span>Forfeited{loaner.forfeitureReason ? ` (${loaner.forfeitureReason})` : ''}</span>
                                    </div>
                                ) : (
                                    <div className="flex justify-between gap-3 font-semibold text-text-primary">
                                        <span>Deposit Refunded{loaner.refundPaymentMethod ? ` (${loaner.refundPaymentMethod})` : ''}</span>
                                        <span className="font-mono text-positive">{currency}{refundedAmount.toFixed(2)}</span>
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                )}

                <div className="flex justify-between font-bold text-lg mt-4 text-text-primary">
                    <span>{appliedToService > 0 ? 'Net Service Due' : 'Total Service Charge'}</span>
                    <span className="font-mono">{currency}{netServiceDue.toFixed(2)}</span>
                </div>
            </div>
            <ModalFooter className="print-hidden">
                <button type="button" onClick={onClose} className="btn-secondary">Close</button>
                <button type="button" onClick={handlePrint} className="btn-primary">Print</button>
            </ModalFooter>
        </Modal>
    );
};
