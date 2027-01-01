import React, { useState, useMemo } from 'react';
import { ExpenseCategoryMaster } from '../types.ts';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { EXPENSE_GST_RATES } from '../utils/expenses.ts';
import { expenseCategoryFormSchema } from '../utils/formSchemas.ts';
import { IconPlus } from './icons.tsx';

interface ExpenseCategoryManagerModalProps {
    onClose: () => void;
}

interface DraftCategory {
    id?: string;
    name: string;
    defaultGstRate: number;
    defaultHsnSac: string;
    defaultItcEligible: boolean;
}

const EMPTY_DRAFT: DraftCategory = {
    name: '',
    defaultGstRate: 18,
    defaultHsnSac: '',
    defaultItcEligible: true,
};

export const ExpenseCategoryManagerModal: React.FC<ExpenseCategoryManagerModalProps> = ({ onClose }) => {
    const {
        expenseCategories,
        addExpenseCategory,
        updateExpenseCategory,
        toggleArchiveExpenseCategory,
    } = useMasterData();

    const [draft, setDraft] = useState<DraftCategory>(EMPTY_DRAFT);
    const [showArchived, setShowArchived] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const visibleCategories = useMemo(
        () => expenseCategories.filter(c => showArchived || !c.isArchived),
        [expenseCategories, showArchived]
    );

    const startEdit = (cat: ExpenseCategoryMaster) => {
        setError(null);
        setDraft({
            id: cat.id,
            name: cat.name,
            defaultGstRate: cat.defaultGstRate ?? 0,
            defaultHsnSac: cat.defaultHsnSac ?? '',
            defaultItcEligible: cat.defaultItcEligible ?? ((cat.defaultGstRate ?? 0) > 0),
        });
    };

    const resetDraft = () => {
        setError(null);
        setDraft(EMPTY_DRAFT);
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);

        const parsed = expenseCategoryFormSchema.safeParse({
            name: draft.name,
            defaultGstRate: draft.defaultGstRate,
            defaultHsnSac: draft.defaultHsnSac,
            defaultItcEligible: draft.defaultItcEligible,
        });
        if (!parsed.success) {
            setError(parsed.error.issues[0]?.message || 'Please check the category fields.');
            return;
        }

        const normalizedName = parsed.data.name.trim().toLowerCase();
        const duplicate = expenseCategories.find(
            c => c.name.trim().toLowerCase() === normalizedName && c.id !== draft.id
        );
        if (duplicate) {
            setError(`A category named "${duplicate.name}" already exists.`);
            return;
        }

        if (draft.id) {
            const existing = expenseCategories.find(c => c.id === draft.id);
            if (existing) {
                updateExpenseCategory({
                    ...existing,
                    name: parsed.data.name.trim(),
                    defaultGstRate: parsed.data.defaultGstRate,
                    defaultHsnSac: parsed.data.defaultHsnSac?.trim() || undefined,
                    defaultItcEligible: parsed.data.defaultGstRate > 0 ? parsed.data.defaultItcEligible : false,
                });
            }
        } else {
            addExpenseCategory({
                name: parsed.data.name.trim(),
                defaultGstRate: parsed.data.defaultGstRate,
                defaultHsnSac: parsed.data.defaultHsnSac?.trim() || undefined,
                defaultItcEligible: parsed.data.defaultGstRate > 0 ? parsed.data.defaultItcEligible : false,
            });
        }
        resetDraft();
    };

    return (
        <Modal onClose={onClose} size="xl" ariaLabel="Manage Expense Categories">
            <ModalHeader title="Expense Category Manager" onClose={onClose} />
            <div className="p-6 space-y-6 max-h-[75vh] overflow-y-auto">
                <form onSubmit={handleSubmit} className="p-4 rounded-lg border border-border-color bg-bg-tertiary/40 space-y-4">
                    <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-text-primary">
                            {draft.id ? 'Edit Category' : 'Add Custom Category'}
                        </h3>
                        {draft.id && (
                            <button type="button" onClick={resetDraft} className="btn-link text-xs">
                                Cancel Edit
                            </button>
                        )}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                        <FormField label="Category Name" required>
                            <FormInput
                                type="text"
                                placeholder="e.g., Freight, Internet"
                                value={draft.name}
                                onChange={e => setDraft(d => ({ ...d, name: e.target.value }))}
                                className="form-input"
                            />
                        </FormField>

                        <FormField label="Default GST Rate (%)">
                            <FormSelect
                                value={String(draft.defaultGstRate)}
                                onChange={e => {
                                    const rate = Number(e.target.value);
                                    setDraft(d => ({
                                        ...d,
                                        defaultGstRate: rate,
                                        defaultItcEligible: rate > 0 ? d.defaultItcEligible : false,
                                    }));
                                }}
                                className="form-input"
                            >
                                {EXPENSE_GST_RATES.map(r => (
                                    <option key={r} value={r}>{r === 0 ? '0% (Non-GST / Exempt)' : `${r}%`}</option>
                                ))}
                            </FormSelect>
                        </FormField>

                        <FormField label="Default HSN / SAC">
                            <FormInput
                                type="text"
                                placeholder="e.g., 998422"
                                value={draft.defaultHsnSac}
                                onChange={e => setDraft(d => ({ ...d, defaultHsnSac: e.target.value }))}
                                className="form-input"
                            />
                        </FormField>

                        <div className="flex flex-col justify-end pb-1">
                            <label className="inline-flex items-center gap-2 text-sm text-text-primary cursor-pointer select-none">
                                <input
                                    type="checkbox"
                                    checked={draft.defaultGstRate > 0 && draft.defaultItcEligible}
                                    disabled={draft.defaultGstRate === 0}
                                    onChange={e => setDraft(d => ({ ...d, defaultItcEligible: e.target.checked }))}
                                    className="rounded border-border-color"
                                />
                                <span>ITC Eligible by default</span>
                            </label>
                        </div>
                    </div>

                    {error && (
                        <p className="text-xs text-red-500 font-medium" role="alert">{error}</p>
                    )}

                    <div className="flex justify-end">
                        <button type="submit" className="btn-primary text-sm">
                            <IconPlus className="h-4 w-4" />
                            {draft.id ? 'Update Category' : 'Add Category'}
                        </button>
                    </div>
                </form>

                <div className="space-y-3">
                    <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-text-primary">
                            Configured Categories ({visibleCategories.length})
                        </h3>
                        <label className="inline-flex items-center gap-2 text-xs text-text-secondary cursor-pointer">
                            <input
                                type="checkbox"
                                checked={showArchived}
                                onChange={e => setShowArchived(e.target.checked)}
                                className="rounded border-border-color"
                            />
                            Show archived
                        </label>
                    </div>

                    <div className="overflow-x-auto border border-border-color rounded-lg">
                        <table className="w-full text-sm text-left text-text-secondary">
                            <thead className="text-xs text-text-primary uppercase bg-bg-tertiary">
                                <tr>
                                    <th className="p-3">Category</th>
                                    <th className="p-3">Default GST</th>
                                    <th className="p-3">HSN / SAC</th>
                                    <th className="p-3">ITC Default</th>
                                    <th className="p-3">Status</th>
                                    <th className="p-3 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {visibleCategories.map(cat => (
                                    <tr key={cat.id} className="border-t border-border-color hover:bg-bg-tertiary/40">
                                        <td className="p-3 font-medium text-text-primary">{cat.name}</td>
                                        <td className="p-3">{cat.defaultGstRate ? `${cat.defaultGstRate}%` : 'Non-GST'}</td>
                                        <td className="p-3 font-mono text-xs">{cat.defaultHsnSac || '—'}</td>
                                        <td className="p-3">
                                            {cat.defaultGstRate && cat.defaultItcEligible
                                                ? <span className="px-2 py-0.5 text-xs rounded-full bg-emerald-500/15 text-emerald-500">Eligible</span>
                                                : <span className="text-xs text-text-secondary">No</span>}
                                        </td>
                                        <td className="p-3">
                                            {cat.isArchived
                                                ? <span className="px-2 py-0.5 text-xs rounded-full bg-amber-500/15 text-amber-500">Archived</span>
                                                : <span className="px-2 py-0.5 text-xs rounded-full bg-status-blue-bg text-status-blue-text">Active</span>}
                                        </td>
                                        <td className="p-3 text-right">
                                            <div className="inline-flex items-center gap-3">
                                                <button
                                                    type="button"
                                                    onClick={() => startEdit(cat)}
                                                    className="btn-link text-xs"
                                                >
                                                    Edit
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => toggleArchiveExpenseCategory(cat.id)}
                                                    className="text-xs font-medium text-amber-500 hover:underline"
                                                >
                                                    {cat.isArchived ? 'Restore' : 'Archive'}
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
            <ModalFooter>
                <div className="flex justify-end ml-auto">
                    <button type="button" onClick={onClose} className="btn-secondary">Done</button>
                </div>
            </ModalFooter>
        </Modal>
    );
};
