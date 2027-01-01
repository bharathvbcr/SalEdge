import React, { useState, useEffect, useRef } from 'react';
import { IconAlertTriangle, IconChevronDown, IconPlus, IconX } from '../icons.tsx';
import { INDIAN_STATES, getStateCodeFromGSTIN } from '../../indianGST.ts';
import { CustomerRecord } from '../../utils/customerLookup.ts';
import { CustomerData } from './types.ts';
import { useSuggestionList } from '../../hooks/useSuggestionList.ts';
import { FormField, FormInput, FormSelect, FormTextarea } from '../FormField.tsx';
import { normalizeCustomerPhone } from '../../utils/customerMigration.ts';
import { optionalGstinSchema } from '../../utils/formSchemas.ts';
import { hasDistinctShippingAddress } from '../../utils/invoiceTemplate.ts';

export interface InlineNewCustomerDraft {
    name: string;
    phone: string;
    address: string;
    gstin: string;
    vehicleNumber: string;
    vehicleModel: string;
    saleCategory: string;
}

interface SalesFormCustomerSectionProps {
    saleDate: string;
    setSaleDate: (v: string) => void;
    saleDateError?: string;
    invoiceNumber: string;
    setInvoiceNumber: (v: string) => void;
    selectedCustomerId?: string;
    customerName: string;
    customerPhone: string;
    customerSearchQuery: string;
    onCustomerSearchChange: (value: string) => void;
    onSelectCustomer: (customer: CustomerRecord) => void;
    onCreateCustomer?: (draft: InlineNewCustomerDraft) => boolean;
    customerSuggestions: CustomerRecord[];
    showSuggestions: boolean;
    setShowSuggestions: (v: boolean) => void;
    phoneError: string;
    customerNameError?: string;
    customerGstError?: string;
    focusField?: string | null;
    onFocusHandled?: () => void;
    saleCategory: string;
    setSaleCategory: (v: string) => void;
    saleCategories: string[];
    categoryLabels: { sectionTitle: string; idLabel: string; idPlaceholder: string; modelLabel: string; modelPlaceholder: string };
    vehicleNumber: string;
    setVehicleNumber: (v: string) => void;
    vehicleModel: string;
    setVehicleModel: (v: string) => void;
    customerGst: string;
    setCustomerGst: (v: string) => void;
    placeOfSupply: string;
    setPlaceOfSupply: (v: string) => void;
    isInterstate?: boolean;
    billingAddress: string;
    setBillingAddress: (v: string) => void;
    shippingAddress: string;
    setShippingAddress: (v: string) => void;
    transporterName: string;
    setTransporterName: (v: string) => void;
    lrNumber: string;
    setLrNumber: (v: string) => void;
    dispatchVehicleNumber: string;
    setDispatchVehicleNumber: (v: string) => void;
    selectedCustomerData: CustomerData | null;
    creditLimitWarning: string | null;
    currencySymbol: string;
    isReturnMode: boolean;
    onWalkInPreset: () => void;
    compact?: boolean;
}

export const SalesFormCustomerSection: React.FC<SalesFormCustomerSectionProps> = ({
    saleDate, setSaleDate, saleDateError, invoiceNumber, setInvoiceNumber,
    selectedCustomerId, customerName, customerPhone, customerSearchQuery, onCustomerSearchChange,
    onSelectCustomer, onCreateCustomer, customerSuggestions, showSuggestions, setShowSuggestions,
    phoneError, customerNameError, customerGstError, focusField, onFocusHandled,
    saleCategory, setSaleCategory, saleCategories, categoryLabels,
    vehicleNumber, setVehicleNumber, vehicleModel, setVehicleModel,
    customerGst, setCustomerGst, placeOfSupply, setPlaceOfSupply, isInterstate = false,
    billingAddress, setBillingAddress,
    shippingAddress, setShippingAddress,
    transporterName, setTransporterName,
    lrNumber, setLrNumber,
    dispatchVehicleNumber, setDispatchVehicleNumber,
    selectedCustomerData, creditLimitWarning,
    currencySymbol, isReturnMode, onWalkInPreset, compact = false,
}) => {
    const [showAdvanced, setShowAdvanced] = useState(Boolean(
        customerGst.trim() ||
        billingAddress ||
        shippingAddress.trim() ||
        transporterName.trim() ||
        lrNumber.trim() ||
        dispatchVehicleNumber.trim() ||
        customerGstError ||
        isInterstate
    ));
    const [sameAsBilling, setSameAsBilling] = useState(
        () => !hasDistinctShippingAddress(billingAddress, shippingAddress)
    );
    const saleDateRef = useRef<HTMLInputElement>(null);
    const customerSearchRef = useRef<HTMLInputElement>(null);
    const customerGstRef = useRef<HTMLInputElement>(null);
    const [showNewCustomerForm, setShowNewCustomerForm] = useState(false);
    const [newCustName, setNewCustName] = useState('');
    const [newCustPhone, setNewCustPhone] = useState('');
    const [newCustAddress, setNewCustAddress] = useState('');
    const [newCustGstin, setNewCustGstin] = useState('');
    const [newCustVehicleNo, setNewCustVehicleNo] = useState('');
    const [newCustVehicleModel, setNewCustVehicleModel] = useState('');
    const [newCustError, setNewCustError] = useState('');

    const { highlightIndex, setHighlightIndex, resetHighlight, handleKeyDown } = useSuggestionList(
        customerSuggestions,
        (c) => { if (c) { onSelectCustomer(c); resetHighlight(); } }
    );

    useEffect(() => {
        if (
            customerGst.trim() ||
            isInterstate ||
            shippingAddress.trim() ||
            transporterName.trim() ||
            lrNumber.trim() ||
            dispatchVehicleNumber.trim()
        ) {
            setShowAdvanced(true);
        }
    }, [customerGst, isInterstate, shippingAddress, transporterName, lrNumber, dispatchVehicleNumber]);

    useEffect(() => {
        if (hasDistinctShippingAddress(billingAddress, shippingAddress)) {
            setSameAsBilling(false);
        }
    }, [billingAddress, shippingAddress]);

    useEffect(() => {
        if (customerGstError || focusField === 'customerGst') {
            setShowAdvanced(true);
        }
    }, [customerGstError, focusField]);

    useEffect(() => {
        if (!focusField) return;
        const timer = setTimeout(() => {
            if (focusField === 'saleDate') {
                saleDateRef.current?.focus();
            } else if (focusField === 'customerName' || focusField === 'customerPhone') {
                customerSearchRef.current?.focus();
            } else if (focusField === 'customerGst') {
                customerGstRef.current?.focus();
            }
            onFocusHandled?.();
        }, 0);
        return () => clearTimeout(timer);
    }, [focusField, showAdvanced, onFocusHandled]);

    const openInlineNewCustomer = (seedQuery?: string) => {
        const seed = (seedQuery ?? customerSearchQuery).trim();
        const digits = seed.replace(/\D/g, '');
        if (/^\d{10}$/.test(digits)) {
            setNewCustPhone(digits);
            setNewCustName('');
        } else if (seed && seed.toLowerCase() !== 'walk-in') {
            setNewCustName(seed);
            setNewCustPhone(customerPhone || '');
        } else {
            setNewCustName('');
            setNewCustPhone('');
        }
        setNewCustAddress(billingAddress || '');
        setNewCustGstin(customerGst || '');
        setNewCustVehicleNo(vehicleNumber || '');
        setNewCustVehicleModel(vehicleModel || '');
        setNewCustError('');
        setShowSuggestions(false);
        setShowNewCustomerForm(true);
    };

    const handleSaveInlineCustomer = () => {
        const trimmedName = newCustName.trim();
        if (!trimmedName) {
            setNewCustError('Customer name is required.');
            return;
        }
        const normalizedPhone = normalizeCustomerPhone(newCustPhone);
        if (normalizedPhone && !/^\d{10}$/.test(normalizedPhone)) {
            setNewCustError('Phone number must be 10 digits.');
            return;
        }
        const gstinCheck = optionalGstinSchema.safeParse(newCustGstin.trim().toUpperCase());
        if (!gstinCheck.success) {
            setNewCustError(gstinCheck.error.issues[0]?.message ?? 'Invalid GSTIN.');
            return;
        }
        setNewCustError('');
        if (onCreateCustomer) {
            const ok = onCreateCustomer({
                name: trimmedName,
                phone: normalizedPhone,
                address: newCustAddress.trim(),
                gstin: newCustGstin.trim().toUpperCase(),
                vehicleNumber: newCustVehicleNo.trim(),
                vehicleModel: newCustVehicleModel.trim(),
                saleCategory,
            });
            if (ok) {
                setShowNewCustomerForm(false);
                if (newCustGstin.trim() || newCustAddress.trim()) {
                    setShowAdvanced(true);
                }
            }
        }
    };

    const showGstFields = showAdvanced;
    const customerError = customerNameError || phoneError || undefined;

    return (
        <div className="space-y-4">
            {!isReturnMode && (
                <div className="flex flex-wrap items-center gap-2">
                    <button type="button" onClick={onWalkInPreset} className="btn-secondary btn-sm">
                        Walk-in Customer
                    </button>
                    {onCreateCustomer && (
                        <button
                            type="button"
                            onClick={() => showNewCustomerForm ? setShowNewCustomerForm(false) : openInlineNewCustomer()}
                            className="btn-secondary btn-sm flex items-center gap-1"
                        >
                            {showNewCustomerForm ? (
                                <><IconX className="h-3.5 w-3.5" /> Close New Customer</>
                            ) : (
                                <><IconPlus className="h-3.5 w-3.5" /> New Customer</>
                            )}
                        </button>
                    )}
                </div>
            )}

            {showNewCustomerForm && !isReturnMode && (
                <div className="p-4 rounded-lg border border-brand-red/30 bg-bg-secondary shadow-sm space-y-3">
                    <div className="flex items-center justify-between">
                        <h4 className="text-sm font-bold text-text-primary">Create &amp; Select New Customer</h4>
                        <button
                            type="button"
                            onClick={() => setShowNewCustomerForm(false)}
                            className="btn-icon"
                            aria-label="Close new customer form"
                        >
                            <IconX className="h-4 w-4" />
                        </button>
                    </div>
                    {newCustError && (
                        <p className="text-xs text-red-500 font-medium">{newCustError}</p>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <FormField label="Full Name" required htmlFor="inline-cust-name">
                            <input
                                id="inline-cust-name"
                                type="text"
                                value={newCustName}
                                onChange={e => { setNewCustName(e.target.value); if (newCustError) setNewCustError(''); }}
                                className="form-input"
                                placeholder="e.g. Rajesh Kumar"
                                autoFocus
                            />
                        </FormField>
                        <FormField label="Phone (10 digits)" htmlFor="inline-cust-phone">
                            <input
                                id="inline-cust-phone"
                                type="tel"
                                value={newCustPhone}
                                onChange={e => { setNewCustPhone(e.target.value); if (newCustError) setNewCustError(''); }}
                                className="form-input"
                                placeholder="Optional 10-digit mobile"
                                maxLength={15}
                            />
                        </FormField>
                        <FormField label="GSTIN (Optional)" htmlFor="inline-cust-gstin">
                            <input
                                id="inline-cust-gstin"
                                type="text"
                                value={newCustGstin}
                                onChange={e => setNewCustGstin(e.target.value.toUpperCase())}
                                className="form-input uppercase"
                                placeholder="15-char GSTIN"
                                maxLength={15}
                            />
                        </FormField>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                        <FormField label="Billing Address" htmlFor="inline-cust-address">
                            <input
                                id="inline-cust-address"
                                type="text"
                                value={newCustAddress}
                                onChange={e => setNewCustAddress(e.target.value)}
                                className="form-input"
                                placeholder="Street, city..."
                            />
                        </FormField>
                        <FormField label={categoryLabels.idLabel} htmlFor="inline-cust-vno">
                            <input
                                id="inline-cust-vno"
                                type="text"
                                value={newCustVehicleNo}
                                onChange={e => setNewCustVehicleNo(e.target.value)}
                                className="form-input"
                                placeholder={categoryLabels.idPlaceholder}
                            />
                        </FormField>
                        <FormField label={categoryLabels.modelLabel} htmlFor="inline-cust-vmodel">
                            <input
                                id="inline-cust-vmodel"
                                type="text"
                                value={newCustVehicleModel}
                                onChange={e => setNewCustVehicleModel(e.target.value)}
                                className="form-input"
                                placeholder={categoryLabels.modelPlaceholder}
                            />
                        </FormField>
                    </div>
                    <div className="flex justify-end gap-2 pt-1">
                        <button type="button" onClick={() => setShowNewCustomerForm(false)} className="btn-secondary btn-sm">
                            Cancel
                        </button>
                        <button type="button" onClick={handleSaveInlineCustomer} className="btn-primary btn-sm">
                            Save &amp; Select Customer
                        </button>
                    </div>
                </div>
            )}

            <div className={`grid grid-cols-1 ${compact ? 'gap-4' : 'md:grid-cols-3 gap-6'} p-4 bg-bg-tertiary/50 rounded-lg border border-border-color`}>
                <div className="space-y-3">
                    <h4 className="text-sm font-bold text-text-primary uppercase tracking-wide">Basic Details</h4>
                    <div className="grid grid-cols-2 gap-2">
                        <FormField label="Date" required error={saleDateError}>
                            <FormInput ref={saleDateRef} type="date" value={saleDate} onChange={e => setSaleDate(e.target.value)} required />
                        </FormField>
                        <FormField label="Invoice No. (Optional)">
                            <FormInput type="text" placeholder="Auto-generated if empty" value={invoiceNumber} onChange={e => setInvoiceNumber(e.target.value)} disabled={isReturnMode} maxLength={16} />
                        </FormField>
                    </div>
                    <div className="relative" onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}>
                        <FormField label="Customer (name or phone)" required error={customerError}>
                            <FormInput
                                ref={customerSearchRef}
                                type="text"
                                placeholder="Search customer by name or phone..."
                                value={customerSearchQuery}
                                onChange={e => onCustomerSearchChange(e.target.value)}
                                onFocus={() => {
                                    if (customerSuggestions.length > 0 || customerSearchQuery.trim()) {
                                        setShowSuggestions(true);
                                    }
                                }}
                                onKeyDown={handleKeyDown}
                                required
                                autoComplete="off"
                                disabled={isReturnMode}
                            />
                        </FormField>
                        {showSuggestions && !isReturnMode && (
                            <ul className="absolute z-20 w-full bg-bg-secondary border border-border-color rounded-md mt-1 max-h-56 overflow-y-auto shadow-lg">
                                {customerSuggestions.map((cust, i) => (
                                    <li
                                        key={cust.id || `${cust.name}|${cust.phone}`}
                                        onMouseDown={() => onSelectCustomer(cust)}
                                        onMouseEnter={() => setHighlightIndex(i)}
                                        className={`px-4 py-2 cursor-pointer ${i === highlightIndex ? 'bg-bg-tertiary' : 'hover:bg-bg-tertiary'}`}
                                    >
                                        <p className="font-medium text-text-primary">{cust.name}</p>
                                        <p className="text-xs text-text-muted">
                                            {cust.phone || 'No phone'}
                                            {cust.gst ? ` · GST: ${cust.gst}` : ''}
                                            {cust.lastSeen ? ` · Last: ${new Date(cust.lastSeen).toLocaleDateString()}` : ''}
                                        </p>
                                    </li>
                                ))}
                                {onCreateCustomer && (
                                    <li
                                        onMouseDown={() => openInlineNewCustomer(customerSearchQuery)}
                                        className="px-4 py-2.5 cursor-pointer text-sm font-semibold text-brand-red hover:bg-bg-tertiary border-t border-border-color flex items-center gap-1.5"
                                    >
                                        <IconPlus className="h-4 w-4" />
                                        {customerSearchQuery.trim()
                                            ? `Create new customer "${customerSearchQuery.trim()}"`
                                            : 'Create new customer'}
                                    </li>
                                )}
                            </ul>
                        )}
                    </div>
                    {(customerName || customerPhone) && (
                        <div className="flex items-center flex-wrap gap-1.5 text-xs text-text-muted px-1">
                            <span>Selected:</span>
                            <span className="font-medium text-text-primary">{customerName}</span>
                            {customerPhone ? <span>· {customerPhone}</span> : null}
                            {selectedCustomerId ? (
                                <span className="px-1.5 py-0.5 rounded bg-status-green-bg text-status-green-text text-[10px] font-semibold">
                                    Profile Linked
                                </span>
                            ) : customerName === 'Walk-in' ? (
                                <span className="px-1.5 py-0.5 rounded bg-bg-tertiary text-text-muted text-[10px] font-semibold border border-border-color">
                                    Walk-in
                                </span>
                            ) : null}
                        </div>
                    )}
                </div>

                <div className="space-y-3">
                    <h4 className="text-sm font-bold text-text-primary uppercase tracking-wide">{categoryLabels.sectionTitle}</h4>
                    <FormField label="Category">
                        <FormSelect value={saleCategory} onChange={e => setSaleCategory(e.target.value)} disabled={isReturnMode}>
                            <option value="">Select Category</option>
                            {saleCategories.map(cat => (
                                <option key={cat} value={cat}>{cat}</option>
                            ))}
                        </FormSelect>
                    </FormField>
                    <div className="grid grid-cols-2 gap-2">
                        <FormField label={categoryLabels.idLabel}>
                            <FormInput type="text" placeholder={categoryLabels.idPlaceholder} value={vehicleNumber} onChange={e => setVehicleNumber(e.target.value)} disabled={isReturnMode} />
                        </FormField>
                        <FormField label={categoryLabels.modelLabel}>
                            <FormInput type="text" placeholder={categoryLabels.modelPlaceholder} value={vehicleModel} onChange={e => setVehicleModel(e.target.value)} disabled={isReturnMode} />
                        </FormField>
                    </div>
                </div>

                {showGstFields ? (
                    <div className="space-y-3">
                        <h4 className="text-sm font-bold text-text-primary uppercase tracking-wide">B2B / GST Details</h4>
                        <div className="grid grid-cols-2 gap-2">
                            <FormField label="GSTIN (Optional)" error={customerGstError}>
                                <FormInput ref={customerGstRef} type="text" placeholder="For B2B Invoice" value={customerGst} onChange={e => {
                                    const gst = e.target.value.toUpperCase();
                                    setCustomerGst(gst);
                                    if (gst.length >= 2) {
                                        const stateCode = getStateCodeFromGSTIN(gst);
                                        if (stateCode && INDIAN_STATES.find(s => s.code === stateCode)) {
                                            setPlaceOfSupply(stateCode);
                                        }
                                    }
                                }} className="uppercase" disabled={isReturnMode} maxLength={15} />
                            </FormField>
                            <FormField label="Place of Supply">
                                <FormSelect value={placeOfSupply} onChange={e => setPlaceOfSupply(e.target.value)} disabled={isReturnMode}>
                                    <option value="">Select State</option>
                                    {INDIAN_STATES.map(state => (
                                        <option key={state.code} value={state.code}>{state.code} - {state.name}</option>
                                    ))}
                                </FormSelect>
                            </FormField>
                        </div>
                        <FormField label="Billing Address">
                            <FormTextarea placeholder="Enter billing address..." value={billingAddress} onChange={e => setBillingAddress(e.target.value)} className="h-24 resize-none" rows={3} disabled={isReturnMode} />
                        </FormField>
                        <label className="flex items-center gap-2 text-xs font-medium text-text-secondary cursor-pointer select-none">
                            <input
                                type="checkbox"
                                checked={sameAsBilling}
                                onChange={e => {
                                    const checked = e.target.checked;
                                    setSameAsBilling(checked);
                                    if (checked) setShippingAddress('');
                                }}
                                disabled={isReturnMode}
                                className="rounded border-border-color text-brand-red focus:ring-brand-red"
                            />
                            Same as billing address
                        </label>
                        {!sameAsBilling && (
                            <FormField label="Shipping Address">
                                <FormTextarea
                                    placeholder="Enter delivery / consignee address..."
                                    value={shippingAddress}
                                    onChange={e => setShippingAddress(e.target.value)}
                                    className="h-20 resize-none"
                                    rows={2}
                                    disabled={isReturnMode}
                                />
                            </FormField>
                        )}
                        <div className="pt-1 border-t border-border-color/60 space-y-2">
                            <p className="text-[11px] font-semibold text-text-muted uppercase tracking-wide">Transport &amp; Dispatch (Optional)</p>
                            <FormField label="Transporter Name">
                                <FormInput
                                    type="text"
                                    placeholder="e.g. VRL Logistics"
                                    value={transporterName}
                                    onChange={e => setTransporterName(e.target.value)}
                                    disabled={isReturnMode}
                                />
                            </FormField>
                            <div className="grid grid-cols-2 gap-2">
                                <FormField label="LR / GR Number">
                                    <FormInput
                                        type="text"
                                        placeholder="e.g. LR-2026-0412"
                                        value={lrNumber}
                                        onChange={e => setLrNumber(e.target.value)}
                                        disabled={isReturnMode}
                                    />
                                </FormField>
                                <FormField label="Dispatch Vehicle No.">
                                    <FormInput
                                        type="text"
                                        placeholder="e.g. MH 12 AB 9876"
                                        value={dispatchVehicleNumber}
                                        onChange={e => setDispatchVehicleNumber(e.target.value.toUpperCase())}
                                        className="uppercase"
                                        disabled={isReturnMode}
                                    />
                                </FormField>
                            </div>
                        </div>
                    </div>
                ) : (
                    <div className="flex items-end">
                        <button type="button" onClick={() => setShowAdvanced(true)} className="btn-link text-sm flex items-center gap-1">
                            <IconChevronDown className="h-4 w-4" /> B2B / GST details
                        </button>
                    </div>
                )}
            </div>

            {selectedCustomerData && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4 p-3 info-panel text-sm">
                    <div className="text-center"><span className="font-semibold text-text-muted">Last Visit:</span> {new Date(selectedCustomerData.lastSeen).toLocaleDateString()}</div>
                    <div className="text-center"><span className="font-semibold text-text-muted">Total Spent:</span> {currencySymbol}{selectedCustomerData.totalSpent.toLocaleString('en-IN')}</div>
                    <div className="text-center"><span className="font-semibold text-text-muted">Balance Due:</span> <span className={selectedCustomerData.totalDue > 0 ? 'text-negative font-bold' : ''}>{currencySymbol}{selectedCustomerData.totalDue.toLocaleString('en-IN')}</span></div>
                    <div className="text-center">
                        <span className="font-semibold text-text-muted">Loyalty Points:</span>
                        <span className="font-bold text-info ml-1">{selectedCustomerData.loyaltyPoints}</span>
                    </div>
                    {selectedCustomerData.tier && (
                        <div className="text-center col-span-2">
                            <span className="font-semibold text-text-muted">Tier:</span>{' '}
                            <span className="badge badge-purple">{selectedCustomerData.tier}</span>
                            {selectedCustomerData.tierDiscountPercent ? <span className="text-xs text-positive ml-1">({selectedCustomerData.tierDiscountPercent}% off)</span> : null}
                        </div>
                    )}
                    {selectedCustomerData.creditLimit ? (
                        <div className="text-center col-span-2">
                            <span className="font-semibold text-text-muted">Credit Limit:</span> {currencySymbol}{selectedCustomerData.creditLimit.toLocaleString('en-IN')}
                        </div>
                    ) : null}
                </div>
            )}
            {creditLimitWarning && (
                <div className="flex items-center gap-2 p-3 alert-panel-danger text-sm">
                    <IconAlertTriangle className="h-5 w-5 flex-shrink-0" />
                    {creditLimitWarning}
                </div>
            )}
        </div>
    );
};
