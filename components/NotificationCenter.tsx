import React, { useState } from 'react';
import { useNotifications } from '../context/NotificationContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { Page } from '../types.ts';
import { computeTransactionBalanceDue } from '../utils/transactionStatus.ts';
import { IconX, IconBell, IconClock } from './icons.tsx';
import { requestViewReceipt } from '../utils/pageActions.ts';
import {
    buildCustomerKey,
    formatRelativeReminderTime,
    getLatestReminderForCustomer,
    getLatestReminderForTransaction,
    isWithinCooldown,
} from '../utils/reminderLogs.ts';
import {
    mergeWhatsAppTemplates,
    openWhatsApp,
    renderWhatsAppTemplate,
} from '../utils/whatsappShare.ts';
import { buildUpiPayLink } from '../utils/upiQr.ts';

interface NotificationCenterProps {
    onNavigate?: (page: Page) => void;
}

export const NotificationCenter: React.FC<NotificationCenterProps> = ({ onNavigate }) => {
    const { notifications, unreadCount, markAsRead, markAllRead, dismissNotification } = useNotifications();
    const { transactions, reminderLogs, logReminder } = useAppData();
    const { config, defaultFirm } = useConfig();
    const { addToast } = useToast();
    const [isOpen, setIsOpen] = useState(false);
    const [confirmCooldownId, setConfirmCooldownId] = useState<string | null>(null);

    const typeIcon = (type: string) => {
        switch (type) {
            case 'overdue': return '🔴';
            case 'due_reminder': return '🔔';
            case 'low_stock': return '📦';
            default: return 'ℹ️';
        }
    };

    const handleRemindClick = (e: React.MouseEvent, notificationId: string, referenceId?: string) => {
        e.stopPropagation();
        if (!referenceId) return;
        const tx = transactions.find(t => t.id === referenceId);
        if (!tx) {
            addToast('Could not find linked invoice for this reminder.', 'error');
            return;
        }
        // Alerts outlive the debt: never ask again for a bill since paid, returned or voided.
        const amountDue = computeTransactionBalanceDue(tx);
        if (amountDue <= 0) {
            markAsRead(notificationId);
            addToast('Nothing is due on this invoice any more.', 'info');
            return;
        }
        const customerId = buildCustomerKey(tx.customerName, tx.customerPhone);
        const latestReminder =
            getLatestReminderForTransaction(reminderLogs, tx.id) ||
            getLatestReminderForCustomer(reminderLogs, customerId);
        const inCooldown = isWithinCooldown(latestReminder);

        if (inCooldown && confirmCooldownId !== notificationId) {
            setConfirmCooldownId(notificationId);
            addToast(
                `Reminded ${formatRelativeReminderTime(latestReminder!.sentAt)} — click "Send Anyway" to message again.`,
                'warning'
            );
            return;
        }

        const firm = config.firms.find(f => f.id === tx.firmId) || defaultFirm;
        const currency = firm?.financials.currencySymbol || '₹';
        const dueDateMs = Date.parse(tx.paymentDueDate || tx.date);
        const overdueDays = Number.isFinite(dueDateMs) && Date.now() > dueDateMs
            ? Math.floor((Date.now() - dueDateMs) / 86400000)
            : 0;

        const templates = mergeWhatsAppTemplates(config.preferences.whatsappTemplates);
        const upiLink = buildUpiPayLink({
            upiId: firm?.financials.upiId,
            payeeName: firm?.shopDetails.name || 'SalEdge',
            amount: amountDue,
            note: `Invoice ${tx.invoiceNumber || tx.id}`,
        });

        const message = renderWhatsAppTemplate(templates.paymentReminder, {
            customerName: tx.customerName,
            shopName: firm?.shopDetails.name || 'SalEdge',
            shopPhone: firm?.shopDetails.phone || '',
            invoiceNumber: tx.invoiceNumber || tx.id,
            date: new Date(tx.date).toLocaleDateString('en-IN'),
            dueDate: tx.paymentDueDate ? new Date(tx.paymentDueDate).toLocaleDateString('en-IN') : new Date(tx.date).toLocaleDateString('en-IN'),
            totalAmount: `${currency}${tx.total.toFixed(2)}`,
            amountDue: `${currency}${amountDue.toFixed(2)}`,
            overdueDays: overdueDays > 0 ? `${overdueDays} day${overdueDays === 1 ? '' : 's'} overdue` : 'Due now',
            upiLink,
        });

        // Synchronous user-click launch for popup/webview compatibility
        openWhatsApp(tx.customerPhone, message);
        logReminder({
            customerId,
            transactionId: tx.id,
            amountDue,
            channel: 'whatsapp',
        });
        markAsRead(notificationId);
        setConfirmCooldownId(null);
        addToast('WhatsApp launched and reminder logged (delivery not confirmed).', 'success');
    };

    return (
        <div className="relative">
            <button
                onClick={() => setIsOpen(!isOpen)}
                className="btn-icon relative"
                title="Notifications"
                aria-label={`Notifications${unreadCount > 0 ? `, ${unreadCount} unread` : ''}`}
            >
                <IconBell className="h-5 w-5" />
                {unreadCount > 0 && (
                    <span className="absolute -top-0.5 -right-0.5 bg-red-600 text-white text-[10px] font-bold w-4 h-4 rounded-full flex items-center justify-center">
                        {unreadCount > 9 ? '9+' : unreadCount}
                    </span>
                )}
            </button>

            {isOpen && (
                <>
                    <div className="fixed inset-0 z-40" onClick={() => setIsOpen(false)} />
                    <div className="absolute right-0 top-full mt-2 w-80 sm:w-96 max-h-96 overflow-y-auto bg-bg-secondary border border-border-color rounded-xl shadow-2xl z-50 animate-slide-up">
                        <div className="flex justify-between items-center p-3 border-b border-border-color sticky top-0 bg-bg-secondary">
                            <h3 className="font-bold text-text-primary text-sm">Notifications</h3>
                            <div className="flex gap-2">
                                {unreadCount > 0 && (
                                    <button onClick={markAllRead} className="btn-link text-xs">Mark all read</button>
                                )}
                                <button onClick={() => setIsOpen(false)} className="p-1 hover:bg-bg-tertiary rounded"><IconX className="h-4 w-4" /></button>
                            </div>
                        </div>
                        {notifications.length === 0 ? (
                            <p className="p-4 text-sm text-text-muted text-center">No notifications</p>
                        ) : (
                            <ul className="divide-y divide-border-color">
                                {notifications.map(n => {
                                    const isReceivableAlert = (n.type === 'overdue' || n.type === 'due_reminder') && Boolean(n.referenceId);
                                    const linkedTx = isReceivableAlert ? transactions.find(t => t.id === n.referenceId) : undefined;
                                    const latestReminder = linkedTx
                                        ? (getLatestReminderForTransaction(reminderLogs, linkedTx.id) ||
                                           getLatestReminderForCustomer(reminderLogs, buildCustomerKey(linkedTx.customerName, linkedTx.customerPhone)))
                                        : undefined;
                                    const inCooldown = isWithinCooldown(latestReminder);
                                    const isConfirming = confirmCooldownId === n.id;

                                    return (
                                        <li
                                            key={n.id}
                                            className={`p-3 text-sm cursor-pointer hover:bg-bg-tertiary ${!n.read ? 'bg-blue-50/50 dark:bg-blue-900/10' : ''}`}
                                            onClick={() => {
                                                markAsRead(n.id);
                                                if (isReceivableAlert && n.referenceId) {
                                                    requestViewReceipt(n.referenceId);
                                                }
                                                if (n.linkPage && onNavigate) {
                                                    onNavigate(n.linkPage);
                                                    setIsOpen(false);
                                                }
                                            }}
                                        >
                                            <div className="flex justify-between items-start gap-2">
                                                <div className="flex gap-2 min-w-0 flex-1">
                                                    <span>{typeIcon(n.type)}</span>
                                                    <div className="min-w-0 flex-1">
                                                        <p className={`font-medium text-text-primary ${!n.read ? 'font-bold' : ''}`}>{n.title}</p>
                                                        <p className="text-xs text-text-muted mt-0.5">{n.message}</p>
                                                        <div className="flex flex-wrap items-center justify-between gap-2 mt-1.5">
                                                            <p className="text-[10px] text-text-muted">{new Date(n.date).toLocaleString()}</p>
                                                            {linkedTx && computeTransactionBalanceDue(linkedTx) > 0 && (
                                                                <div className="flex items-center gap-1.5">
                                                                    {latestReminder && (
                                                                        <span
                                                                            className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                                                                                inCooldown
                                                                                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                                                                    : 'bg-bg-tertiary text-text-muted'
                                                                            }`}
                                                                        >
                                                                            <IconClock className="h-2.5 w-2.5" />
                                                                            {formatRelativeReminderTime(latestReminder.sentAt)}
                                                                        </span>
                                                                    )}
                                                                    <button
                                                                        type="button"
                                                                        onClick={e => handleRemindClick(e, n.id, n.referenceId)}
                                                                        className={`px-2 py-0.5 rounded text-[11px] font-semibold transition ${
                                                                            isConfirming
                                                                                ? 'bg-amber-500 text-white hover:bg-amber-600'
                                                                                : 'bg-emerald-600 text-white hover:bg-emerald-700'
                                                                        }`}
                                                                    >
                                                                        {isConfirming ? 'Send Anyway' : 'Remind'}
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    </div>
                                                </div>
                                                <button
                                                    onClick={(e) => { e.stopPropagation(); dismissNotification(n.id); }}
                                                    className="text-text-muted hover:text-red-500 text-xs"
                                                >✕</button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </>
            )}
        </div>
    );
};
