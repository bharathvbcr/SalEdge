import React, { useMemo, useState } from 'react';
import {
    Firm,
    InvoiceBankDetails,
    InvoiceFieldVisibility,
    InvoicePaperSize,
    InvoiceTemplateConfig,
    InvoiceTheme,
} from '../types.ts';
import { IconX } from './icons.tsx';
import { InvoiceTemplateRenderer } from './InvoiceTemplateRenderer.tsx';
import {
    ACCENT_COLOR_PRESETS,
    buildSampleInvoiceDocument,
    buildSampleServiceReceiptDocument,
    PAPER_SIZE_META,
    PAPER_SIZE_ORDER,
    resolveInvoiceTemplate,
    THEME_META,
} from '../utils/invoiceTemplate.ts';

interface InvoiceTemplateSettingsPanelProps {
    firm: Firm;
    onUpdateTemplate: (nextTemplate: InvoiceTemplateConfig) => void;
    onError: (message: string) => void;
}

const THEME_ORDER: InvoiceTheme[] = ['classic-gst', 'compact-modern', 'thermal-80mm', 'thermal-58mm'];

const FIELD_TOGGLE_ITEMS: Array<{ key: keyof InvoiceFieldVisibility; label: string; hint: string }> = [
    { key: 'showLogo', label: 'Shop Logo', hint: 'Display uploaded firm logo in header' },
    { key: 'showHsnSac', label: 'HSN / SAC Column', hint: 'Show HSN/SAC code per line item' },
    { key: 'showItemDiscount', label: 'Item Discount Column', hint: 'Show per-item discount column' },
    { key: 'showSerialNumbers', label: 'Battery Serial Numbers', hint: 'Print serial numbers under items' },
    { key: 'showVehicleDetails', label: 'Vehicle Details', hint: 'Show vehicle number, model & category' },
    { key: 'showShippingDetails', label: 'Shipping Address (Ship-To)', hint: 'Show separate delivery address when different from billing' },
    { key: 'showTransportDetails', label: 'Transport & Dispatch', hint: 'Show transporter name, LR/GR number & dispatch vehicle' },
    { key: 'showCopyLabel', label: 'GST Copy Label (Rule 48)', hint: 'Show Original / Duplicate / Triplicate badge on GST tax invoices' },
    { key: 'showUpiQr', label: 'UPI Payment QR Code', hint: 'Show scannable UPI QR when UPI ID is set' },
    { key: 'showBankDetails', label: 'Bank Details Block', hint: 'Show bank account & IFSC on invoice' },
    { key: 'showSignature', label: 'Authorized Signatory', hint: 'Show signature image & label in footer' },
    { key: 'showAmountInWords', label: 'Amount in Words', hint: 'Show grand total in Indian words' },
    { key: 'showTerms', label: 'Terms & Conditions', hint: 'Show invoice footer terms' },
];

export const InvoiceTemplateSettingsPanel: React.FC<InvoiceTemplateSettingsPanelProps> = ({
    firm,
    onUpdateTemplate,
    onError,
}) => {
    const template = useMemo(() => resolveInvoiceTemplate(firm.invoiceTemplate), [firm.invoiceTemplate]);

    const updateTemplate = (patch: Partial<InvoiceTemplateConfig>) => {
        onUpdateTemplate({
            ...template,
            ...patch,
        });
    };

    const updateBankField = (key: keyof InvoiceBankDetails, value: string) => {
        updateTemplate({
            bankDetails: {
                ...template.bankDetails,
                [key]: value,
            },
        });
    };

    const toggleField = (key: keyof InvoiceFieldVisibility, checked: boolean) => {
        updateTemplate({
            fields: {
                ...template.fields,
                [key]: checked,
            },
        });
    };

    const handleThemeChange = (nextTheme: InvoiceTheme) => {
        let nextPaperSize = template.paperSize;
        if (nextTheme === 'thermal-80mm') {
            nextPaperSize = 'thermal-80mm';
        } else if (nextTheme === 'thermal-58mm') {
            nextPaperSize = 'thermal-58mm';
        } else if (template.paperSize === 'thermal-80mm' || template.paperSize === 'thermal-58mm') {
            nextPaperSize = THEME_META[nextTheme].recommendedPaperSize;
        }
        updateTemplate({ theme: nextTheme, paperSize: nextPaperSize });
    };

    const handleSignatureUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        if (!file.type.startsWith('image/')) {
            onError('Please select an image file for the signature.');
            return;
        }
        if (file.size > 1024 * 1024) {
            onError('Signature image too large. Max 1MB.');
            return;
        }
        try {
            const base64 = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result as string);
                reader.onerror = reject;
                reader.readAsDataURL(file);
            });
            updateTemplate({ signatoryImage: base64 });
        } catch {
            onError('Failed to read signature image.');
        } finally {
            e.target.value = '';
        }
    };

    return (
        <div className="space-y-6">
            {/* Bank Details */}
            <div className="space-y-4">
                <div>
                    <h4 className="font-bold text-text-primary">Bank Details (For B2B Invoices)</h4>
                    <p className="text-xs text-text-muted mt-0.5">Shown on printed invoices and PDFs when Bank Details is enabled.</p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Bank Name</label>
                        <input
                            type="text"
                            value={template.bankDetails.bankName}
                            onChange={e => updateBankField('bankName', e.target.value)}
                            className="form-input"
                            placeholder="e.g., HDFC Bank"
                        />
                    </div>
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Account Holder Name</label>
                        <input
                            type="text"
                            value={template.bankDetails.accountHolderName}
                            onChange={e => updateBankField('accountHolderName', e.target.value)}
                            className="form-input"
                            placeholder="e.g., Usha Traders"
                        />
                    </div>
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Account Number</label>
                        <input
                            type="text"
                            value={template.bankDetails.accountNumber}
                            onChange={e => updateBankField('accountNumber', e.target.value)}
                            className="form-input font-mono"
                            placeholder="e.g., 50200012345678"
                        />
                    </div>
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">IFSC Code</label>
                        <input
                            type="text"
                            value={template.bankDetails.ifscCode}
                            onChange={e => updateBankField('ifscCode', e.target.value.toUpperCase())}
                            className="form-input font-mono uppercase"
                            placeholder="e.g., HDFC0001234"
                        />
                    </div>
                    <div className="sm:col-span-2">
                        <label className="block text-xs font-medium text-text-secondary mb-1">Branch Name</label>
                        <input
                            type="text"
                            value={template.bankDetails.branchName}
                            onChange={e => updateBankField('branchName', e.target.value)}
                            className="form-input"
                            placeholder="e.g., Connaught Place, New Delhi"
                        />
                    </div>
                </div>
            </div>

            {/* Authorized Signatory */}
            <div className="space-y-4 pt-6 border-t border-border-color">
                <div>
                    <h4 className="font-bold text-text-primary">Authorized Signatory</h4>
                    <p className="text-xs text-text-muted mt-0.5">Upload a stamp or signature image (PNG/JPG, max 1MB) to embed in prints and PDFs.</p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-start">
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Signatory Label</label>
                        <input
                            type="text"
                            value={template.signatoryLabel}
                            onChange={e => updateTemplate({ signatoryLabel: e.target.value })}
                            className="form-input"
                            placeholder="Authorized Signatory"
                        />
                    </div>
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1">Signature Image</label>
                        <div className="flex items-center gap-3">
                            {template.signatoryImage && (
                                <div className="relative group">
                                    <img
                                        src={template.signatoryImage}
                                        alt="Signature Preview"
                                        className="h-12 w-24 object-contain border border-border-color rounded bg-white p-1"
                                    />
                                    <button
                                        type="button"
                                        onClick={() => updateTemplate({ signatoryImage: undefined })}
                                        className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full p-1 opacity-0 group-hover:opacity-100 transition-opacity"
                                        title="Remove Signature"
                                        aria-label="Remove signature"
                                    >
                                        <IconX className="h-3 w-3" />
                                    </button>
                                </div>
                            )}
                            <label className="cursor-pointer bg-bg-tertiary hover:bg-border-color text-text-secondary px-3 py-2 rounded-lg text-xs font-medium transition">
                                <span>{template.signatoryImage ? 'Change Signature' : 'Upload Signature'}</span>
                                <input type="file" accept="image/*" className="hidden" onChange={handleSignatureUpload} />
                            </label>
                            <span className="text-xs text-text-muted">Max 1MB</span>
                        </div>
                    </div>
                </div>
            </div>

            {/* Invoice Theme & Paper Size */}
            <div className="space-y-4 pt-6 border-t border-border-color">
                <div>
                    <h4 className="font-bold text-text-primary">Invoice Template &amp; Layout</h4>
                    <p className="text-xs text-text-muted mt-0.5">Choose a GST theme, default paper format, accent color, and visible optional fields.</p>
                </div>

                <div>
                    <label className="block text-xs font-medium text-text-secondary mb-2">Invoice Theme</label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {THEME_ORDER.map(themeId => {
                            const info = THEME_META[themeId];
                            const selected = template.theme === themeId;
                            return (
                                <button
                                    key={themeId}
                                    type="button"
                                    onClick={() => handleThemeChange(themeId)}
                                    className={`text-left p-3 rounded-lg border transition ${
                                        selected
                                            ? 'border-brand-red bg-brand-red/5 ring-1 ring-brand-red'
                                            : 'border-border-color bg-bg-primary hover:bg-bg-tertiary/50'
                                    }`}
                                    aria-pressed={selected}
                                >
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="font-semibold text-sm text-text-primary">{info.label}</span>
                                        <span className="text-[10px] uppercase font-semibold px-1.5 py-0.5 rounded bg-bg-tertiary text-text-muted">
                                            {PAPER_SIZE_META[info.recommendedPaperSize].shortLabel}
                                        </span>
                                    </div>
                                    <p className="text-xs text-text-muted mt-1 leading-snug">{info.description}</p>
                                </button>
                            );
                        })}
                    </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1.5">Default Paper Size</label>
                        <select
                            value={template.paperSize}
                            onChange={e => updateTemplate({ paperSize: e.target.value as InvoicePaperSize })}
                            className="form-input"
                        >
                            {PAPER_SIZE_ORDER.map(size => (
                                <option key={size} value={size}>{PAPER_SIZE_META[size].label}</option>
                            ))}
                        </select>
                    </div>

                    <div>
                        <label className="block text-xs font-medium text-text-secondary mb-1.5">Accent Color</label>
                        <div className="flex items-center gap-2 flex-wrap">
                            {ACCENT_COLOR_PRESETS.map(preset => (
                                <button
                                    key={preset.value}
                                    type="button"
                                    onClick={() => updateTemplate({ accentColor: preset.value })}
                                    className={`h-7 w-7 rounded-full border-2 transition ${
                                        template.accentColor.toLowerCase() === preset.value.toLowerCase()
                                            ? 'border-text-primary scale-110'
                                            : 'border-transparent hover:scale-105'
                                    }`}
                                    style={{ backgroundColor: preset.value }}
                                    title={preset.label}
                                    aria-label={`Accent color ${preset.label}`}
                                />
                            ))}
                            <input
                                type="color"
                                value={template.accentColor}
                                onChange={e => updateTemplate({ accentColor: e.target.value })}
                                className="h-7 w-9 rounded border border-border-color cursor-pointer bg-transparent"
                                aria-label="Custom accent color"
                            />
                        </div>
                    </div>
                </div>

                {/* Field Visibility Toggles */}
                <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <label className="block text-xs font-medium text-text-secondary">Optional Field Visibility</label>
                        <span className="text-[11px] text-status-blue-text bg-status-blue-bg/40 border border-status-blue-text/20 rounded px-2 py-0.5">
                            GSTIN, Invoice No., Date, Tax Breakup &amp; Total are always shown
                        </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {FIELD_TOGGLE_ITEMS.map(item => (
                            <label
                                key={item.key}
                                className="flex items-start gap-2.5 p-2.5 rounded-lg border border-border-color bg-bg-primary hover:bg-bg-tertiary/40 cursor-pointer transition"
                            >
                                <input
                                    type="checkbox"
                                    checked={template.fields[item.key]}
                                    onChange={e => toggleField(item.key, e.target.checked)}
                                    className="mt-0.5 h-4 w-4 rounded border-border-color text-brand-red focus:ring-brand-red"
                                />
                                <div className="min-w-0">
                                    <div className="text-xs font-semibold text-text-primary">{item.label}</div>
                                    <div className="text-[11px] text-text-muted leading-tight">{item.hint}</div>
                                </div>
                            </label>
                        ))}
                    </div>
                </div>
            </div>
        </div>
    );
};

interface InvoiceLivePreviewPaneProps {
    firm: Firm;
}

export const InvoiceLivePreviewPane: React.FC<InvoiceLivePreviewPaneProps> = ({ firm }) => {
    const [previewKind, setPreviewKind] = useState<'invoice' | 'service'>('invoice');
    const template = useMemo(() => resolveInvoiceTemplate(firm.invoiceTemplate), [firm.invoiceTemplate]);

    const sampleDoc = useMemo(
        () => (previewKind === 'invoice'
            ? buildSampleInvoiceDocument(firm)
            : buildSampleServiceReceiptDocument(firm)),
        [previewKind, firm]
    );

    return (
        <div className="flex flex-col h-full">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-border-color">
                <div>
                    <h4 className="font-bold text-text-primary text-sm">Live Template Preview</h4>
                    <p className="text-xs text-text-muted">
                        {THEME_META[template.theme].label} • {PAPER_SIZE_META[template.paperSize].label}
                    </p>
                </div>
                <div className="flex items-center gap-1 p-0.5 bg-bg-primary rounded-lg border border-border-color">
                    <button
                        type="button"
                        onClick={() => setPreviewKind('invoice')}
                        className={`px-2.5 py-1 rounded-md text-xs font-medium transition ${
                            previewKind === 'invoice'
                                ? 'bg-bg-secondary shadow-sm text-text-primary'
                                : 'text-text-muted hover:text-text-primary'
                        }`}
                    >
                        Tax Invoice
                    </button>
                    <button
                        type="button"
                        onClick={() => setPreviewKind('service')}
                        className={`px-2.5 py-1 rounded-md text-xs font-medium transition ${
                            previewKind === 'service'
                                ? 'bg-bg-secondary shadow-sm text-text-primary'
                                : 'text-text-muted hover:text-text-primary'
                        }`}
                    >
                        Service Receipt
                    </button>
                </div>
            </div>

            <div className="flex-1 rounded-xl bg-gray-100 border border-border-color p-3 sm:p-4 overflow-auto max-h-[820px]">
                <InvoiceTemplateRenderer
                    id="settings-invoice-preview"
                    document={sampleDoc}
                    firm={firm}
                    template={template}
                    className="shadow-sm rounded"
                />
            </div>
        </div>
    );
};
