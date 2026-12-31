import React, { useMemo, useState } from 'react';
import type { AiChatAction } from '../types.ts';
import {
    actionToEditForm,
    executeAiAction,
    formatActionSummary,
    getActionEditLabel,
    isWriteAction,
    resolveParty,
    type AiActionDeps,
} from '../utils/aiActions.ts';

interface AiActionCardProps {
    action: AiChatAction;
    actionKey: string;
    currencySymbol: string;
    status: 'pending' | 'done' | 'dismissed';
    warning?: string;
    deps: AiActionDeps;
    onStatusChange: (key: string, status: 'done' | 'dismissed', meta?: { navigated?: boolean }) => void;
}

export const AiActionCard: React.FC<AiActionCardProps> = ({
    action,
    actionKey,
    currencySymbol,
    status,
    warning,
    deps,
    onStatusChange,
}) => {
    const [selectedPartyId, setSelectedPartyId] = useState<string>('');
    const [executionError, setExecutionError] = useState<string | null>(null);
    const [completedSummary, setCompletedSummary] = useState<string | null>(null);

    const partyResolution = useMemo(() => {
        if (action.type !== 'add_payment_voucher') return null;
        return resolveParty(action.partyType, action.partyName, deps.suppliers, deps.transactions, action.partyId, deps.customers);
    }, [action, deps.suppliers, deps.transactions, deps.customers]);

    if (status === 'dismissed') return null;

    const isAmbiguous = partyResolution?.status === 'ambiguous';
    const candidates = isAmbiguous ? partyResolution.candidates : [];
    // The summary must name the party the voucher will really post to, not the wording that was matched.
    const selectedParty = isAmbiguous
        ? candidates.find(c => c.partyId === selectedPartyId) ?? null
        : partyResolution?.status === 'matched' ? partyResolution.party : null;

    const effectiveAction: AiChatAction =
        action.type === 'add_payment_voucher' && selectedParty
            ? { ...action, partyId: selectedParty.partyId, partyName: selectedParty.partyName }
            : action;

    const summary = formatActionSummary(effectiveAction, currencySymbol);
    const writeAction = isWriteAction(effectiveAction);
    const editAction = actionToEditForm(effectiveAction);
    const editLabel = getActionEditLabel(effectiveAction);

    const handleRun = () => {
        setExecutionError(null);
        if (isAmbiguous && !selectedParty) {
            setExecutionError(`Please select a ${action.type === 'add_payment_voucher' ? action.partyType.toLowerCase() : 'party'} before confirming.`);
            return;
        }
        const result = executeAiAction(effectiveAction, deps);
        if (result.ok) {
            setCompletedSummary(summary);
            onStatusChange(actionKey, 'done', { navigated: Boolean(result.navigated) });
            return;
        }
        setExecutionError(result.message || 'Could not run this action.');
    };

    const handleEdit = () => {
        setExecutionError(null);
        const target = editAction ?? effectiveAction;
        const result = executeAiAction(target, deps);
        if (result.ok) {
            setCompletedSummary(formatActionSummary(target, currencySymbol));
            onStatusChange(actionKey, 'done', { navigated: Boolean(result.navigated) });
            return;
        }
        setExecutionError(result.message || 'Could not open form.');
    };

    if (status === 'done') {
        return (
            <div className="rounded-lg border border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-900/20 px-3 py-2">
                <p className="text-sm text-green-800 dark:text-green-200">Done: {completedSummary ?? summary}</p>
            </div>
        );
    }

    return (
        <div className="rounded-lg border border-border-color bg-bg-primary p-3 space-y-2">
            <p className="text-sm font-medium text-text-primary">{summary}</p>
            {isAmbiguous && action.type === 'add_payment_voucher' && (
                <div className="rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50/70 dark:bg-amber-900/20 p-2 space-y-1.5">
                    <p className="text-xs font-medium text-amber-800 dark:text-amber-200">
                        Multiple {action.partyType.toLowerCase()}s match &ldquo;{action.partyName}&rdquo;. Select one to confirm:
                    </p>
                    <div className="space-y-1 max-h-36 overflow-y-auto" role="radiogroup" aria-label={`Select ${action.partyType}`}>
                        {candidates.map(candidate => {
                            const checked = selectedPartyId === candidate.partyId;
                            return (
                                <label
                                    key={candidate.partyId}
                                    className={`flex items-center gap-2 rounded px-2 py-1 text-xs cursor-pointer border transition-colors ${
                                        checked
                                            ? 'border-brand-red bg-brand-red/10 text-text-primary font-medium'
                                            : 'border-border-color bg-bg-secondary text-text-secondary hover:bg-bg-tertiary'
                                    }`}
                                >
                                    <input
                                        type="radio"
                                        name={`party-pick-${actionKey}`}
                                        value={candidate.partyId}
                                        checked={checked}
                                        onChange={() => {
                                            setSelectedPartyId(candidate.partyId);
                                            setExecutionError(null);
                                        }}
                                        className="accent-brand-red"
                                    />
                                    <span className="truncate">{candidate.partyName}</span>
                                    <span className="ml-auto text-[11px] text-text-muted shrink-0">
                                        {candidate.phone || 'No phone'}
                                    </span>
                                </label>
                            );
                        })}
                    </div>
                </div>
            )}
            {warning && !isAmbiguous && (
                <p className="text-xs text-amber-700 dark:text-amber-300">{warning}</p>
            )}
            {executionError && (
                <p role="alert" className="text-xs text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded px-2 py-1">
                    {executionError}
                </p>
            )}
            <div className="flex flex-wrap gap-2">
                {writeAction ? (
                    <>
                        <button
                            type="button"
                            onClick={handleRun}
                            disabled={isAmbiguous && !selectedParty}
                            className="btn-primary btn-sm disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            Confirm
                        </button>
                        {editAction && editLabel && (
                            <button type="button" onClick={handleEdit} className="btn-secondary btn-sm">
                                {editLabel}
                            </button>
                        )}
                    </>
                ) : (
                    <button type="button" onClick={handleRun} className="btn-primary btn-sm">
                        Run
                    </button>
                )}
                <button
                    type="button"
                    onClick={() => onStatusChange(actionKey, 'dismissed')}
                    className="btn-secondary btn-sm"
                >
                    Dismiss
                </button>
            </div>
        </div>
    );
};
