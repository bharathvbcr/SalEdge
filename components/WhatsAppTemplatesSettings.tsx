import React, { useState, useRef, useMemo } from 'react';
import {
    Firm,
    WhatsAppTemplateKey,
    WhatsAppTemplatePreset,
    WhatsAppTemplatesConfig,
} from '../types.ts';
import {
    DEFAULT_WHATSAPP_TEMPLATES,
    mergeWhatsAppTemplates,
    renderWhatsAppTemplate,
    TEMPLATE_PLACEHOLDERS,
} from '../utils/whatsappShare.ts';
import { buildUpiPayLink } from '../utils/upiQr.ts';

interface WhatsAppTemplatesSettingsProps {
    templates?: WhatsAppTemplatesConfig;
    activeFirm?: Firm;
    onChange: (next: WhatsAppTemplatesConfig) => void;
    onSave: () => void;
}

const TEMPLATE_TABS: Array<{ key: WhatsAppTemplateKey; label: string }> = [
    { key: 'paymentReminder', label: 'Payment Reminder' },
    { key: 'paymentReceipt', label: 'Payment Receipt' },
    { key: 'invoice', label: 'Invoice' },
    { key: 'quotation', label: 'Quotation' },
    { key: 'ledgerStatement', label: 'Ledger Statement' },
    { key: 'serviceReceipt', label: 'Service Receipt' },
];

export const WhatsAppTemplatesSettings: React.FC<WhatsAppTemplatesSettingsProps> = ({
    templates,
    activeFirm,
    onChange,
    onSave,
}) => {
    const effective = useMemo(() => mergeWhatsAppTemplates(templates), [templates]);
    const [activeTab, setActiveTab] = useState<WhatsAppTemplateKey>('paymentReminder');
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const shopName = activeFirm?.shopDetails.name || 'Usha Traders';
    const shopPhone = activeFirm?.shopDetails.phone || '+91 98765 43210';
    const currency = activeFirm?.financials.currencySymbol || '₹';
    const sampleUpiId = activeFirm?.financials.upiId?.trim() || 'shop@upi';

    const availableChips = useMemo(
        () => TEMPLATE_PLACEHOLDERS.filter(p => p.templates.includes(activeTab)),
        [activeTab]
    );

    const previewText = useMemo(() => {
        const isQuotation = activeTab === 'quotation';
        const upiLink = buildUpiPayLink({
            upiId: sampleUpiId,
            payeeName: shopName,
            amount: 4250,
            note: 'Invoice INV-1042',
            isQuotation,
        });
        return renderWhatsAppTemplate(effective[activeTab], {
            customerName: 'Rajesh Sharma',
            shopName,
            shopPhone,
            invoiceNumber: 'INV-1042',
            date: new Date().toLocaleDateString('en-IN'),
            dueDate: new Date(Date.now() - 5 * 86400000).toLocaleDateString('en-IN'),
            totalAmount: `${currency}6,500.00`,
            amountDue: `${currency}4,250.00`,
            voucherNumber: 'VCH-2026-0042',
            amountPaid: `${currency}5,000.00`,
            paymentMethod: 'UPI',
            referenceNumber: 'UTR98210455',
            allocationsSummary: `Bill #INV-1042 (${currency}4,250.00), Advance (${currency}750.00)`,
            overdueDays: '5 days overdue',
            itemsSummary: '1x Exide Mileage 35Ah, 1x Distilled Water',
            ledgerSummary: '3 invoices, 2 payments recorded',
            jobId: 'SRV-208',
            vehicleDetails: 'MH-12-AB-4321 (Swift)',
            serviceDescription: 'Battery Charging & Terminal Cleaning',
            upiLink,
        });
    }, [activeTab, effective, shopName, shopPhone, currency, sampleUpiId]);

    const handleSelectPreset = (preset: WhatsAppTemplatePreset) => {
        onChange({ ...DEFAULT_WHATSAPP_TEMPLATES[preset] });
    };

    const handleTemplateChange = (value: string) => {
        onChange({
            ...effective,
            [activeTab]: value,
        });
    };

    const handleInsertPlaceholder = (token: string) => {
        const el = textareaRef.current;
        const currentText = effective[activeTab];
        if (!el) {
            handleTemplateChange(`${currentText}${currentText.endsWith(' ') || currentText === '' ? '' : ' '}${token}`);
            return;
        }
        const start = el.selectionStart ?? currentText.length;
        const end = el.selectionEnd ?? currentText.length;
        const updated = currentText.slice(0, start) + token + currentText.slice(end);
        handleTemplateChange(updated);
        requestAnimationFrame(() => {
            el.focus();
            const cursor = start + token.length;
            el.setSelectionRange(cursor, cursor);
        });
    };

    const handleResetCurrent = () => {
        onChange({
            ...effective,
            [activeTab]: DEFAULT_WHATSAPP_TEMPLATES[effective.preset][activeTab],
        });
    };

    const handleResetAll = () => {
        onChange({ ...DEFAULT_WHATSAPP_TEMPLATES[effective.preset] });
    };

    return (
        <div className="space-y-4">
            {/* Built-in language preset selector */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-text-muted mb-1">
                        Language Preset
                    </p>
                    <div className="inline-flex items-center gap-1 p-1 bg-bg-primary rounded-lg border border-border-color">
                        <button
                            type="button"
                            onClick={() => handleSelectPreset('english')}
                            aria-pressed={effective.preset === 'english'}
                            className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                                effective.preset === 'english'
                                    ? 'bg-bg-secondary shadow-sm text-text-primary'
                                    : 'text-text-muted hover:text-text-primary'
                            }`}
                        >
                            English
                        </button>
                        <button
                            type="button"
                            onClick={() => handleSelectPreset('hinglish')}
                            aria-pressed={effective.preset === 'hinglish'}
                            className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                                effective.preset === 'hinglish'
                                    ? 'bg-bg-secondary shadow-sm text-text-primary'
                                    : 'text-text-muted hover:text-text-primary'
                            }`}
                        >
                            Hinglish
                        </button>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={handleResetCurrent}
                        className="btn-secondary btn-sm"
                    >
                        Reset Tab
                    </button>
                    <button
                        type="button"
                        onClick={handleResetAll}
                        className="btn-secondary btn-sm"
                    >
                        Reset to Default
                    </button>
                </div>
            </div>

            {/* Template type selector */}
            <div className="flex flex-wrap gap-1.5 border-b border-border-color pb-2">
                {TEMPLATE_TABS.map(tab => (
                    <button
                        key={tab.key}
                        type="button"
                        onClick={() => setActiveTab(tab.key)}
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold transition ${
                            activeTab === tab.key
                                ? 'bg-brand-red text-white shadow-sm'
                                : 'bg-bg-primary text-text-secondary hover:text-text-primary border border-border-color'
                        }`}
                    >
                        {tab.label}
                    </button>
                ))}
            </div>

            {/* Placeholder chips */}
            <div>
                <p className="text-xs font-medium text-text-muted mb-1.5">
                    Click a placeholder to insert at cursor:
                </p>
                <div className="flex flex-wrap gap-1.5">
                    {availableChips.map(chip => (
                        <button
                            key={chip.token}
                            type="button"
                            onClick={() => handleInsertPlaceholder(chip.token)}
                            className="px-2 py-1 text-xs font-mono rounded-md bg-bg-tertiary hover:bg-brand-red/10 hover:text-brand-red border border-border-color text-text-secondary transition"
                            title={`Insert ${chip.label}`}
                        >
                            {chip.token}
                        </button>
                    ))}
                </div>
                {activeTab === 'quotation' && (
                    <p className="text-xs text-text-muted mt-1.5">
                        Quotations never include UPI payment links.
                    </p>
                )}
            </div>

            {/* Editor + Live Preview */}
            <div className="space-y-4">
                <div>
                    <label className="block text-xs font-semibold uppercase tracking-wider text-text-muted mb-1.5">
                        Message Template
                    </label>
                    <textarea
                        ref={textareaRef}
                        rows={6}
                        value={effective[activeTab]}
                        onChange={e => handleTemplateChange(e.target.value)}
                        className="form-input font-mono text-xs leading-relaxed"
                        placeholder="Write your WhatsApp message template..."
                    />
                </div>
                <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-text-muted mb-1.5">
                        Live WhatsApp Preview (Sample Data)
                    </p>
                    <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex flex-col justify-between">
                        <pre className="whitespace-pre-wrap font-sans text-xs text-text-primary leading-relaxed break-words">
                            {previewText || '(Empty message)'}
                        </pre>
                        <p className="text-[10px] text-text-muted mt-3 pt-2 border-t border-emerald-500/20">
                            {activeFirm?.financials.upiId?.trim()
                                ? `Using firm UPI ID: ${activeFirm.financials.upiId}`
                                : 'Tip: Set your firm UPI ID above to embed live upi://pay links in reminders.'}
                        </p>
                    </div>
                </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-border-color">
                <p className="text-xs text-text-muted">
                    Note: Reminder &ldquo;Sent&rdquo; status records launching WhatsApp from SalEdge — it does not confirm message delivery.
                </p>
                <button type="button" onClick={onSave} className="btn-primary btn-sm">
                    Save Templates
                </button>
            </div>
        </div>
    );
};
