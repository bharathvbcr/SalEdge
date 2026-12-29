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

    const paymentLabel = (() => {
        if ((job.chargeAmount ?? 0) <= 0) return 'No Charge';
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
                <div className="border-t border-b border-border-color py-2 my-2">
                    <div className="flex justify-between font-semibold gap-4">
                        <span>Service Description</span>
                        <span>Amount</span>
                    </div>
                    <div className="flex justify-between gap-4 mt-1">
                        <span>{job.issueDescription}</span>
                        <span className="whitespace-nowrap">{currency}{(job.chargeAmount ?? 0).toFixed(2)}</span>
                    </div>
                    {job.notes && <p className="text-xs text-text-muted mt-1">Notes: {job.notes}</p>}
                </div>
                <div className="flex justify-between font-bold text-lg mt-4">
                    <span>Total</span>
                    <span>{currency}{(job.chargeAmount ?? 0).toFixed(2)}</span>
                </div>
            </div>
            <ModalFooter className="print-hidden">
                <button type="button" onClick={onClose} className="btn-secondary">Close</button>
                <button type="button" onClick={handlePrint} className="btn-primary">Print</button>
            </ModalFooter>
        </Modal>
    );
};
