import React, { useState, useMemo, useEffect } from 'react';
import { Transaction, Firm, InvoicePaperSize } from '../types.ts';
import { IconClock, IconDownload, IconPrint } from './icons.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { generateEInvoice, generateEWayBill, requiresEInvoice, requiresEWayBill } from '../utils/eInvoiceService.ts';
import { computeTransactionBalanceDue, getEffectiveQuotationStatus, isQuotationTransaction } from '../utils/transactionStatus.ts';
import {
    isBillOfSupply,
    isEInvoiceEligible,
} from '../utils/gstCompliance.ts';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { InvoiceTemplateRenderer } from './InvoiceTemplateRenderer.tsx';
import {
    applyDynamicPrintPageStyle,
    buildInvoiceUpiLink,
    normalizeInvoiceDocumentFromTransaction,
    PAPER_SIZE_META,
    PAPER_SIZE_ORDER,
    removeDynamicPrintPageStyle,
    resolveInvoiceTemplate,
} from '../utils/invoiceTemplate.ts';
import { createReceiptPdfFile } from '../utils/documentPdf.ts';
import {
    mergeWhatsAppTemplates,
    openWhatsApp,
    renderWhatsAppTemplate,
    shareFileOrDownload,
} from '../utils/whatsappShare.ts';
import {
    buildCustomerKey,
    formatRelativeReminderTime,
    getLatestReminderForCustomer,
    getLatestReminderForTransaction,
    isWithinCooldown,
} from '../utils/reminderLogs.ts';

interface TransactionDetailModalProps {
    transaction: Transaction;
    onClose: () => void;
    onEdit?: (transaction: Transaction) => void;
    onReturn?: (transaction: Transaction) => void;
    onConvert?: (transaction: Transaction) => void;
    onRevise?: (transaction: Transaction) => void;
    onViewLinkedTransaction?: (transactionId: string) => void;
    onDelete?: (transaction: Transaction) => void;
    onCancel?: (transaction: Transaction) => void;
    autoPrint?: boolean;
}

export const TransactionDetailModal: React.FC<TransactionDetailModalProps> = ({
    transaction,
    onEdit,
    onReturn,
    onConvert,
    onRevise,
    onViewLinkedTransaction,
    onClose,
    onDelete,
    onCancel,
    autoPrint = false,
}) => {
    const { config } = useConfig();
    const { productTypes } = useMasterData();
    const { addToast } = useToast();
    const { userRole } = useAuth();
    const { updateTransactionCompliance, transactions, reminderLogs, logReminder } = useAppData();
    const [confirmReminderCooldown, setConfirmReminderCooldown] = useState(false);
    const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);
    const [isGeneratingEInvoice, setIsGeneratingEInvoice] = useState(false);
    const [isGeneratingEWayBill, setIsGeneratingEWayBill] = useState(false);

    const liveTransaction = useMemo(
        () => transactions.find(t => t.id === transaction.id) || transaction,
        [transactions, transaction]
    );
    const tx = liveTransaction;

    const firm = useMemo(
        () => (config.firms.find(f => f.id === liveTransaction.firmId) ?? config.firms[0]) as Firm,
        [config.firms, liveTransaction.firmId]
    );
    const loyaltySettings = config.preferences.loyaltyProgram;
    const template = useMemo(() => resolveInvoiceTemplate(firm?.invoiceTemplate), [firm]);

    const [selectedPaperSize, setSelectedPaperSize] = useState<InvoicePaperSize>(template.paperSize);

    useEffect(() => {
        setSelectedPaperSize(template.paperSize);
    }, [template.paperSize, firm.id]);

    useEffect(() => {
        applyDynamicPrintPageStyle(selectedPaperSize);
        return () => {
            removeDynamicPrintPageStyle();
        };
    }, [selectedPaperSize]);

    const invoiceDoc = useMemo(
        () => normalizeInvoiceDocumentFromTransaction(tx, firm, productTypes, loyaltySettings),
        [tx, firm, productTypes, loyaltySettings]
    );

    const isQuotation = isQuotationTransaction(tx);
    const isCancelled = tx.status === 'Cancelled';
    const effectiveQuoteStatus = isQuotation ? getEffectiveQuotationStatus(tx) : null;
    const balanceDue = computeTransactionBalanceDue(tx);
    const legacyCustomerKey = buildCustomerKey(tx.customerName, tx.customerPhone);
    const customerKey = tx.customerId ?? legacyCustomerKey;
    const latestReminder = useMemo(
        () => getLatestReminderForTransaction(reminderLogs, tx.id) || getLatestReminderForCustomer(reminderLogs, customerKey, legacyCustomerKey),
        [reminderLogs, tx.id, customerKey]
    );
    const inReminderCooldown = isWithinCooldown(latestReminder);

    const buildWhatsappMessage = (mode: 'document' | 'reminder') => {
        const templates = mergeWhatsAppTemplates(config.preferences.whatsappTemplates);
        const currency = firm.financials.currencySymbol || '₹';
        const dueDateMs = Date.parse(tx.paymentDueDate || tx.date);
        const overdueDays = Number.isFinite(dueDateMs) && Date.now() > dueDateMs
            ? Math.floor((Date.now() - dueDateMs) / 86400000)
            : 0;
        const templateText = mode === 'reminder'
            ? templates.paymentReminder
            : isQuotation ? templates.quotation : templates.invoice;

        return renderWhatsAppTemplate(templateText, {
            customerName: tx.customerName,
            shopName: firm.shopDetails.name,
            shopPhone: firm.shopDetails.phone || '',
            documentType: invoiceDoc.documentTitle,
            invoiceNumber: tx.invoiceNumber || tx.id,
            date: new Date(tx.date).toLocaleDateString('en-IN'),
            dueDate: new Date(tx.paymentDueDate || tx.date).toLocaleDateString('en-IN'),
            totalAmount: `${currency}${tx.total.toFixed(2)}`,
            amountDue: `${currency}${balanceDue.toFixed(2)}`,
            overdueDays: overdueDays > 0 ? `${overdueDays} day${overdueDays === 1 ? '' : 's'} overdue` : 'Due now',
            itemsSummary: tx.items.map(item => `${item.quantity}x ${item.name}`).join(', ') || 'Items',
            upiLink: buildInvoiceUpiLink(invoiceDoc, firm),
        });
    };

    const handlePdf = async (mode: 'download' | 'share') => {
        setIsGeneratingPdf(true);
        try {
            const prefix = isQuotation ? 'quotation' : (isBillOfSupply(tx) ? 'bill-of-supply' : 'invoice');
            const { pdf, file, filename } = await createReceiptPdfFile(invoiceDoc, firm, template, {
                paperSize: selectedPaperSize,
                filename: `${prefix}-${tx.invoiceNumber || tx.id}.pdf`,
            });
            if (mode === 'download') {
                pdf.save(filename);
                return;
            }
            const outcome = await shareFileOrDownload(
                file,
                `${invoiceDoc.documentTitle} #${tx.invoiceNumber || tx.id}`,
                buildWhatsappMessage('document'),
                () => pdf.save(filename)
            );
            if (outcome === 'downloaded') addToast(`Saved ${filename}`, 'success');
        } catch (err) {
            console.error('PDF generation failed:', err);
            addToast(mode === 'share' ? 'Failed to share PDF.' : 'Failed to generate PDF.', 'error');
        } finally {
            setIsGeneratingPdf(false);
        }
    };

    const handleShareWhatsapp = () => {
        openWhatsApp(tx.customerPhone, buildWhatsappMessage('document'));
    };

    const handleSendPaymentReminder = () => {
        if (inReminderCooldown && !confirmReminderCooldown) {
            setConfirmReminderCooldown(true);
            addToast(
                `Reminded ${formatRelativeReminderTime(latestReminder!.sentAt)} — click "Send Anyway" to open WhatsApp again.`,
                'warning'
            );
            return;
        }
        const message = buildWhatsappMessage('reminder');
        openWhatsApp(tx.customerPhone, message);
        logReminder({
            customerId: customerKey,
            transactionId: tx.id,
            amountDue: balanceDue,
            channel: 'whatsapp',
        });
        setConfirmReminderCooldown(false);
        addToast('WhatsApp launched and reminder logged (delivery not confirmed).', 'success');
    };

    const handlePrint = () => {
        applyDynamicPrintPageStyle(selectedPaperSize);
        window.print();
    };

    const handlePrintAndClose = () => {
        applyDynamicPrintPageStyle(selectedPaperSize);
        window.print();
        onClose();
    };

    useEffect(() => {
        if (autoPrint) {
            const timer = setTimeout(() => {
                applyDynamicPrintPageStyle(selectedPaperSize);
                window.print();
            }, 500);
            return () => clearTimeout(timer);
        }
    }, [autoPrint, selectedPaperSize]);

    const eInvoiceAllowed = isEInvoiceEligible(tx);

    const handleGenerateEInvoice = async () => {
        setIsGeneratingEInvoice(true);
        const mode = config.preferences.eInvoiceMode ?? 'mock';
        try {
            updateTransactionCompliance(tx.id, { eInvoiceStatus: 'Pending' });
            const result = await generateEInvoice(transaction, mode);
            updateTransactionCompliance(tx.id, {
                eInvoiceIrn: result.irn,
                eInvoiceAckNo: result.ackNo,
                eInvoiceAckDate: result.ackDate,
                eInvoiceStatus: result.status,
            });
            addToast(
                result.status === 'MockGenerated'
                    ? 'E-Invoice generated in MOCK mode — not filed with the IRP.'
                    : 'E-Invoice IRN generated successfully!',
                result.status === 'MockGenerated' ? 'info' : 'success'
            );
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Unknown error';
            updateTransactionCompliance(tx.id, { eInvoiceStatus: 'Failed' });
            addToast(`E-Invoice generation failed: ${message}`, 'error');
        } finally {
            setIsGeneratingEInvoice(false);
        }
    };

    const handleGenerateEWayBill = async () => {
        setIsGeneratingEWayBill(true);
        const mode = config.preferences.eInvoiceMode ?? 'mock';
        try {
            updateTransactionCompliance(tx.id, { eWayBillStatus: 'Pending' });
            const result = await generateEWayBill(transaction, mode);
            updateTransactionCompliance(tx.id, {
                eWayBillNo: result.eWayBillNo,
                eWayBillDate: result.eWayBillDate,
                eWayBillStatus: result.status,
            });
            addToast(
                result.status === 'MockGenerated'
                    ? 'E-Way Bill generated in MOCK mode — not filed with the portal.'
                    : 'E-Way Bill generated successfully!',
                result.status === 'MockGenerated' ? 'info' : 'success'
            );
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Unknown error';
            updateTransactionCompliance(tx.id, { eWayBillStatus: 'Failed' });
            addToast(`E-Way Bill generation failed: ${message}`, 'error');
        } finally {
            setIsGeneratingEWayBill(false);
        }
    };

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel={isQuotation ? 'Quotation Details' : 'Transaction Details'}
            overlayClassName="print-overlay print:p-0 print:bg-white print:static"
            className="print-visible-modal print:shadow-none print:max-h-none print:max-w-none print:w-full print:rounded-none"
            closeOnBackdrop={false}
        >
            <ModalHeader
                title={isQuotation ? 'Quotation Details' : isCancelled ? 'Cancelled Invoice' : 'Transaction Details'}
                onClose={onClose}
                className="print-hidden"
            />
            {isQuotation && (effectiveQuoteStatus || tx.validUntil || tx.convertedToTransactionId || tx.revisedFromTransactionId) && (
                <div className="print-hidden px-4 sm:px-6 py-2 bg-bg-secondary border-b border-border-color flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                    {effectiveQuoteStatus && (
                        <span className={`font-semibold ${effectiveQuoteStatus === 'Converted' ? 'text-green-600' : effectiveQuoteStatus === 'Expired' ? 'text-red-600' : 'text-amber-600'}`}>
                            Status: {effectiveQuoteStatus}
                        </span>
                    )}
                    {tx.validUntil && (
                        <span className="text-text-secondary">
                            Valid Until: {new Date(`${tx.validUntil.slice(0, 10)}T00:00:00`).toLocaleDateString()}
                        </span>
                    )}
                    {tx.convertedToTransactionId && (
                        <span className="text-green-700 font-mono">
                            Converted to: #{tx.convertedToTransactionId}
                        </span>
                    )}
                    {tx.revisedFromTransactionId && (
                        <span className="text-text-muted font-mono">
                            Revised from: #{tx.revisedFromTransactionId}
                        </span>
                    )}
                </div>
            )}

            {/* One-click paper size override toolbar */}
            <div className="print-hidden px-4 sm:px-6 py-2.5 bg-bg-tertiary/60 border-b border-border-color flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-text-secondary uppercase tracking-wide">Paper Format</span>
                    <span className="text-xs text-text-muted hidden sm:inline">
                        ({PAPER_SIZE_META[selectedPaperSize].label})
                    </span>
                </div>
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

            <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-gray-100/70 print:bg-white print:p-0 print:overflow-visible max-h-[70vh] space-y-4">
                <InvoiceTemplateRenderer
                    document={invoiceDoc}
                    firm={firm}
                    template={template}
                    paperSizeOverride={selectedPaperSize}
                    showInternalProfit
                    className="shadow-sm print:shadow-none"
                />

                {/* E-Invoice / E-Way Bill compliance block (screen-only) */}
                {!isQuotation && !isCancelled && tx.type === 'Sale' && (
                    <div className="p-4 border border-dashed border-gray-300 rounded-lg bg-white text-gray-800 print-hidden">
                        <p className="font-bold text-xs uppercase text-gray-500 mb-2">GST Compliance</p>
                        <div className={`grid grid-cols-1 ${eInvoiceAllowed ? 'md:grid-cols-2' : ''} gap-4 text-xs`}>
                            {eInvoiceAllowed && (
                                <div>
                                    <p className="font-semibold text-gray-700">E-Invoice (IRN)</p>
                                    <p className="text-gray-600">Status: <span className="font-bold">{tx.eInvoiceStatus || 'Not Generated'}</span></p>
                                    {tx.eInvoiceIrn && (
                                        <p className="font-mono text-[10px] break-all mt-1">IRN: {tx.eInvoiceIrn}</p>
                                    )}
                                    {tx.eInvoiceAckNo && (
                                        <p className="text-gray-500">Ack: {tx.eInvoiceAckNo} ({tx.eInvoiceAckDate ? new Date(tx.eInvoiceAckDate).toLocaleDateString() : ''})</p>
                                    )}
                                    {tx.eInvoiceStatus === 'MockGenerated' && (
                                        <p className="text-amber-600 mt-1">MOCK IRN — not filed with the IRP. Configure live GSP in Settings.</p>
                                    )}
                                    {requiresEInvoice(tx, config.preferences.eInvoiceMandateApplied ?? false) && !tx.eInvoiceIrn && (
                                        <p className="text-amber-600 mt-1">Required for B2B invoices (turnover mandate enabled)</p>
                                    )}
                                </div>
                            )}
                            <div>
                                <p className="font-semibold text-gray-700">E-Way Bill</p>
                                <p className="text-gray-600">Status: <span className="font-bold">{tx.eWayBillStatus || 'Not Generated'}</span></p>
                                {tx.eWayBillNo && (
                                    <p className="font-mono mt-1">No: {tx.eWayBillNo}</p>
                                )}
                                {requiresEWayBill(tx) && !tx.eWayBillNo && (
                                    <p className="text-amber-600 mt-1">Required for goods movement ≥ ₹50,000</p>
                                )}
                            </div>
                        </div>
                    </div>
                )}
            </div>

            <ModalFooter className="print-hidden flex-wrap">
                <div className="flex gap-2 flex-wrap">
                    {isQuotation ? (
                        <>
                            {effectiveQuoteStatus === 'Open' && (onConvert || onEdit) && (
                                <button type="button" onClick={() => (onConvert || onEdit)!(tx)} className="btn-success">
                                    Convert to Sale
                                </button>
                            )}
                            {onRevise && (
                                <button type="button" onClick={() => onRevise(tx)} className="btn-secondary">
                                    Revise Quotation
                                </button>
                            )}
                            {tx.convertedToTransactionId && onViewLinkedTransaction && (
                                <button type="button" onClick={() => onViewLinkedTransaction(tx.convertedToTransactionId!)} className="btn-info">
                                    View Linked Invoice
                                </button>
                            )}
                            {onDelete && (
                                <button type="button" onClick={() => onDelete(tx)} className="btn-sm btn-danger">
                                    Delete Quotation
                                </button>
                            )}
                        </>
                    ) : isCancelled ? (
                        <span className="inline-flex items-center px-3 py-1.5 rounded-lg bg-red-100 text-red-700 text-xs font-bold uppercase tracking-wide">
                            Cancelled Invoice (Read-Only)
                        </span>
                    ) : (
                        <>
                            {tx.type === 'Sale' && onReturn && (
                                <button type="button" onClick={() => onReturn(tx)} className="btn-secondary">
                                    Process Return
                                </button>
                            )}
                            {tx.type === 'Return' && onEdit && (
                                <button type="button" onClick={() => onEdit(tx)} className="btn-secondary">
                                    Edit Return
                                </button>
                            )}
                            {tx.type === 'Sale' && onEdit && (
                                <button type="button" onClick={() => onEdit(tx)} className="btn-secondary">
                                    Edit Sale
                                </button>
                            )}
                            {tx.type === 'Sale' && !isQuotation && (
                                <>
                                    {eInvoiceAllowed && (
                                        <button
                                            type="button"
                                            onClick={handleGenerateEInvoice}
                                            disabled={isGeneratingEInvoice || tx.eInvoiceStatus === 'Generated'}
                                            className="btn-sm btn-indigo disabled:opacity-50"
                                        >
                                            {isGeneratingEInvoice ? 'Generating IRN...' : tx.eInvoiceIrn ? 'IRN Generated' : 'Generate E-Invoice'}
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={handleGenerateEWayBill}
                                        disabled={isGeneratingEWayBill || tx.eWayBillStatus === 'Generated'}
                                        className="btn-sm btn-purple disabled:opacity-50"
                                    >
                                        {isGeneratingEWayBill ? 'Generating...' : tx.eWayBillNo ? 'E-Way Generated' : 'Generate E-Way Bill'}
                                    </button>
                                </>
                            )}
                            {onCancel && (
                                <button type="button" onClick={() => onCancel(tx)} className="btn-sm btn-danger">
                                    {tx.type === 'Return' ? 'Cancel Credit Note' : 'Cancel Invoice'}
                                </button>
                            )}
                            {!onCancel && userRole === 'admin' && onDelete && (
                                <button type="button" onClick={() => onDelete(tx)} className="btn-sm btn-danger">
                                    Delete
                                </button>
                            )}
                        </>
                    )}
                </div>
                <div className="flex gap-3 ml-auto flex-wrap">
                    {!isQuotation && tx.type === 'Sale' && balanceDue > 0 && (
                        <button
                            type="button"
                            onClick={handleSendPaymentReminder}
                            className={confirmReminderCooldown ? 'btn-warning btn-sm' : 'btn-success btn-sm'}
                            title={
                                latestReminder
                                    ? `Last reminded ${formatRelativeReminderTime(latestReminder.sentAt)}`
                                    : 'Send WhatsApp payment reminder with UPI link'
                            }
                        >
                            {confirmReminderCooldown
                                ? 'Send Anyway'
                                : latestReminder
                                    ? <span className="inline-flex items-center gap-1"><IconClock className="h-3.5 w-3.5" /> Remind ({formatRelativeReminderTime(latestReminder.sentAt)})</span>
                                    : 'Payment Reminder'}
                        </button>
                    )}
                    <button type="button" onClick={handleShareWhatsapp} className="btn-success">
                        {isQuotation ? 'WhatsApp Quote' : 'WhatsApp'}
                    </button>
                    <button
                        type="button"
                        onClick={() => handlePdf('share')}
                        className="btn-secondary disabled:opacity-50"
                        disabled={isGeneratingPdf}
                    >
                        Share PDF
                    </button>
                    {autoPrint ? (
                        <button type="button" onClick={handlePrintAndClose} className="btn-primary">
                            <IconPrint className="h-4 w-4" /> Print &amp; Close
                        </button>
                    ) : (
                        <button type="button" onClick={handlePrint} className="btn-secondary">
                            <IconPrint className="h-4 w-4" /> Print
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => handlePdf('download')}
                        className="btn-secondary disabled:opacity-50"
                        disabled={isGeneratingPdf}
                    >
                        {isGeneratingPdf ? 'Generating...' : <><IconDownload className="h-4 w-4" /> Download PDF</>}
                    </button>
                    {!autoPrint && (
                        <button type="button" onClick={onClose} className="btn-primary">Close</button>
                    )}
                </div>
            </ModalFooter>
        </Modal>
    );
};
