import React, { useState } from 'react';
import { INDIAN_STATES } from '../indianGST.ts';
import { useWorkspace } from '../context/WorkspaceContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { BrandMark } from './BrandMark.tsx';
import { IconAlertTriangle, IconBuildingBank, IconCalendar, IconChevronRight, IconReceipt, IconShieldCheck, IconSparkles } from './icons.tsx';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

function getDefaultFinancialYearStart(): string {
    const now = new Date();
    const year = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    return `${year}-04-01`;
}

export const CreateCompanyWizard: React.FC = () => {
    const { provisionWorkspace, switchMode, isSwitching } = useWorkspace();
    const { userRole, user, logout } = useAuth();
    const { addToast } = useToast();

    const isAdmin = userRole === 'admin';
    const [step, setStep] = useState<1 | 2 | 3>(1);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Step 1: Company Identity & GST
    const [legalName, setLegalName] = useState('');
    const [stateCode, setStateCode] = useState('27');
    const [gstin, setGstin] = useState('');
    const [taxRegime, setTaxRegime] = useState<'Regular' | 'Composition'>('Regular');
    const [gstRate, setGstRate] = useState<number>(18);
    const [address, setAddress] = useState('');
    const [phone, setPhone] = useState('');
    const [email, setEmail] = useState('');

    // Step 2: Financial Year & Billing
    const [financialYearStart, setFinancialYearStart] = useState(getDefaultFinancialYearStart());
    const [invoicePrefix, setInvoicePrefix] = useState('INV');
    const [invoiceTerms, setInvoiceTerms] = useState(
        '1. Goods once sold will not be taken back.\n2. Warranty as per manufacturer policy only.'
    );

    // Step 3: Bank & UPI Details
    const [upiId, setUpiId] = useState('');
    const [bankName, setBankName] = useState('');
    const [bankAccountNumber, setBankAccountNumber] = useState('');
    const [bankIfsc, setBankIfsc] = useState('');
    const [bankBranch, setBankBranch] = useState('');

    const handleGstinChange = (raw: string) => {
        const upper = raw.toUpperCase().replace(/\s+/g, '');
        setGstin(upper);
        if (upper.length >= 2) {
            const prefix = upper.slice(0, 2);
            if (INDIAN_STATES.some(s => s.code === prefix)) {
                setStateCode(prefix);
            }
        }
    };

    const handleTaxRegimeChange = (regime: 'Regular' | 'Composition') => {
        setTaxRegime(regime);
        setGstRate(regime === 'Composition' ? 1 : 18);
    };

    const validateStep1 = (): string | null => {
        if (!legalName.trim()) return 'Please enter your company or shop legal name.';
        if (!stateCode) return 'Please select your state (Place of Supply).';
        const trimmedGstin = gstin.trim();
        if (trimmedGstin && !GSTIN_REGEX.test(trimmedGstin)) {
            return 'GSTIN must be 15 characters in valid format (e.g. 27AABCU9603R1ZM), or leave blank if unregistered.';
        }
        return null;
    };

    const validateStep2 = (): string | null => {
        if (!financialYearStart) return 'Please select a financial year start date.';
        if (!invoicePrefix.trim()) return 'Please enter an invoice prefix (e.g. INV).';
        return null;
    };

    const handleNext = (e?: React.MouseEvent) => {
        e?.preventDefault();
        e?.stopPropagation();
        setError(null);
        if (step === 1) {
            const err = validateStep1();
            if (err) { setError(err); return; }
            setStep(2);
        } else if (step === 2) {
            const err = validateStep2();
            if (err) { setError(err); return; }
            setStep(3);
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        const err1 = validateStep1();
        if (err1) { setStep(1); setError(err1); return; }
        const err2 = validateStep2();
        if (err2) { setStep(2); setError(err2); return; }

        setSubmitting(true);
        try {
            await provisionWorkspace({
                legalName: legalName.trim(),
                gstin: gstin.trim() || undefined,
                stateCode,
                address: address.trim() || undefined,
                phone: phone.trim() || undefined,
                email: email.trim() || undefined,
                taxRegime,
                gstRate,
                financialYearStart,
                invoicePrefix: invoicePrefix.trim().toUpperCase(),
                invoiceTerms: invoiceTerms.trim() || undefined,
                upiId: upiId.trim() || undefined,
                bankName: bankName.trim() || undefined,
                bankAccountNumber: bankAccountNumber.trim() || undefined,
                bankIfsc: bankIfsc.trim().toUpperCase() || undefined,
                bankBranch: bankBranch.trim() || undefined,
            });
            addToast(`Workspace "${legalName.trim()}" created with clean live books.`, 'success');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to create company workspace.');
        } finally {
            setSubmitting(false);
        }
    };

    const handleEnterDemo = async () => {
        setError(null);
        try {
            await switchMode('demo');
            addToast('Entered isolated Demo Sandbox. Changes will not affect live books.', 'info');
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not switch to Demo Sandbox.');
        }
    };

    const steps = [
        { num: 1 as const, label: 'Company & GST', icon: <IconShieldCheck className="h-4 w-4" /> },
        { num: 2 as const, label: 'Financial Year & Billing', icon: <IconCalendar className="h-4 w-4" /> },
        { num: 3 as const, label: 'Bank & UPI', icon: <IconBuildingBank className="h-4 w-4" /> },
    ];

    return (
        <div className="min-h-screen bg-bg-primary text-text-primary flex flex-col items-center justify-center p-4 sm:p-6">
            <div className="w-full max-w-2xl">
                {/* Header */}
                <div className="flex items-center justify-between mb-6">
                    <div className="flex items-center gap-3">
                        <BrandMark className="h-10 w-10" />
                        <div>
                            <h1 className="text-xl font-bold text-text-primary">Welcome to SalEdge</h1>
                            <p className="text-xs text-text-muted">
                                Signed in as <span className="font-semibold text-text-secondary">{user?.displayName || user?.username}</span>
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={handleEnterDemo}
                            disabled={isSwitching || submitting}
                            className="btn-secondary btn-sm flex items-center gap-1.5 border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500/10"
                        >
                            <IconSparkles className="h-4 w-4" />
                            <span>{isSwitching ? 'Opening Demo...' : 'Try Demo Sandbox'}</span>
                        </button>
                        <button
                            type="button"
                            onClick={logout}
                            className="btn-secondary btn-sm"
                        >
                            Sign Out
                        </button>
                    </div>
                </div>

                <div className="card-section overflow-hidden shadow-xl">
                    {!isAdmin ? (
                        <div className="p-8 text-center space-y-4">
                            <div className="mx-auto h-14 w-14 rounded-2xl bg-amber-500/10 text-amber-600 flex items-center justify-center">
                                <IconAlertTriangle className="h-7 w-7" />
                            </div>
                            <h2 className="text-xl font-bold text-text-primary">Company Setup Pending</h2>
                            <p className="text-sm text-text-muted max-w-md mx-auto">
                                Your administrator needs to create the live company workspace before live billing books are available.
                                In the meantime, you can explore SalEdge safely in the isolated Demo Sandbox.
                            </p>
                            <div className="pt-2 flex justify-center">
                                <button
                                    type="button"
                                    onClick={handleEnterDemo}
                                    disabled={isSwitching}
                                    className="btn-primary"
                                >
                                    <IconSparkles className="h-4 w-4" />
                                    {isSwitching ? 'Opening Demo Sandbox...' : 'Explore in Demo Sandbox'}
                                </button>
                            </div>
                        </div>
                    ) : (
                        <>
                            {/* Wizard Header & Stepper */}
                            <div className="p-6 border-b border-border-color bg-bg-secondary/60">
                                <h2 className="text-lg font-bold text-text-primary">Create Your Company Workspace</h2>
                                <p className="text-sm text-text-muted mt-1">
                                    Set up your official GST billing entity. Your live books start completely clean — zero sample invoices or demo stock.
                                </p>

                                <div className="grid grid-cols-3 gap-2 mt-5">
                                    {steps.map(s => {
                                        const isActive = step === s.num;
                                        const isDone = step > s.num;
                                        return (
                                            <button
                                                key={s.num}
                                                type="button"
                                                onClick={() => { if (s.num < step) { setError(null); setStep(s.num); } }}
                                                className={`flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold border transition text-left ${
                                                    isActive
                                                        ? 'bg-brand-red/10 border-brand-red text-brand-red'
                                                        : isDone
                                                            ? 'bg-green-500/10 border-green-500/30 text-green-700 dark:text-green-400 cursor-pointer'
                                                            : 'bg-bg-primary border-border-color text-text-muted cursor-default'
                                                }`}
                                            >
                                                <span className="flex-shrink-0">{s.icon}</span>
                                                <span className="truncate">{s.num}. {s.label}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            <form onSubmit={handleSubmit} className="p-6 space-y-5">
                                {error && (
                                    <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-600 dark:text-red-400 flex items-start gap-2">
                                        <IconAlertTriangle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                                        <span>{error}</span>
                                    </div>
                                )}

                                {step === 1 && (
                                    <div className="space-y-4">
                                        <div>
                                            <label htmlFor="wizard-legal-name" className="block text-sm font-semibold text-text-secondary mb-1">
                                                Legal Company / Shop Name <span className="text-brand-red">*</span>
                                            </label>
                                            <input
                                                id="wizard-legal-name"
                                                type="text"
                                                required
                                                value={legalName}
                                                onChange={e => setLegalName(e.target.value)}
                                                placeholder="e.g. Sri Venkateswara Battery House"
                                                className="form-input"
                                            />
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label htmlFor="wizard-gstin" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    GSTIN <span className="text-xs font-normal text-text-muted">(Optional if unregistered)</span>
                                                </label>
                                                <input
                                                    id="wizard-gstin"
                                                    type="text"
                                                    maxLength={15}
                                                    value={gstin}
                                                    onChange={e => handleGstinChange(e.target.value)}
                                                    placeholder="e.g. 27AABCU9603R1ZM"
                                                    className="form-input font-mono uppercase"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor="wizard-state" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    State (Place of Supply) <span className="text-brand-red">*</span>
                                                </label>
                                                <select
                                                    id="wizard-state"
                                                    value={stateCode}
                                                    onChange={e => setStateCode(e.target.value)}
                                                    className="form-input"
                                                >
                                                    {INDIAN_STATES.map(s => (
                                                        <option key={s.code} value={s.code}>
                                                            {s.code} - {s.name}
                                                        </option>
                                                    ))}
                                                </select>
                                            </div>
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label htmlFor="wizard-regime" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    GST Tax Regime
                                                </label>
                                                <select
                                                    id="wizard-regime"
                                                    value={taxRegime}
                                                    onChange={e => handleTaxRegimeChange(e.target.value as 'Regular' | 'Composition')}
                                                    className="form-input"
                                                >
                                                    <option value="Regular">Regular (Full GST Breakdown)</option>
                                                    <option value="Composition">Composition Scheme</option>
                                                </select>
                                            </div>
                                            <div>
                                                <label htmlFor="wizard-gst-rate" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Default GST Rate (%)
                                                </label>
                                                <input
                                                    id="wizard-gst-rate"
                                                    type="number"
                                                    min={0}
                                                    max={28}
                                                    value={gstRate}
                                                    onChange={e => setGstRate(Number(e.target.value))}
                                                    className="form-input"
                                                />
                                            </div>
                                        </div>

                                        <div>
                                            <label htmlFor="wizard-address" className="block text-sm font-semibold text-text-secondary mb-1">
                                                Shop Address
                                            </label>
                                            <input
                                                id="wizard-address"
                                                type="text"
                                                value={address}
                                                onChange={e => setAddress(e.target.value)}
                                                placeholder="Street address, City, PIN"
                                                className="form-input"
                                            />
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label htmlFor="wizard-phone" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Phone Number
                                                </label>
                                                <input
                                                    id="wizard-phone"
                                                    type="text"
                                                    value={phone}
                                                    onChange={e => setPhone(e.target.value)}
                                                    placeholder="+91 98765 43210"
                                                    className="form-input"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor="wizard-email" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Business Email
                                                </label>
                                                <input
                                                    id="wizard-email"
                                                    type="email"
                                                    value={email}
                                                    onChange={e => setEmail(e.target.value)}
                                                    placeholder="billing@yourshop.in"
                                                    className="form-input"
                                                />
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {step === 2 && (
                                    <div className="space-y-4">
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label htmlFor="wizard-fy-start" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Financial Year Start <span className="text-brand-red">*</span>
                                                </label>
                                                <input
                                                    id="wizard-fy-start"
                                                    type="date"
                                                    required
                                                    value={financialYearStart}
                                                    onChange={e => setFinancialYearStart(e.target.value)}
                                                    className="form-input"
                                                />
                                                <p className="text-xs text-text-muted mt-1">Standard Indian FY starts on April 1.</p>
                                            </div>
                                            <div>
                                                <label htmlFor="wizard-invoice-prefix" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Invoice Prefix <span className="text-brand-red">*</span>
                                                </label>
                                                <input
                                                    id="wizard-invoice-prefix"
                                                    type="text"
                                                    maxLength={12}
                                                    required
                                                    value={invoicePrefix}
                                                    onChange={e => setInvoicePrefix(e.target.value.toUpperCase())}
                                                    placeholder="INV"
                                                    className="form-input font-mono uppercase"
                                                />
                                                <p className="text-xs text-text-muted mt-1">
                                                    Example: <span className="font-mono">{invoicePrefix || 'INV'}-2026-001</span>
                                                </p>
                                            </div>
                                        </div>

                                        <div>
                                            <label htmlFor="wizard-invoice-terms" className="block text-sm font-semibold text-text-secondary mb-1">
                                                Invoice Terms & Conditions (Footer)
                                            </label>
                                            <textarea
                                                id="wizard-invoice-terms"
                                                value={invoiceTerms}
                                                onChange={e => setInvoiceTerms(e.target.value)}
                                                className="form-input h-28"
                                                placeholder="Terms printed at the bottom of GST invoices..."
                                            />
                                        </div>
                                    </div>
                                )}

                                {step === 3 && (
                                    <div className="space-y-4">
                                        <p className="text-xs text-text-muted bg-bg-tertiary/60 border border-border-color rounded-lg px-3 py-2 flex items-center gap-2">
                                            <IconReceipt className="h-4 w-4 text-brand-red flex-shrink-0" />
                                            <span>Optional — add bank or UPI details to print payment info & QR codes on customer invoices. You can edit these anytime in Settings.</span>
                                        </p>

                                        <div>
                                            <label htmlFor="wizard-upi" className="block text-sm font-semibold text-text-secondary mb-1">
                                                UPI ID (VPA) for Invoice QR Code
                                            </label>
                                            <input
                                                id="wizard-upi"
                                                type="text"
                                                value={upiId}
                                                onChange={e => setUpiId(e.target.value)}
                                                placeholder="e.g. yourshop@upi"
                                                className="form-input"
                                            />
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label htmlFor="wizard-bank-name" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Bank Name
                                                </label>
                                                <input
                                                    id="wizard-bank-name"
                                                    type="text"
                                                    value={bankName}
                                                    onChange={e => setBankName(e.target.value)}
                                                    placeholder="e.g. State Bank of India"
                                                    className="form-input"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor="wizard-bank-acct" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Account Number
                                                </label>
                                                <input
                                                    id="wizard-bank-acct"
                                                    type="text"
                                                    value={bankAccountNumber}
                                                    onChange={e => setBankAccountNumber(e.target.value)}
                                                    placeholder="Account number"
                                                    className="form-input font-mono"
                                                />
                                            </div>
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label htmlFor="wizard-bank-ifsc" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    IFSC Code
                                                </label>
                                                <input
                                                    id="wizard-bank-ifsc"
                                                    type="text"
                                                    value={bankIfsc}
                                                    onChange={e => setBankIfsc(e.target.value.toUpperCase())}
                                                    placeholder="e.g. SBIN0001234"
                                                    className="form-input font-mono uppercase"
                                                />
                                            </div>
                                            <div>
                                                <label htmlFor="wizard-bank-branch" className="block text-sm font-semibold text-text-secondary mb-1">
                                                    Branch
                                                </label>
                                                <input
                                                    id="wizard-bank-branch"
                                                    type="text"
                                                    value={bankBranch}
                                                    onChange={e => setBankBranch(e.target.value)}
                                                    placeholder="e.g. MG Road Branch"
                                                    className="form-input"
                                                />
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {/* Footer Navigation */}
                                <div className="pt-4 border-t border-border-color flex items-center justify-between gap-3">
                                    <div>
                                        {step > 1 && (
                                            <button
                                                type="button"
                                                onClick={() => { setError(null); setStep((step - 1) as 1 | 2); }}
                                                className="btn-secondary"
                                                disabled={submitting}
                                            >
                                                Back
                                            </button>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-2">
                                        {step < 3 ? (
                                            <button
                                                key="wizard-next"
                                                type="button"
                                                onClick={handleNext}
                                                className="btn-primary flex items-center gap-1"
                                            >
                                                <span>Next</span>
                                                <IconChevronRight className="h-4 w-4" />
                                            </button>
                                        ) : (
                                            <button
                                                key="wizard-submit"
                                                type="submit"
                                                disabled={submitting}
                                                className="btn-primary"
                                            >
                                                {submitting ? 'Creating Live Books...' : 'Create Company & Start'}
                                            </button>
                                        )}
                                    </div>
                                </div>
                            </form>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
};
