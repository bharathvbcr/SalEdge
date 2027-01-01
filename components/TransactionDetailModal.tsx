import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Transaction, Firm, EInvoiceComplianceRecord, EInvoiceErrorDetail, InvoiceCopyType, InvoicePaperSize } from '../types.ts';
import { IconClock, IconDownload, IconPrint } from './icons.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { api, ApiError } from '../utils/api.ts';
import {
    generateEInvoice,
    generateEWayBill,
    cancelEInvoice,
    cancelEWayBill,
    requiresEInvoice,
    requiresEWayBill,
    getCancellationWindowStatus,
    getCancelReasonLabel,
    IRN_CANCEL_REASONS,
    EWAY_BILL_CANCEL_REASONS,
} from '../utils/eInvoiceService.ts';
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
    getInvoiceCopyLabel,
    INVOICE_COPY_OPTIONS,
    normalizeInvoiceDocumentFromTransaction,
    PAPER_SIZE_META,
    PAPER_SIZE_ORDER,
    removeDynamicPrintPageStyle,
    resolveCopyTypes,
    resolveInvoiceTemplate,
    supportsGstCopyLabels,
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
    const [isCancellingCompliance, setIsCancellingCompliance] = useState(false);
    const [serverCompliance, setServerCompliance] = useState<EInvoiceComplianceRecord | null>(null);
    const [localError, setLocalError] = useState<EInvoiceErrorDetail | null>(null);
    const [cancelTarget, setCancelTarget] = useState<'irn' | 'eway' | null>(null);
    const [cancelReasonCode, setCancelReasonCode] = useState('1');
    const [cancelRemarks, setCancelRemarks] = useState('');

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
    const [selectedCopyType, setSelectedCopyType] = useState<InvoiceCopyType>('original');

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
    const showCopySelector = supportsGstCopyLabels(invoiceDoc, selectedPaperSize) && template.fields.showCopyLabel;
    const activeCopyTypes = useMemo(
        () => (showCopySelector ? resolveCopyTypes(selectedCopyType) : []),
        [showCopySelector, selectedCopyType]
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
            const copySuffix = showCopySelector && selectedCopyType === 'all' ? '-all-copies' : '';
            const { pdf, file, filename } = await createReceiptPdfFile(invoiceDoc, firm, template, {
                paperSize: selectedPaperSize,
                filename: `${prefix}-${tx.invoiceNumber || tx.id}${copySuffix}.pdf`,
                copyTypes: showCopySelector ? activeCopyTypes : undefined,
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

    const isGstComplianceDoc = !isQuotation && (tx.type === 'Sale' || tx.type === 'Return');
    const eInvoiceEligible = isEInvoiceEligible(tx);

    const fetchComplianceStatus = useCallback(async () => {
        if (!isGstComplianceDoc) return;
        try {
            const { found, record } = await api.getEInvoiceStatus(tx.id);
            setServerCompliance(found ? record : null);
        } catch {
            // Offline or unavailable: fall back to transaction fields in app_data
        }
    }, [isGstComplianceDoc, tx.id]);

    useEffect(() => {
        void fetchComplianceStatus();
    }, [fetchComplianceStatus]);

    // Authoritative server compliance ledger takes precedence when present,
    // while preserving backward compatibility with legacy app_data fields.
    const effectiveIrn = serverCompliance?.irn ?? tx.eInvoiceIrn;
    const effectiveAckNo = serverCompliance?.ackNo ?? tx.eInvoiceAckNo;
    const effectiveAckDate = serverCompliance?.ackDate ?? tx.eInvoiceAckDate;
    const effectiveEInvoiceStatus =
        (serverCompliance && serverCompliance.eInvoiceStatus !== 'Not Generated'
            ? serverCompliance.eInvoiceStatus
            : tx.eInvoiceStatus) || 'Not Generated';
    const effectiveIrnCancelReason = serverCompliance?.cancelReasonCode ?? tx.eInvoiceCancelReason;
    const effectiveIrnCancelRemarks = serverCompliance?.cancelRemarks ?? tx.eInvoiceCancelRemarks;
    const effectiveIrnCancelledAt = serverCompliance?.cancelledAt ?? tx.eInvoiceCancelledAt;

    const effectiveEWayBillNo = serverCompliance?.eWayBillNo ?? tx.eWayBillNo;
    const effectiveEWayBillDate = serverCompliance?.eWayBillDate ?? tx.eWayBillDate;
    const effectiveEWayBillStatus =
        (serverCompliance && serverCompliance.eWayBillStatus !== 'Not Generated'
            ? serverCompliance.eWayBillStatus
            : tx.eWayBillStatus) || 'Not Generated';
    const effectiveEWayCancelReason = serverCompliance?.eWayCancelReasonCode ?? tx.eWayBillCancelReason;
    const effectiveEWayCancelRemarks = serverCompliance?.eWayCancelRemarks ?? tx.eWayBillCancelRemarks;
    const effectiveEWayCancelledAt = serverCompliance?.eWayCancelledAt ?? tx.eWayBillCancelledAt;

    const irnCancelWindow = useMemo(
        () => getCancellationWindowStatus(effectiveAckDate),
        [effectiveAckDate]
    );
    const eWayCancelWindow = useMemo(
        () => getCancellationWindowStatus(effectiveEWayBillDate),
        [effectiveEWayBillDate]
    );

    const complianceErrors = useMemo(() => {
        const list: EInvoiceErrorDetail[] = [];
        if (serverCompliance?.errorHistory?.length) {
            list.push(...serverCompliance.errorHistory);
        } else if (serverCompliance?.lastError) {
            list.push(serverCompliance.lastError);
        }
        if (localError && !list.some(e => e.timestamp === localError.timestamp && e.code === localError.code)) {
            list.unshift(localError);
        }
        return list;
    }, [serverCompliance, localError]);

    const canCancelIrn =
        !!effectiveIrn &&
        (effectiveEInvoiceStatus === 'Generated' || effectiveEInvoiceStatus === 'MockGenerated');
    const canCancelEWay =
        !!effectiveEWayBillNo &&
        (effectiveEWayBillStatus === 'Generated' || effectiveEWayBillStatus === 'MockGenerated');

    // A cancelled invoice keeps this section while a government document still has to be cancelled with it.
    const showCompliance = isGstComplianceDoc && (!isCancelled || !!effectiveIrn || !!effectiveEWayBillNo);

    const handleGenerateEInvoice = async () => {
        if (!eInvoiceEligible) return;
        setIsGeneratingEInvoice(true);
        setLocalError(null);
        const mode = config.preferences.eInvoiceMode ?? 'mock';
        const provider = config.preferences.eInvoiceGspProvider ?? 'generic';
        try {
            // Reserve first: a number issued for a locked bill could not be stored.
            if (!(await updateTransactionCompliance(tx.id, { eInvoiceStatus: 'Pending' }, { skipAudit: true }))) return;
            const result = await generateEInvoice(tx, mode, provider);
            if (result.record) setServerCompliance(result.record);
            await updateTransactionCompliance(
                tx.id,
                {
                    eInvoiceIrn: result.irn,
                    eInvoiceAckNo: result.ackNo,
                    eInvoiceAckDate: result.ackDate,
                    eInvoiceStatus: result.status,
                },
                {
                    skipAudit: mode === 'live',
                    auditDetails: `Generated ${result.status} E-Invoice IRN ${result.irn} (Ack ${result.ackNo}) in mock mode`,
                }
            );
            addToast(result.status === 'MockGenerated'
                ? 'E-Invoice generated in MOCK mode — not filed with the IRP.'
                : 'E-Invoice IRN generated successfully!', result.status === 'MockGenerated' ? 'info' : 'success');
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Unknown error';
            const apiErr = e instanceof ApiError ? e : null;
            if (apiErr?.gspError) {
                setLocalError(apiErr.gspError);
            } else {
                setLocalError({
                    code: apiErr?.errorCode ?? 'EINVOICE_ERROR',
                    message,
                    provider,
                    operation: 'generate_einvoice',
                    timestamp: new Date().toISOString(),
                });
            }
            if (mode === 'live') {
                void fetchComplianceStatus();
            }
            await updateTransactionCompliance(
                tx.id,
                { eInvoiceStatus: 'Failed' },
                {
                    skipAudit: mode === 'live',
                    auditDetails: `Mock E-Invoice generation failed: ${message}`,
                }
            );
            const codePrefix = apiErr?.errorCode ? `[${apiErr.errorCode}] ` : '';
            addToast(`E-Invoice generation failed: ${codePrefix}${message}`, 'error');
        } finally {
            setIsGeneratingEInvoice(false);
        }
    };

    const handleGenerateEWayBill = async () => {
        setIsGeneratingEWayBill(true);
        setLocalError(null);
        const mode = config.preferences.eInvoiceMode ?? 'mock';
        const provider = config.preferences.eInvoiceGspProvider ?? 'generic';
        try {
            // Reserve first: a number issued for a locked bill could not be stored.
            if (!(await updateTransactionCompliance(tx.id, { eWayBillStatus: 'Pending' }, { skipAudit: true }))) return;
            const result = await generateEWayBill(tx, mode, provider);
            if (result.record) setServerCompliance(result.record);
            await updateTransactionCompliance(
                tx.id,
                {
                    eWayBillNo: result.eWayBillNo,
                    eWayBillDate: result.eWayBillDate,
                    eWayBillStatus: result.status,
                },
                {
                    skipAudit: mode === 'live',
                    auditDetails: `Generated ${result.status} E-Way Bill #${result.eWayBillNo} in mock mode`,
                }
            );
            addToast(result.status === 'MockGenerated'
                ? 'E-Way Bill generated in MOCK mode — not filed with the portal.'
                : 'E-Way Bill generated successfully!', result.status === 'MockGenerated' ? 'info' : 'success');
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Unknown error';
            const apiErr = e instanceof ApiError ? e : null;
            if (apiErr?.gspError) {
                setLocalError(apiErr.gspError);
            } else {
                setLocalError({
                    code: apiErr?.errorCode ?? 'EWAYBILL_ERROR',
                    message,
                    provider,
                    operation: 'generate_ewaybill',
                    timestamp: new Date().toISOString(),
                });
            }
            if (mode === 'live') {
                void fetchComplianceStatus();
            }
            await updateTransactionCompliance(
                tx.id,
                { eWayBillStatus: 'Failed' },
                {
                    skipAudit: mode === 'live',
                    auditDetails: `Mock E-Way Bill generation failed: ${message}`,
                }
            );
            const codePrefix = apiErr?.errorCode ? `[${apiErr.errorCode}] ` : '';
            addToast(`E-Way Bill generation failed: ${codePrefix}${message}`, 'error');
        } finally {
            setIsGeneratingEWayBill(false);
        }
    };

    const openCancelDialog = (target: 'irn' | 'eway') => {
        setCancelTarget(target);
        setCancelReasonCode('1');
        setCancelRemarks('');
    };

    const handleConfirmCancel = async () => {
        if (!cancelTarget) return;
        const trimmedRemarks = cancelRemarks.trim();
        if (!trimmedRemarks) {
            addToast('Cancellation remarks are required.', 'error');
            return;
        }

        const isMockDocument =
            cancelTarget === 'irn'
                ? effectiveEInvoiceStatus === 'MockGenerated'
                : effectiveEWayBillStatus === 'MockGenerated';
        // A filed document must be cancelled with the portal even if Settings has
        // since been switched back to mock mode.
        const mode = isMockDocument ? 'mock' : 'live';
        const provider = config.preferences.eInvoiceGspProvider ?? 'generic';

        setIsCancellingCompliance(true);
        setLocalError(null);

        try {
            if (cancelTarget === 'irn') {
                if (!effectiveIrn) throw new Error('No IRN found to cancel.');
                const result = await cancelEInvoice(
                    {
                        transactionId: tx.id,
                        irn: effectiveIrn,
                        ackDate: effectiveAckDate,
                        reasonCode: cancelReasonCode,
                        remarks: trimmedRemarks,
                    },
                    mode,
                    provider
                );
                if (result.record) setServerCompliance(result.record);
                await updateTransactionCompliance(
                    tx.id,
                    {
                        eInvoiceStatus: 'Cancelled',
                        eInvoiceCancelReason: cancelReasonCode,
                        eInvoiceCancelRemarks: trimmedRemarks,
                        eInvoiceCancelledAt: result.cancelDate,
                    },
                    {
                        skipAudit: mode === 'live',
                        auditDetails: `Cancelled mock E-Invoice IRN ${effectiveIrn} (Reason ${cancelReasonCode}: ${trimmedRemarks})`,
                    }
                );
                addToast('E-Invoice IRN cancelled successfully.', 'success');
            } else {
                if (!effectiveEWayBillNo) throw new Error('No E-Way Bill number found to cancel.');
                const result = await cancelEWayBill(
                    {
                        transactionId: tx.id,
                        eWayBillNo: effectiveEWayBillNo,
                        eWayBillDate: effectiveEWayBillDate,
                        reasonCode: cancelReasonCode,
                        remarks: trimmedRemarks,
                    },
                    mode,
                    provider
                );
                if (result.record) setServerCompliance(result.record);
                await updateTransactionCompliance(
                    tx.id,
                    {
                        eWayBillStatus: 'Cancelled',
                        eWayBillCancelReason: cancelReasonCode,
                        eWayBillCancelRemarks: trimmedRemarks,
                        eWayBillCancelledAt: result.cancelDate,
                    },
                    {
                        skipAudit: mode === 'live',
                        auditDetails: `Cancelled mock E-Way Bill #${effectiveEWayBillNo} (Reason ${cancelReasonCode}: ${trimmedRemarks})`,
                    }
                );
                addToast('E-Way Bill cancelled successfully.', 'success');
            }
            setCancelTarget(null);
            setCancelRemarks('');
        } catch (e) {
            const message = e instanceof Error ? e.message : 'Cancellation failed';
            const apiErr = e instanceof ApiError ? e : null;
            if (apiErr?.gspError) {
                setLocalError(apiErr.gspError);
            } else {
                setLocalError({
                    code: apiErr?.errorCode ?? 'CANCEL_ERROR',
                    message,
                    provider,
                    operation: cancelTarget === 'irn' ? 'cancel_einvoice' : 'cancel_ewaybill',
                    timestamp: new Date().toISOString(),
                });
            }
            if (mode === 'live') {
                void fetchComplianceStatus();
            }
            const codePrefix = apiErr?.errorCode ? `[${apiErr.errorCode}] ` : '';
            addToast(`Cancellation failed: ${codePrefix}${message}`, 'error');
        } finally {
            setIsCancellingCompliance(false);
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

            {/* One-click paper size & GST copy override toolbar */}
            <div className="print-hidden px-4 sm:px-6 py-2.5 bg-bg-tertiary/60 border-b border-border-color flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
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
                {showCopySelector && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border-color/60">
                        <div className="flex items-center gap-2">
                            <span className="text-xs font-semibold text-text-secondary uppercase tracking-wide">GST Copy</span>
                            <span className="text-xs text-text-muted hidden sm:inline">
                                (CGST Rule 48)
                            </span>
                        </div>
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label="GST invoice copy selector">
                            {INVOICE_COPY_OPTIONS.map(option => (
                                <button
                                    key={option.id}
                                    type="button"
                                    onClick={() => setSelectedCopyType(option.id)}
                                    title={option.label}
                                    className={`px-2.5 py-1 rounded text-xs font-medium transition ${
                                        selectedCopyType === option.id
                                            ? 'bg-brand-red text-white shadow-sm'
                                            : 'bg-bg-secondary text-text-secondary border border-border-color hover:bg-bg-primary'
                                    }`}
                                    aria-pressed={selectedCopyType === option.id}
                                >
                                    {option.shortLabel}
                                </button>
                            ))}
                        </div>
                    </div>
                )}
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-gray-100/70 print:bg-white print:p-0 print:overflow-visible max-h-[70vh] space-y-4">
                {activeCopyTypes.length > 1 ? (
                    <div id="receipt-content" className="space-y-6 print:space-y-0">
                        {activeCopyTypes.map((copyType, idx) => (
                            <InvoiceTemplateRenderer
                                key={copyType}
                                id={`receipt-content-${copyType}`}
                                document={{ ...invoiceDoc, copyLabel: getInvoiceCopyLabel(copyType) }}
                                firm={firm}
                                template={template}
                                paperSizeOverride={selectedPaperSize}
                                showInternalProfit
                                className={`shadow-sm print:shadow-none ${idx < activeCopyTypes.length - 1 ? 'print:break-after-page' : ''}`}
                            />
                        ))}
                    </div>
                ) : (
                    <InvoiceTemplateRenderer
                        document={
                            activeCopyTypes.length === 1
                                ? { ...invoiceDoc, copyLabel: getInvoiceCopyLabel(activeCopyTypes[0]) }
                                : invoiceDoc
                        }
                        firm={firm}
                        template={template}
                        paperSizeOverride={selectedPaperSize}
                        showInternalProfit
                        className="shadow-sm print:shadow-none"
                    />
                )}

                {/* E-Invoice / E-Way Bill compliance block (screen-only) */}
                {showCompliance && (
                    <div className="p-4 border border-dashed border-gray-300 rounded-lg bg-white text-gray-800 print-hidden space-y-4">
                        <div className="flex items-center justify-between">
                            <p className="font-bold text-xs uppercase text-gray-500">GST Compliance</p>
                            {serverCompliance?.gspProvider && (
                                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-gray-100 text-gray-600">
                                    Ledger synced · {serverCompliance.gspProvider}
                                </span>
                            )}
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                            <div>
                                <p className="font-semibold text-gray-700">E-Invoice (IRN)</p>
                                <p className="text-gray-600">
                                    Status:{' '}
                                    <span className={`font-bold ${
                                        effectiveEInvoiceStatus === 'Cancelled'
                                            ? 'text-red-600'
                                            : effectiveEInvoiceStatus === 'Failed'
                                                ? 'text-red-600'
                                                : effectiveEInvoiceStatus === 'Generated'
                                                    ? 'text-green-700'
                                                    : ''
                                    }`}>
                                        {effectiveEInvoiceStatus}
                                    </span>
                                </p>
                                {effectiveIrn && (
                                    <p className="font-mono text-[10px] break-all mt-1">IRN: {effectiveIrn}</p>
                                )}
                                {effectiveAckNo && (
                                    <p className="text-gray-500">Ack: {effectiveAckNo} ({effectiveAckDate ? new Date(effectiveAckDate).toLocaleString() : ''})</p>
                                )}
                                {canCancelIrn && (
                                    <p className={`mt-1 text-[11px] font-medium ${irnCancelWindow.canCancel ? 'text-indigo-700' : 'text-gray-500'}`}>
                                        {irnCancelWindow.label}
                                    </p>
                                )}
                                {effectiveEInvoiceStatus === 'Cancelled' && (
                                    <div className="mt-1 p-2 rounded bg-red-50 text-red-800 text-[11px]">
                                        <p className="font-semibold">Cancelled{effectiveIrnCancelledAt ? ` on ${new Date(effectiveIrnCancelledAt).toLocaleString()}` : ''}</p>
                                        {effectiveIrnCancelReason && <p>Reason: {getCancelReasonLabel('irn', effectiveIrnCancelReason)}</p>}
                                        {effectiveIrnCancelRemarks && <p>Remarks: {effectiveIrnCancelRemarks}</p>}
                                    </div>
                                )}
                                {effectiveEInvoiceStatus === 'MockGenerated' && (
                                    <p className="text-amber-600 mt-1">MOCK IRN — not filed with the IRP. Configure live GSP in Settings.</p>
                                )}
                                {!eInvoiceEligible && !effectiveIrn && (
                                    <p className="text-gray-400 mt-1">Not applicable (requires Regular GST with customer GSTIN)</p>
                                )}
                                {requiresEInvoice(tx, config.preferences.eInvoiceMandateApplied ?? false) && !effectiveIrn && (
                                    <p className="text-amber-600 mt-1">Required for B2B invoices &amp; credit notes (turnover mandate enabled)</p>
                                )}
                            </div>
                            <div>
                                <p className="font-semibold text-gray-700">E-Way Bill</p>
                                <p className="text-gray-600">
                                    Status:{' '}
                                    <span className={`font-bold ${
                                        effectiveEWayBillStatus === 'Cancelled'
                                            ? 'text-red-600'
                                            : effectiveEWayBillStatus === 'Failed'
                                                ? 'text-red-600'
                                                : effectiveEWayBillStatus === 'Generated'
                                                    ? 'text-green-700'
                                                    : ''
                                    }`}>
                                        {effectiveEWayBillStatus}
                                    </span>
                                </p>
                                {effectiveEWayBillNo && (
                                    <p className="font-mono mt-1">No: {effectiveEWayBillNo}</p>
                                )}
                                {effectiveEWayBillDate && (
                                    <p className="text-gray-500">Issued: {new Date(effectiveEWayBillDate).toLocaleString()}</p>
                                )}
                                {canCancelEWay && (
                                    <p className={`mt-1 text-[11px] font-medium ${eWayCancelWindow.canCancel ? 'text-purple-700' : 'text-gray-500'}`}>
                                        {eWayCancelWindow.label}
                                    </p>
                                )}
                                {effectiveEWayBillStatus === 'Cancelled' && (
                                    <div className="mt-1 p-2 rounded bg-red-50 text-red-800 text-[11px]">
                                        <p className="font-semibold">Cancelled{effectiveEWayCancelledAt ? ` on ${new Date(effectiveEWayCancelledAt).toLocaleString()}` : ''}</p>
                                        {effectiveEWayCancelReason && <p>Reason: {getCancelReasonLabel('eway', effectiveEWayCancelReason)}</p>}
                                        {effectiveEWayCancelRemarks && <p>Remarks: {effectiveEWayCancelRemarks}</p>}
                                    </div>
                                )}
                                {effectiveEWayBillStatus === 'MockGenerated' && (
                                    <p className="text-amber-600 mt-1">MOCK E-Way Bill — not filed with the portal. Configure live GSP in Settings.</p>
                                )}
                                {requiresEWayBill(tx) && !effectiveEWayBillNo && (
                                    <p className="text-amber-600 mt-1">Required for goods movement ≥ ₹50,000 or interstate transport</p>
                                )}
                            </div>
                        </div>

                        {cancelTarget && (
                            <div className="p-3 rounded-lg border border-red-200 bg-red-50/70 space-y-3 text-xs">
                                <div className="flex items-center justify-between">
                                    <p className="font-bold text-red-800">
                                        {cancelTarget === 'irn' ? 'Cancel E-Invoice (IRN)' : 'Cancel E-Way Bill'}
                                    </p>
                                    <span className="text-[11px] font-medium text-red-700">
                                        {cancelTarget === 'irn' ? irnCancelWindow.label : eWayCancelWindow.label}
                                    </span>
                                </div>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block font-medium text-gray-700 mb-1">NIC Reason Code</label>
                                        <select
                                            value={cancelReasonCode}
                                            onChange={e => setCancelReasonCode(e.target.value)}
                                            className="w-full rounded border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-800"
                                        >
                                            {(cancelTarget === 'irn' ? IRN_CANCEL_REASONS : EWAY_BILL_CANCEL_REASONS).map(r => (
                                                <option key={r.code} value={r.code}>{r.label}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block font-medium text-gray-700 mb-1">Remarks (mandatory)</label>
                                        <input
                                            type="text"
                                            maxLength={100}
                                            value={cancelRemarks}
                                            onChange={e => setCancelRemarks(e.target.value)}
                                            placeholder="e.g. Wrong GSTIN entered on invoice"
                                            className="w-full rounded border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-800"
                                        />
                                    </div>
                                </div>
                                <div className="flex justify-end gap-2">
                                    <button
                                        type="button"
                                        onClick={() => setCancelTarget(null)}
                                        disabled={isCancellingCompliance}
                                        className="px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
                                    >
                                        Back
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleConfirmCancel}
                                        disabled={isCancellingCompliance || !cancelRemarks.trim()}
                                        className="px-3 py-1.5 rounded bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                                    >
                                        {isCancellingCompliance ? 'Cancelling…' : 'Confirm Cancellation'}
                                    </button>
                                </div>
                            </div>
                        )}

                        {complianceErrors.length > 0 && (
                            <div className="p-3 rounded-lg border border-amber-200 bg-amber-50/70 space-y-2 text-xs">
                                <p className="font-bold text-amber-900 uppercase text-[11px]">
                                    NIC / GSP Rejection & Error History ({complianceErrors.length})
                                </p>
                                <ul className="space-y-1.5 max-h-36 overflow-y-auto">
                                    {complianceErrors.map((err, idx) => (
                                        <li key={`${err.timestamp}-${err.code}-${idx}`} className="border-b border-amber-200/70 last:border-b-0 pb-1 last:pb-0">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <span className="font-mono font-bold px-1.5 py-0.5 rounded bg-red-100 text-red-800 text-[10px]">
                                                    {err.code}
                                                </span>
                                                <span className="text-gray-800 font-medium">{err.message}</span>
                                            </div>
                                            <p className="text-[10px] text-gray-500 mt-0.5">
                                                {err.provider ? `${err.provider} · ` : ''}
                                                {err.operation ? `${err.operation} · ` : ''}
                                                {new Date(err.timestamp).toLocaleString()}
                                            </p>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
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
                        <>
                        <span className="inline-flex items-center px-3 py-1.5 rounded-lg bg-red-100 text-red-700 text-xs font-bold uppercase tracking-wide">
                            Cancelled Invoice (Read-Only)
                        </span>
                        {canCancelIrn && (
                            <button
                                type="button"
                                onClick={() => openCancelDialog('irn')}
                                disabled={isCancellingCompliance || !irnCancelWindow.canCancel}
                                title={irnCancelWindow.label}
                                className="btn-sm btn-danger disabled:opacity-50"
                            >
                                Cancel E-Invoice
                            </button>
                        )}
                        {canCancelEWay && (
                            <button
                                type="button"
                                onClick={() => openCancelDialog('eway')}
                                disabled={isCancellingCompliance || !eWayCancelWindow.canCancel}
                                title={eWayCancelWindow.label}
                                className="btn-sm btn-danger disabled:opacity-50"
                            >
                                Cancel E-Way Bill
                            </button>
                        )}
                        </>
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
                            {userRole === 'admin' && isGstComplianceDoc && (
                                <>
                                    <button
                                        type="button"
                                        onClick={handleGenerateEInvoice}
                                        disabled={!eInvoiceEligible || isGeneratingEInvoice || effectiveEInvoiceStatus === 'Generated'}
                                        title={!eInvoiceEligible ? 'E-Invoice is only available for Regular GST B2B sales and returns with a valid customer GSTIN' : undefined}
                                        className="btn-sm btn-indigo disabled:opacity-50"
                                    >
                                        {isGeneratingEInvoice
                                            ? 'Generating IRN...'
                                            : effectiveEInvoiceStatus === 'Generated'
                                                ? 'IRN Generated'
                                                : effectiveEInvoiceStatus === 'MockGenerated'
                                                    ? 'Mock IRN Generated'
                                                    : 'Generate E-Invoice'}
                                    </button>
                                    {canCancelIrn && (
                                        <button
                                            type="button"
                                            onClick={() => openCancelDialog('irn')}
                                            disabled={isCancellingCompliance || !irnCancelWindow.canCancel}
                                            title={irnCancelWindow.label}
                                            className="btn-sm btn-danger disabled:opacity-50"
                                        >
                                            Cancel E-Invoice
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        onClick={handleGenerateEWayBill}
                                        disabled={isGeneratingEWayBill || effectiveEWayBillStatus === 'Generated'}
                                        className="btn-sm btn-purple disabled:opacity-50"
                                    >
                                        {isGeneratingEWayBill
                                            ? 'Generating...'
                                            : effectiveEWayBillStatus === 'Generated'
                                                ? 'E-Way Generated'
                                                : effectiveEWayBillStatus === 'MockGenerated'
                                                    ? 'Mock E-Way Generated'
                                                    : 'Generate E-Way Bill'}
                                    </button>
                                    {canCancelEWay && (
                                        <button
                                            type="button"
                                            onClick={() => openCancelDialog('eway')}
                                            disabled={isCancellingCompliance || !eWayCancelWindow.canCancel}
                                            title={eWayCancelWindow.label}
                                            className="btn-sm btn-danger disabled:opacity-50"
                                        >
                                            Cancel E-Way Bill
                                        </button>
                                    )}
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
