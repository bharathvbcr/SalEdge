import React, { useState } from 'react';
import { ServiceJob } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { IconDownload, IconPrint } from './icons.tsx';
import {
    buildUpiPayLink,
    mergeWhatsAppTemplates,
    openWhatsApp,
    renderWhatsAppTemplate,
    shareFileOrDownload,
} from '../utils/whatsappShare.ts';
import { createServiceReceiptPdf } from '../utils/documentPdf.ts';

interface PrintReceiptModalProps {
    job: ServiceJob;
    onClose: () => void;
}

export const PrintReceiptModal: React.FC<PrintReceiptModalProps> = ({ job, onClose }) => {
    const { config, defaultFirm } = useConfig();
    const { addToast } = useToast();
    const [isSharingPdf, setIsSharingPdf] = useState(false);

    const handlePrint = () => {
        window.print();
    };

    const buildReceiptMessage = () => {
        const templates = mergeWhatsAppTemplates(config.preferences.whatsappTemplates);
        const currency = defaultFirm?.financials.currencySymbol || '₹';
        const amount = job.chargeAmount ?? 0;
        const upiLink = buildUpiPayLink({
            upiId: defaultFirm?.financials.upiId,
            payeeName: defaultFirm?.shopDetails.name || 'SalEdge',
            amount,
            note: `Service Job ${job.id}`,
            isQuotation: false,
        });

        return renderWhatsAppTemplate(templates.serviceReceipt, {
            customerName: job.customerName,
            shopName: defaultFirm?.shopDetails.name || 'SalEdge',
            shopPhone: defaultFirm?.shopDetails.phone || '',
            jobId: job.id,
            date: new Date().toLocaleDateString('en-IN'),
            vehicleDetails: job.vehicleDetails || 'N/A',
            serviceDescription: job.issueDescription || 'Service',
            totalAmount: `${currency}${amount.toFixed(2)}`,
            amountDue: `${currency}${amount.toFixed(2)}`,
            upiLink,
        });
    };

    const handleShareWhatsapp = () => {
        const message = buildReceiptMessage();
        openWhatsApp(job.customerPhone, message);
    };

    const handleShareOrDownloadPdf = async () => {
        setIsSharingPdf(true);
        try {
            const { pdf, file, filename } = createServiceReceiptPdf(job, defaultFirm);
            const outcome = await shareFileOrDownload(
                file,
                `Service Receipt ${job.id}`,
                buildReceiptMessage(),
                () => pdf.save(filename)
            );
            if (outcome === 'downloaded') {
                addToast(`Saved ${filename}`, 'success');
            }
        } catch (err) {
            console.error('Service receipt PDF failed:', err);
            addToast('Failed to generate service receipt PDF.', 'error');
        } finally {
            setIsSharingPdf(false);
        }
    };

    return (
        <Modal onClose={onClose} size="sm" ariaLabel="Service Receipt">
            <ModalHeader title="Service Receipt" onClose={onClose} className="print-hidden" />
            <div className="p-6">
                <div className="text-center mb-6">
                    <h3 className="text-2xl font-bold text-gray-800">{defaultFirm?.shopDetails.name}</h3>
                    <p className="text-sm text-gray-500">{defaultFirm?.shopDetails.address}</p>
                </div>
                <div className="grid grid-cols-2 gap-y-2 text-sm mb-4">
                    <p className="font-semibold">Job ID:</p><p className="font-mono">{job.id}</p>
                    <p className="font-semibold">Customer:</p><p>{job.customerName}</p>
                    <p className="font-semibold">Phone:</p><p>{job.customerPhone}</p>
                    <p className="font-semibold">Vehicle:</p><p>{job.vehicleDetails}</p>
                    <p className="font-semibold">Date:</p><p>{new Date().toLocaleDateString()}</p>
                </div>
                <div className="border-t border-b py-2 my-2">
                    <div className="flex justify-between font-semibold">
                        <span>Service Description</span>
                        <span>Amount</span>
                    </div>
                    <div className="flex justify-between mt-1">
                        <span>{job.issueDescription}</span>
                        <span>{defaultFirm?.financials.currencySymbol || '₹'}{job.chargeAmount?.toFixed(2)}</span>
                    </div>
                    {job.notes && <p className="text-xs text-gray-500 mt-1">Notes: {job.notes}</p>}
                </div>
                <div className="flex justify-between font-bold text-lg mt-4">
                    <span>Total</span>
                    <span>{defaultFirm?.financials.currencySymbol || '₹'}{job.chargeAmount?.toFixed(2)}</span>
                </div>
            </div>
            <ModalFooter className="print-hidden flex-wrap">
                <button type="button" onClick={handleShareWhatsapp} className="btn-success btn-sm">
                    WhatsApp
                </button>
                <button
                    type="button"
                    onClick={handleShareOrDownloadPdf}
                    disabled={isSharingPdf}
                    className="btn-secondary btn-sm disabled:opacity-50"
                >
                    <IconDownload className="h-4 w-4" /> {isSharingPdf ? 'Preparing...' : 'PDF'}
                </button>
                <button type="button" onClick={handlePrint} className="btn-secondary btn-sm">
                    <IconPrint className="h-4 w-4" /> Print
                </button>
                <button type="button" onClick={onClose} className="btn-primary btn-sm ml-auto">Close</button>
            </ModalFooter>
        </Modal>
    );
};
