import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
    Expense,
    ExpenseReceiptAttachment,
    PaymentMethod,
} from '../types.ts';
import { useConfig } from '../context/ConfigContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { Modal, ModalHeader, ModalFooter } from './Modal.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { expenseVoucherFormSchema } from '../utils/formSchemas.ts';
import {
    DEFAULT_EXPENSE_CATEGORIES,
    EXPENSE_GST_RATES,
    computeExpenseLineItem,
    computeExpenseVoucherTotals,
    getExpenseLines,
} from '../utils/expenses.ts';
import {
    INDIAN_STATES,
    getStateCodeFromGSTIN,
    isInterstateTransaction,
} from '../indianGST.ts';
import {
    deleteExpenseReceipt,
    fetchExpenseReceiptBlob,
    uploadExpenseReceipt,
} from '../utils/api.ts';
import type { ExpenseFormPrefill } from '../utils/pageActions.ts';
import { IconDownload, IconPlus, IconReceipt, IconTrash, IconUpload } from './icons.tsx';

interface ExpenseFormProps {
    expense?: Expense | null;
    initialData?: ExpenseFormPrefill;
    onSave: (data: Omit<Expense, 'id'> | Expense) => void;
    onClose: () => void;
}

interface DraftLine {
    id: string;
    categoryId?: string;
    category: string;
    description: string;
    hsnSac: string;
    taxableValue: string;
    gstRate: number;
    itcEligible: boolean;
}

const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'application/pdf']);

function toDateInputValue(date?: string): string {
    if (date) {
        const parsed = new Date(date);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed.toISOString().split('T')[0];
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    }
    return new Date().toISOString().split('T')[0];
}

function makeLineId(): string {
    return `EL_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const ExpenseForm: React.FC<ExpenseFormProps> = ({ expense, initialData, onSave, onClose }) => {
    const { config, defaultFirm } = useConfig();
    const { expenseCategories, suppliers } = useMasterData();
    const { addToast } = useToast();
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const allCategories = expenseCategories.length > 0 ? expenseCategories : DEFAULT_EXPENSE_CATEGORIES;
    const activeCategories = useMemo(
        () => allCategories.filter(c => !c.isArchived),
        [allCategories]
    );

    const firms = config.firms;
    const initialFirmId = expense?.firmId || defaultFirm?.id || firms[0]?.id || '';

    const buildInitialLines = (): DraftLine[] => {
        if (expense) {
            return getExpenseLines(expense).map(l => ({
                id: l.id || makeLineId(),
                categoryId: l.categoryId,
                category: l.category || 'Other',
                description: l.description || expense.description || '',
                hsnSac: l.hsnSac || '',
                taxableValue: String(l.taxableValue ?? ''),
                gstRate: l.gstRate ?? 0,
                itcEligible: Boolean(l.itcEligible),
            }));
        }
        const prefillCatName = initialData?.category || activeCategories[0]?.name || 'Other';
        const matchedCat = allCategories.find(c => c.name === prefillCatName);
        const defaultRate = matchedCat?.defaultGstRate ?? 0;
        return [{
            id: makeLineId(),
            categoryId: matchedCat?.id,
            category: prefillCatName,
            description: initialData?.description || '',
            hsnSac: matchedCat?.defaultHsnSac || '',
            taxableValue: initialData?.amount != null ? String(initialData.amount) : '',
            gstRate: defaultRate,
            itcEligible: matchedCat?.defaultItcEligible ?? (defaultRate > 0),
        }];
    };

    const [date, setDate] = useState(() => toDateInputValue(expense?.date ?? initialData?.date));
    const [firmId, setFirmId] = useState(initialFirmId);
    const [method, setMethod] = useState<PaymentMethod>(expense?.method || initialData?.method || 'Cash');
    const [vendorName, setVendorName] = useState(expense?.vendorName || '');
    const [vendorGstin, setVendorGstin] = useState(expense?.vendorGstin || '');
    const [invoiceNumber, setInvoiceNumber] = useState(expense?.invoiceNumber || '');
    const [placeOfSupply, setPlaceOfSupply] = useState(() => {
        if (expense?.placeOfSupply) return expense.placeOfSupply;
        const firm = firms.find(f => f.id === initialFirmId);
        return getStateCodeFromGSTIN(firm?.shopDetails.gstin || '') || '';
    });
    const [isInterstate, setIsInterstate] = useState(Boolean(expense?.isInterstate));
    const [notes, setNotes] = useState(expense?.notes || '');
    const [lines, setLines] = useState<DraftLine[]>(buildInitialLines);
    const [receipt, setReceipt] = useState<ExpenseReceiptAttachment | undefined>(expense?.receipt);
    const [uploadingReceipt, setUploadingReceipt] = useState(false);
    const [formError, setFormError] = useState<string | null>(null);

    useEffect(() => {
        if (initialData?.intentId == null) return;
        setDate(toDateInputValue(initialData.date));
        setMethod(initialData.method || 'Cash');
        setLines(buildInitialLines());
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [initialData?.intentId]);

    const selectedFirm = useMemo(
        () => firms.find(f => f.id === firmId) || defaultFirm,
        [firms, firmId, defaultFirm]
    );
    const isCompositionFirm = selectedFirm?.financials?.taxRegime === 'Composition';
    const currency = selectedFirm?.financials?.currencySymbol || '₹';

    // Auto-detect interstate supply when vendor GSTIN or firm changes.
    const handleVendorGstinChange = (raw: string) => {
        const cleaned = raw.toUpperCase().replace(/\s+/g, '');
        setVendorGstin(cleaned);
        const vendorState = getStateCodeFromGSTIN(cleaned);
        const firmState = getStateCodeFromGSTIN(selectedFirm?.shopDetails.gstin || '');
        if (vendorState) {
            setPlaceOfSupply(vendorState);
            if (firmState) {
                setIsInterstate(isInterstateTransaction(firmState, vendorState));
            }
        }
    };

    const handleVendorNameChange = (name: string) => {
        setVendorName(name);
        const matchedSupplier = suppliers.find(s => s.name.toLowerCase() === name.trim().toLowerCase());
        if (matchedSupplier?.gstin && !vendorGstin) {
            handleVendorGstinChange(matchedSupplier.gstin);
        }
    };

    const computedLines = useMemo(
        () => lines.map(l => computeExpenseLineItem({
            id: l.id,
            categoryId: l.categoryId,
            category: l.category,
            description: l.description,
            hsnSac: l.hsnSac,
            taxableValue: Number(l.taxableValue) || 0,
            gstRate: l.gstRate,
            itcEligible: l.itcEligible,
        }, isInterstate, isCompositionFirm)),
        [lines, isInterstate, isCompositionFirm]
    );

    const voucherTotals = useMemo(
        () => computeExpenseVoucherTotals(computedLines, isCompositionFirm),
        [computedLines, isCompositionFirm]
    );

    const updateLine = (index: number, patch: Partial<DraftLine>) => {
        setLines(prev => prev.map((line, i) => i === index ? { ...line, ...patch } : line));
    };

    const handleLineCategoryChange = (index: number, categoryName: string) => {
        const matched = allCategories.find(c => c.name === categoryName);
        const defaultRate = matched?.defaultGstRate ?? 0;
        updateLine(index, {
            categoryId: matched?.id,
            category: categoryName,
            gstRate: defaultRate,
            hsnSac: matched?.defaultHsnSac || '',
            itcEligible: !isCompositionFirm && (matched?.defaultItcEligible ?? defaultRate > 0),
        });
    };

    const addLine = () => {
        const fallbackCat = activeCategories[0] || DEFAULT_EXPENSE_CATEGORIES[0];
        const defaultRate = fallbackCat.defaultGstRate ?? 0;
        setLines(prev => [
            ...prev,
            {
                id: makeLineId(),
                categoryId: fallbackCat.id,
                category: fallbackCat.name,
                description: '',
                hsnSac: fallbackCat.defaultHsnSac || '',
                taxableValue: '',
                gstRate: defaultRate,
                itcEligible: !isCompositionFirm && (fallbackCat.defaultItcEligible ?? defaultRate > 0),
            },
        ]);
    };

    const removeLine = (index: number) => {
        setLines(prev => prev.length > 1 ? prev.filter((_, i) => i !== index) : prev);
    };

    const handleReceiptFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;

        if (!ALLOWED_MIME_TYPES.has(file.type)) {
            addToast('Only JPEG, PNG, and PDF receipts are supported.', 'error');
            return;
        }
        if (file.size === 0 || file.size > MAX_RECEIPT_BYTES) {
            addToast('Receipt file must be non-empty and under 5 MB.', 'error');
            return;
        }

        setUploadingReceipt(true);
        try {
            const dataBase64 = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = () => reject(new Error('Failed to read file.'));
                reader.readAsDataURL(file);
            });
            const previousReceiptId = receipt?.id;
            const { receipt: uploaded } = await uploadExpenseReceipt({
                filename: file.name,
                mimeType: file.type,
                dataBase64,
            });
            setReceipt(uploaded);
            if (previousReceiptId && previousReceiptId !== expense?.receipt?.id) {
                void deleteExpenseReceipt(previousReceiptId).catch(() => { /* best effort */ });
            }
            addToast(`Receipt "${uploaded.filename}" uploaded.`, 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to upload receipt.', 'error');
        } finally {
            setUploadingReceipt(false);
        }
    };

    const handlePreviewReceipt = async () => {
        if (!receipt) return;
        try {
            const blob = await fetchExpenseReceiptBlob(receipt.id, receipt.filename, false);
            const url = URL.createObjectURL(blob);
            window.open(url, '_blank', 'noopener,noreferrer');
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to open receipt.', 'error');
        }
    };

    const handleRemoveReceipt = async () => {
        if (!receipt) return;
        const targetId = receipt.id;
        try {
            await deleteExpenseReceipt(targetId);
            setReceipt(undefined);
            addToast('Receipt removed.', 'info');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to remove receipt.', 'error');
        }
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        setFormError(null);

        const parsed = expenseVoucherFormSchema.safeParse({
            date,
            firmId,
            method,
            vendorName: vendorName.trim(),
            vendorGstin: vendorGstin.trim(),
            invoiceNumber: invoiceNumber.trim(),
            placeOfSupply,
            isInterstate,
            notes: notes.trim(),
            items: lines.map(l => ({
                id: l.id,
                categoryId: l.categoryId,
                category: l.category,
                description: l.description,
                hsnSac: l.hsnSac,
                taxableValue: l.taxableValue,
                gstRate: l.gstRate,
                itcEligible: l.itcEligible,
            })),
        });

        if (!parsed.success) {
            setFormError(parsed.error.issues[0]?.message || 'Please check the expense voucher fields.');
            return;
        }

        const primaryCategory = computedLines[0]?.category || 'Other';
        const summaryDescription = computedLines.length === 1
            ? computedLines[0].description
            : `${computedLines[0].description} (+${computedLines.length - 1} more)`;

        const saveData: Omit<Expense, 'id'> = {
            date: new Date(date).toISOString(),
            category: primaryCategory,
            description: summaryDescription,
            amount: voucherTotals.amount,
            method,
            ...(firmId ? { firmId } : {}),
            ...(vendorName.trim() ? { vendorName: vendorName.trim() } : {}),
            ...(vendorGstin.trim() ? { vendorGstin: vendorGstin.trim().toUpperCase() } : {}),
            ...(invoiceNumber.trim() ? { invoiceNumber: invoiceNumber.trim() } : {}),
            ...(placeOfSupply ? { placeOfSupply } : {}),
            isInterstate,
            isGst: voucherTotals.isGst,
            items: computedLines,
            subtotal: voucherTotals.subtotal,
            taxAmount: voucherTotals.taxAmount,
            totalCgst: voucherTotals.totalCgst,
            totalSgst: voucherTotals.totalSgst,
            totalIgst: voucherTotals.totalIgst,
            ...(receipt ? { receipt } : {}),
            ...(notes.trim() ? { notes: notes.trim() } : {}),
        };

        onSave(expense ? { ...saveData, id: expense.id } : saveData);
    };

    const paymentMethods: PaymentMethod[] = ['Cash', 'UPI', 'Card', 'Bank Transfer'];

    return (
        <Modal onClose={onClose} size="xl" ariaLabel={expense ? 'Edit Expense Voucher' : 'New Expense Voucher'}>
            <ModalHeader
                title={expense ? 'Edit Expense Voucher' : 'New GST Expense Voucher'}
                onClose={onClose}
            />
            <form onSubmit={handleSubmit} className="p-5 space-y-3.5 max-h-[85vh] overflow-y-auto" noValidate>
                {/* Voucher Header */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <FormField label="Date" required>
                        <FormInput type="date" value={date} onChange={e => setDate(e.target.value)} className="form-input" />
                    </FormField>

                    <FormField label="Firm">
                        <FormSelect
                            value={firmId}
                            onChange={e => setFirmId(e.target.value)}
                            className="form-input"
                        >
                            {firms.map(f => (
                                <option key={f.id} value={f.id}>
                                    {f.shopDetails.name} ({f.financials.taxRegime})
                                </option>
                            ))}
                        </FormSelect>
                    </FormField>

                    <FormField label="Payment Method" required>
                        <FormSelect
                            value={method}
                            onChange={e => setMethod(e.target.value as PaymentMethod)}
                            className="form-input"
                        >
                            {paymentMethods.map(m => <option key={m} value={m}>{m}</option>)}
                        </FormSelect>
                    </FormField>

                    <FormField label="Bill / Invoice Ref #">
                        <FormInput
                            type="text"
                            placeholder="e.g., INV-2026-412"
                            value={invoiceNumber}
                            onChange={e => setInvoiceNumber(e.target.value)}
                            className="form-input"
                        />
                    </FormField>
                </div>

                {/* Vendor & Tax Supply Metadata */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <FormField label="Vendor / Payee">
                        <FormInput
                            type="text"
                            list="expense-vendor-suggestions"
                            placeholder="e.g., Airtel Business"
                            value={vendorName}
                            onChange={e => handleVendorNameChange(e.target.value)}
                            className="form-input"
                        />
                        <datalist id="expense-vendor-suggestions">
                            {suppliers.map(s => <option key={s.id} value={s.name} />)}
                        </datalist>
                    </FormField>

                    <FormField label="Vendor GSTIN">
                        <FormInput
                            type="text"
                            placeholder="15-char GSTIN (optional)"
                            value={vendorGstin}
                            onChange={e => handleVendorGstinChange(e.target.value)}
                            className="form-input uppercase"
                            maxLength={15}
                        />
                    </FormField>

                    <FormField label="Place of Supply">
                        <FormSelect
                            value={placeOfSupply}
                            onChange={e => {
                                const stateCode = e.target.value;
                                setPlaceOfSupply(stateCode);
                                const firmState = getStateCodeFromGSTIN(selectedFirm?.shopDetails.gstin || '');
                                if (firmState && stateCode) {
                                    setIsInterstate(isInterstateTransaction(firmState, stateCode));
                                }
                            }}
                            className="form-input"
                        >
                            <option value="">Same State (Default)</option>
                            {INDIAN_STATES.map(s => (
                                <option key={s.code} value={s.code}>{s.code} - {s.name}</option>
                            ))}
                        </FormSelect>
                    </FormField>

                    <FormField label="GST Supply Type">
                        <FormSelect
                            value={isInterstate ? 'inter' : 'intra'}
                            onChange={e => setIsInterstate(e.target.value === 'inter')}
                            className="form-input"
                        >
                            <option value="intra">Intra-State (CGST + SGST)</option>
                            <option value="inter">Inter-State (IGST)</option>
                        </FormSelect>
                    </FormField>
                </div>

                {isCompositionFirm && (
                    <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs text-amber-500">
                        Composition-regime firm selected: Input Tax Credit (ITC) is ineligible u/s 10(4) CGST Act and will be excluded from GSTR-3B ITC and Tally Input GST ledgers.
                    </div>
                )}

                {/* Multi-line Expense Items */}
                <div className="space-y-2">
                    <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-text-primary">Expense Line Items</h3>
                        <button type="button" onClick={addLine} className="btn-secondary text-xs py-1.5 px-3">
                            <IconPlus className="h-3.5 w-3.5" /> Add Line
                        </button>
                    </div>

                    <div className="overflow-x-auto border border-border-color rounded-lg">
                        <table className="w-full text-xs text-left">
                            <thead className="bg-bg-tertiary text-text-primary uppercase">
                                <tr>
                                    <th className="p-2 min-w-[130px]">Category</th>
                                    <th className="p-2 min-w-[170px]">Description</th>
                                    <th className="p-2 w-24">HSN / SAC</th>
                                    <th className="p-2 w-28 text-right">Taxable ({currency})</th>
                                    <th className="p-2 w-24">GST %</th>
                                    <th className="p-2 w-24 text-right">Tax ({currency})</th>
                                    <th className="p-2 w-24 text-right">Total ({currency})</th>
                                    <th className="p-2 w-14 text-center">ITC</th>
                                    <th className="p-2 w-10"></th>
                                </tr>
                            </thead>
                            <tbody>
                                {lines.map((line, idx) => {
                                    const calc = computedLines[idx];
                                    const categoryOptions = activeCategories.some(c => c.name === line.category)
                                        ? activeCategories
                                        : [...activeCategories, { id: `legacy_${line.category}`, name: line.category }];
                                    return (
                                        <tr key={line.id} className="border-t border-border-color">
                                            <td className="p-2">
                                                <select
                                                    aria-label={`Line ${idx + 1} Category`}
                                                    value={line.category}
                                                    onChange={e => handleLineCategoryChange(idx, e.target.value)}
                                                    className="form-input text-xs py-1.5"
                                                >
                                                    {categoryOptions.map(c => (
                                                        <option key={c.id} value={c.name}>{c.name}</option>
                                                    ))}
                                                </select>
                                            </td>
                                            <td className="p-2">
                                                <input
                                                    type="text"
                                                    aria-label={`Line ${idx + 1} Description`}
                                                    placeholder="Item or service description"
                                                    value={line.description}
                                                    onChange={e => updateLine(idx, { description: e.target.value })}
                                                    className="form-input text-xs py-1.5"
                                                />
                                            </td>
                                            <td className="p-2">
                                                <input
                                                    type="text"
                                                    aria-label={`Line ${idx + 1} HSN or SAC`}
                                                    placeholder="SAC/HSN"
                                                    value={line.hsnSac}
                                                    onChange={e => updateLine(idx, { hsnSac: e.target.value })}
                                                    className="form-input text-xs py-1.5 font-mono"
                                                />
                                            </td>
                                            <td className="p-2">
                                                <input
                                                    type="number"
                                                    aria-label={`Line ${idx + 1} Taxable Value`}
                                                    min="0"
                                                    step="0.01"
                                                    placeholder="0.00"
                                                    value={line.taxableValue}
                                                    onChange={e => updateLine(idx, { taxableValue: e.target.value })}
                                                    className="form-input text-xs py-1.5 text-right"
                                                />
                                            </td>
                                            <td className="p-2">
                                                <select
                                                    aria-label={`Line ${idx + 1} GST Rate`}
                                                    value={String(line.gstRate)}
                                                    onChange={e => {
                                                        const rate = Number(e.target.value);
                                                        updateLine(idx, {
                                                            gstRate: rate,
                                                            itcEligible: !isCompositionFirm && rate > 0 ? line.itcEligible || rate > 0 : false,
                                                        });
                                                    }}
                                                    className="form-input text-xs py-1.5 px-2 min-w-[72px]"
                                                >
                                                    {EXPENSE_GST_RATES.map(r => (
                                                        <option key={r} value={r}>{r}%</option>
                                                    ))}
                                                </select>
                                            </td>
                                            <td className="p-2 text-right text-text-secondary whitespace-nowrap">
                                                {calc.taxAmount.toFixed(2)}
                                            </td>
                                            <td className="p-2 text-right font-semibold text-text-primary whitespace-nowrap">
                                                {calc.lineTotal.toFixed(2)}
                                            </td>
                                            <td className="p-2 text-center">
                                                <input
                                                    type="checkbox"
                                                    aria-label={`Line ${idx + 1} ITC Eligible`}
                                                    checked={!isCompositionFirm && line.gstRate > 0 && line.itcEligible}
                                                    disabled={isCompositionFirm || line.gstRate === 0}
                                                    onChange={e => updateLine(idx, { itcEligible: e.target.checked })}
                                                    className="rounded border-border-color"
                                                />
                                            </td>
                                            <td className="p-2 text-center">
                                                {lines.length > 1 && (
                                                    <button
                                                        type="button"
                                                        onClick={() => removeLine(idx)}
                                                        className="btn-icon text-red-500 hover:bg-red-500/10"
                                                        aria-label={`Remove line ${idx + 1}`}
                                                    >
                                                        <IconTrash className="h-4 w-4" />
                                                    </button>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                </div>

                {/* Receipt Upload & Voucher Tax Summary */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div className="p-4 rounded-lg border border-border-color bg-bg-tertiary/30 space-y-3">
                        <div className="flex items-center justify-between">
                            <span className="text-sm font-semibold text-text-primary flex items-center gap-2">
                                <IconReceipt className="h-4 w-4" /> Receipt Attachment (PDF / JPEG / PNG)
                            </span>
                            <span className="text-xs text-text-secondary">Max 5 MB</span>
                        </div>

                        <input
                            ref={fileInputRef}
                            type="file"
                            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
                            onChange={handleReceiptFileChange}
                            className="hidden"
                        />

                        {receipt ? (
                            <div className="flex items-center justify-between gap-2 p-2.5 rounded-md bg-bg-secondary border border-border-color">
                                <div className="min-w-0">
                                    <p className="text-xs font-medium text-text-primary truncate">{receipt.filename}</p>
                                    <p className="text-[11px] text-text-secondary">
                                        {receipt.mimeType} · {formatFileSize(receipt.sizeBytes)}
                                    </p>
                                </div>
                                <div className="flex items-center gap-2 flex-shrink-0">
                                    <button
                                        type="button"
                                        onClick={handlePreviewReceipt}
                                        className="btn-secondary text-xs py-1 px-2"
                                        title="Open receipt"
                                    >
                                        <IconDownload className="h-3.5 w-3.5" /> View
                                    </button>
                                    <button
                                        type="button"
                                        onClick={handleRemoveReceipt}
                                        className="btn-icon text-red-500 hover:bg-red-500/10"
                                        aria-label="Remove receipt"
                                    >
                                        <IconTrash className="h-4 w-4" />
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <button
                                type="button"
                                disabled={uploadingReceipt}
                                onClick={() => fileInputRef.current?.click()}
                                className="w-full py-3 px-4 border-2 border-dashed border-border-color rounded-lg text-xs text-text-secondary hover:border-brand-primary hover:text-text-primary transition-colors flex items-center justify-center gap-2"
                            >
                                <IconUpload className="h-4 w-4" />
                                {uploadingReceipt ? 'Uploading receipt...' : 'Click to upload original PDF or image bill'}
                            </button>
                        )}

                        <FormField label="Notes (optional)">
                            <FormInput
                                type="text"
                                placeholder="Additional remarks"
                                value={notes}
                                onChange={e => setNotes(e.target.value)}
                                className="form-input text-xs"
                            />
                        </FormField>
                    </div>

                    <div className="p-4 rounded-lg border border-border-color bg-bg-tertiary/30 space-y-2 text-sm">
                        <div className="flex justify-between text-text-secondary">
                            <span>Taxable Subtotal</span>
                            <span>{currency}{voucherTotals.subtotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                        {isInterstate ? (
                            <div className="flex justify-between text-text-secondary">
                                <span>IGST</span>
                                <span>{currency}{voucherTotals.totalIgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                            </div>
                        ) : (
                            <>
                                <div className="flex justify-between text-text-secondary">
                                    <span>CGST</span>
                                    <span>{currency}{voucherTotals.totalCgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                </div>
                                <div className="flex justify-between text-text-secondary">
                                    <span>SGST</span>
                                    <span>{currency}{voucherTotals.totalSgst.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                                </div>
                            </>
                        )}
                        <div className="flex justify-between text-emerald-500 text-xs pt-1 border-t border-border-color">
                            <span>Eligible ITC (GSTR-3B Table 4)</span>
                            <span>{currency}{voucherTotals.eligibleItc.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                        <div className="flex justify-between text-base font-bold text-text-primary pt-2 border-t border-border-color">
                            <span>Grand Total</span>
                            <span className="text-red-500">{currency}{voucherTotals.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        </div>
                    </div>
                </div>

                {formError && (
                    <p className="text-sm text-red-500 font-medium" role="alert">{formError}</p>
                )}

                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <button type="button" onClick={onClose} className="btn-secondary">Cancel</button>
                        <button type="submit" disabled={uploadingReceipt} className="btn-primary">
                            {expense ? 'Update Voucher' : 'Save Expense Voucher'}
                        </button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
