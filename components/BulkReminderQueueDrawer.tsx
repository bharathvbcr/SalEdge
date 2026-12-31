import React, { useMemo, useState } from 'react';
import { Customer, Firm, ReminderLog, Transaction, WhatsAppTemplatesConfig } from '../types.ts';
import { IconX, IconAlertTriangle, IconClock } from './icons.tsx';
import {
    mergeWhatsAppTemplates,
    normalizeIndianPhone,
    openWhatsApp,
    renderWhatsAppTemplate,
} from '../utils/whatsappShare.ts';
import { useOverlayDialog } from '../hooks/useOverlayDialog.ts';
import { buildUpiPayLink } from '../utils/upiQr.ts';
import {
    CustomerOverdueMeta,
    formatRelativeReminderTime,
    buildCustomerKey,
    getLatestReminderForCustomer,
    isWithinCooldown,
} from '../utils/reminderLogs.ts';

export interface QueueCustomerEntry {
    customer: Customer;
    meta: CustomerOverdueMeta;
}

interface BulkReminderQueueDrawerProps {
    queue: QueueCustomerEntry[];
    reminderLogs: ReminderLog[];
    templates?: WhatsAppTemplatesConfig;
    firm?: Firm;
    transactions: Transaction[];
    onLogReminder: (entry: {
        customerId: string;
        transactionId?: string;
        amountDue: number;
        channel: 'whatsapp';
    }) => void;
    onClose: () => void;
}

export const BulkReminderQueueDrawer: React.FC<BulkReminderQueueDrawerProps> = ({
    queue,
    reminderLogs,
    templates,
    firm,
    onLogReminder,
    onClose,
}) => {
    const { dialogProps } = useOverlayDialog<HTMLDivElement>({
        isOpen: true,
        onClose,
        ariaLabel: 'Bulk Overdue Reminder Queue',
    });
    const [skipRecent, setSkipRecent] = useState(false);
    const [skipMissingPhone, setSkipMissingPhone] = useState(false);
    const [currentIndex, setCurrentIndex] = useState(0);
    const [sentIds, setSentIds] = useState<string[]>([]);
    const [skippedIds, setSkippedIds] = useState<string[]>([]);

    const mergedTemplates = useMemo(() => mergeWhatsAppTemplates(templates), [templates]);
    const currency = firm?.financials.currencySymbol || '₹';
    const shopName = firm?.shopDetails.name || 'SalEdge';
    const shopPhone = firm?.shopDetails.phone || '';

    const activeQueue = useMemo(() => {
        const sentSet = new Set(sentIds);
        const skippedSet = new Set(skippedIds);
        return queue.filter(item => {
            // Always keep items already processed in this session in place for accurate counters,
            // only filter upcoming unprocessed items when toggles are enabled.
            if (sentSet.has(item.customer.id) || skippedSet.has(item.customer.id)) return true;
            if (skipMissingPhone && !normalizeIndianPhone(item.customer.phone)) return false;
            if (skipRecent) {
                const latest = getLatestReminderForCustomer(reminderLogs, item.customer.id, buildCustomerKey(item.customer.name, item.customer.phone));
                if (isWithinCooldown(latest)) return false;
            }
            return true;
        });
    }, [queue, skipRecent, skipMissingPhone, reminderLogs, sentIds, skippedIds]);

    const safeIndex = Math.min(currentIndex, activeQueue.length);
    const currentItem = safeIndex < activeQueue.length ? activeQueue[safeIndex] : null;
    const isComplete = activeQueue.length === 0 || safeIndex >= activeQueue.length;

    const currentLatestReminder = currentItem
        ? getLatestReminderForCustomer(reminderLogs, currentItem.customer.id, buildCustomerKey(currentItem.customer.name, currentItem.customer.phone))
        : undefined;
    const currentInCooldown = isWithinCooldown(currentLatestReminder);
    const currentHasPhone = currentItem ? Boolean(normalizeIndianPhone(currentItem.customer.phone)) : false;

    const renderedMessage = useMemo(() => {
        if (!currentItem) return '';
        const { customer, meta } = currentItem;
        const upiLink = buildUpiPayLink({
            upiId: firm?.financials.upiId,
            payeeName: shopName,
            amount: customer.totalDue,
            note: meta.oldestInvoiceNumber ? `Due ${meta.oldestInvoiceNumber}` : `Payment Due - ${customer.name}`,
            isQuotation: false,
        });
        return renderWhatsAppTemplate(mergedTemplates.paymentReminder, {
            customerName: customer.name,
            shopName,
            shopPhone,
            invoiceNumber: meta.oldestInvoiceNumber || 'Account Balance',
            date: new Date().toLocaleDateString('en-IN'),
            dueDate: meta.oldestDueDate ? new Date(meta.oldestDueDate).toLocaleDateString('en-IN') : 'Due',
            amountDue: `${currency}${customer.totalDue.toFixed(2)}`,
            totalAmount: `${currency}${customer.totalDue.toFixed(2)}`,
            overdueDays: meta.overdueDays > 0 ? `${meta.overdueDays} day${meta.overdueDays === 1 ? '' : 's'} overdue` : 'Due now',
            upiLink,
        });
    }, [currentItem, firm?.financials.upiId, shopName, shopPhone, currency, mergedTemplates.paymentReminder]);

    // Synchronous user click handler so browsers and Tauri webviews never block the wa.me popup.
    const handleSendAndNext = () => {
        if (!currentItem || !currentHasPhone) return;
        openWhatsApp(currentItem.customer.phone, renderedMessage);
        onLogReminder({
            customerId: currentItem.customer.id,
            transactionId: currentItem.meta.oldestDueTransactionId,
            amountDue: currentItem.customer.totalDue,
            channel: 'whatsapp',
        });
        setSentIds(prev => (prev.includes(currentItem.customer.id) ? prev : [...prev, currentItem.customer.id]));
        setCurrentIndex(prev => prev + 1);
    };

    const handleSkip = () => {
        if (!currentItem) return;
        setSkippedIds(prev => (prev.includes(currentItem.customer.id) ? prev : [...prev, currentItem.customer.id]));
        setCurrentIndex(prev => prev + 1);
    };

    return (
        <div className="fixed inset-0 z-[115] flex justify-end">
            <div className="absolute inset-0 bg-black/50 backdrop-blur-[1px]" onClick={onClose} />
            <div
                {...dialogProps}
                className="relative w-full max-w-lg bg-bg-secondary border-l border-border-color h-full flex flex-col shadow-2xl"
            >
                {/* Header */}
                <div className="p-4 border-b border-border-color flex items-center justify-between gap-3">
                    <div>
                        <h2 className="text-lg font-bold text-text-primary">Bulk Reminder Queue</h2>
                        <p className="text-xs text-text-muted">
                            Step through overdue accounts one click at a time
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1.5 rounded-lg hover:bg-bg-tertiary text-text-muted"
                        aria-label="Close bulk reminder queue"
                    >
                        <IconX className="h-5 w-5" />
                    </button>
                </div>

                {/* Progress & Filter Toggles */}
                <div className="px-4 py-3 bg-bg-tertiary/60 border-b border-border-color space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-text-primary">
                            {isComplete
                                ? `Finished (${activeQueue.length} total)`
                                : `Customer ${safeIndex + 1} of ${activeQueue.length}`}
                        </span>
                        <div className="flex items-center gap-3">
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                Sent: {sentIds.length}
                            </span>
                            <span className="text-text-muted font-medium">
                                Skipped: {skippedIds.length}
                            </span>
                        </div>
                    </div>
                    <div className="w-full h-1.5 bg-bg-primary rounded-full overflow-hidden">
                        <div
                            className="h-full bg-emerald-500 transition-all duration-300"
                            style={{
                                width: `${activeQueue.length > 0 ? Math.min(100, Math.round((safeIndex / activeQueue.length) * 100)) : 100}%`,
                            }}
                        />
                    </div>
                    <div className="flex flex-wrap gap-3 pt-1">
                        <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
                            <input
                                type="checkbox"
                                checked={skipRecent}
                                onChange={e => setSkipRecent(e.target.checked)}
                                className="rounded border-border-color text-brand-red focus:ring-brand-red"
                            />
                            Skip reminded &lt;24h
                        </label>
                        <label className="inline-flex items-center gap-1.5 text-xs text-text-secondary cursor-pointer">
                            <input
                                type="checkbox"
                                checked={skipMissingPhone}
                                onChange={e => setSkipMissingPhone(e.target.checked)}
                                className="rounded border-border-color text-brand-red focus:ring-brand-red"
                            />
                            Skip missing phone
                        </label>
                    </div>
                </div>

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-4 space-y-4">
                    {/* Disclaimer */}
                    <div className="p-2.5 rounded-lg bg-blue-500/10 border border-blue-500/20 text-xs text-text-secondary">
                        <strong>Note:</strong> Sent status reflects launching WhatsApp from SalEdge, not confirmed message delivery.
                    </div>

                    {isComplete ? (
                        <div className="p-6 rounded-xl bg-bg-tertiary border border-border-color text-center space-y-3">
                            <p className="text-base font-bold text-text-primary">
                                {activeQueue.length === 0 ? 'No Customers Match Queue Filters' : 'Queue Complete!'}
                            </p>
                            <p className="text-sm text-text-muted">
                                {sentIds.length} reminder{sentIds.length === 1 ? '' : 's'} launched via WhatsApp, {skippedIds.length} skipped.
                            </p>
                            <div className="pt-2 flex justify-center gap-2">
                                {activeQueue.length > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setCurrentIndex(0);
                                            setSentIds([]);
                                            setSkippedIds([]);
                                        }}
                                        className="btn-secondary btn-sm"
                                    >
                                        Restart Queue
                                    </button>
                                )}
                                <button type="button" onClick={onClose} className="btn-primary btn-sm">
                                    Done
                                </button>
                            </div>
                        </div>
                    ) : currentItem && (
                        <>
                            {/* Current customer summary card */}
                            <div className="p-4 rounded-xl bg-bg-primary border border-border-color space-y-3">
                                <div className="flex items-start justify-between gap-2">
                                    <div>
                                        <h3 className="text-base font-bold text-text-primary">
                                            {currentItem.customer.name}
                                        </h3>
                                        <p className="text-xs font-mono text-text-muted mt-0.5">
                                            {currentItem.customer.phone || 'No phone number'}
                                        </p>
                                    </div>
                                    <div className="text-right">
                                        <p className="text-xs text-text-muted">Amount Due</p>
                                        <p className="text-lg font-bold text-negative">
                                            {currency}{currentItem.customer.totalDue.toLocaleString('en-IN')}
                                        </p>
                                    </div>
                                </div>

                                <div className="flex flex-wrap gap-2 text-xs">
                                    {currentItem.meta.overdueDays > 0 ? (
                                        <span className="px-2 py-0.5 rounded-full bg-red-500/15 text-red-600 dark:text-red-400 font-semibold">
                                            {currentItem.meta.overdueDays}d overdue
                                        </span>
                                    ) : (
                                        <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-semibold">
                                            Payment Due
                                        </span>
                                    )}
                                    {currentItem.meta.oldestInvoiceNumber && (
                                        <span className="px-2 py-0.5 rounded-full bg-bg-tertiary text-text-secondary font-mono">
                                            #{currentItem.meta.oldestInvoiceNumber}
                                        </span>
                                    )}
                                    {currentLatestReminder ? (
                                        <span
                                            className={`px-2 py-0.5 rounded-full inline-flex items-center gap-1 font-medium ${
                                                currentInCooldown
                                                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                                    : 'bg-bg-tertiary text-text-muted'
                                            }`}
                                        >
                                            <IconClock className="h-3 w-3" />
                                            Last reminded {formatRelativeReminderTime(currentLatestReminder.sentAt)}
                                        </span>
                                    ) : (
                                        <span className="px-2 py-0.5 rounded-full bg-bg-tertiary text-text-muted">
                                            Never reminded
                                        </span>
                                    )}
                                </div>

                                {currentInCooldown && (
                                    <div className="p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
                                        <IconAlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                                        <span>
                                            This customer was already reminded {formatRelativeReminderTime(currentLatestReminder!.sentAt)} (within 24h cooldown). You can Skip or send again.
                                        </span>
                                    </div>
                                )}

                                {!currentHasPhone && (
                                    <div className="p-2.5 rounded-lg bg-red-500/15 border border-red-500/30 flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
                                        <IconAlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                                        <span>
                                            Missing or invalid phone number. Skip this customer to continue the queue.
                                        </span>
                                    </div>
                                )}
                            </div>

                            {/* Live Message Preview */}
                            <div>
                                <p className="text-xs font-semibold uppercase tracking-wider text-text-muted mb-1.5">
                                    Message Preview
                                </p>
                                <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30">
                                    <pre className="whitespace-pre-wrap font-sans text-xs text-text-primary leading-relaxed break-words">
                                        {renderedMessage}
                                    </pre>
                                </div>
                            </div>

                            {/* Up Next preview list */}
                            {safeIndex + 1 < activeQueue.length && (
                                <div>
                                    <p className="text-xs font-semibold uppercase tracking-wider text-text-muted mb-1.5">
                                        Up Next ({activeQueue.length - safeIndex - 1})
                                    </p>
                                    <ul className="divide-y divide-border-color rounded-lg border border-border-color bg-bg-primary">
                                        {activeQueue.slice(safeIndex + 1, safeIndex + 5).map(entry => (
                                            <li key={entry.customer.id} className="px-3 py-2 flex items-center justify-between text-xs">
                                                <div className="truncate pr-2">
                                                    <span className="font-medium text-text-primary">{entry.customer.name}</span>
                                                    {entry.meta.overdueDays > 0 && (
                                                        <span className="ml-2 text-red-500 font-semibold">{entry.meta.overdueDays}d</span>
                                                    )}
                                                </div>
                                                <span className="font-mono font-semibold text-text-secondary">
                                                    {currency}{entry.customer.totalDue.toLocaleString('en-IN')}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </>
                    )}
                </div>

                {/* Footer Actions */}
                {!isComplete && currentItem && (
                    <div className="p-4 border-t border-border-color bg-bg-secondary flex items-center justify-between gap-3">
                        <button
                            type="button"
                            onClick={handleSkip}
                            className="btn-secondary"
                        >
                            Skip
                        </button>
                        <button
                            type="button"
                            onClick={handleSendAndNext}
                            disabled={!currentHasPhone}
                            className="btn-success flex-1 disabled:opacity-50"
                        >
                            {currentInCooldown ? 'Send Anyway & Next' : 'Send & Next'}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};
