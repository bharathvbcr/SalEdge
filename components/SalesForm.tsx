import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { LOYALTY_POINTS_EARN_RATE, LOYALTY_POINT_VALUE } from '../constants.ts';
import { InventoryItem, Transaction, ProductType, HeldBill } from '../types.ts';
import { IconX, IconPrint, IconClock, IconAlertTriangle } from './icons.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { inferSaleCategoryFromProduct, getCategorySectionLabels } from '../utils/saleCategory.ts';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { getCustomerTier, getTierDiscountPercent, getCustomPriceForProduct, wouldExceedCreditLimit, makeCustomerId } from '../utils/customerPricing.ts';
import { api } from '../utils/api.ts';
import { lookupByBarcode } from '../utils/inventoryLookup.ts';
import { isSerialTrackedItem, validateUniqueCartSerials, parseTransactionSerials, serialsForQuantity } from '../utils/serialNumbers.ts';
import { validateInvoiceNumber } from '../utils/invoiceNumbering.ts';
import { buildCustomerIndex, searchCustomers, findCustomerByPhone, CustomerRecord } from '../utils/customerLookup.ts';
import { clearSaleDraft, findHeldBillSerialConflicts, isValidHeldBill } from '../utils/saleDraft.ts';
import { defaultValidUntilDate, isNonSaleTransaction } from '../utils/transactionStatus.ts';
import {
    computeSaleTotals,
    computeBaseBeforeOverallDiscount,
    deriveOverallDiscountFromFinal,
    normalizeBreakdownForReturn,
    normalizeTaxBucketsForReturn,
} from '../utils/salePricing.ts';
import { getGstRateForHsn, resolveGstMetadata } from '../indianGST.ts';
import { restoreCartItemsFromTransaction } from '../utils/posGstMetadata.ts';
import {
    validateTransactionGstCompliance,
    findAlternativeRegularFirm,
} from '../utils/gstCompliance.ts';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { consumeSaleCustomerPrefill, consumeProRataSalePrefill, ProRataSalePrefill } from '../utils/pageActions.ts';
import { getLastPaymentMethod, saveLastPaymentMethod, PaymentMethod } from '../utils/salePrefs.ts';
import { addDaysToDateKey, todayKeyLocal } from '../utils/localDate.ts';
import { useBarcodeWedge } from '../hooks/useBarcodeWedge.ts';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts.ts';
import { MobileScanModal } from './MobileScanModal.tsx';
import { Modal, ModalCloseButton } from './Modal.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { ModalCloseReason } from '../context/ModalManagerContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { CartItem, Payment, CustomerData, WizardStep, SaleTotals, PricingMode } from './sales/types.ts';
import { SalesFormWizard } from './sales/SalesFormWizard.tsx';
import { SalesFormCustomerSection, InlineNewCustomerDraft } from './sales/SalesFormCustomerSection.tsx';
import { findMatchingCustomer, normalizeCustomerPhone } from '../utils/customerMigration.ts';
import { SalesFormCartSection } from './sales/SalesFormCartSection.tsx';
import { SalesFormPaymentSection } from './sales/SalesFormPaymentSection.tsx';
import { SharedStockHint } from './SharedStockHint.tsx';
import { ShortcutsCheatsheet } from './sales/ShortcutsCheatsheet.tsx';
import { salesFormSchema, SalesFormValues, getFirstSalesErrorStep } from '../utils/formSchemas.ts';

const getProductName = (productType: ProductType): string =>
    productType ? `${productType.brandName} ${productType.name}` : 'Unknown Product';

interface SalesFormProps {
    inventory: InventoryItem[];
    productTypes: ProductType[];
    transactions: Transaction[];
    transactionToEdit?: Transaction | null;
    transactionToReturn?: Transaction | null;
    quotationToConvert?: Transaction | null;
    quotationToRevise?: Transaction | null;
    heldBillToResume?: HeldBill | null;
    initialViewMode?: boolean;
    initialWizardStep?: WizardStep;
    onAddSale: (sale: Omit<Transaction, 'id'>, proRataContext?: ProRataSalePrefill | null) => Promise<boolean>;
    onUpdateSale: (originalTransaction: Transaction, updatedSale: Omit<Transaction, 'id'>) => Promise<boolean>;
    onConvertQuotation?: (quotation: Transaction, sale: Omit<Transaction, 'id'>) => Promise<boolean>;
    onClose: () => void;
    onViewReceipt?: (transaction: Transaction) => void;
    onStepChange?: (step: WizardStep) => void;
}

export const SalesForm: React.FC<SalesFormProps> = ({
    inventory, productTypes, transactions, transactionToEdit, transactionToReturn,
    quotationToConvert, quotationToRevise, heldBillToResume,
    initialViewMode = false, initialWizardStep = 0,
    onAddSale, onUpdateSale, onConvertQuotation, onClose, onViewReceipt, onStepChange,
}) => {
    const { config, defaultFirm } = useConfig();
    const { paymentVouchers, heldBills, holdBill, removeHeldBill } = useAppData();
    const { customers, addCustomer, ensureCustomer, getCustomerById, getCustomerProfile } = useMasterData();
    const searchInputRef = useRef<HTMLInputElement>(null);
    const [selectedFirmId, setSelectedFirmId] = useState(config.preferences.defaultFirmId);
    const [viewMode, setViewMode] = useState(initialViewMode);
    const isReturnMode = !!transactionToReturn;
    const isConvertMode = !!quotationToConvert;
    const isReviseMode = !!quotationToRevise;
    const isNewSale = !transactionToEdit && !transactionToReturn && !quotationToConvert && !quotationToRevise;
    const useWizard = isNewSale && !viewMode;

    const [wizardStep, setWizardStep] = useState<WizardStep>(initialWizardStep);
    const [validUntil, setValidUntil] = useState<string>(() => defaultValidUntilDate());
    const [activeHeldBillId, setActiveHeldBillId] = useState<string | undefined>(heldBillToResume?.id);

    useEffect(() => { setViewMode(initialViewMode); }, [initialViewMode]);
    useEffect(() => { onStepChange?.(wizardStep); }, [wizardStep, onStepChange]);

    const activeFirm = useMemo(
        () => config.firms.find(f => f.id === selectedFirmId) ?? defaultFirm ?? config.firms[0],
        [config.firms, selectedFirmId, defaultFirm]
    );
    const loyaltySettings = config.preferences.loyaltyProgram ?? {
        enabled: false, earnRate: LOYALTY_POINTS_EARN_RATE, redemptionValue: LOYALTY_POINT_VALUE,
        tiers: { silver: 0, gold: 20000, platinum: 50000 },
        tierDiscounts: { silver: 0, gold: 2, platinum: 5 },
    };

    const {
        watch,
        setValue,
        getValues,
        trigger,
        setError,
        clearErrors,
        handleSubmit: rhfHandleSubmit,
        formState: { errors },
    } = useForm<SalesFormValues>({
        resolver: zodResolver(salesFormSchema),
        defaultValues: {
            saleDate: new Date().toISOString().split('T')[0],
            invoiceNumber: '',
            customerName: '',
            customerPhone: '',
            customerGst: '',
            placeOfSupply: '',
            billingAddress: '',
            vehicleNumber: '',
            vehicleModel: '',
            saleCategory: '',
            paymentDueDate: '',
            notes: '',
        },
    });

    const saleDate = watch('saleDate');
    const invoiceNumber = watch('invoiceNumber');
    const customerName = watch('customerName');
    const customerPhone = watch('customerPhone');
    const customerGst = watch('customerGst');
    const placeOfSupply = watch('placeOfSupply');
    const billingAddress = watch('billingAddress');
    const vehicleNumber = watch('vehicleNumber');
    const vehicleModel = watch('vehicleModel');
    const saleCategory = watch('saleCategory');
    const paymentDueDate = watch('paymentDueDate');
    const notes = watch('notes');

    const [showValidation, setShowValidation] = useState(false);
    const [focusField, setFocusField] = useState<string | null>(null);
    const handleFocusHandled = useCallback(() => setFocusField(null), []);

    const updateField = useCallback((field: keyof SalesFormValues, value: string) => {
        setValue(field, value, { shouldValidate: showValidation || !!errors[field] });
    }, [setValue, showValidation, errors]);

    const setSaleDate = useCallback((v: string) => updateField('saleDate', v), [updateField]);
    const setInvoiceNumber = useCallback((v: string) => updateField('invoiceNumber', v), [updateField]);
    const setCustomerName = useCallback((v: string) => updateField('customerName', v), [updateField]);
    const setCustomerPhone = useCallback((v: string) => updateField('customerPhone', v), [updateField]);
    const setCustomerGst = useCallback((v: string) => updateField('customerGst', v), [updateField]);
    const setPlaceOfSupply = useCallback((v: string) => updateField('placeOfSupply', v), [updateField]);
    const setBillingAddress = useCallback((v: string) => updateField('billingAddress', v), [updateField]);
    const setVehicleNumber = useCallback((v: string) => updateField('vehicleNumber', v), [updateField]);
    const setVehicleModel = useCallback((v: string) => updateField('vehicleModel', v), [updateField]);
    const setSaleCategory = useCallback((v: string) => updateField('saleCategory', v), [updateField]);
    const setPaymentDueDate = useCallback((v: string) => {
        updateField('paymentDueDate', v);
        if (v) clearErrors('paymentDueDate');
    }, [updateField, clearErrors]);
    const setNotes = useCallback((v: string) => updateField('notes', v), [updateField]);
    const [selectedCustomerId, setSelectedCustomerId] = useState<string | undefined>(undefined);
    const [customerSearchQuery, setCustomerSearchQuery] = useState('');
    const categoryLabels = useMemo(() => getCategorySectionLabels(saleCategory), [saleCategory]);
    const [additionalCharges, setAdditionalCharges] = useState({ description: 'Installation / Service', amount: 0 });
    const [isCreditMode, setIsCreditMode] = useState(false);
    const [returnSettlementMode, setReturnSettlementMode] = useState<'ledger' | 'refund'>('ledger');
    const [creditLimitWarning, setCreditLimitWarning] = useState<string | null>(null);
    const [selectedCustomerData, setSelectedCustomerData] = useState<CustomerData | null>(null);
    const customerProfile = useMemo(() => {
        if (selectedCustomerId) return getCustomerById(selectedCustomerId);
        if (!customerName || !customerPhone) return undefined;
        return getCustomerProfile(makeCustomerId(customerName, customerPhone));
    }, [selectedCustomerId, customerName, customerPhone, getCustomerById, getCustomerProfile]);
    const [isSaving, setIsSaving] = useState(false);
    const taxRegime: 'Regular' | 'Composition' = activeFirm?.financials.taxRegime ?? 'Regular';
    const [overallDiscount, setOverallDiscount] = useState({ type: 'percentage' as 'percentage' | 'fixed', value: 0 });
    const [finalPriceOverride, setFinalPriceOverride] = useState<number | null>(null);
    const [finalPriceLocked, setFinalPriceLocked] = useState(false);
    const [pricingMode, setPricingMode] = useState<PricingMode>('discount-drives');
    const [clubBuybackWithDiscount, setClubBuybackWithDiscount] = useState(false);
    const [pointsToRedeem, setPointsToRedeem] = useState(0);
    const [cart, setCart] = useState<CartItem[]>([]);
    const [payments, setPayments] = useState<Payment[]>([]);
    const [showCustomerSuggestions, setShowCustomerSuggestions] = useState(false);
    const [itemSearchQuery, setItemSearchQuery] = useState('');
    const [showItemSuggestions, setShowItemSuggestions] = useState(false);
    const [showScanModal, setShowScanModal] = useState(false);
    const [proRataClaimContext, setProRataClaimContext] = useState<ProRataSalePrefill | null>(null);
    const [saveConfirm, setSaveConfirm] = useState<{ saveAs: 'sale' | 'quotation'; step: 'credit' | 'due' } | null>(null);
    const { addToast } = useToast();
    const mobileQueueLoaded = useRef(false);
    const draftLoaded = useRef(false);
    const hydratedKeyRef = useRef<string | null>(null);
    // True while the buyer details came from a customer record, not from typing.
    const customerAutofilledRef = useRef(false);
    // Set the moment the user (or a restored draft) deliberately chooses a
    // payment amount, so total changes stop snapping it back to full.
    const paymentTouchedRef = useRef(false);

    const customerIndex = useMemo(() => buildCustomerIndex(transactions, customers), [transactions, customers]);
    const customerSuggestions = useMemo(
        () => searchCustomers(customerIndex, customerSearchQuery),
        [customerIndex, customerSearchQuery]
    );

    useEffect(() => {
        const sourceTransaction = transactionToEdit || transactionToReturn || quotationToConvert || quotationToRevise;
        // Hydrate once per source: background inventory/config refreshes must
        // not wipe edits (or un-negate return prices) mid-entry.
        const hydrationKey = sourceTransaction
            ? `${transactionToReturn ? 'return' : 'source'}:${sourceTransaction.id}`
            : heldBillToResume ? `held:${heldBillToResume.id}` : 'new';
        if (hydratedKeyRef.current === hydrationKey) return;
        hydratedKeyRef.current = hydrationKey;
        if (sourceTransaction) {
            const isQuotationSource = isNonSaleTransaction(sourceTransaction);
            setSelectedFirmId(sourceTransaction.firmId);
            setSelectedCustomerId(sourceTransaction.customerId);
            setCustomerName(sourceTransaction.customerName);
            setCustomerPhone(sourceTransaction.customerPhone || '');
            setCustomerSearchQuery(sourceTransaction.customerName);
            setCustomerGst(sourceTransaction.customerGst || '');
            const sourceFirm = config.firms.find(f => f.id === sourceTransaction.firmId) ?? defaultFirm ?? config.firms[0];
            const hydratedGst = resolveGstMetadata({
                placeOfSupply: sourceTransaction.placeOfSupply,
                customerGst: sourceTransaction.customerGst,
                sellerGstin: sourceFirm?.shopDetails.gstin,
            });
            setPlaceOfSupply(hydratedGst.placeOfSupply || '');
            setBillingAddress(sourceTransaction.billingAddress || '');
            setVehicleNumber(sourceTransaction.vehicleNumber || '');
            setVehicleModel(sourceTransaction.vehicleModel || '');
            setSaleCategory(sourceTransaction.saleCategory || '');
            setAdditionalCharges(sourceTransaction.additionalCharges || { description: 'Installation / Service', amount: 0 });
            setOverallDiscount(sourceTransaction.discount || { type: 'percentage', value: 0 });

            if (transactionToEdit) {
                setSaleDate(new Date(sourceTransaction.date).toISOString().split('T')[0]);
                setInvoiceNumber(sourceTransaction.invoiceNumber || '');
                setPaymentDueDate(sourceTransaction.paymentDueDate || '');
                setValidUntil(sourceTransaction.validUntil ? sourceTransaction.validUntil.slice(0, 10) : defaultValidUntilDate(sourceTransaction.date));
                setPointsToRedeem(sourceTransaction.redeemedPoints || 0);
                setPayments(sourceTransaction.payments.map((p, index) => ({ ...p, id: index })));
                if (sourceTransaction.type === 'Return') {
                    setReturnSettlementMode(sourceTransaction.payments.some(p => p.amount > 0) ? 'refund' : 'ledger');
                }
                setNotes(sourceTransaction.notes || '');
                setFinalPriceOverride(sourceTransaction.total);
                setFinalPriceLocked(true);
                setPricingMode('final-drives');
                setClubBuybackWithDiscount(sourceTransaction.clubBuybackDiscount ?? false);
            } else if (quotationToConvert || quotationToRevise) {
                const todayStr = new Date().toISOString().split('T')[0];
                setSaleDate(todayStr);
                setInvoiceNumber('');
                setPaymentDueDate('');
                setValidUntil(defaultValidUntilDate(todayStr));
                setPointsToRedeem(0);
                setPayments([{ id: Date.now(), method: getLastPaymentMethod(), amount: quotationToConvert ? Math.abs(sourceTransaction.total) : 0 }]);
                setNotes(sourceTransaction.notes || '');
                setFinalPriceOverride(sourceTransaction.total);
                setFinalPriceLocked(true);
                setPricingMode('final-drives');
                setClubBuybackWithDiscount(sourceTransaction.clubBuybackDiscount ?? false);
            } else {
                setSaleDate(new Date().toISOString().split('T')[0]);
                setInvoiceNumber('');
                setReturnSettlementMode('ledger');
                paymentTouchedRef.current = true;
                setPayments([{ id: Date.now(), method: 'Cash', amount: 0 }]);
                setNotes(`Return for Invoice #${sourceTransaction.invoiceNumber || sourceTransaction.id}`);
                setPointsToRedeem(0);
            }

            const restoredCart = restoreCartItemsFromTransaction({
                sourceTransaction,
                isReturnMode: !!transactionToReturn,
                isQuotationSource,
                inventory,
                productTypes,
                existingTransactions: transactions,
            });
            setCart(restoredCart);
        } else if (heldBillToResume && isValidHeldBill(heldBillToResume) && !draftLoaded.current) {
            draftLoaded.current = true;
            setActiveHeldBillId(heldBillToResume.id);
            setSelectedFirmId(heldBillToResume.selectedFirmId);
            setSaleDate(heldBillToResume.saleDate);
            if (heldBillToResume.validUntil) setValidUntil(heldBillToResume.validUntil);
            customerAutofilledRef.current = Boolean(heldBillToResume.customerId);
            setSelectedCustomerId(heldBillToResume.customerId);
            setCustomerName(heldBillToResume.customerName);
            setCustomerPhone(heldBillToResume.customerPhone);
            setCustomerSearchQuery(heldBillToResume.customerName || heldBillToResume.customerPhone);
            setCustomerGst(heldBillToResume.customerGst);
            setBillingAddress(heldBillToResume.billingAddress);
            setVehicleNumber(heldBillToResume.vehicleNumber);
            setVehicleModel(heldBillToResume.vehicleModel);
            setSaleCategory(heldBillToResume.saleCategory);
            setPlaceOfSupply(heldBillToResume.placeOfSupply);
            setCart(heldBillToResume.cart as CartItem[]);
            setPayments(heldBillToResume.payments as Payment[]);
            if (heldBillToResume.payments.some(p => (p as Payment).amount > 0)) paymentTouchedRef.current = true;
            setNotes(heldBillToResume.notes);
            setWizardStep((heldBillToResume.wizardStep as WizardStep) || 0);
            if (heldBillToResume.overallDiscount) setOverallDiscount(heldBillToResume.overallDiscount);
            if (heldBillToResume.finalPriceOverride != null) setFinalPriceOverride(heldBillToResume.finalPriceOverride);
            if (heldBillToResume.finalPriceLocked != null) setFinalPriceLocked(heldBillToResume.finalPriceLocked);
            if (heldBillToResume.pricingMode) setPricingMode(heldBillToResume.pricingMode);
            if (heldBillToResume.clubBuybackWithDiscount != null) setClubBuybackWithDiscount(heldBillToResume.clubBuybackWithDiscount);
        } else if (!draftLoaded.current) {
            const proRataPrefill = consumeProRataSalePrefill();
            const customerPrefill = consumeSaleCustomerPrefill();
            if (proRataPrefill) {
                draftLoaded.current = true;
                setProRataClaimContext(proRataPrefill);
                customerAutofilledRef.current = true;
                setCustomerName(proRataPrefill.customerName);
                setCustomerPhone(proRataPrefill.customerPhone);
                setCustomerSearchQuery(proRataPrefill.customerPhone
                    ? `${proRataPrefill.customerName} (${proRataPrefill.customerPhone})`
                    : proRataPrefill.customerName);
                if (proRataPrefill.vehicleNumber) setVehicleNumber(proRataPrefill.vehicleNumber);
                if (proRataPrefill.vehicleModel) setVehicleModel(proRataPrefill.vehicleModel);
                if (proRataPrefill.saleCategory) setSaleCategory(proRataPrefill.saleCategory);
                if (proRataPrefill.notes) setNotes(proRataPrefill.notes);

                let addedCartItem = false;
                if (proRataPrefill.replacementInventoryId) {
                    const invItem = inventory.find(i => i.id === proRataPrefill.replacementInventoryId && i.stock > 0);
                    const pt = invItem ? productTypes.find(p => p.id === invItem.productTypeId) : undefined;
                    if (invItem && pt) {
                        const serialUnit = isSerialTrackedItem(invItem);
                        setCart([{
                            itemId: invItem.id,
                            name: getProductName(pt),
                            quantity: 1,
                            price: invItem.mrp || proRataPrefill.basisPrice,
                            purchasePrice: invItem.purchasePrice,
                            maxStock: serialUnit ? 1 : invItem.stock,
                            serialNumbers: [proRataPrefill.replacementSerialNumber || invItem.serialNumber || ''],
                            isSerialUnit: serialUnit,
                            hsnCode: pt.hsnCode,
                            gstRate: getGstRateForHsn(pt.hsnCode),
                            guaranteePeriodMonths: pt.defaultGuaranteeMonths || 0,
                            warrantyPeriodMonths: pt.defaultWarrantyMonths || 0,
                            discount: { type: 'fixed', value: 0 },
                            specifications: {
                                capacity: pt.specifications?.capacity,
                                voltage: pt.specifications?.voltage,
                                technology: pt.specifications?.technology,
                                cRating: pt.specifications?.cRating,
                            },
                            notes: `Pro-rata replacement for claim ${proRataPrefill.claimId}`,
                        }]);
                        addedCartItem = true;
                    }
                }

                setFinalPriceOverride(proRataPrefill.proRataPayable);
                setFinalPriceLocked(true);
                setPricingMode('final-drives');
                const lastMethod = getLastPaymentMethod();
                setPayments([{ id: Date.now(), method: lastMethod, amount: proRataPrefill.proRataPayable }]);
                setWizardStep(addedCartItem ? 2 : 0);
            } else {
                if (customerPrefill) {
                    draftLoaded.current = true;
                    customerAutofilledRef.current = true;
                    setSelectedCustomerId(customerPrefill.customerId);
                    setCustomerName(customerPrefill.customerName);
                    setCustomerPhone(customerPrefill.customerPhone);
                    setCustomerSearchQuery(customerPrefill.customerPhone
                        ? `${customerPrefill.customerName} (${customerPrefill.customerPhone})`
                        : customerPrefill.customerName);
                    if (customerPrefill.customerGst) {
                        setCustomerGst(customerPrefill.customerGst);
                        setPlaceOfSupply(resolveGstMetadata({ customerGst: customerPrefill.customerGst }).placeOfSupply ?? '');
                    }
                    if (customerPrefill.billingAddress) setBillingAddress(customerPrefill.billingAddress);
                    if (customerPrefill.vehicleNumber) setVehicleNumber(customerPrefill.vehicleNumber);
                    if (customerPrefill.vehicleModel) setVehicleModel(customerPrefill.vehicleModel);
                    if (customerPrefill.saleCategory) setSaleCategory(customerPrefill.saleCategory);
                    setWizardStep(1);
                }
                const lastMethod = getLastPaymentMethod();
                setPayments([{ id: Date.now(), method: lastMethod, amount: 0 }]);
            }
        }
    }, [transactionToEdit, transactionToReturn, quotationToConvert, quotationToRevise, heldBillToResume, inventory, productTypes, config.firms, defaultFirm]);

    useEffect(() => {
        if (isReturnMode) {
            setCart(prev => prev.map(item => ({ ...item, price: -Math.abs(item.price) })));
            setAdditionalCharges(prev => ({ ...prev, amount: -Math.abs(prev.amount) }));
        }
    }, [isReturnMode]);

    const pointsRedemptionValue = loyaltySettings.enabled ? loyaltySettings.redemptionValue : 0;

    // Effective Place of Supply and interstate status resolved via shared helper
    // (explicit placeOfSupply > customerGst prefix > seller firm GSTIN state).
    const gstMetadata = useMemo(() => resolveGstMetadata({
        placeOfSupply,
        customerGst,
        sellerGstin: activeFirm?.shopDetails.gstin,
    }), [placeOfSupply, customerGst, activeFirm?.shopDetails.gstin]);
    const interstateSale = gstMetadata.isInterstate;

    const gstCompliance = useMemo(
        () => validateTransactionGstCompliance(
            {
                firmId: selectedFirmId,
                taxRegime,
                customerGst,
                placeOfSupply: gstMetadata.placeOfSupply,
                isInterstate: interstateSale,
                type: isReturnMode ? 'Return' : 'Sale',
                status: 'Paid',
            },
            activeFirm
        ),
        [selectedFirmId, taxRegime, customerGst, gstMetadata.placeOfSupply, interstateSale, isReturnMode, activeFirm]
    );

    const alternativeRegularFirm = useMemo(
        () => findAlternativeRegularFirm(config.firms, selectedFirmId),
        [config.firms, selectedFirmId]
    );

    const totals: SaleTotals = useMemo(() => computeSaleTotals({
        cart,
        overallDiscount,
        additionalCharges,
        pointsToRedeem,
        pointsRedemptionValue,
        taxRegime,
        gstRate: activeFirm?.financials.gstRate ?? 0,
        finalPriceOverride,
        finalPriceLocked,
        pricingMode,
        isReturnMode,
        clubBuybackWithDiscount,
        isInterstate: interstateSale,
    }), [cart, overallDiscount, taxRegime, activeFirm?.financials.gstRate, additionalCharges, pointsToRedeem, pointsRedemptionValue, finalPriceOverride, finalPriceLocked, pricingMode, isReturnMode, clubBuybackWithDiscount, interstateSale]);

    useEffect(() => {
        if (pricingMode !== 'final-drives' || !finalPriceLocked || finalPriceOverride === null) return;
        const { baseBeforeDisc } = computeBaseBeforeOverallDiscount(cart, additionalCharges, pointsToRedeem, pointsRedemptionValue);
        const derived = deriveOverallDiscountFromFinal(baseBeforeDisc, finalPriceOverride, isReturnMode);
        setOverallDiscount(prev => prev.type === 'fixed' && prev.value === derived.value ? prev : derived);
    }, [cart, additionalCharges, pointsToRedeem, pointsRedemptionValue, finalPriceLocked, finalPriceOverride, pricingMode, isReturnMode]);

    const { total } = totals;

    useEffect(() => {
        if (isReturnMode && returnSettlementMode === 'ledger') return;
        if (!transactionToEdit && payments.length === 1 && !viewMode && !paymentTouchedRef.current) {
            setPayments(prev => [{ ...prev[0], amount: Math.abs(total) }]);
        }
    }, [total, transactionToEdit, viewMode, payments.length, isReturnMode, returnSettlementMode]);

    useEffect(() => {
        if (selectedCustomerId || (customerName && customerPhone)) {
            const idKey = customerName && customerPhone ? `${customerName.toLowerCase().trim()}|${customerPhone.trim()}` : '';
            const matchingTxns = transactions.filter(t =>
                selectedCustomerId
                    ? t.customerId === selectedCustomerId
                    : (t.customerName === customerName && t.customerPhone === customerPhone)
            );
            const relevantVouchers = paymentVouchers.filter(v =>
                v.partyType === 'Customer' && (
                    (selectedCustomerId && v.partyId === selectedCustomerId) ||
                    (idKey && v.partyId === idKey)
                )
            );
            const profile = selectedCustomerId
                ? getCustomerById(selectedCustomerId)
                : (idKey ? findMatchingCustomer(customers, customerName, customerPhone) ?? getCustomerProfile(idKey) : undefined);
            const master = customers.find(c => c.id === profile?.id);
            const financials = computeCustomerFinancials(
                matchingTxns,
                relevantVouchers,
                loyaltySettings,
                master?.openingBalance ?? 0
            );
            const customerTransactions = matchingTxns.filter(t => !isNonSaleTransaction(t));
            if (customerTransactions.length > 0 || profile) {
                const lastSeen = customerTransactions.length > 0
                    ? [...customerTransactions].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())[0].date
                    : (master?.openingBalanceDate || master?.createdAt || new Date().toISOString());
                const loyaltyPoints = Math.max(0, financials.loyaltyPoints + (transactionToEdit?.redeemedPoints ?? 0));
                const tier = getCustomerTier(financials.totalSpent, loyaltySettings.tiers);
                const tierDiscountPercent = getTierDiscountPercent(tier, loyaltySettings);
                setSelectedCustomerData({ totalSpent: financials.totalSpent, totalDue: financials.totalDue, lastSeen, loyaltyPoints, tier, creditLimit: profile?.creditLimit, tierDiscountPercent });
                if (tierDiscountPercent > 0 && !transactionToEdit && !isReturnMode && overallDiscount.value === 0 && !finalPriceLocked) {
                    setOverallDiscount({ type: 'percentage', value: tierDiscountPercent });
                }
            } else {
                setSelectedCustomerData(null);
                setPointsToRedeem(0);
            }
        } else {
            setSelectedCustomerData(null);
        }
    }, [selectedCustomerId, customerName, customerPhone, transactions, paymentVouchers, transactionToEdit, loyaltySettings, customers, getCustomerById, getCustomerProfile, overallDiscount.value, finalPriceLocked]);

    const handleOverallDiscountChange: React.Dispatch<React.SetStateAction<{ type: 'percentage' | 'fixed'; value: number }>> = (updater) => {
        setPricingMode('discount-drives');
        setFinalPriceLocked(false);
        setFinalPriceOverride(null);
        setOverallDiscount(updater);
    };

    const handleFinalPriceChange = (value: number) => {
        const { baseBeforeDisc } = computeBaseBeforeOverallDiscount(cart, additionalCharges, pointsToRedeem, pointsRedemptionValue);
        setFinalPriceOverride(value);
        setFinalPriceLocked(true);
        setPricingMode('final-drives');
        setOverallDiscount(deriveOverallDiscountFromFinal(baseBeforeDisc, value, isReturnMode));
    };

    const handleRoundFinal = () => {
        handleFinalPriceChange(Math.round(totals.computedFinalBeforeRound));
    };

    const handleResetFinal = () => {
        setFinalPriceOverride(null);
        setFinalPriceLocked(false);
        setPricingMode('discount-drives');
        const tierPct = selectedCustomerData?.tierDiscountPercent ?? 0;
        setOverallDiscount({ type: 'percentage', value: tierPct });
    };

    const handleEditDiscountManually = () => {
        setPricingMode('discount-drives');
        setFinalPriceLocked(false);
        setFinalPriceOverride(null);
    };

    const totalPaid = useMemo(() => payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0), [payments]);
    const amountDue = Math.abs(total) - totalPaid;

    useEffect(() => {
        if (isReturnMode) {
            setCreditLimitWarning(null);
            return;
        }
        if (selectedCustomerData && amountDue > 0.01) {
            const exceeded = wouldExceedCreditLimit(selectedCustomerData.totalDue, amountDue, selectedCustomerData.creditLimit);
            if (exceeded && selectedCustomerData.creditLimit) {
                setCreditLimitWarning(`Credit limit ₹${selectedCustomerData.creditLimit.toLocaleString('en-IN')} would be exceeded by ₹${(selectedCustomerData.totalDue + amountDue - selectedCustomerData.creditLimit).toLocaleString('en-IN')}`);
            } else setCreditLimitWarning(null);
        } else setCreditLimitWarning(null);
    }, [isReturnMode, selectedCustomerData, amountDue]);

    const availableInventory = useMemo(() => {
        const cartItemIds = cart.map(item => item.itemId);
        if (isReturnMode) return [];
        return inventory.filter(item => !cartItemIds.includes(item.id) && item.stock > 0);
    }, [inventory, cart, isReturnMode]);

    const itemSuggestions = useMemo(() => {
        if (!itemSearchQuery) return [];
        return availableInventory.map(item => {
            const productType = productTypes.find(pt => pt.id === item.productTypeId);
            return { ...item, productType, fullName: productType ? getProductName(productType) : 'Unknown Product' };
        }).filter(item => {
            const searchLower = itemSearchQuery.toLowerCase();
            return item.fullName.toLowerCase().includes(searchLower) ||
                item.serialNumber?.toLowerCase().includes(searchLower) ||
                item.batchNumber?.toLowerCase().includes(searchLower);
        });
    }, [itemSearchQuery, availableInventory, productTypes]);

    const handleCustomerSearchChange = (value: string) => {
        setCustomerSearchQuery(value);
        setSelectedCustomerId(undefined);
        const detached = detachCustomerRecord();
        const digits = value.replace(/\D/g, '');
        if (/^\d{10}$/.test(digits)) {
            const match = findCustomerByPhone(customerIndex, digits);
            if (match) {
                applyCustomerRecord(match);
                return;
            }
            setCustomerPhone(digits);
            if (detached || !getValues('customerName')) setCustomerName('');
        } else {
            setCustomerName(value);
            if (errors.customerPhone) clearErrors('customerPhone');
        }
        setShowCustomerSuggestions(!!value.trim());
    };

    // Drop details auto-filled from a customer record once that customer is no
    // longer the buyer, so one party's GSTIN or phone never lands on another's bill.
    const detachCustomerRecord = () => {
        if (!customerAutofilledRef.current) return false;
        customerAutofilledRef.current = false;
        setCustomerPhone('');
        setCustomerGst('');
        setPlaceOfSupply('');
        setBillingAddress('');
        setVehicleNumber('');
        setVehicleModel('');
        return true;
    };

    const applyCustomerRecord = (customer: CustomerRecord) => {
        if (!customer.id || customer.id !== selectedCustomerId) detachCustomerRecord();
        customerAutofilledRef.current = true;
        setSelectedCustomerId(customer.id);
        setCustomerName(customer.name);
        setCustomerPhone(customer.phone);
        setCustomerSearchQuery(customer.phone ? `${customer.name} (${customer.phone})` : customer.name);
        setCustomerGst(customer.gst ?? '');
        // Always reset, so a previously picked customer's state cannot leak in;
        // blank means "firm state" and is resolved by gstMetadata.
        setPlaceOfSupply(resolveGstMetadata({
            placeOfSupply: customer.placeOfSupply,
            customerGst: customer.gst,
        }).placeOfSupply ?? '');
        if (customer.address) setBillingAddress(customer.address);
        if (customer.vehicleNo) setVehicleNumber(customer.vehicleNo);
        if (customer.vehicleModel) setVehicleModel(customer.vehicleModel);
        if (customer.saleCategory) setSaleCategory(customer.saleCategory);
        setShowCustomerSuggestions(false);
    };

    const handleCreateInlineCustomer = (draft: InlineNewCustomerDraft): boolean => {
        const normalizedPhone = normalizeCustomerPhone(draft.phone);
        if (normalizedPhone) {
            const duplicate = customers.find(c => normalizeCustomerPhone(c.phone) === normalizedPhone);
            if (duplicate) {
                addToast(`A customer (${duplicate.name}) already uses phone ${normalizedPhone}. Selecting existing profile.`, 'info');
                applyCustomerRecord({
                    id: duplicate.id,
                    name: duplicate.name,
                    phone: duplicate.phone,
                    gst: duplicate.gstin,
                    address: duplicate.address,
                    vehicleNo: duplicate.vehicleNumber,
                    vehicleModel: duplicate.vehicleModel,
                    saleCategory: duplicate.saleCategory,
                });
                return true;
            }
        }
        const created = addCustomer({
            name: draft.name,
            phone: normalizedPhone,
            address: draft.address || undefined,
            gstin: draft.gstin || undefined,
            vehicleNumber: draft.vehicleNumber || undefined,
            vehicleModel: draft.vehicleModel || undefined,
            saleCategory: draft.saleCategory || undefined,
        });
        applyCustomerRecord({
            id: created.id,
            name: created.name,
            phone: created.phone,
            gst: created.gstin,
            address: created.address,
            vehicleNo: created.vehicleNumber,
            vehicleModel: created.vehicleModel,
            saleCategory: created.saleCategory,
        });
        return true;
    };

    const handleWalkInPreset = () => {
        detachCustomerRecord();
        setSelectedCustomerId(undefined);
        setCustomerName('Walk-in');
        setCustomerPhone('');
        setCustomerSearchQuery('Walk-in');
        setShowCustomerSuggestions(false);
    };

    const handleItemSearchChange = (value: string) => {
        setItemSearchQuery(value);
        setShowItemSuggestions(!!value);
    };

    const handleSelectItemSuggestion = (itemToAdd: InventoryItem & { fullName: string; productType?: ProductType }, forcedSerial?: string) => {
        if (!itemToAdd?.stock || !itemToAdd.productType) return;
        if (cart.some(c => c.itemId === itemToAdd.id && !c.isCustom && !c.isBuyback)) {
            addToast('This battery is already in the cart.', 'warning');
            return;
        }
        const matchedSerial = forcedSerial ?? (isSerialTrackedItem(itemToAdd) ? itemToAdd.serialNumber
            : (itemToAdd.serialNumber?.toLowerCase().includes(itemSearchQuery.toLowerCase()) ? itemToAdd.serialNumber : ''));
        if (matchedSerial) {
            const conflicts = findHeldBillSerialConflicts([matchedSerial], heldBills, activeHeldBillId);
            if (conflicts.length > 0) {
                addToast(`Serial "${matchedSerial}" is already reserved in held bill "${conflicts[0].heldBillLabel}".`, 'warning');
            }
        }
        const serialUnit = isSerialTrackedItem(itemToAdd);
        const price = getCustomPriceForProduct(customerProfile, itemToAdd.productTypeId) ?? itemToAdd.mrp;
        setCart(prev => {
            if (prev.some(c => c.itemId === itemToAdd.id && !c.isCustom && !c.isBuyback)) {
                return prev;
            }
            return [...prev, {
                itemId: itemToAdd.id, name: itemToAdd.fullName, quantity: 1, price,
                purchasePrice: itemToAdd.purchasePrice, maxStock: serialUnit ? 1 : itemToAdd.stock,
                serialNumbers: [matchedSerial || ''], isSerialUnit: serialUnit,
                hsnCode: itemToAdd.productType?.hsnCode,
                gstRate: getGstRateForHsn(itemToAdd.productType?.hsnCode),
                guaranteePeriodMonths: itemToAdd.productType?.defaultGuaranteeMonths || 0,
                warrantyPeriodMonths: itemToAdd.productType?.defaultWarrantyMonths || 0,
                discount: { type: 'fixed', value: 0 },
                specifications: {
                    capacity: itemToAdd.productType?.specifications?.capacity,
                    voltage: itemToAdd.productType?.specifications?.voltage,
                    technology: itemToAdd.productType?.specifications?.technology,
                    cRating: itemToAdd.productType?.specifications?.cRating,
                }, notes: '',
            }];
        });
        const inferred = inferSaleCategoryFromProduct(itemToAdd.productType, config.preferences.saleCategories ?? []);
        if (inferred && !getValues('saleCategory')) setSaleCategory(inferred);
        setItemSearchQuery('');
        setShowItemSuggestions(false);
    };

    const addInventoryToCart = useCallback((item: InventoryItem, serialHint?: string) => {
        const productType = productTypes.find(pt => pt.id === item.productTypeId);
        if (!productType) return;
        handleSelectItemSuggestion({ ...item, productType, fullName: getProductName(productType) }, serialHint);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [productTypes, cart, customerProfile, itemSearchQuery, config.preferences.saleCategories]);

    const claimedQueueTokenRef = useRef<string | null>(null);
    const claimFinalizedRef = useRef(false);

    useEffect(() => {
        if (
            mobileQueueLoaded.current ||
            transactionToEdit ||
            transactionToReturn ||
            quotationToConvert ||
            quotationToRevise ||
            heldBillToResume ||
            initialViewMode
        ) return;
        mobileQueueLoaded.current = true;
        let cancelled = false;

        // Deferred so that an immediately discarded mount never takes the claim.
        const claimTimer = setTimeout(() => {
            api.claimSaleQueue().then(result => {
                if (!result.claimToken || result.items.length === 0) return;
                if (cancelled) {
                    void api.releaseSaleQueue(result.claimToken, { keepalive: true }).catch(() => {});
                    return;
                }
                claimedQueueTokenRef.current = result.claimToken;
                // Queue items stamp the SHARED-inventory firm id, which matches no
                // real firm — only honour ids that exist, else keep the default firm.
                const queueFirmId = result.items[0]?.firmId;
                if (queueFirmId && config.firms.some(f => f.id === queueFirmId)) {
                    setSelectedFirmId(queueFirmId);
                }
                result.items.forEach(q => {
                    const inv = inventory.find(i => i.id === q.inventoryItemId);
                    if (inv && inv.stock > 0) addInventoryToCart(inv, q.serialNumber ?? q.scannedCode);
                });
                setWizardStep(0);
            }).catch(() => {
                // Non-blocking: cashier can still add items manually if offline.
            });
        }, 0);

        return () => {
            cancelled = true;
            clearTimeout(claimTimer);
            mobileQueueLoaded.current = false;
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactionToEdit, transactionToReturn, initialViewMode]);

    // Release claimed server queue items back to pending if the form closes
    // or the tab unloads without saving the invoice.
    useEffect(() => {
        const releaseClaim = () => {
            if (claimFinalizedRef.current) return;
            const token = claimedQueueTokenRef.current;
            if (!token) return;
            claimedQueueTokenRef.current = null;
            void api.releaseSaleQueue(token, { keepalive: true }).catch(() => {});
        };
        window.addEventListener('pagehide', releaseClaim);
        return () => {
            window.removeEventListener('pagehide', releaseClaim);
            releaseClaim();
        };
    }, []);

    const handleBarcodeScan = useCallback((code: string) => {
        setShowScanModal(false);
        const trimmed = code.trim();
        if (!trimmed) return;

        const exactMatch = availableInventory.find(i => i.serialNumber?.toLowerCase() === trimmed.toLowerCase());
        if (exactMatch) { addInventoryToCart(exactMatch, trimmed); return; }

        const batchMatch = availableInventory.find(i => !i.serialNumber && i.batchNumber?.toLowerCase() === trimmed.toLowerCase());
        if (batchMatch) { addInventoryToCart(batchMatch, trimmed); return; }

        const result = lookupByBarcode(trimmed, inventory, productTypes);
        if (result?.matchType === 'serial' || result?.matchType === 'inventory_id') {
            const item = result.inventoryItem;
            if (item?.stock) { addInventoryToCart(item, trimmed); return; }
        }
        if (result?.matchType === 'batch') {
            const item = result.inventoryItem ?? result.batches.find(b => b.stock > 0);
            if (item) { addInventoryToCart(item, trimmed); return; }
        }
        if (result?.matchType === 'product_barcode' || result?.matchType === 'product_id') {
            addToast('Scan a battery serial to add to sale.', 'warning');
        } else {
            addToast('Serial not found in stock.', 'warning');
        }
        setItemSearchQuery(trimmed);
        setShowItemSuggestions(true);
    }, [availableInventory, inventory, productTypes, addInventoryToCart, addToast]);

    useBarcodeWedge(!viewMode && !isReturnMode, handleBarcodeScan);

    const currentCartSerials = useMemo(
        () => cart.flatMap(item => (item.isCustom || item.isBuyback) ? [] : item.serialNumbers.map(s => s.trim()).filter(Boolean)),
        [cart]
    );

    const serialConflicts = useMemo(
        () => findHeldBillSerialConflicts(currentCartSerials, heldBills, activeHeldBillId),
        [currentCartSerials, heldBills, activeHeldBillId]
    );

    const handleHoldBill = () => {
        if (cart.length === 0) {
            addToast('Add at least one item before holding a bill.', 'warning');
            return;
        }
        holdBill({
            id: activeHeldBillId,
            selectedFirmId,
            saleDate,
            validUntil,
            customerId: selectedCustomerId,
            customerName,
            customerPhone,
            customerGst,
            billingAddress,
            vehicleNumber,
            vehicleModel,
            saleCategory,
            placeOfSupply,
            cart,
            payments,
            notes,
            wizardStep,
            overallDiscount,
            finalPriceOverride,
            finalPriceLocked,
            pricingMode,
            clubBuybackWithDiscount,
        });
        clearSaleDraft();
        onClose();
    };

    const handleAddItem = () => {
        const query = itemSearchQuery.trim();
        if (!query) return;
        const exactMatch = availableInventory.find(i =>
            i.serialNumber?.toLowerCase() === query.toLowerCase() || i.batchNumber?.toLowerCase() === query.toLowerCase()
        );
        if (exactMatch) {
            const productType = productTypes.find(pt => pt.id === exactMatch.productTypeId);
            handleSelectItemSuggestion({ ...exactMatch, productType, fullName: productType ? getProductName(productType) : 'Unknown Product' });
        } else {
            setCart(prev => [...prev, { itemId: `custom-${Date.now()}`, name: query, quantity: 1, price: 0, serialNumbers: [''], isCustom: true, discount: { type: 'fixed', value: 0 }, notes: '', specifications: {} }]);
            setItemSearchQuery('');
            setShowItemSuggestions(false);
        }
        setTimeout(() => searchInputRef.current?.focus(), 100);
    };

    const handleAddBuyback = () => setCart(prev => [...prev, {
        itemId: `buyback-${Date.now()}`, name: 'Old Battery Buyback', quantity: 1, price: -500,
        serialNumbers: [''], isBuyback: true, discount: { type: 'fixed', value: 0 },
        buybackBrand: '', buybackCapacity: '', buybackSerialNumber: '',
    }]);

    const handleUpdateCart = (itemId: string, field: string, value: unknown) => {
        setCart(prev => prev.map(item => {
            if (item.itemId !== itemId) return item;
            if (isReturnMode && field === 'serialNumbers' && item.availableReturnSerials && item.availableReturnSerials.length > 0) {
                const nextSerials = Array.isArray(value) ? (value as string[]) : [];
                return {
                    ...item,
                    serialNumbers: nextSerials,
                    quantity: nextSerials.length,
                };
            }
            if (field === 'serialNumbers' && item.isSerialUnit) return item;
            const updatedItem = { ...item };
            if (field.startsWith('discount.')) {
                const [, subField] = field.split('.');
                updatedItem.discount = { ...updatedItem.discount, [subField]: value };
            } else if (field.startsWith('specifications.')) {
                const [, subField] = field.split('.');
                updatedItem.specifications = { ...updatedItem.specifications, [subField]: value };
            } else {
                (updatedItem as Record<string, unknown>)[field] = value;
            }
            if (field === 'quantity') {
                if (updatedItem.isSerialUnit) { updatedItem.quantity = 1; return updatedItem; }
                const newQuantity = Math.max(1, Number(value) || 1);
                const oldSerials = updatedItem.serialNumbers || [];
                const finalQuantity = updatedItem.maxStock && newQuantity > updatedItem.maxStock ? updatedItem.maxStock : newQuantity;
                updatedItem.serialNumbers = Array(finalQuantity).fill('').map((_, i) => oldSerials[i] || '');
                updatedItem.quantity = finalQuantity;
            }
            if (item.isBuyback && field === 'price') updatedItem.price = -Math.abs(Number(value));
            return updatedItem;
        }));
    };

    const handleRemoveItem = (itemId: string) => setCart(prev => prev.filter(item => item.itemId !== itemId));
    const handleAddPayment = () => setPayments(prev => [...prev, { id: Date.now(), method: getLastPaymentMethod(), amount: amountDue > 0 ? amountDue : 0 }]);
    const handleRemovePayment = (id: number) => { if (payments.length > 1) setPayments(prev => prev.filter(p => p.id !== id)); };
    const handleUpdatePayment = (id: number, field: 'method' | 'amount' | 'referenceNumber', value: string | number) => {
        if (field === 'amount') paymentTouchedRef.current = true;
        setPayments(prev => prev.map(p => {
            if (p.id !== id) return p;
            if (field === 'method' && (value === 'Cash' || value === 'Card')) {
                return { ...p, method: value, referenceNumber: undefined };
            }
            return { ...p, [field]: value };
        }));
    };
    const handleSetFullPayment = (id: number) => {
        const otherPayments = payments.filter(p => p.id !== id).reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
        handleUpdatePayment(id, 'amount', Math.max(0, Math.abs(total) - otherPayments));
        setIsCreditMode(false);
    };
    const handleToggleCreditMode = () => {
        if (isCreditMode) {
            setIsCreditMode(false);
            paymentTouchedRef.current = false;
            setPayments(prev =>
                prev.length > 0
                    ? [{
                        ...prev[0],
                        amount: Math.max(0, Math.abs(total) - prev.slice(1).reduce((sum, p) => sum + (Number(p.amount) || 0), 0)),
                    }, ...prev.slice(1)]
                    : [{ id: Date.now(), method: getLastPaymentMethod(), amount: Math.abs(total) }]
            );
        } else {
            setIsCreditMode(true);
            paymentTouchedRef.current = true;
            setPayments(prev =>
                prev.length > 0
                    ? [{ ...prev[0], amount: 0 }]
                    : [{ id: Date.now(), method: getLastPaymentMethod(), amount: 0 }]
            );
            if (!paymentDueDate) {
                setPaymentDueDate(addDaysToDateKey(saleDate || todayKeyLocal(), 15));
            }
        }
    };

    const handleReturnSettlementModeChange = (mode: 'ledger' | 'refund') => {
        setReturnSettlementMode(mode);
        if (mode === 'ledger') {
            paymentTouchedRef.current = true;
            setPayments(prev =>
                prev.length > 0
                    ? [{ ...prev[0], amount: 0 }]
                    : [{ id: Date.now(), method: 'Cash', amount: 0 }]
            );
        } else {
            paymentTouchedRef.current = false;
            setPayments(prev =>
                prev.length > 0
                    ? [{ ...prev[0], amount: Math.abs(total) }]
                    : [{ id: Date.now(), method: getLastPaymentMethod(), amount: Math.abs(total) }]
            );
        }
    };

    const buildFinalPayments = (): Transaction['payments'] => {
        if (isReturnMode && returnSettlementMode === 'ledger') return [];
        return payments
            .map(({ method, amount, referenceNumber }) => {
                const trimmedRef = referenceNumber?.trim();
                return {
                    method,
                    amount: Number(amount) || 0,
                    ...(trimmedRef ? { referenceNumber: trimmedRef } : {}),
                };
            })
            .filter(p => p.amount > 0);
    };

    const validateCart = () => {
        if (cart.length === 0) { addToast('Add at least one item to the cart.', 'warning'); return false; }
        // Serial numbers are optional for quotations and enforced when recording a final sale.
        return true;
    };

    const validateCustomer = async () => {
        setShowValidation(true);
        const valid = await trigger(['saleDate', 'customerName', 'customerPhone', 'customerGst']);
        if (!valid) {
            const parsed = salesFormSchema.safeParse(getValues());
            if (!parsed.success) {
                const target = getFirstSalesErrorStep(parsed.error.issues.map(i => String(i.path[0] ?? '')));
                if (target) setFocusField(target.field);
            }
            return false;
        }
        return true;
    };

    const goToStep = (step: WizardStep) => {
        if (step > wizardStep) {
            if (wizardStep === 0 && !validateCart()) return;
            if (wizardStep === 1 && step > 1) {
                void validateCustomer().then(valid => {
                    if (valid) setWizardStep(step);
                });
                return;
            }
        }
        setWizardStep(step);
    };

    const handleSave = (saveAs: 'sale' | 'quotation') => {
        if (isSaving) return;
        setShowValidation(true);
        if (cart.length === 0) {
            if (useWizard && wizardStep !== 0) setWizardStep(0);
            addToast('Please add items to the cart.', 'warning');
            return;
        }
        if (!gstCompliance.valid) {
            addToast(gstCompliance.error || 'Transaction violates GST compliance rules.', 'error');
            return;
        }

        const trimmedInvoiceNo = invoiceNumber.trim();
        // Older documents keep numbers issued before these rules.
        if (trimmedInvoiceNo && trimmedInvoiceNo !== transactionToEdit?.invoiceNumber) {
            const invErr = validateInvoiceNumber(trimmedInvoiceNo);
            if (invErr) {
                addToast(invErr, 'warning');
                return;
            }
        }

        void rhfHandleSubmit(
            (validData) => {
                if (saveAs !== 'quotation' && !isReturnMode) {
                    const invalidItems = cart.filter(item => !item.isCustom && !item.isBuyback && item.serialNumbers.some(s => !s.trim()));
                    if (invalidItems.length > 0) {
                        if (useWizard && wizardStep !== 0) setWizardStep(0);
                        addToast(`Please enter all required serial numbers for: ${invalidItems.map(i => i.name).join(', ')}`, 'warning');
                        return;
                    }
                    const cartSerials = cart.flatMap(item => item.isCustom || item.isBuyback ? [] : item.serialNumbers.map(s => s.trim()).filter(Boolean));
                    const duplicateSerialError = validateUniqueCartSerials(cartSerials);
                    if (duplicateSerialError) {
                        if (useWizard && wizardStep !== 0) setWizardStep(0);
                        addToast(duplicateSerialError, 'warning');
                        return;
                    }
                }

                if (isReturnMode) {
                    const activeReturnItems = cart.filter(item => item.quantity > 0);
                    if (activeReturnItems.length === 0) {
                        addToast('Select at least one unit or serial number to return.', 'warning');
                        return;
                    }
                    const mismatchedSerials = activeReturnItems.filter(
                        item => (item.availableReturnSerials?.length ?? 0) > 0 && item.serialNumbers.length !== item.quantity,
                    );
                    if (mismatchedSerials.length > 0) {
                        addToast(`Selected serial numbers must match return quantity for: ${mismatchedSerials.map(i => i.name).join(', ')}`, 'warning');
                        return;
                    }
                }

                const finalPayments = buildFinalPayments();
                const finalDue = Math.abs(total) - finalPayments.reduce((s, p) => s + p.amount, 0);

                if (saveAs !== 'quotation' && !isReturnMode && finalDue > 0.01) {
                    if (!validData.paymentDueDate) {
                        setError('paymentDueDate', { type: 'manual', message: 'Required for Due/Credit transactions.' });
                        setFocusField('paymentDueDate');
                        addToast('Please select a Payment Due Date for this credit transaction.', 'warning');
                        return;
                    }
                    if (selectedCustomerData?.creditLimit && wouldExceedCreditLimit(selectedCustomerData.totalDue, finalDue, selectedCustomerData.creditLimit)) {
                        setSaveConfirm({ saveAs, step: 'credit' }); return;
                    }
                    if (!isCreditMode) {
                        setSaveConfirm({ saveAs, step: 'due' }); return;
                    }
                }
                executeSave(saveAs, finalPayments, finalDue);
            },
            (fieldErrors) => {
                const target = getFirstSalesErrorStep(Object.keys(fieldErrors));
                if (target) {
                    if (useWizard && target.step !== wizardStep) {
                        setWizardStep(target.step);
                    }
                    setFocusField(target.field);
                }
            }
        )();
    };

    const executeSave = async (saveAs: 'sale' | 'quotation', finalPayments: Transaction['payments'], finalDue: number) => {
        if (isSaving) return;
        const finalStatus: 'Paid' | 'Due' | 'Quotation' = saveAs === 'quotation' ? 'Quotation' : (finalDue <= 0.01 ? 'Paid' : 'Due');
        const isReturn = isReturnMode || transactionToEdit?.type === 'Return';
        const flipReturnSign = isReturn && total < 0;
        const chargeBreakdown = totals.additionalChargeBreakdown
            ? normalizeBreakdownForReturn(totals.additionalChargeBreakdown, flipReturnSign)
            : undefined;
        const isQuotationConversion = Boolean(quotationToConvert) || (transactionToEdit?.status === 'Quotation' && finalStatus !== 'Quotation');
        const trimmedManual = invoiceNumber.trim();
        const conversionSourceInvoice = quotationToConvert?.invoiceNumber ?? transactionToEdit?.invoiceNumber;
        const effectiveInvoiceNumber =
            isQuotationConversion && trimmedManual === conversionSourceInvoice
                ? undefined
                : (trimmedManual || undefined);

        const saleData = {
            firmId: selectedFirmId,
            invoiceNumber: effectiveInvoiceNumber,
            type: isReturn ? 'Return' as const : 'Sale' as const,
            originalTransactionId: transactionToReturn?.id ?? transactionToEdit?.originalTransactionId,
            originalInvoiceNumber: transactionToReturn?.invoiceNumber ?? transactionToEdit?.originalInvoiceNumber,
            // A returned or edited invoice keeps whatever link it had.
            customerId: selectedCustomerId ?? (isReturnMode || transactionToEdit ? undefined : ensureCustomer({
                name: customerName,
                phone: customerPhone,
                gstin: customerGst,
                address: billingAddress,
                vehicleNumber,
                vehicleModel,
                saleCategory,
            })),
            customerName: customerName.trim(), customerPhone: customerPhone.trim(), customerGst: customerGst.trim().toUpperCase(),
            billingAddress, vehicleNumber, vehicleModel,
            saleCategory: saleCategory || undefined,
            additionalCharges: {
                ...additionalCharges,
                amount: isReturn ? Math.abs(additionalCharges.amount) : additionalCharges.amount,
                ...(chargeBreakdown ? {
                    hsnCode: chargeBreakdown.hsnCode,
                    gstRate: chargeBreakdown.gstRate,
                    taxableValue: chargeBreakdown.taxableValue,
                    cgstAmount: chargeBreakdown.cgstAmount,
                    sgstAmount: chargeBreakdown.sgstAmount,
                    igstAmount: chargeBreakdown.igstAmount,
                    lineTotal: chargeBreakdown.lineTotal,
                } : {}),
            },
            paymentDueDate: finalStatus === 'Due' ? paymentDueDate : undefined,
            date: new Date(saleDate).toISOString(),
            items: cart.flatMap(({ itemId, name, quantity, price, purchasePrice, serialNumbers, returnDisposition, isBuyback, isCustom, guaranteePeriodMonths, warrantyPeriodMonths, discount, buybackBrand, buybackCapacity, buybackSerialNumber, specifications, notes, hsnCode, gstRate }, idx) => {
                if (isReturn && quantity <= 0) return [];
                const rawBreakdown = totals.lineBreakdowns?.[idx];
                const breakdown = rawBreakdown ? normalizeBreakdownForReturn(rawBreakdown, flipReturnSign) : undefined;
                return [{
                    id: itemId, name, quantity,
                    // Canonical storage convention for credit notes: POSITIVE
                    // magnitudes everywhere (total/tax/items/payments). Return mode
                    // negates prices internally to reuse the pricing engine, but
                    // every report helper flips direction off `type === 'Return'`
                    // and assumes positive values — storing negatives made a full
                    // refund INCREASE customer spend/dues and drawer balances.
                    price: isReturn ? Math.abs(price) : price,
                    purchasePrice, serialNumbers: serialNumbers.join(', '),
                    ...(isReturn ? { returnDisposition: returnDisposition ?? 'restock' } : {}),
                    isBuyback, isCustom, guaranteePeriodMonths, warrantyPeriodMonths, discount,
                    buybackBrand, buybackCapacity, buybackSerialNumber, specifications, notes,
                    hsnCode: breakdown?.hsnCode ?? hsnCode,
                    gstRate: breakdown?.gstRate ?? gstRate,
                    cgstRate: breakdown?.cgstRate,
                    sgstRate: breakdown?.sgstRate,
                    igstRate: breakdown?.igstRate,
                    taxableValue: breakdown?.taxableValue,
                    cgstAmount: breakdown?.cgstAmount,
                    sgstAmount: breakdown?.sgstAmount,
                    igstAmount: breakdown?.igstAmount,
                    lineTotal: breakdown?.lineTotal,
                }];
            }),
            subtotal: isReturn ? Math.abs(totals.itemsTotal) : totals.itemsTotal,
            discount: overallDiscount, redeemedPoints: pointsToRedeem,
            taxRegime,
            taxAmount: isReturn ? Math.abs(totals.taxAmount) : totals.taxAmount,
            total: isReturn ? Math.abs(total) : total,
            payments: finalPayments, status: finalStatus, notes,
            validUntil: saveAs === 'quotation' ? (validUntil || undefined) : undefined,
            revisedFromTransactionId: quotationToRevise?.id || transactionToEdit?.revisedFromTransactionId,
            placeOfSupply: gstMetadata.placeOfSupply,
            isInterstate: gstMetadata.isInterstate,
            totalCgst: isReturn && totals.totalCgst != null ? Math.abs(totals.totalCgst) : totals.totalCgst,
            totalSgst: isReturn && totals.totalSgst != null ? Math.abs(totals.totalSgst) : totals.totalSgst,
            totalIgst: isReturn && totals.totalIgst != null ? Math.abs(totals.totalIgst) : totals.totalIgst,
            taxBuckets: totals.taxBuckets ? normalizeTaxBucketsForReturn(totals.taxBuckets, flipReturnSign) : undefined,
            priceIncludesTax: true, clubBuybackDiscount: clubBuybackWithDiscount,
        };
        setIsSaving(true);
        // The parent unmounts this form on success, before this function resumes:
        // hold on to the queue claim until the outcome is known.
        claimFinalizedRef.current = true;
        let saved = false;
        try {
            saved = (quotationToConvert && onConvertQuotation)
                ? await onConvertQuotation(quotationToConvert, saleData as Omit<Transaction, 'id'>)
                : transactionToEdit
                    ? await onUpdateSale(transactionToEdit, saleData as Omit<Transaction, 'id'>)
                    : await onAddSale(saleData as Omit<Transaction, 'id'>, proRataClaimContext);
            if (saved) {
                clearSaleDraft();
                if (activeHeldBillId) {
                    removeHeldBill(activeHeldBillId);
                }
                if (finalPayments.length > 0) {
                    saveLastPaymentMethod(finalPayments[0].method as PaymentMethod);
                }
            }
        } finally {
            const claimToken = claimedQueueTokenRef.current;
            if (saved && claimToken) {
                claimedQueueTokenRef.current = null;
                void api.completeSaleQueue(claimToken).catch(() => {});
            }
            claimFinalizedRef.current = saved;
            setIsSaving(false);
        }
    };

    const handleConfirmSave = () => {
        if (!saveConfirm) return;
        const { saveAs, step } = saveConfirm;
        const finalPayments = buildFinalPayments();
        const finalDue = Math.abs(total) - finalPayments.reduce((s, p) => s + p.amount, 0);
        if (step === 'credit' && finalDue > 0.01 && !isCreditMode) { setSaveConfirm({ saveAs, step: 'due' }); return; }
        setSaveConfirm(null);
        executeSave(saveAs, finalPayments, finalDue);
    };

    const pendingFinalDue = useMemo(() => Math.abs(total) - payments.reduce((s, p) => s + (Number(p.amount) || 0), 0), [payments, total]);

    // The shortcut list is memoised, so reach the current handler through a ref:
    // a captured handleSave would record a stale cart and stale payments.
    const handleSaveRef = useRef(handleSave);
    handleSaveRef.current = handleSave;
    const goToStepRef = useRef(goToStep);
    goToStepRef.current = goToStep;

    useKeyboardShortcuts(useMemo(() => [
        { key: '/', handler: () => searchInputRef.current?.focus(), enabled: useWizard && wizardStep === 0 && !viewMode && !saveConfirm && !showScanModal },
        { key: 'Enter', ctrlOrMeta: true, handler: () => handleSaveRef.current('sale'), enabled: !viewMode && !saveConfirm && !showScanModal },
        { key: '1', handler: () => goToStepRef.current(0), enabled: useWizard && !saveConfirm && !showScanModal },
        { key: '2', handler: () => goToStepRef.current(1), enabled: useWizard && !saveConfirm && !showScanModal },
        { key: '3', handler: () => goToStepRef.current(2), enabled: useWizard && !saveConfirm && !showScanModal },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    ], [useWizard, wizardStep, viewMode, saveConfirm, showScanModal]));

    const isFormDirty = !viewMode && (
        cart.length > 0 ||
        Boolean(notes.trim()) ||
        Boolean(customerName.trim() && customerName !== 'Walk-in')
    );

    const handleBeforeClose = useCallback((reason: ModalCloseReason): boolean => {
        if (reason === 'escape' && useWizard && wizardStep > 0) {
            setWizardStep(s => (s - 1) as WizardStep);
            return false;
        }
        return true;
    }, [useWizard, wizardStep]);

    useEffect(() => {
        if (useWizard && wizardStep === 0 && !viewMode) {
            setTimeout(() => searchInputRef.current?.focus(), 150);
        }
    }, [useWizard, wizardStep, viewMode]);

    if (!activeFirm) {
        return (
            <Modal onClose={onClose} size="md" ariaLabel="Sales Form">
                <div className="p-6 text-center space-y-4">
                    <p className="text-text-secondary">No firm is configured. Add a firm in Settings before recording sales.</p>
                    <button type="button" onClick={onClose} className="btn-secondary">Close</button>
                </div>
            </Modal>
        );
    }

    const currencySymbol = activeFirm.financials.currencySymbol;
    const saleCategories = config.preferences.saleCategories ?? [];
    const saleDateError = errors.saleDate?.message;
    const customerNameError = errors.customerName?.message;
    const phoneError = errors.customerPhone?.message ?? '';
    const customerGstError = errors.customerGst?.message;
    const paymentDueDateError = errors.paymentDueDate?.message
        ?? (showValidation && amountDue > 0.01 && !paymentDueDate && !isReturnMode
            ? 'Required for Due/Credit transactions.'
            : undefined);

    const renderCustomerSection = (compact = false) => (
        <SalesFormCustomerSection
            saleDate={saleDate} setSaleDate={setSaleDate} saleDateError={saleDateError}
            invoiceNumber={invoiceNumber} setInvoiceNumber={setInvoiceNumber}
            selectedCustomerId={selectedCustomerId}
            customerName={customerName} customerPhone={customerPhone}
            customerSearchQuery={customerSearchQuery} onCustomerSearchChange={handleCustomerSearchChange}
            onSelectCustomer={applyCustomerRecord}
            onCreateCustomer={handleCreateInlineCustomer}
            customerSuggestions={customerSuggestions}
            showSuggestions={showCustomerSuggestions} setShowSuggestions={setShowCustomerSuggestions}
            phoneError={phoneError} customerNameError={customerNameError} customerGstError={customerGstError}
            focusField={focusField} onFocusHandled={handleFocusHandled}
            saleCategory={saleCategory} setSaleCategory={setSaleCategory}
            saleCategories={saleCategories} categoryLabels={categoryLabels}
            vehicleNumber={vehicleNumber} setVehicleNumber={setVehicleNumber}
            vehicleModel={vehicleModel} setVehicleModel={setVehicleModel}
            customerGst={customerGst} setCustomerGst={setCustomerGst}
            placeOfSupply={placeOfSupply} setPlaceOfSupply={setPlaceOfSupply}
            isInterstate={interstateSale}
            billingAddress={billingAddress} setBillingAddress={setBillingAddress}
            selectedCustomerData={selectedCustomerData} creditLimitWarning={creditLimitWarning}
            currencySymbol={currencySymbol} isReturnMode={isReturnMode}
            onWalkInPreset={handleWalkInPreset} compact={compact}
        />
    );

    const renderCartSection = () => (
        <SalesFormCartSection
            cart={cart} isReturnMode={isReturnMode} viewMode={viewMode} showValidation={showValidation}
            currencySymbol={currencySymbol} gstRate={activeFirm.financials.gstRate ?? 0} itemSearchQuery={itemSearchQuery}
            onItemSearchChange={handleItemSearchChange} itemSuggestions={itemSuggestions}
            showItemSuggestions={showItemSuggestions} setShowItemSuggestions={setShowItemSuggestions}
            onSelectItemSuggestion={item => handleSelectItemSuggestion(item as InventoryItem & { fullName: string; productType?: ProductType })}
            onAddItem={handleAddItem} onAddBuyback={handleAddBuyback}
            onScanClick={() => setShowScanModal(true)} onUpdateCart={handleUpdateCart}
            onRemoveItem={handleRemoveItem} searchInputRef={searchInputRef}
            serialConflicts={serialConflicts}
        />
    );

    const renderPaymentSection = () => (
        <SalesFormPaymentSection
            overallDiscount={overallDiscount} setOverallDiscount={handleOverallDiscountChange}
            pointsToRedeem={pointsToRedeem} setPointsToRedeem={setPointsToRedeem}
            selectedCustomerData={selectedCustomerData} loyaltySettings={loyaltySettings}
            taxRegime={taxRegime} notes={notes} setNotes={setNotes}
            payments={payments} onAddPayment={handleAddPayment} onRemovePayment={handleRemovePayment}
            onUpdatePayment={handleUpdatePayment} onSetFullPayment={handleSetFullPayment}
            isCreditMode={isCreditMode} onToggleCreditMode={handleToggleCreditMode}
            returnSettlementMode={returnSettlementMode}
            onReturnSettlementModeChange={handleReturnSettlementModeChange}
            customerName={customerName}
            saleDate={saleDate} firmUpiId={activeFirm.financials.upiId}
            firmName={activeFirm.shopDetails.name}
            invoiceNote={invoiceNumber.trim() ? `Invoice ${invoiceNumber.trim()}` : 'POS Sale'}
            paymentDueDate={paymentDueDate} setPaymentDueDate={setPaymentDueDate}
            amountDue={amountDue} totalPaid={totalPaid} totals={totals}
            additionalCharges={additionalCharges} setAdditionalCharges={setAdditionalCharges}
            currencySymbol={currencySymbol} viewMode={viewMode} isReturnMode={isReturnMode}
            paymentDueDateError={paymentDueDateError}
            focusField={focusField} onFocusHandled={handleFocusHandled}
            gstRate={activeFirm.financials.gstRate ?? 0}
            isInterstate={interstateSale}
            pricingMode={pricingMode} finalPriceLocked={finalPriceLocked}
            finalPriceOverride={finalPriceOverride}
            onFinalPriceChange={handleFinalPriceChange}
            onRoundFinal={handleRoundFinal} onResetFinal={handleResetFinal}
            onEditDiscountManually={handleEditDiscountManually}
            clubBuybackWithDiscount={clubBuybackWithDiscount}
            setClubBuybackWithDiscount={setClubBuybackWithDiscount}
            validUntil={validUntil}
            setValidUntil={setValidUntil}
            showValidUntil={!isReturnMode && !isConvertMode}
        />
    );

    return (
        <>
            <Modal
                onClose={onClose}
                size="full"
                className="max-w-7xl h-[95vh] !max-h-[95vh]"
                ariaLabel="Sales Form"
                isDirty={isFormDirty}
                dirtyTitle="Close Unfinished Sale?"
                dirtyMessage="You have unsaved entries in this sale form. Closing will discard them; use Hold Bill to park the sale and resume later."
                onBeforeClose={handleBeforeClose}
            >
                <header className="flex justify-between items-center p-4 border-b border-border-color">
                    <h2 className="text-xl font-bold text-text-primary">
                        {viewMode
                            ? 'View Transaction Details'
                            : isConvertMode
                                ? 'Convert Quotation to Sale'
                                : isReviseMode
                                    ? 'Revise Quotation'
                                    : transactionToEdit
                                        ? 'Edit Transaction'
                                        : isReturnMode
                                            ? 'Process Sales Return'
                                            : activeHeldBillId
                                                ? 'Resume Held Bill'
                                                : 'New Sale'}
                    </h2>
                    <div className="flex flex-col items-end gap-1">
                        <div className="flex items-center gap-4">
                            <div className="flex flex-col items-end gap-0.5">
                                <span className="text-[10px] font-medium uppercase tracking-wide text-text-muted">Bill as</span>
                                <div className="firm-switcher">
                                    {config.firms.map(firm => (
                                        <button key={firm.id} type="button" disabled={viewMode || isReturnMode} onClick={() => setSelectedFirmId(firm.id)} className={`firm-switcher-btn ${selectedFirmId === firm.id ? 'active' : ''}`}>{firm.shopDetails?.name ?? firm.id}</button>
                                    ))}
                                </div>
                            </div>
                            <ShortcutsCheatsheet />
                            <ModalCloseButton onFallbackClose={onClose} className="btn-icon" ariaLabel="Close">
                                <IconX className="h-5 w-5" />
                            </ModalCloseButton>
                        </div>
                        {config.firms.length > 1 && <SharedStockHint />}
                    </div>
                </header>

                <main className="flex-1 overflow-y-auto p-6 space-y-6">
                    {proRataClaimContext && (
                        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-sm">
                            <div>
                                <span className="font-bold text-amber-900 dark:text-amber-200">Pro-Rata Warranty Replacement ({proRataClaimContext.claimId})</span>
                                <span className="text-amber-800 dark:text-amber-300 ml-2">
                                    Customer share locked at {currencySymbol}{proRataClaimContext.proRataPayable.toLocaleString('en-IN')} ({proRataClaimContext.discountPercent}% off {currencySymbol}{proRataClaimContext.basisPrice.toLocaleString('en-IN')}, GST included). Completing this sale links the invoice to the claim and carries over original warranty dates.
                                </span>
                            </div>
                        </div>
                    )}
                    {!gstCompliance.valid && (
                        <div className="flex flex-wrap items-center justify-between gap-3 p-4 alert-panel-danger text-sm" role="alert">
                            <div className="flex items-start gap-2.5">
                                <IconAlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                                <div>
                                    <p className="font-semibold">GST Compliance Block</p>
                                    <p className="mt-0.5">{gstCompliance.error}</p>
                                </div>
                            </div>
                            {gstCompliance.code === 'INTERSTATE_COMPOSITION' && alternativeRegularFirm && !viewMode && !isReturnMode && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSelectedFirmId(alternativeRegularFirm.id);
                                        addToast(`Switched billing firm to ${alternativeRegularFirm.shopDetails.name} (Regular GST).`, 'info');
                                    }}
                                    className="btn-primary btn-sm whitespace-nowrap"
                                >
                                    Switch to {alternativeRegularFirm.shopDetails.name} (Regular GST)
                                </button>
                            )}
                        </div>
                    )}
                    <fieldset disabled={viewMode} className="contents group">
                        {useWizard && (
                            <SalesFormWizard step={wizardStep} onStepChange={goToStep} />
                        )}

                        {useWizard ? (
                            <>
                                {wizardStep === 0 && renderCartSection()}
                                {wizardStep === 1 && renderCustomerSection()}
                                {wizardStep === 2 && renderPaymentSection()}
                            </>
                        ) : (
                            <>
                                {renderCustomerSection(true)}
                                {renderCartSection()}
                                {renderPaymentSection()}
                            </>
                        )}
                    </fieldset>
                </main>

                <footer className="flex justify-between items-center gap-3 p-4 bg-bg-tertiary border-t border-border-color rounded-b-xl">
                    <div className="flex items-center gap-2">
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Close</ModalCloseButton>
                        {!viewMode && !isReturnMode && !transactionToEdit && !isConvertMode && (
                            <button
                                type="button"
                                onClick={handleHoldBill}
                                disabled={cart.length === 0}
                                className="btn-secondary disabled:opacity-50 flex items-center gap-1.5"
                            >
                                <IconClock className="h-4 w-4" /> Hold Bill
                            </button>
                        )}
                    </div>
                    {viewMode ? (
                        <div className="flex gap-3">
                            {onViewReceipt && transactionToEdit && (
                                <button type="button" onClick={() => onViewReceipt(transactionToEdit)} className="btn-secondary">
                                    <IconPrint className="h-4 w-4" /> View Receipt
                                </button>
                            )}
                            <button type="button" onClick={() => setViewMode(false)} className="btn-info">Edit</button>
                        </div>
                    ) : useWizard ? (
                        <div className="flex gap-3">
                            {wizardStep > 0 && (
                                <button type="button" onClick={() => setWizardStep(s => (s - 1) as WizardStep)} className="btn-secondary">Back</button>
                            )}
                            {wizardStep < 2 ? (
                                <button type="button" onClick={() => goToStep((wizardStep + 1) as WizardStep)} className="btn-primary">Next</button>
                            ) : (
                                <>
                                    {!isReturnMode && <button type="button" disabled={isSaving} onClick={() => handleSave('quotation')} className="btn-secondary border-brand-red text-brand-red">Save as Quotation</button>}
                                    <button type="button" disabled={isSaving} onClick={() => handleSave('sale')} className="btn-primary">Record Sale</button>
                                </>
                            )}
                        </div>
                    ) : (
                        <div className="flex gap-3">
                            {!isReturnMode && !isConvertMode && !(transactionToEdit && !isNonSaleTransaction(transactionToEdit)) && (
                                <button
                                    type="button"
                                    disabled={isSaving}
                                    onClick={() => handleSave('quotation')}
                                    className={isReviseMode ? 'btn-primary' : 'btn-secondary border-brand-red text-brand-red'}
                                >
                                    {isReviseMode ? 'Save Revised Quotation' : 'Save as Quotation'}
                                </button>
                            )}
                            {!isReviseMode && (
                                <button type="button" disabled={isSaving} onClick={() => handleSave('sale')} className={isReturnMode ? 'btn-danger' : 'btn-primary'}>
                                    {isReturnMode ? 'Process Return' : (isConvertMode ? 'Convert & Record Sale' : (transactionToEdit ? 'Update Sale' : 'Record Sale'))}
                                </button>
                            )}
                        </div>
                    )}
                </footer>
            </Modal>
            {saveConfirm && !isReturnMode && (
                <ConfirmationModal
                    title={saveConfirm.step === 'credit' ? 'Credit Limit Exceeded' : 'Partial Payment'}
                    message={
                        saveConfirm.step === 'credit'
                            ? `This sale exceeds the customer's credit limit of ${currencySymbol}${selectedCustomerData?.creditLimit?.toLocaleString('en-IN')}. Continue anyway?`
                            : `Payment is less than total amount. A balance of ${currencySymbol}${pendingFinalDue.toFixed(2)} will be marked as DUE. Continue?`
                    }
                    variant="default" confirmText="Continue" onConfirm={handleConfirmSave} onCancel={() => setSaveConfirm(null)}
                />
            )}
            {showScanModal && (
                <MobileScanModal onScan={handleBarcodeScan} onClose={() => setShowScanModal(false)} title="Scan to Add Item" />
            )}
        </>
    );
};
