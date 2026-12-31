import React, { useEffect, useMemo, useState } from 'react';
import { InvoicePaperSize, ServiceJob } from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { IconDownload, IconPrint } from './icons.tsx';
import { InvoiceTemplateRenderer } from './InvoiceTemplateRenderer.tsx';
import {
    applyDynamicPrintPageStyle,
    normalizeInvoiceDocumentFromServiceJob,
    PAPER_SIZE_META,
    PAPER_SIZE_ORDER,
    removeDynamicPrintPageStyle,
    resolveInvoiceTemplate,
} from '../utils/invoiceTemplate.ts';
import { createReceiptPdfFile } from '../utils/documentPdf.ts';
import { buildUpiPayLink } from '../utils/upiQr.ts';
import {
    mergeWhatsAppTemplates,
    openWhatsApp,
    renderWhatsAppTemplate,
    shareFileOrDownload,
} from '../utils/whatsappShare.ts';

interface PrintReceiptModalProps {
    job: ServiceJob;
    onClose: () => void;
}

export const PrintReceiptModal: React.FC<PrintReceiptModalProps> = ({ job, onClose }) => {
    const { defaultFirm, config } = useConfig();
    const { addToast } = useToast();
    const { transactions } = useAppData();
    const firm = config.firms.find(f => f.id === job.firmId) ?? defaultFirm ?? config.firms[0];
    const invoiceRef = job.transactionId
        ? transactions.find(t => t.id === job.transactionId)?.invoiceNumber || job.transactionId
        : undefined;
    const template = useMemo(() => resolveInvoiceTemplate(firm?.invoiceTemplate), [firm]);

    const [selectedPaperSize, setSelectedPaperSize] = useState<InvoicePaperSize>(template.paperSize);
    const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

    useEffect(() => {
        setSelectedPaperSize(template.paperSize);
    }, [template.paperSize]);

    useEffect(() => {
        applyDynamicPrintPageStyle(selectedPaperSize);
        return () => {
            removeDynamicPrintPageStyle();
        };
    }, [selectedPaperSize]);

    const invoiceDoc = useMemo(
        () => (firm ? normalizeInvoiceDocumentFromServiceJob(job, firm, invoiceRef) : null),
        [job, firm, invoiceRef]
    );

    const handlePrint = () => {
        applyDynamicPrintPageStyle(selectedPaperSize);
        window.print();
    };

    const buildReceiptMessage = () => {
        const amount = invoiceDoc?.amountPayable ?? 0;
        const amountText = `${firm.financials.currencySymbol || '₹'}${amount.toFixed(2)}`;
        return renderWhatsAppTemplate(mergeWhatsAppTemplates(config.preferences.whatsappTemplates).serviceReceipt, {
            customerName: job.customerName,
            shopName: firm.shopDetails.name,
            shopPhone: firm.shopDetails.phone || '',
            jobId: job.id,
            date: new Date().toLocaleDateString('en-IN'),
            vehicleDetails: job.vehicleDetails || 'N/A',
            serviceDescription: job.issueDescription || 'Service',
            totalAmount: `${firm.financials.currencySymbol || '₹'}${(invoiceDoc?.total ?? 0).toFixed(2)}`,
            amountDue: amountText,
            upiLink: buildUpiPayLink({
                upiId: firm.financials.upiId,
                payeeName: firm.shopDetails.name,
                amount,
                note: `Service Job ${job.id}`,
            }),
        });
    };

    const handlePdf = async (mode: 'download' | 'share') => {
        if (!firm || !invoiceDoc) return;
        setIsGeneratingPdf(true);
        try {
            const { pdf, file, filename } = await createReceiptPdfFile(invoiceDoc, firm, template, {
                paperSize: selectedPaperSize,
                filename: `service-receipt-${job.id}.pdf`,
            });
            if (mode === 'download') {
                pdf.save(filename);
                return;
            }
            const outcome = await shareFileOrDownload(file, `Service Receipt ${job.id}`, buildReceiptMessage(), () => pdf.save(filename));
            if (outcome === 'downloaded') addToast(`Saved ${filename}`, 'success');
        } catch (err) {
            console.error('Service receipt PDF generation failed:', err);
            addToast('Failed to generate service receipt PDF.', 'error');
        } finally {
            setIsGeneratingPdf(false);
        }
    };

    if (!firm || !invoiceDoc) return null;

    const modalSize = selectedPaperSize === 'a4' || selectedPaperSize === 'a5' ? 'lg' : 'md';

    return (
        <Modal
            onClose={onClose}
            size={modalSize}
            ariaLabel="Service Receipt"
            overlayClassName="print-overlay print:p-0 print:bg-white print:static"
            className="print-visible-modal print:shadow-none print:max-h-none print:max-w-none print:w-full print:rounded-none"
        >
            <ModalHeader title="Service Receipt" onClose={onClose} className="print-hidden" />

            {/* One-click paper size override toolbar */}
            <div className="print-hidden px-4 py-2.5 bg-bg-tertiary/60 border-b border-border-color flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-text-secondary uppercase tracking-wide">Paper Format</span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Paper size override">
                    {PAPER_SIZE_ORDER.map(size => (
                        <button
                            key={size}
                            type="button"
                            onClick={() => setSelectedPaperSize(size)}
                            className={`px-2.5 py-1 rounded text-xs font-medium transition ${
                                selectedPaperSize === size
                                    ? 'bg-brand-red text-white shadow-sm'
                                    : 'bg-bg-secondary text-text-secondary border border-border-color hover:bg-bg-primary'
                            }`}
                            aria-pressed={selectedPaperSize === size}
                        >
                            {PAPER_SIZE_META[size].shortLabel}
                        </button>
                    ))}
                </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-gray-100/70 print:bg-white print:p-0 print:overflow-visible max-h-[70vh]">
                <InvoiceTemplateRenderer
                    document={invoiceDoc}
                    firm={firm}
                    template={template}
                    paperSizeOverride={selectedPaperSize}
                    className="shadow-sm print:shadow-none"
                />
            </div>

            <ModalFooter className="print-hidden">
                <button type="button" onClick={onClose} className="btn-secondary">Close</button>
                <div className="flex gap-2 flex-wrap">
                    <button type="button" onClick={() => openWhatsApp(job.customerPhone, buildReceiptMessage())} className="btn-success">
                        WhatsApp
                    </button>
                    <button
                        type="button"
                        onClick={() => handlePdf('share')}
                        disabled={isGeneratingPdf}
                        className="btn-secondary disabled:opacity-50"
                    >
                        Share PDF
                    </button>
                    <button
                        type="button"
                        onClick={() => handlePdf('download')}
                        disabled={isGeneratingPdf}
                        className="btn-secondary disabled:opacity-50"
                    >
                        <IconDownload className="h-4 w-4" />
                        {isGeneratingPdf ? 'Generating...' : 'Download PDF'}
                    </button>
                    <button type="button" onClick={handlePrint} className="btn-primary">
                        <IconPrint className="h-4 w-4" /> Print
                    </button>
                </div>
            </ModalFooter>
        </Modal>
    );
};
