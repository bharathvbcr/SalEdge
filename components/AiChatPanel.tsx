import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAppData } from '../context/AppDataContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import type { AiChatAction, AiChatMessage, Page } from '../types.ts';
import { aiChat } from '../utils/api.ts';
import { buildAiActionContext } from '../utils/aiActionContext.ts';
import { type AiActionDeps, resolveParty } from '../utils/aiActions.ts';
import { REPORT_PERIOD_LABELS, toDateKey, type ReportPeriod } from '../utils/reportPeriods.ts';
import { clearAiChatDraft, loadAiChatDraft, saveAiChatDraft } from '../utils/offlineDraftStore.ts';
import { AiActionCard } from './AiActionCard.tsx';
import { LoadingSpinner } from './LoadingSpinner.tsx';
import { IconSparkles, IconX } from './icons.tsx';
import { useOverlayDialog } from '../hooks/useOverlayDialog.ts';

const SUGGESTED_QUESTIONS = [
    'Log ₹5000 rent expense in cash',
    'Pay supplier ₹10000 by UPI',
    'Show low stock batteries',
    'Open reports for this month',
    'How are sales this month?',
];

type ActionStatus = 'pending' | 'done' | 'dismissed';

interface PanelChatMessage extends AiChatMessage {
    id: string;
    status?: 'sent' | 'failed';
    errorMessage?: string;
}

interface AiChatPanelProps {
    onNavigate: (page: Page) => void;
}

function makeMessageId(): string {
    return `MSG-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export const AiChatPanel: React.FC<AiChatPanelProps> = ({ onNavigate }) => {
    const { userRole } = useAuth();
    const { config } = useConfig();
    const { transactions, expenses, purchases, paymentVouchers, addExpense, addPaymentVoucher } = useAppData();
    const { suppliers, customers } = useMasterData();
    const aiSettings = config.preferences.aiSettings;

    const [isOpen, setIsOpen] = useState(false);
    const closeChat = useCallback(() => setIsOpen(false), []);
    const { dialogProps } = useOverlayDialog<HTMLDivElement>({
        isOpen,
        onClose: closeChat,
        ariaLabel: 'AI Assistant',
        lockScroll: false,
    });
    const [messages, setMessages] = useState<PanelChatMessage[]>([]);
    const [input, setInput] = useState<string>(() => loadAiChatDraft());
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [actionStatuses, setActionStatuses] = useState<Record<string, ActionStatus>>({});
    const [selectedPeriod, setSelectedPeriod] = useState<ReportPeriod | null>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const chatInputId = useId();

    const isAdmin = userRole === 'admin';
    const aiEnabled = isAdmin && (aiSettings?.enabled ?? false);
    const activePeriod: ReportPeriod = selectedPeriod ?? config.preferences.defaultDashboardView ?? 'last30';
    const currencySymbol = config.firms.find(f => f.id === config.preferences.defaultFirmId)?.financials.currencySymbol || '₹';

    useEffect(() => {
        saveAiChatDraft(input);
    }, [input]);

    const actionContext = useMemo(
        () => (aiEnabled && isOpen
            ? buildAiActionContext(
                userRole ?? 'admin',
                config.preferences.defaultFirmId,
                transactions,
                expenses,
                purchases,
                paymentVouchers,
                suppliers,
            )
            : null),
        [aiEnabled, isOpen, userRole, config.preferences.defaultFirmId, transactions, expenses, purchases, paymentVouchers, suppliers],
    );

    const actionDeps: AiActionDeps = useMemo(() => ({
        onNavigate,
        defaultFirmId: config.preferences.defaultFirmId,
        suppliers,
        customers,
        transactions,
        addExpense,
        addPaymentVoucher: voucher => Boolean(addPaymentVoucher(voucher)),
    }), [onNavigate, config.preferences.defaultFirmId, suppliers, customers, transactions, addExpense, addPaymentVoucher]);

    const getActionWarning = useCallback((action: AiChatAction): string | undefined => {
        if (action.type !== 'add_payment_voucher') return undefined;
        const resolution = resolveParty(action.partyType, action.partyName, suppliers, transactions, action.partyId, customers);
        if (resolution.status === 'none') {
            return `Could not match ${action.partyType.toLowerCase()} "${action.partyName}". Use "Edit in Banking" to pick the party.`;
        }
        return undefined;
    }, [suppliers, transactions, customers]);

    const sendMessage = useCallback(async (text: string, retryMessageId?: string) => {
        const trimmed = text.trim();
        if (!aiSettings?.enabled || !trimmed || loading || !actionContext) return;

        const targetId = retryMessageId ?? makeMessageId();
        const historyForApi: AiChatMessage[] = messages
            .filter(m => m.id !== targetId && m.status !== 'failed')
            .map(({ role, content }) => ({ role, content }));
        historyForApi.push({ role: 'user', content: trimmed });

        if (retryMessageId) {
            setMessages(prev =>
                prev.map(m => (m.id === retryMessageId ? { ...m, status: 'sent', errorMessage: undefined } : m)),
            );
        } else {
            const userMessage: PanelChatMessage = { id: targetId, role: 'user', content: trimmed, status: 'sent' };
            setMessages(prev => [...prev, userMessage]);
            setInput('');
            clearAiChatDraft();
        }

        setLoading(true);
        setError(null);

        try {
            const result = await aiChat({
                aiSettings,
                messages: historyForApi,
                period: activePeriod,
                referenceDate: toDateKey(new Date()),
                actionContext,
            });
            const resolvedPeriod = result.period && result.periodStartDate && result.periodEndDate
                ? {
                    period: result.period,
                    periodKey: result.periodKey,
                    periodStartDate: result.periodStartDate,
                    periodEndDate: result.periodEndDate,
                }
                : undefined;
            setMessages(prev => [
                ...prev.map(m => (m.id === targetId ? { ...m, status: 'sent' as const, errorMessage: undefined } : m)),
                {
                    id: makeMessageId(),
                    role: 'assistant',
                    content: result.reply,
                    actions: result.actions,
                    resolvedPeriod,
                    rejectedActions: result.rejectedActions,
                    status: 'sent',
                },
            ]);
            requestAnimationFrame(() => {
                scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
            });
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Failed to get a response.';
            setError(errMsg);
            setMessages(prev =>
                prev.map(m => (m.id === targetId ? { ...m, status: 'failed', errorMessage: errMsg } : m)),
            );
        } finally {
            setLoading(false);
        }
    }, [aiSettings, loading, messages, activePeriod, actionContext]);

    const handleEditFailedMessage = useCallback((msg: PanelChatMessage) => {
        setInput(msg.content);
        saveAiChatDraft(msg.content);
        setMessages(prev => prev.filter(m => m.id !== msg.id));
        setError(null);
        requestAnimationFrame(() => {
            inputRef.current?.focus();
        });
    }, []);

    const handleActionStatusChange = useCallback((key: string, status: 'done' | 'dismissed', meta?: { navigated?: boolean }) => {
        setActionStatuses(prev => ({ ...prev, [key]: status }));
        if (status === 'done' && meta?.navigated) {
            setIsOpen(false);
        }
    }, []);

    if (!aiEnabled) return null;

    const hasInlineFailedMessage = messages.some(m => m.status === 'failed');

    return (
        <>
            <button
                type="button"
                onClick={() => setIsOpen(open => !open)}
                className="btn-icon relative"
                aria-label={isOpen ? 'Close AI chat' : 'Open AI chat'}
                aria-expanded={isOpen}
                aria-haspopup="dialog"
                title="Ask or run quick actions"
            >
                <IconSparkles className="h-5 w-5 text-brand-red" />
            </button>

            {isOpen && typeof document !== 'undefined' && createPortal(
                <div
                    {...dialogProps}
                    className="fixed bottom-20 md:bottom-6 right-4 z-50 w-[min(100vw-2rem,24rem)] h-[min(75vh,34rem)] flex flex-col bg-bg-secondary border border-border-color rounded-2xl shadow-2xl overflow-hidden"
                >
                    <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border-color bg-bg-tertiary/60">
                        <div className="min-w-0">
                            <h2 className="font-bold text-text-primary flex items-center gap-2">
                                <IconSparkles className="h-4 w-4 text-brand-red shrink-0" /> AI Assistant
                            </h2>
                            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-text-muted">
                                <span>Default:</span>
                                <select
                                    aria-label="Default AI period"
                                    value={activePeriod}
                                    onChange={e => setSelectedPeriod(e.target.value as ReportPeriod)}
                                    className="bg-transparent text-xs font-medium text-text-secondary border border-border-color rounded px-1.5 py-0.5 focus:outline-none focus:ring-1 focus:ring-brand-red"
                                >
                                    {(Object.keys(REPORT_PERIOD_LABELS) as ReportPeriod[]).map(key => (
                                        <option key={key} value={key}>
                                            {REPORT_PERIOD_LABELS[key]}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>
                        <button type="button" onClick={() => setIsOpen(false)} className="btn-icon shrink-0" aria-label="Close">
                            <IconX className="h-5 w-5" />
                        </button>
                    </div>

                    <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3">
                        {messages.length === 0 && !loading && (
                            <div className="space-y-3">
                                <p className="text-sm text-text-muted">
                                    Ask about your business or run actions like logging expenses, payments, and navigation.
                                </p>
                                <div className="flex flex-wrap gap-2">
                                    {SUGGESTED_QUESTIONS.map(q => (
                                        <button
                                            key={q}
                                            type="button"
                                            onClick={() => sendMessage(q)}
                                            className="text-xs px-2 py-1 rounded-full border border-border-color bg-bg-primary hover:bg-bg-tertiary text-text-secondary"
                                        >
                                            {q}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}

                        {messages.map(msg => (
                            <div key={msg.id} className="space-y-2">
                                <div
                                    className={`text-sm rounded-lg px-3 py-2 max-w-[90%] whitespace-pre-wrap ${
                                        msg.role === 'user'
                                            ? msg.status === 'failed'
                                                ? 'ml-auto bg-red-600/90 text-white border border-red-400'
                                                : 'ml-auto bg-brand-red text-white'
                                            : 'mr-auto bg-bg-tertiary text-text-primary border border-border-color'
                                    }`}
                                >
                                    {msg.role === 'assistant' && msg.resolvedPeriod && (
                                        <div
                                            data-testid="ai-chat-period-badge"
                                            className="mb-1.5 inline-flex flex-wrap items-center gap-1 rounded-full bg-bg-secondary px-2 py-0.5 text-[11px] font-medium text-text-muted border border-border-color"
                                        >
                                            <span className="text-text-secondary">{msg.resolvedPeriod.period}</span>
                                            <span aria-hidden="true">·</span>
                                            <span>
                                                {msg.resolvedPeriod.periodStartDate === msg.resolvedPeriod.periodEndDate
                                                    ? msg.resolvedPeriod.periodStartDate
                                                    : `${msg.resolvedPeriod.periodStartDate} to ${msg.resolvedPeriod.periodEndDate}`}
                                            </span>
                                        </div>
                                    )}
                                    <div>{msg.content}</div>
                                </div>
                                {msg.role === 'assistant' && msg.rejectedActions && msg.rejectedActions.length > 0 && (
                                    <div
                                        role="status"
                                        className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 space-y-1"
                                    >
                                        <p className="text-xs font-semibold text-amber-800 dark:text-amber-200">
                                            Some suggested actions could not be prepared:
                                        </p>
                                        <ul className="list-disc pl-4 space-y-0.5 text-xs text-amber-800 dark:text-amber-300">
                                            {msg.rejectedActions.map((rejected, rejectedIndex) => (
                                                <li key={`${msg.id}-rejected-${rejectedIndex}`}>
                                                    <span className="font-medium">{rejected.type}</span>: {rejected.reason}
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                )}
                                {msg.role === 'user' && msg.status === 'failed' && (
                                    <div
                                        role="alert"
                                        className="ml-auto max-w-[90%] rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-2 space-y-2"
                                    >
                                        <p className="text-xs text-red-700 dark:text-red-300">
                                            Message failed to send: {msg.errorMessage || 'Network or server error.'}
                                        </p>
                                        <div className="flex items-center justify-end gap-2">
                                            <button
                                                type="button"
                                                onClick={() => handleEditFailedMessage(msg)}
                                                disabled={loading}
                                                className="btn-secondary text-xs py-1 px-2.5"
                                            >
                                                Edit draft
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => sendMessage(msg.content, msg.id)}
                                                disabled={loading}
                                                className="btn-primary text-xs py-1 px-2.5"
                                            >
                                                Retry
                                            </button>
                                        </div>
                                    </div>
                                )}
                                {msg.role === 'assistant' && msg.actions?.map((action, actionIndex) => {
                                    // Keyed by message id: positions shift when a failed message is
                                    // removed, which would offer a completed action again.
                                    const actionKey = `${msg.id}-${actionIndex}-${action.type}`;
                                    const status = actionStatuses[actionKey] ?? 'pending';
                                    return (
                                        <AiActionCard
                                            key={actionKey}
                                            action={action}
                                            actionKey={actionKey}
                                            currencySymbol={currencySymbol}
                                            status={status}
                                            warning={getActionWarning(action)}
                                            deps={actionDeps}
                                            onStatusChange={handleActionStatusChange}
                                        />
                                    );
                                })}
                            </div>
                        ))}

                        {loading && (
                            <div className="py-2">
                                <LoadingSpinner message="Thinking…" size="sm" />
                            </div>
                        )}

                        {error && !hasInlineFailedMessage && (
                            <div role="alert" className="text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg px-3 py-2">
                                {error}
                            </div>
                        )}
                    </div>

                    <form
                        className="p-3 border-t border-border-color flex gap-2 items-center"
                        onSubmit={e => {
                            e.preventDefault();
                            sendMessage(input);
                        }}
                    >
                        <label htmlFor={chatInputId} className="sr-only">
                            Ask AI Assistant
                        </label>
                        <input
                            ref={inputRef}
                            id={chatInputId}
                            type="text"
                            value={input}
                            onChange={e => setInput(e.target.value)}
                            placeholder="Ask or run an action…"
                            className="form-input flex-1 text-sm"
                            disabled={loading}
                        />
                        <button type="submit" className="btn-primary btn-sm" disabled={loading || !input.trim()}>
                            Send
                        </button>
                    </form>
                </div>,
                document.body,
            )}
        </>
    );
};
