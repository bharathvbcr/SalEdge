
import React, { useState, useMemo, useRef, useEffect, useCallback, useId } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { Purchase, PurchaseItem, ProductType, PaymentMethod, PurchaseInvoiceUpload, Supplier } from '../types.ts';
import { INDIAN_STATES, getGstRateForHsn, isInterstateTransaction, roundPaise, splitTaxAmount } from '../indianGST.ts';
import { IconPlus, IconShoppingBag, IconTrash, IconChevronDown, IconUpload, IconDownload } from './icons.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { EmptyState } from './EmptyState.tsx';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import { PaginationBar } from './PaginationBar.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { PurchaseImportModal } from './PurchaseImportModal.tsx';
import { SharedStockHint } from './SharedStockHint.tsx';
import { readImageAsDataUrl } from '../utils/imageFile.ts';
import { consumeOpenPurchaseRequest } from '../utils/mobilePurchaseQueue.ts';
import { downloadTextFile, exportPurchasesCsv, exportPurchasesJson } from '../utils/purchaseExport.ts';
import {
    assignProductToStagedRow,
    canCommitStagedRow,
    extractPurchaseFromImage,
    getStagedRowStatuses,
    isStagedRowReady,
    PurchaseOcrPrefill,
    rematchStagedRowWithProduct,
    StagedOcrRow,
    StagedOcrRowStatus,
    stagedRowToPurchaseItem,
} from '../utils/purchaseOcr.ts';
import { CONFIDENCE_LABELS, CONFIDENCE_STYLES, productDraftFromExtractionRow } from '../utils/purchaseOcrHelpers.ts';
import { LoadingSpinner } from './LoadingSpinner.tsx';
import { serialsForQuantity, validateBatterySerials, fillSerialsFromPool } from '../utils/serialNumbers.ts';
import { extractStateCode, resolvePurchaseSupply } from '../utils/gstCompliance.ts';
import {
    clearPurchaseDraft,
    hasPurchaseDraft,
    loadValidatedPurchaseDraft,
    savePurchaseDraft,
    type PurchaseDraft,
} from '../utils/purchaseDraft.ts';
import { QuickCreateEntityDrawer, QuickCreateEntityRequest } from './QuickCreateEntityDrawer.tsx';
import { FormField, FormInput, FormSelect } from './FormField.tsx';
import { purchaseFormSchema, PurchaseFormValues } from '../utils/formSchemas.ts';
import { addDaysToDateKey, DUE_DATE_PRESETS, resolveDefaultDueDate, todayKeyLocal } from '../utils/localDate.ts';

const STAGED_STATUS_STYLES: Record<StagedOcrRowStatus, string> = {
    'Ready': 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
    'Unmatched product': 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
    'Needs price': 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300',
    'Estimated MRP': 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
    'Missing serials': 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
};

const PurchaseFormModal: React.FC<{
    onClose: () => void;
    onSave: (purchase: Omit<Purchase, 'id'>) => Promise<Purchase | null> | void;
    onUpdate?: (purchase: Purchase) => Promise<boolean> | void;
    existingPurchase?: Purchase | null;
    initialInvoiceImage?: string;
    linkedUploadId?: string;
    onConsumeUpload?: (uploadId: string) => void;
    initialDraft?: {
        firmId?: string;
        supplierInvoiceNumber?: string;
        notes?: string;
        scannedSerials?: string[];
    };
    ocrPrefill?: PurchaseOcrPrefill | null;
    aiEnabled?: boolean;
    restoreDraft?: boolean;
}> = ({ onClose, onSave, onUpdate, existingPurchase, initialInvoiceImage, linkedUploadId, onConsumeUpload, initialDraft, ocrPrefill, aiEnabled, restoreDraft = false }) => {
    const { suppliers, productTypes } = useMasterData();
    const { inventory } = useAppData();
    const { config } = useConfig();
    const { addToast } = useToast();
    const isEdit = !!existingPurchase;

    const deriveGstMeta = (firmId: string, supplierGstin?: string, placeOfSupply?: string) => {
        const supply = resolvePurchaseSupply({
            placeOfSupply,
            supplierGstin,
            firmGstin: config.firms.find(f => f.id === firmId)?.shopDetails.gstin,
        });
        return { placeOfSupply: supply.placeOfSupply ?? '', isInterstate: supply.isInterstate };
    };
    const supplierGstinOf = (supplierId: string) => suppliers.find(s => s.id === supplierId)?.gstin;

    const restoredDraft = useMemo(
        () => (restoreDraft && !isEdit && !ocrPrefill ? loadValidatedPurchaseDraft() : null),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );
    const draftForm = restoredDraft?.formData;

    const {
        register,
        handleSubmit: rhfHandleSubmit,
        watch,
        setValue,
        getValues,
        formState: { errors, isDirty: isFormDirty },
    } = useForm<PurchaseFormValues>({
        resolver: zodResolver(purchaseFormSchema),
        defaultValues: {
            firmId: existingPurchase?.firmId || draftForm?.firmId || initialDraft?.firmId || config.preferences.defaultFirmId || '',
            supplierId: existingPurchase?.supplierId || draftForm?.supplierId || '',
            supplierInvoiceNumber: existingPurchase?.supplierInvoiceNumber || draftForm?.supplierInvoiceNumber || initialDraft?.supplierInvoiceNumber || '',
            date: existingPurchase?.date?.split('T')[0] || draftForm?.date || new Date().toISOString().split('T')[0],
            status: (existingPurchase?.status || draftForm?.status || 'Received') as 'Received' | 'Ordered',
            paymentStatus: (existingPurchase?.paymentStatus || draftForm?.paymentStatus || 'Due') as 'Paid' | 'Due' | 'Partial',
            paidAmount: String(existingPurchase?.paidAmount || draftForm?.paidAmount || ''),
            paymentMethod: (existingPurchase?.paymentMethod || draftForm?.paymentMethod || 'Bank Transfer') as PaymentMethod,
            paymentDueDate: existingPurchase?.paymentDueDate?.split('T')[0] || draftForm?.paymentDueDate || '',
            notes: existingPurchase?.notes || draftForm?.notes || initialDraft?.notes || '',
        },
    });

    const [supply, setSupply] = useState<{ placeOfSupply: string; isInterstate: boolean }>(() => {
        const saved = existingPurchase ?? draftForm;
        const derived = deriveGstMeta(getValues('firmId'), supplierGstinOf(getValues('supplierId')));
        return {
            placeOfSupply: saved?.placeOfSupply ?? derived.placeOfSupply,
            isInterstate: saved?.isInterstate ?? derived.isInterstate,
        };
    });
    const initialSupplyRef = useRef(supply);
    const supplyTouched = supply.placeOfSupply !== initialSupplyRef.current.placeOfSupply
        || supply.isInterstate !== initialSupplyRef.current.isInterstate;

    const watchedFirmId = watch('firmId');
    const watchedSupplierId = watch('supplierId');
    const watchedPaymentStatus = watch('paymentStatus');
    const watchedDate = watch('date');
    const watchedPaymentDueDate = watch('paymentDueDate');
    const purchaseStatus = watch('status') ?? 'Received';
    const dueDateTouchedRef = useRef(Boolean(existingPurchase || draftForm?.paymentDueDate));
    const supplierInputRef = useRef<HTMLInputElement>(null);

    // Search state for Supplier
    const [supplierSearch, setSupplierSearch] = useState(() => {
        if (existingPurchase) {
            return suppliers.find(s => s.id === existingPurchase.supplierId)?.name || '';
        }
        if (restoredDraft?.supplierSearch) return restoredDraft.supplierSearch;
        if (restoredDraft?.formData.supplierId) {
            return suppliers.find(s => s.id === restoredDraft.formData.supplierId)?.name || '';
        }
        return '';
    });
    const [showSupplierDropdown, setShowSupplierDropdown] = useState(false);

    // Search state for Product
    const [productSearch, setProductSearch] = useState('');
    const [showProductDropdown, setShowProductDropdown] = useState(false);

    const [items, setItems] = useState<PurchaseItem[]>(existingPurchase?.items || restoredDraft?.items || []);
    const [invoiceImage, setInvoiceImage] = useState<string | undefined>(
        existingPurchase?.invoiceImage || initialInvoiceImage
    );
    const imageInputRef = useRef<HTMLInputElement>(null);
    const [newItem, setNewItem] = useState<Partial<PurchaseItem>>({
        quantity: 1,
        taxRate: 18,
        type: 'New'
    });
    const [newItemSerials, setNewItemSerials] = useState<string[]>(['']);
    const [mobileSerialPool, setMobileSerialPool] = useState<string[]>(() => {
        if (restoredDraft?.mobileSerialPool) return restoredDraft.mobileSerialPool;
        const fromDraft = initialDraft?.scannedSerials ?? [];
        const used = new Set(
            (existingPurchase?.items ?? [])
                .flatMap(i => i.serialNumbers ?? [])
                .map(s => s.trim().toLowerCase())
                .filter(Boolean)
        );
        return fromDraft.filter(s => !used.has(s.trim().toLowerCase()));
    });
    const [isExtracting, setIsExtracting] = useState(false);
    const [hasExtracted, setHasExtracted] = useState(!!ocrPrefill);
    const [ocrConfidence, setOcrConfidence] = useState<PurchaseOcrPrefill['confidence'] | null>(ocrPrefill?.confidence ?? null);
    const [ocrWarnings, setOcrWarnings] = useState<string[]>(ocrPrefill?.warnings ?? []);
    const [stagedOcrRows, setStagedOcrRows] = useState<StagedOcrRow[]>(ocrPrefill?.stagedRows ?? []);
    const [unmatchedSupplier, setUnmatchedSupplier] = useState(ocrPrefill?.unmatchedSupplier);
    const [quickCreateRequest, setQuickCreateRequest] = useState<QuickCreateEntityRequest | null>(null);
    // Re-extracting while the operator has edited staged rows prompts before
    // replacing staging; committed `items` are NEVER overwritten by OCR.
    const [pendingPrefill, setPendingPrefill] = useState<PurchaseOcrPrefill | null>(null);

    const stageOcrPrefill = (prefill: PurchaseOcrPrefill) => {
        const current = getValues();
        const setHeader = (field: 'supplierId' | 'supplierInvoiceNumber' | 'date', value: string) =>
            setValue(field, value, { shouldDirty: true, shouldValidate: true });
        if (!current.supplierInvoiceNumber && prefill.supplierInvoiceNumber) {
            setHeader('supplierInvoiceNumber', prefill.supplierInvoiceNumber);
        }
        if (prefill.date) setHeader('date', prefill.date.split('T')[0]);
        // A supplier already on the bill keeps its place of supply, even if the operator changed it.
        if (!current.supplierId) {
            if (prefill.supplierId) setHeader('supplierId', prefill.supplierId);
            const derived = deriveGstMeta(current.firmId, supplierGstinOf(prefill.supplierId || ''));
            setSupply({
                placeOfSupply: prefill.placeOfSupply ?? derived.placeOfSupply,
                isInterstate: prefill.isInterstate ?? derived.isInterstate,
            });
        }
        if (prefill.supplierId && !current.supplierId) {
            const supplier = suppliers.find(s => s.id === prefill.supplierId);
            if (supplier) setSupplierSearch(supplier.name);
        }
        setStagedOcrRows(prefill.stagedRows);
        const headerWarnings: string[] = [];
        if (current.supplierId && prefill.supplierId && prefill.supplierId !== current.supplierId) {
            const scanned = suppliers.find(s => s.id === prefill.supplierId)?.name ?? prefill.extraction.supplierName;
            headerWarnings.push(`The scanned invoice is from "${scanned}", not the supplier selected on this bill.`);
        }
        if (
            current.supplierInvoiceNumber && prefill.supplierInvoiceNumber &&
            prefill.supplierInvoiceNumber.trim() !== current.supplierInvoiceNumber.trim()
        ) {
            headerWarnings.push(`The scanned invoice number is "${prefill.supplierInvoiceNumber}", but this bill has "${current.supplierInvoiceNumber}".`);
        }
        setOcrWarnings([...headerWarnings, ...prefill.warnings]);
        setOcrConfidence(prefill.confidence);
        setUnmatchedSupplier(prefill.unmatchedSupplier);
        setHasExtracted(true);
    };

    useEffect(() => {
        if (ocrPrefill) stageOcrPrefill(ocrPrefill);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handleExtractFromInvoice = async () => {
        if (!invoiceImage || !config.preferences.aiSettings?.enabled) {
            addToast('Enable AI in Settings before extracting invoices.', 'warning');
            return;
        }
        setIsExtracting(true);
        try {
            const currentFirm = config.firms.find(f => f.id === watchedFirmId);
            const prefill = await extractPurchaseFromImage(
                invoiceImage,
                config.preferences.aiSettings,
                { suppliers, productTypes, firmGstin: currentFirm?.shopDetails.gstin },
                { bypassCache: hasExtracted },
            );
            if (stagedOcrRows.some(r => r.edited)) {
                setPendingPrefill(prefill);
                addToast('New extraction ready — confirm to replace edited staged rows.', 'info');
            } else {
                stageOcrPrefill(prefill);
            }
            if (prefill.warnings.length > 0) {
                addToast(`Extracted ${prefill.stagedRows.length} row(s) to staging with ${prefill.warnings.length} warning(s).`, 'warning');
            } else {
                addToast(`Extracted ${prefill.stagedRows.length} row(s) into OCR staging for review.`, 'success');
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Invoice extraction failed.';
            addToast(message.includes('disabled') ? 'AI assistant is disabled in Settings.' : message, 'error');
        } finally {
            setIsExtracting(false);
        }
    };

    const handleCreateSupplierFromOcr = () => {
        if (!unmatchedSupplier) return;
        setQuickCreateRequest({
            kind: 'supplier',
            initialName: unmatchedSupplier.name,
            initialGstin: unmatchedSupplier.gstin,
            subtitle: 'Confirm supplier details extracted from the invoice before saving.',
            onCreated: (created) => {
                // Merge-safe: update only the supplier and its GST supply; leave staged rows & committed items untouched.
                handleSelectSupplier(created);
                setUnmatchedSupplier(undefined);
                addToast(`Created supplier "${created.name}" and linked to bill.`, 'success');
            },
        });
    };

    const handleCreateProductFromOcr = (row: StagedOcrRow) => {
        const draft = productDraftFromExtractionRow(row.rawRow);
        setQuickCreateRequest({
            kind: 'product',
            initialBrandName: draft.brandName,
            initialName: draft.name,
            initialCategory: draft.category,
            initialHsnCode: draft.hsnCode,
            subtitle: `Confirm product details for "${row.description}" before saving.`,
            onCreated: (created) => {
                // Merge-safe: rematch only the targeted staged row; leave other staged rows & committed items untouched.
                setStagedOcrRows(prev => rematchStagedRowWithProduct(prev, row.extractionIndex, created));
                addToast(`Created product "${created.brandName} ${created.name}" and matched row #${row.extractionIndex + 1}.`, 'success');
            },
        });
    };

    const openQuickCreateSupplier = () => {
        setShowSupplierDropdown(false);
        setQuickCreateRequest({
            kind: 'supplier',
            initialName: supplierSearch.trim(),
            onCreated: (created) => {
                handleSelectSupplier(created);
            },
        });
    };

    const openQuickCreateProduct = () => {
        setShowProductDropdown(false);
        setQuickCreateRequest({
            kind: 'product',
            initialDescription: productSearch.trim(),
            onCreated: (created) => {
                handleSelectProduct(created);
            },
        });
    };

    const handleUpdateStagedRow = (
        extractionIndex: number,
        updater: (row: StagedOcrRow) => StagedOcrRow,
    ) => {
        setStagedOcrRows(prev => prev.map(row => (
            row.extractionIndex === extractionIndex
                ? { ...updater(row), edited: true }
                : row
        )));
    };

    const handleFillStagedRowSerials = (extractionIndex: number) => {
        const target = stagedOcrRows.find(r => r.extractionIndex === extractionIndex);
        if (!target) return;
        const slots = serialsForQuantity(target.quantity, target.serialNumbers);
        const { filled, consumed, remaining } = fillSerialsFromPool(slots, mobileSerialPool);
        if (consumed.length === 0) {
            addToast('No unused mobile serials left to fill.', 'info');
            return;
        }
        handleUpdateStagedRow(extractionIndex, row => ({ ...row, serialNumbers: filled }));
        setMobileSerialPool(remaining);
        addToast(`Filled ${consumed.length} serial(s) for staged row #${extractionIndex + 1}.`, 'success');
    };

    // Serials taken from the mobile pool go back to it, so discarding a row never loses a scan.
    const releaseStagedSerials = (rows: StagedOcrRow[]) => {
        const scanned = new Set((initialDraft?.scannedSerials ?? []).map(s => s.trim().toLowerCase()));
        const released = rows
            .flatMap(r => r.serialNumbers.map(s => s.trim()))
            .filter(s => s && scanned.has(s.toLowerCase()));
        if (released.length > 0) {
            setMobileSerialPool(prev => [...prev, ...released.filter(s => !prev.includes(s))]);
        }
    };

    const handleDiscardStagedRow = (extractionIndex: number) => {
        releaseStagedSerials(stagedOcrRows.filter(r => r.extractionIndex === extractionIndex));
        setStagedOcrRows(prev => prev.filter(r => r.extractionIndex !== extractionIndex));
    };

    const handleDismissStaging = () => {
        releaseStagedSerials(stagedOcrRows);
        setStagedOcrRows([]);
    };

    const committedSerialsLower = useMemo(() => {
        return new Set(
            items
                .flatMap(i => i.serialNumbers ?? [])
                .map(s => s.trim().toLowerCase())
                .filter(Boolean),
        );
    }, [items]);

    const validateStagedRowForBill = (row: StagedOcrRow, usedSerialsLower: Set<string>): string | null => {
        const check = canCommitStagedRow(row);
        if (!check.ok) return check.reason ?? 'Row is not ready to add.';

        if (purchaseStatus === 'Received') {
            const serialError = validateBatterySerials(row.serialNumbers, row.quantity, inventory);
            if (serialError) return `Row #${row.extractionIndex + 1}: ${serialError}`;
            for (const serial of row.serialNumbers.map(s => s.trim()).filter(Boolean)) {
                if (usedSerialsLower.has(serial.toLowerCase())) {
                    return `Row #${row.extractionIndex + 1}: serial "${serial}" is already used on another bill line.`;
                }
            }
        }
        return null;
    };

    const handleCommitStagedRow = (row: StagedOcrRow) => {
        const error = validateStagedRowForBill(row, committedSerialsLower);
        if (error) {
            addToast(error, 'warning');
            return;
        }
        const purchaseItem = stagedRowToPurchaseItem(row, purchaseStatus);
        setItems(prev => [...prev, purchaseItem]);
        setStagedOcrRows(prev => prev.filter(r => r.extractionIndex !== row.extractionIndex));
        addToast(`Added row #${row.extractionIndex + 1} to purchase bill.`, 'success');
    };

    const requireSerialsForStaging = purchaseStatus === 'Received';

    const readyStagedRows = useMemo(
        () => stagedOcrRows.filter(row => isStagedRowReady(row, { requireSerials: requireSerialsForStaging })),
        [stagedOcrRows, requireSerialsForStaging],
    );

    const handleApplyVerifiedStagedRows = () => {
        if (readyStagedRows.length === 0) {
            addToast('No ready staged rows to apply. Resolve highlighted badges first.', 'warning');
            return;
        }
        const seenSerials = new Set(committedSerialsLower);
        const toCommit: PurchaseItem[] = [];
        const committedIndices = new Set<number>();
        const errors: string[] = [];

        for (const row of readyStagedRows) {
            const error = validateStagedRowForBill(row, seenSerials);
            if (error) {
                errors.push(error);
                continue;
            }
            const purchaseItem = stagedRowToPurchaseItem(row, purchaseStatus);
            toCommit.push(purchaseItem);
            committedIndices.add(row.extractionIndex);
            for (const s of (purchaseItem.serialNumbers ?? []).map(v => v.trim().toLowerCase()).filter(Boolean)) {
                seenSerials.add(s);
            }
        }

        if (toCommit.length > 0) {
            setItems(prev => [...prev, ...toCommit]);
            setStagedOcrRows(prev => prev.filter(r => !committedIndices.has(r.extractionIndex)));
            addToast(`Added ${toCommit.length} verified row(s) to purchase bill.`, 'success');
        }
        if (errors.length > 0) {
            addToast(errors[0]!, 'warning');
        }
    };

    const filteredSuppliers = useMemo(() => {
        if (!supplierSearch) return suppliers;
        return suppliers.filter(s => s.name.toLowerCase().includes(supplierSearch.toLowerCase()));
    }, [suppliers, supplierSearch]);

    const filteredProducts = useMemo(() => {
        if (!productSearch) return productTypes;
        return productTypes.filter(p => 
            p.name.toLowerCase().includes(productSearch.toLowerCase()) || 
            p.brandName.toLowerCase().includes(productSearch.toLowerCase())
        );
    }, [productTypes, productSearch]);

    const handleFirmChange = (previousFirmId: string, newFirmId: string) => {
        setSupply(prev => {
            const previousFirmState = extractStateCode(config.firms.find(f => f.id === previousFirmId)?.shopDetails.gstin);
            // A state that was only defaulted from the previous firm must not follow
            // the bill to another firm, or a local purchase turns interstate.
            const recorded = prev.placeOfSupply !== previousFirmState ? prev.placeOfSupply : undefined;
            const supplierGstin = supplierGstinOf(getValues('supplierId'));
            return deriveGstMeta(newFirmId, supplierGstin, extractStateCode(supplierGstin) ?? recorded);
        });
    };

    const handleSelectSupplier = (supplier: Supplier) => {
        setSupply(deriveGstMeta(getValues('firmId'), supplier.gstin));
        setValue('supplierId', supplier.id, { shouldDirty: true, shouldValidate: true });
        setSupplierSearch(supplier.name);
        setShowSupplierDropdown(false);
        if (!isEdit && !dueDateTouchedRef.current && getValues('paymentStatus') !== 'Paid') {
            const autoDueDate = resolveDefaultDueDate(getValues('date'), supplier.defaultPaymentTermsDays);
            setValue('paymentDueDate', autoDueDate, { shouldDirty: Boolean(autoDueDate) });
        }
    };

    const handlePlaceOfSupplyChange = (nextPlaceOfSupply: string) => {
        const firm = config.firms.find(f => f.id === watchedFirmId);
        const firmState = extractStateCode(firm?.shopDetails.gstin);
        setSupply(prev => ({
            ...prev,
            placeOfSupply: nextPlaceOfSupply,
            isInterstate: nextPlaceOfSupply && firmState
                ? isInterstateTransaction(nextPlaceOfSupply, firmState)
                : prev.isInterstate,
        }));
    };

    const handleSelectProduct = (product: ProductType) => {
        const hsnRate = getGstRateForHsn(product.hsnCode);
        setNewItem(prev => ({
            ...prev,
            productTypeId: product.id,
            hsnCode: product.hsnCode,
            taxRate: hsnRate ?? 18,
        }));
        setProductSearch(`${product.brandName} ${product.name}`);
        setShowProductDropdown(false);
    };

    const handleQuantityChange = (qty: number) => {
        const quantity = Math.max(1, qty);
        setNewItem(prev => ({ ...prev, quantity }));
        setNewItemSerials(prev => {
            const next = serialsForQuantity(quantity, prev);
            if (purchaseStatus !== 'Received' || mobileSerialPool.length === 0) return next;
            const { filled } = fillSerialsFromPool(next, mobileSerialPool);
            return filled;
        });
    };

    const handleFillSerialsFromMobile = () => {
        const quantity = Number(newItem.quantity) || 1;
        const slots = serialsForQuantity(quantity, newItemSerials);
        const { filled, consumed, remaining } = fillSerialsFromPool(slots, mobileSerialPool);
        if (consumed.length === 0) {
            addToast('No unused mobile serials left to fill.', 'info');
            return;
        }
        setNewItemSerials(filled);
        setMobileSerialPool(remaining);
        addToast(`Filled ${consumed.length} serial(s) from mobile scans.`, 'success');
    };

    const handleSerialChange = (index: number, value: string) => {
        setNewItemSerials(prev => {
            const next = [...prev];
            next[index] = value;
            return next;
        });
    };

    const validatePurchaseItemSerials = (item: PurchaseItem, _firmId: string, existingInventory = inventory): string | null => {
        if (purchaseStatus !== 'Received') return null;
        return validateBatterySerials(item.serialNumbers ?? [], item.quantity, existingInventory);
    };

    const handleAddItem = () => {
        if (!newItem.productTypeId || !newItem.unitPrice || !newItem.mrp) {
            addToast('Please select product and enter price/MRP', 'warning');
            return;
        }
        
        const quantity = Math.max(1, Math.floor(Number(newItem.quantity) || 1));
        const price = Number(newItem.unitPrice) || 0;
        const taxRate = Number(newItem.taxRate ?? 0);
        if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 28) {
            addToast('GST tax rate must be between 0% and 28%.', 'warning');
            return;
        }
        let serialSlots = newItemSerials.map(s => s.trim());

        if (purchaseStatus === 'Received') {
            const { filled, consumed, remaining } = fillSerialsFromPool(
                serialsForQuantity(quantity, serialSlots),
                mobileSerialPool,
            );
            serialSlots = filled;
            if (consumed.length > 0) setMobileSerialPool(remaining);

            const serialError = validateBatterySerials(serialSlots, quantity, inventory);
            if (serialError) {
                addToast(serialError, 'warning');
                return;
            }
        }

        const serialNumbers = serialSlots.filter(Boolean);

        const totalExclTax = roundPaise(price * quantity);
        const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
        const total = roundPaise(totalExclTax + taxAmount);
        const split = splitTaxAmount(taxAmount, supply.isInterstate);
        const selectedProduct = productTypes.find(p => p.id === newItem.productTypeId);

        const item: PurchaseItem = {
            productTypeId: newItem.productTypeId,
            type: newItem.type as 'New' | 'Refurbished',
            quantity,
            unitPrice: price,
            mrp: Number(newItem.mrp),
            taxRate,
            taxAmount,
            total,
            batchNumber: newItem.batchNumber,
            serialNumbers: purchaseStatus === 'Received'
                ? serialSlots
                : serialNumbers,
            hsnCode: newItem.hsnCode || selectedProduct?.hsnCode,
            cgstAmount: split.cgst,
            sgstAmount: split.sgst,
            igstAmount: split.igst,
        };

        setItems([...items, item]);
        setNewItem({ quantity: 1, taxRate: 18, type: 'New', unitPrice: undefined, mrp: undefined, batchNumber: '', hsnCode: undefined });
        setNewItemSerials(['']);
        setProductSearch('');
    };

    const handleRemoveItem = (index: number) => {
        setItems(items.filter((_, i) => i !== index));
    };

    const handleUpdateItemSerial = (index: number, serialIndex: number, value: string) => {
        setItems(prev => prev.map((item, i) => {
            if (i !== index) return item;
            const serialNumbers = serialsForQuantity(item.quantity, item.serialNumbers ?? []);
            serialNumbers[serialIndex] = value;
            return { ...item, serialNumbers };
        }));
    };

    const handleUpdateItemNumericField = (
        index: number,
        field: 'quantity' | 'unitPrice' | 'mrp' | 'taxRate',
        rawValue: number,
    ) => {
        setItems(prev => prev.map((item, i) => {
            if (i !== index) return item;
            const safeVal = Number.isFinite(rawValue) ? rawValue : 0;
            const quantity = field === 'quantity' ? Math.max(1, Math.floor(safeVal)) : item.quantity;
            const unitPrice = field === 'unitPrice' ? Math.max(0, safeVal) : item.unitPrice;
            const mrp = field === 'mrp' ? Math.max(0, safeVal) : item.mrp;
            const taxRate = field === 'taxRate' ? Math.min(28, Math.max(0, safeVal)) : item.taxRate;

            const totalExclTax = roundPaise(unitPrice * quantity);
            const taxAmount = roundPaise(totalExclTax * (taxRate / 100));
            const total = roundPaise(totalExclTax + taxAmount);

            const serialNumbers = field === 'quantity' && purchaseStatus === 'Received'
                ? serialsForQuantity(quantity, item.serialNumbers ?? [])
                : item.serialNumbers;

            return {
                ...item,
                quantity,
                unitPrice,
                mrp,
                taxRate,
                taxAmount,
                total,
                serialNumbers,
            };
        }));
    };

    const totals = useMemo(() => {
        const acc = items.reduce((sum, item) => {
            const lineSubtotal = roundPaise(item.unitPrice * item.quantity);
            const lineTax = roundPaise(item.taxAmount);
            const split = splitTaxAmount(lineTax, supply.isInterstate);
            return {
                subtotal: sum.subtotal + lineSubtotal,
                tax: sum.tax + lineTax,
                cgst: sum.cgst + split.cgst,
                sgst: sum.sgst + split.sgst,
                igst: sum.igst + split.igst,
                total: sum.total + roundPaise(lineSubtotal + lineTax),
            };
        }, { subtotal: 0, tax: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });
        return {
            subtotal: roundPaise(acc.subtotal),
            tax: roundPaise(acc.tax),
            cgst: roundPaise(acc.cgst),
            sgst: roundPaise(acc.sgst),
            igst: roundPaise(acc.igst),
            total: roundPaise(acc.total),
        };
    }, [items, supply.isInterstate]);

    const submittedRef = useRef(false);
    const draftSnapshotRef = useRef<PurchaseDraft | null>(null);

    const formValues = watch();
    const hasDraftContent =
        isFormDirty ||
        items.length > 0 ||
        supplierSearch.trim().length > 0 ||
        (formValues.supplierInvoiceNumber ?? '').trim().length > 0 ||
        (formValues.notes ?? '').trim().length > 0;
    const isDirty = isEdit
        ? isFormDirty || items !== existingPurchase?.items || invoiceImage !== existingPurchase?.invoiceImage || supplyTouched || stagedOcrRows.length > 0
        : hasDraftContent || Boolean(invoiceImage) || stagedOcrRows.length > 0;

    // Snapshot for the unmount/pagehide flush below.
    draftSnapshotRef.current = !isEdit && hasDraftContent
        ? {
            savedAt: new Date().toISOString(),
            formData: {
                ...formValues,
                status: purchaseStatus,
                notes: formValues.notes ?? '',
                paidAmount: Number(formValues.paidAmount) || 0,
                ...supply,
            },
            supplierSearch,
            items,
            mobileSerialPool,
        }
        : null;

    const [isSaving, setIsSaving] = useState(false);

    useEffect(() => {
        if (isEdit) return;
        const flush = () => {
            if (submittedRef.current) return;
            if (draftSnapshotRef.current) {
                savePurchaseDraft({
                    ...draftSnapshotRef.current,
                    savedAt: new Date().toISOString(),
                });
            }
        };
        const id = window.setInterval(flush, 15000);
        const onVis = () => {
            if (document.visibilityState === 'hidden') flush();
        };
        window.addEventListener('pagehide', flush);
        document.addEventListener('visibilitychange', onVis);
        return () => {
            window.clearInterval(id);
            window.removeEventListener('pagehide', flush);
            document.removeEventListener('visibilitychange', onVis);
            flush();
        };
    }, [isEdit]);

    useEffect(() => {
        if (watchedPaymentStatus === 'Paid') {
            const next = String(totals.total);
            if (getValues('paidAmount') !== next) setValue('paidAmount', next);
        }
    }, [watchedPaymentStatus, totals.total, getValues, setValue]);

    const onValidSubmit = async (data: PurchaseFormValues) => {
        if (isSaving) return;
        if (stagedOcrRows.length > 0) {
            addToast(`${stagedOcrRows.length} scanned row(s) are still waiting for review. Add them to the bill or dismiss them before saving.`, 'warning');
            return;
        }
        if (items.length === 0) {
            addToast('Please add items to purchase', 'warning');
            return;
        }

        for (const item of items) {
            if (!Number.isFinite(item.taxRate) || item.taxRate < 0 || item.taxRate > 28) {
                addToast('GST tax rate must be between 0% and 28% for all line items.', 'warning');
                return;
            }
        }

        if (purchaseStatus === 'Received') {
            for (const item of items) {
                const serialError = validatePurchaseItemSerials(item, data.firmId);
                if (serialError) {
                    addToast(serialError, 'warning');
                    return;
                }
            }
        }

        const effectivePaidAmount = data.paymentStatus === 'Paid'
            ? totals.total
            : data.paymentStatus === 'Due'
                ? 0
                : roundPaise(Number(data.paidAmount) || 0);

        const reconciledItems: PurchaseItem[] = items.map(item => {
            const lineSubtotal = roundPaise(item.unitPrice * item.quantity);
            const taxAmount = roundPaise(item.taxAmount);
            const split = splitTaxAmount(taxAmount, supply.isInterstate);
            const pt = productTypes.find(p => p.id === item.productTypeId);
            return {
                ...item,
                taxAmount,
                total: roundPaise(lineSubtotal + taxAmount),
                hsnCode: item.hsnCode || pt?.hsnCode,
                cgstAmount: split.cgst,
                sgstAmount: split.sgst,
                igstAmount: split.igst,
            };
        });

        const payload = {
            firmId: data.firmId,
            supplierId: data.supplierId,
            supplierInvoiceNumber: data.supplierInvoiceNumber.trim(),
            date: data.date,
            status: purchaseStatus,
            paymentStatus: data.paymentStatus,
            paymentMethod: data.paymentMethod as PaymentMethod,
            notes: data.notes ?? '',
            placeOfSupply: supply.placeOfSupply || undefined,
            isInterstate: supply.isInterstate,
            entryDate: existingPurchase?.entryDate || new Date().toISOString(),
            items: reconciledItems,
            subtotal: totals.subtotal,
            totalTax: totals.tax,
            totalCgst: totals.cgst,
            totalSgst: totals.sgst,
            totalIgst: totals.igst,
            totalAmount: totals.total,
            paidAmount: effectivePaidAmount,
            paymentDueDate: data.paymentStatus !== 'Paid' && data.paymentDueDate ? data.paymentDueDate : undefined,
            invoiceImage,
        };

        setIsSaving(true);
        try {
            if (isEdit && existingPurchase && onUpdate) {
                const ok = await onUpdate({ ...payload, id: existingPurchase.id });
                if (ok === false) return;
            } else {
                const created = await onSave(payload);
                if (created === null) return;
                if (linkedUploadId) onConsumeUpload?.(linkedUploadId);
            }
            submittedRef.current = true;
            // Editing a saved bill must not discard an unrelated new-bill draft.
            if (!isEdit) clearPurchaseDraft();
            onClose();
        } finally {
            setIsSaving(false);
        }
    };

    const onInvalidSubmit = (fieldErrors: typeof errors) => {
        if (!fieldErrors.firmId && fieldErrors.supplierId) {
            supplierInputRef.current?.focus();
        }
    };

    const handleSubmit = rhfHandleSubmit(onValidSubmit, onInvalidSubmit);

    const handleInvoiceImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            // Downscale before OCR: raw camera bytes cost 3-10x more tokens/latency.
            setInvoiceImage(await readImageAsDataUrl(file, undefined, true));
        } catch (error) {
            addToast(error instanceof Error ? error.message : 'Failed to upload image.', 'error');
        }
        e.target.value = '';
    };

    const activeFirm = config.firms.find(f => f.id === watchedFirmId);

    return (
        <Modal
            onClose={onClose}
            size="xl"
            ariaLabel={isEdit ? 'Edit Purchase Bill' : 'New Purchase Entry'}
            isDirty={isDirty}
            dirtyTitle={isEdit ? 'Discard Purchase Changes?' : 'Close Unfinished Purchase?'}
            dirtyMessage={isEdit
                ? 'Your changes to this purchase bill have not been saved. Closing will discard them.'
                : 'This purchase bill has not been saved. Your entries will be kept as a draft so you can resume later (except the invoice photo).'}
        >
                <ModalHeader title={isEdit ? 'Edit Purchase Bill' : 'New Purchase Entry'} onClose={onClose} />
                
                <form onSubmit={handleSubmit} noValidate className="flex flex-col flex-1 min-h-0">
                <main className="flex-1 overflow-y-auto p-6 space-y-6 max-h-[70vh]">
                    {/* Header Details */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                        <div>
                            <FormField label="Billing Firm" required error={errors.firmId?.message} labelClassName="block text-xs font-medium text-text-muted mb-1">
                                <FormSelect {...register('firmId', { onChange: e => handleFirmChange(watchedFirmId, e.target.value) })}>
                                    {config.firms.map(f => <option key={f.id} value={f.id}>{f.shopDetails.name}</option>)}
                                </FormSelect>
                            </FormField>
                            {config.firms.length > 1 && <SharedStockHint className="mt-1" />}
                        </div>
                        <div className="relative">
                            <FormField label="Supplier" required error={errors.supplierId?.message} labelClassName="block text-xs font-medium text-text-muted mb-1">
                                <div className="relative">
                                    <FormInput
                                        ref={supplierInputRef}
                                        type="text"
                                        placeholder="Search Supplier..."
                                        value={supplierSearch}
                                        onChange={(e) => {
                                            setSupplierSearch(e.target.value);
                                            setShowSupplierDropdown(true);
                                            if (watchedSupplierId) setValue('supplierId', '', { shouldDirty: true, shouldValidate: true });
                                        }}
                                        onFocus={() => setShowSupplierDropdown(true)}
                                        onBlur={() => setTimeout(() => setShowSupplierDropdown(false), 200)}
                                        className={`pr-8 ${!watchedSupplierId && supplierSearch ? 'border-yellow-500' : ''}`}
                                    />
                                    <IconChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 h-4 w-4 text-text-muted pointer-events-none" />
                                </div>
                            </FormField>
                            {showSupplierDropdown && (
                                <ul className="absolute z-20 w-full bg-bg-secondary border border-border-color rounded-md mt-1 max-h-56 overflow-y-auto shadow-xl">
                                    {filteredSuppliers.length > 0 ? (
                                        filteredSuppliers.map(s => (
                                            <li key={s.id} onMouseDown={() => handleSelectSupplier(s)} className="px-4 py-2 hover:bg-bg-tertiary cursor-pointer text-sm text-text-primary">
                                                {s.name}
                                            </li>
                                        ))
                                    ) : (
                                        <li className="px-4 py-2 text-sm text-text-muted italic">No suppliers found</li>
                                    )}
                                    <li className="border-t border-border-color bg-bg-tertiary/40">
                                        <button
                                            type="button"
                                            onMouseDown={(e) => {
                                                e.preventDefault();
                                                openQuickCreateSupplier();
                                            }}
                                            className="w-full text-left px-4 py-2 text-sm font-medium text-brand-red hover:bg-bg-tertiary inline-flex items-center gap-1.5"
                                        >
                                            <IconPlus className="h-4 w-4" />
                                            {supplierSearch.trim() ? `Create "${supplierSearch.trim()}"` : 'Create new supplier'}
                                        </button>
                                    </li>
                                </ul>
                            )}
                        </div>
                        <FormField label="Order Status" labelClassName="block text-xs font-medium text-text-muted mb-1">
                            <FormSelect {...register('status')}>
                                <option value="Received">Received (requires serials)</option>
                                <option value="Ordered">Ordered (serials optional)</option>
                            </FormSelect>
                        </FormField>
                        <FormField label="Invoice No." required={purchaseStatus === 'Received'} error={errors.supplierInvoiceNumber?.message} labelClassName="block text-xs font-medium text-text-muted mb-1">
                            <FormInput type="text" {...register('supplierInvoiceNumber')} />
                        </FormField>
                        <FormField label="Invoice Date" required error={errors.date?.message} labelClassName="block text-xs font-medium text-text-muted mb-1">
                            <FormInput
                                type="date"
                                {...register('date', {
                                    onChange: e => {
                                        if (isEdit || dueDateTouchedRef.current || getValues('paymentStatus') === 'Paid') return;
                                        const supplier = suppliers.find(s => s.id === getValues('supplierId'));
                                        if (supplier?.defaultPaymentTermsDays !== undefined) {
                                            setValue('paymentDueDate', resolveDefaultDueDate(e.target.value, supplier.defaultPaymentTermsDays));
                                        }
                                    },
                                })}
                            />
                        </FormField>
                        <FormField label="Notes (optional)" labelClassName="block text-xs font-medium text-text-muted mb-1">
                            <FormInput type="text" placeholder="Optional remarks" {...register('notes')} />
                        </FormField>
                    </div>

                    {/* GST Supply Details */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
                        <div>
                            <label htmlFor="purchase-place-of-supply" className="block text-xs font-medium text-text-muted mb-1">
                                Place of Supply (Supplier State)
                            </label>
                            <select
                                id="purchase-place-of-supply"
                                value={supply.placeOfSupply}
                                onChange={e => handlePlaceOfSupplyChange(e.target.value)}
                                className="form-input"
                            >
                                <option value="">Select state...</option>
                                {INDIAN_STATES.map(state => (
                                    <option key={state.code} value={state.code}>
                                        {state.code} - {state.name}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div className="flex items-center justify-between bg-bg-primary/50 border border-border-color rounded-lg px-3 py-2.5">
                            <label className="flex items-center gap-2 text-sm font-medium text-text-primary cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={supply.isInterstate}
                                    onChange={e => setSupply(prev => ({ ...prev, isInterstate: e.target.checked }))}
                                />
                                <span>Interstate Supply (IGST)</span>
                            </label>
                            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${supply.isInterstate ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300' : 'bg-bg-tertiary text-text-muted'}`}>
                                {supply.isInterstate ? 'IGST' : 'CGST + SGST'}
                            </span>
                        </div>
                    </div>

                    <div className="bg-bg-primary/50 p-4 rounded-lg border border-border-color space-y-3">
                        <div className="flex items-center justify-between gap-3">
                            <h4 className="font-semibold text-text-primary">Invoice Photo</h4>
                            <div className="flex gap-2 flex-wrap justify-end">
                                <input ref={imageInputRef} type="file" accept="image/*" className="hidden" onChange={handleInvoiceImageUpload} />
                                <button type="button" onClick={() => imageInputRef.current?.click()} className="btn-secondary btn-sm inline-flex items-center gap-1">
                                    <IconUpload className="h-4 w-4" /> {invoiceImage ? 'Replace' : 'Upload'}
                                </button>
                                {invoiceImage && aiEnabled && (
                                    <button
                                        type="button"
                                        onClick={handleExtractFromInvoice}
                                        disabled={isExtracting}
                                        className="btn-info btn-sm inline-flex items-center gap-1"
                                    >
                                        {isExtracting ? 'Extracting…' : hasExtracted ? 'Re-extract' : 'Extract from invoice'}
                                    </button>
                                )}
                                {invoiceImage && (
                                    <button type="button" onClick={() => setInvoiceImage(undefined)} className="btn-secondary btn-sm text-red-600">Remove</button>
                                )}
                            </div>
                        </div>
                        {isExtracting && (
                            <LoadingSpinner message="Reading invoice with AI…" size="sm" />
                        )}
                        {ocrConfidence && (
                            <div className="flex flex-wrap items-center gap-2">
                                <span className={`text-xs font-semibold px-2 py-1 rounded-full ${CONFIDENCE_STYLES[ocrConfidence]}`}>
                                    {CONFIDENCE_LABELS[ocrConfidence]}
                                </span>
                                {ocrWarnings.length > 0 && (
                                    <span className="text-xs text-text-muted">{ocrWarnings.length} field warning(s)</span>
                                )}
                            </div>
                        )}
                        {unmatchedSupplier && (
                            <div className="flex flex-wrap items-center justify-between gap-2 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg px-3 py-2">
                                <p className="text-sm text-yellow-800 dark:text-yellow-200">
                                    Unmatched supplier: <strong>{unmatchedSupplier.name}</strong>
                                    {unmatchedSupplier.gstin ? ` (${unmatchedSupplier.gstin})` : ''}
                                </p>
                                <button
                                    type="button"
                                    onClick={handleCreateSupplierFromOcr}
                                    className="btn-secondary btn-sm whitespace-nowrap inline-flex items-center gap-1"
                                >
                                    <IconPlus className="h-3.5 w-3.5" /> Create supplier
                                </button>
                            </div>
                        )}
                        {ocrWarnings.length > 0 && (
                            <div className="space-y-1">
                                {ocrWarnings.map((w, i) => (
                                    <p key={i} className="text-xs text-yellow-700 dark:text-yellow-300 bg-yellow-50 dark:bg-yellow-900/20 px-2 py-1 rounded">{w}</p>
                                ))}
                            </div>
                        )}

                        {stagedOcrRows.length > 0 ? (
                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-2 border-t border-border-color">
                                {invoiceImage && (
                                    <div className="lg:col-span-4 space-y-2">
                                        <p className="text-xs font-semibold text-text-muted uppercase tracking-wide">Invoice Preview</p>
                                        <img
                                            src={invoiceImage}
                                            alt="Vendor invoice"
                                            className="w-full max-h-96 rounded-lg border border-border-color object-contain bg-bg-tertiary"
                                        />
                                    </div>
                                )}
                                <div className={`${invoiceImage ? 'lg:col-span-8' : 'lg:col-span-12'} space-y-3`}>
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <h5 className="font-semibold text-text-primary text-sm">
                                                OCR Review Staging ({readyStagedRows.length}/{stagedOcrRows.length} ready)
                                            </h5>
                                            <p className="text-xs text-text-muted">
                                                Verify product matches, prices, MRP, and serials before adding rows to the purchase bill.
                                            </p>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button
                                                type="button"
                                                onClick={handleApplyVerifiedStagedRows}
                                                disabled={readyStagedRows.length === 0}
                                                className="btn-primary btn-sm"
                                            >
                                                Apply verified rows ({readyStagedRows.length})
                                            </button>
                                            <button
                                                type="button"
                                                onClick={handleDismissStaging}
                                                className="btn-secondary btn-sm"
                                            >
                                                Dismiss
                                            </button>
                                        </div>
                                    </div>

                                    <div className="space-y-3 max-h-[420px] overflow-y-auto pr-1">
                                        {stagedOcrRows.map(row => {
                                            const statuses = getStagedRowStatuses(row, { requireSerials: requireSerialsForStaging });
                                            const commitCheck = canCommitStagedRow(row);
                                            const serialSlots = serialsForQuantity(row.quantity, row.serialNumbers);
                                            return (
                                                <div
                                                    key={row.extractionIndex}
                                                    data-testid={`staged-ocr-row-${row.extractionIndex}`}
                                                    className="bg-bg-secondary border border-border-color rounded-lg p-3 space-y-2.5"
                                                >
                                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                                        <div className="space-y-1 min-w-0">
                                                            <div className="flex flex-wrap items-center gap-1.5">
                                                                <span className="text-xs font-mono text-text-muted">#{row.extractionIndex + 1}</span>
                                                                <span className="text-sm font-medium text-text-primary break-words">{row.description}</span>
                                                            </div>
                                                            <div className="flex flex-wrap gap-1.5">
                                                                {statuses.map(status => (
                                                                    <span
                                                                        key={status}
                                                                        className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${STAGED_STATUS_STYLES[status]}`}
                                                                    >
                                                                        {status}
                                                                    </span>
                                                                ))}
                                                                {row.matchWarning && (
                                                                    <span className="text-[11px] text-text-muted italic">{row.matchWarning}</span>
                                                                )}
                                                            </div>
                                                        </div>
                                                        <div className="flex items-center gap-1.5 shrink-0">
                                                            <button
                                                                type="button"
                                                                onClick={() => handleCommitStagedRow(row)}
                                                                disabled={!commitCheck.ok}
                                                                title={commitCheck.ok ? 'Add this row to the purchase bill' : commitCheck.reason}
                                                                className="btn-info btn-sm"
                                                            >
                                                                Add to bill
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => handleDiscardStagedRow(row.extractionIndex)}
                                                                title="Discard staged row"
                                                                aria-label="Discard staged row"
                                                                className="btn-icon text-negative"
                                                            >
                                                                <IconTrash className="h-4 w-4" />
                                                            </button>
                                                        </div>
                                                    </div>

                                                    <div className="space-y-2">
                                                        <div>
                                                            <label className="block text-[11px] font-medium text-text-muted mb-0.5">Product</label>
                                                            <div className="flex flex-wrap sm:flex-nowrap gap-2">
                                                                <select
                                                                    aria-label={`Staged row ${row.extractionIndex + 1} product`}
                                                                    value={row.productTypeId}
                                                                    onChange={e => handleUpdateStagedRow(row.extractionIndex, r => (
                                                                        assignProductToStagedRow(r, productTypes.find(pt => pt.id === e.target.value))
                                                                    ))}
                                                                    className={`form-input flex-1 min-w-0 text-xs py-1.5 ${!row.productTypeId ? 'border-red-400' : ''}`}
                                                                >
                                                                    <option value="">-- Select product --</option>
                                                                    {productTypes.map(pt => (
                                                                        <option key={pt.id} value={pt.id}>
                                                                            {pt.brandName} {pt.name}
                                                                        </option>
                                                                    ))}
                                                                </select>
                                                                {!row.productTypeId && (
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleCreateProductFromOcr(row)}
                                                                        className="btn-secondary btn-sm whitespace-nowrap shrink-0"
                                                                    >
                                                                        Create product
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </div>
                                                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
                                                            <div>
                                                                <label className="block text-[11px] font-medium text-text-muted mb-0.5">Qty</label>
                                                                <input
                                                                    aria-label={`Staged row ${row.extractionIndex + 1} quantity`}
                                                                    type="number"
                                                                    min="1"
                                                                    value={row.quantity}
                                                                    onChange={e => {
                                                                        const qty = Math.max(1, Number(e.target.value) || 1);
                                                                        handleUpdateStagedRow(row.extractionIndex, r => ({
                                                                            ...r,
                                                                            quantity: qty,
                                                                            serialNumbers: serialsForQuantity(qty, r.serialNumbers),
                                                                        }));
                                                                    }}
                                                                    className="form-input text-xs py-1.5"
                                                                />
                                                            </div>
                                                            <div>
                                                                <label className="block text-[11px] font-medium text-text-muted mb-0.5">Rate (Ex.Tax)</label>
                                                                <input
                                                                    aria-label={`Staged row ${row.extractionIndex + 1} unit price`}
                                                                    type="number"
                                                                    min="0"
                                                                    step="0.01"
                                                                    value={row.unitPrice}
                                                                    onChange={e => {
                                                                        const nextPrice = Number(e.target.value);
                                                                        const safePrice = Number.isFinite(nextPrice) ? Math.max(0, nextPrice) : 0;
                                                                        handleUpdateStagedRow(row.extractionIndex, r => ({
                                                                            ...r,
                                                                            unitPrice: safePrice,
                                                                            mrp: r.mrpEstimated && r.mrp === 0 && safePrice > 0
                                                                                ? Math.round(safePrice * 1.3)
                                                                                : r.mrp,
                                                                        }));
                                                                    }}
                                                                    className={`form-input text-xs py-1.5 ${row.unitPrice <= 0 ? 'border-orange-400' : ''}`}
                                                                />
                                                            </div>
                                                            <div>
                                                                <div className="flex items-center justify-between mb-0.5">
                                                                    <label className="block text-[11px] font-medium text-text-muted">MRP</label>
                                                                    {row.mrpEstimated && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => handleUpdateStagedRow(row.extractionIndex, r => ({ ...r, mrpEstimated: false }))}
                                                                            className="text-[10px] text-amber-400 underline"
                                                                        >
                                                                            Confirm
                                                                        </button>
                                                                    )}
                                                                </div>
                                                                <input
                                                                    aria-label={`Staged row ${row.extractionIndex + 1} MRP`}
                                                                    type="number"
                                                                    min="0"
                                                                    step="0.01"
                                                                    value={row.mrp}
                                                                    onChange={e => {
                                                                        const nextMrp = Number(e.target.value);
                                                                        handleUpdateStagedRow(row.extractionIndex, r => ({
                                                                            ...r,
                                                                            mrp: Number.isFinite(nextMrp) ? Math.max(0, nextMrp) : 0,
                                                                            mrpEstimated: false,
                                                                        }));
                                                                    }}
                                                                    className={`form-input text-xs py-1.5 ${row.mrpEstimated ? 'border-yellow-500' : ''}`}
                                                                />
                                                            </div>
                                                            <div>
                                                                <label className="block text-[11px] font-medium text-text-muted mb-0.5">Tax %</label>
                                                                <input
                                                                    aria-label={`Staged row ${row.extractionIndex + 1} tax rate`}
                                                                    type="number"
                                                                    min="0"
                                                                    max="28.5"
                                                                    step="0.5"
                                                                    value={row.taxRate}
                                                                    onChange={e => {
                                                                        const nextTax = Number(e.target.value);
                                                                        handleUpdateStagedRow(row.extractionIndex, r => ({
                                                                            ...r,
                                                                            taxRate: Number.isFinite(nextTax) ? Math.min(Math.max(0, nextTax), 28.5) : 0,
                                                                            taxRateEstimated: false,
                                                                        }));
                                                                    }}
                                                                    className="form-input text-xs py-1.5"
                                                                />
                                                            </div>
                                                        </div>
                                                    </div>

                                                    {requireSerialsForStaging && (
                                                        <div className="space-y-1.5 pt-1 border-t border-border-color/60">
                                                            <div className="flex items-center justify-between gap-2">
                                                                <span className="text-[11px] font-medium text-text-muted">
                                                                    Serials ({serialSlots.filter(s => s.trim()).length}/{row.quantity})
                                                                </span>
                                                                {mobileSerialPool.length > 0 && (
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleFillStagedRowSerials(row.extractionIndex)}
                                                                        className="btn-secondary btn-sm text-xs py-0.5 px-2"
                                                                    >
                                                                        Fill from mobile ({mobileSerialPool.length})
                                                                    </button>
                                                                )}
                                                            </div>
                                                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                                                                {serialSlots.map((serial, serialIdx) => (
                                                                    <input
                                                                        key={serialIdx}
                                                                        type="text"
                                                                        aria-label={`Staged row ${row.extractionIndex + 1} serial ${serialIdx + 1}`}
                                                                        placeholder={`Serial #${serialIdx + 1}`}
                                                                        value={serial}
                                                                        onChange={e => {
                                                                            const val = e.target.value;
                                                                            handleUpdateStagedRow(row.extractionIndex, r => {
                                                                                const next = serialsForQuantity(r.quantity, r.serialNumbers);
                                                                                next[serialIdx] = val;
                                                                                return { ...r, serialNumbers: next };
                                                                            });
                                                                        }}
                                                                        className="form-input text-xs font-mono py-1"
                                                                    />
                                                                ))}
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            </div>
                        ) : (
                            invoiceImage && (
                                <img src={invoiceImage} alt="Vendor invoice" className="max-h-48 rounded-lg border border-border-color object-contain bg-bg-tertiary" />
                            )
                        )}
                    </div>

                    {(initialDraft?.scannedSerials?.length || mobileSerialPool.length > 0) && (
                        <div className="bg-status-blue-bg/30 border border-status-blue-text/20 rounded-lg p-4 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                                <h4 className="font-semibold text-text-primary">
                                    Mobile Scanned Serials
                                </h4>
                                <span className="text-xs font-bold text-brand-red">
                                    {mobileSerialPool.length} remaining
                                </span>
                            </div>
                            <p className="text-xs text-text-muted">
                                Scanned on the mobile companion. Remaining serials auto-fill when you add line items.
                            </p>
                            <div className="flex flex-wrap gap-2">
                                {mobileSerialPool.map((serial, idx) => (
                                    <span key={`${serial}-${idx}`} className="text-xs font-mono bg-bg-secondary border border-border-color rounded px-2 py-1">
                                        {serial}
                                    </span>
                                ))}
                            </div>
                        </div>
                    )}

                    {/* Add Items Section */}
                    <div className="bg-bg-primary/50 p-4 rounded-lg border border-border-color space-y-4">
                        <h4 className="font-semibold text-text-primary">Add Line Items</h4>
                        <div className="grid grid-cols-1 md:grid-cols-6 gap-2 items-end">
                            <div className="md:col-span-2 relative">
                                <FormField label="Product" labelClassName="block text-xs font-medium text-text-muted">
                                    <div className="relative">
                                        <FormInput
                                            type="text"
                                            placeholder="Search Product..."
                                            value={productSearch}
                                            onChange={(e) => {
                                                setProductSearch(e.target.value);
                                                setShowProductDropdown(true);
                                                if(newItem.productTypeId) setNewItem({...newItem, productTypeId: ''});
                                            }}
                                            onFocus={() => setShowProductDropdown(true)}
                                            onBlur={() => setTimeout(() => setShowProductDropdown(false), 200)}
                                            className="w-full pr-8"
                                        />
                                        <IconChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 h-4 w-4 text-text-muted pointer-events-none" />
                                    </div>
                                </FormField>
                                {showProductDropdown && (
                                    <ul className="absolute z-20 w-full bg-bg-secondary border border-border-color rounded-md mt-1 max-h-56 overflow-y-auto shadow-xl left-0">
                                        {filteredProducts.length > 0 ? (
                                            filteredProducts.map(pt => (
                                                <li key={pt.id} onMouseDown={() => handleSelectProduct(pt)} className="px-4 py-2 hover:bg-bg-tertiary cursor-pointer text-sm text-text-primary">
                                                    <span className="font-bold">{pt.brandName}</span> {pt.name}
                                                </li>
                                            ))
                                        ) : (
                                            <li className="px-4 py-2 text-sm text-text-muted italic">No products found</li>
                                        )}
                                        <li className="border-t border-border-color bg-bg-tertiary/40">
                                            <button
                                                type="button"
                                                onMouseDown={(e) => {
                                                    e.preventDefault();
                                                    openQuickCreateProduct();
                                                }}
                                                className="w-full text-left px-4 py-2 text-sm font-medium text-brand-red hover:bg-bg-tertiary inline-flex items-center gap-1.5"
                                            >
                                                <IconPlus className="h-4 w-4" />
                                                {productSearch.trim() ? `Create "${productSearch.trim()}"` : 'Create new product'}
                                            </button>
                                        </li>
                                    </ul>
                                )}
                            </div>
                            <FormField label="Batch/Model Year" labelClassName="block text-xs font-medium text-text-muted">
                                <FormInput type="text" placeholder="Batch No" value={newItem.batchNumber || ''} onChange={e => setNewItem({...newItem, batchNumber: e.target.value})} />
                            </FormField>
                            <FormField label="Qty" labelClassName="block text-xs font-medium text-text-muted">
                                <FormInput type="number" placeholder="1" value={newItem.quantity} onChange={e => handleQuantityChange(Number(e.target.value))} min="1" />
                            </FormField>
                            <FormField label="Price (Ex.Tax)" labelClassName="block text-xs font-medium text-text-muted">
                                <FormInput type="number" placeholder="Cost" value={newItem.unitPrice || ''} onChange={e => setNewItem({...newItem, unitPrice: Number(e.target.value)})} />
                            </FormField>
                            <FormField label="MRP" labelClassName="block text-xs font-medium text-text-muted">
                                <FormInput type="number" placeholder="MRP" value={newItem.mrp || ''} onChange={e => setNewItem({...newItem, mrp: Number(e.target.value)})} />
                            </FormField>
                        </div>
                        {purchaseStatus === 'Received' && (newItem.quantity ?? 1) > 0 && (
                            <div className="space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="block text-xs font-medium text-text-muted">
                                        Serial Numbers ({newItemSerials.filter(s => s.trim()).length}/{newItem.quantity ?? 1}) — one per battery
                                    </span>
                                    {mobileSerialPool.length > 0 && (
                                        <button type="button" onClick={handleFillSerialsFromMobile} className="btn-secondary btn-sm">
                                            Fill from mobile ({mobileSerialPool.length})
                                        </button>
                                    )}
                                </div>
                                <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
                                    {newItemSerials.map((serial, index) => (
                                        <input
                                            key={index}
                                            type="text"
                                            aria-label={`Serial #${index + 1}`}
                                            placeholder={`Serial #${index + 1}`}
                                            value={serial}
                                            onChange={e => handleSerialChange(index, e.target.value)}
                                            className="form-input text-sm font-mono"
                                        />
                                    ))}
                                </div>
                            </div>
                        )}
                        <div className="flex justify-between items-center">
                             <div className="flex gap-4">
                                <label className="flex items-center gap-2 text-sm text-text-secondary">
                                    Tax Rate: <input type="number" min={0} max={28} step="0.5" value={newItem.taxRate} onChange={e => setNewItem({...newItem, taxRate: Number(e.target.value)})} className="form-input w-16 p-1 h-8" />%
                                </label>
                             </div>
                             <button type="button" onClick={handleAddItem} className="btn-info">Add Item</button>
                        </div>
                    </div>

                    {/* Items List Table */}
                    {items.length > 0 && (
                        <div className="table-wrap rounded-lg border border-border-color overflow-x-auto">
                        <table className="data-table">
                            <thead>
                                <tr>
                                    <th scope="col">Product</th>
                                    <th scope="col" className="text-center">Qty</th>
                                    <th scope="col">Serials</th>
                                    <th scope="col" className="text-right">Rate</th>
                                    <th scope="col" className="text-right">MRP</th>
                                    <th scope="col" className="text-right">GST (%)</th>
                                    <th scope="col" className="text-right">Total</th>
                                    <th scope="col" className="text-center">Action</th>
                                </tr>
                            </thead>
                            <tbody>
                                {items.map((item, idx) => {
                                    const pt = productTypes.find(p => p.id === item.productTypeId);
                                    return (
                                        <tr key={idx}>
                                            <td>
                                                {pt?.brandName} {pt?.name}
                                                <span className="text-xs text-text-muted block">{item.batchNumber}</span>
                                            </td>
                                            <td className="text-center">
                                                <input
                                                    type="number"
                                                    min={1}
                                                    step={1}
                                                    aria-label={`Quantity for row ${idx + 1}`}
                                                    value={item.quantity}
                                                    onChange={e => handleUpdateItemNumericField(idx, 'quantity', Number(e.target.value))}
                                                    className="form-input w-16 text-center text-xs !px-1.5 !py-1"
                                                />
                                            </td>
                                            <td>
                                                {purchaseStatus === 'Received' ? (
                                                    <div className="grid grid-cols-1 gap-1 min-w-[140px]">
                                                        {serialsForQuantity(item.quantity, item.serialNumbers ?? []).map((serial, serialIdx) => (
                                                            <input
                                                                key={serialIdx}
                                                                type="text"
                                                                value={serial}
                                                                onChange={e => handleUpdateItemSerial(idx, serialIdx, e.target.value)}
                                                                placeholder={`Serial #${serialIdx + 1}`}
                                                                className="form-input text-xs font-mono p-1"
                                                            />
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <span className="text-xs font-mono text-text-muted">
                                                        {(item.serialNumbers?.length ?? 0) > 0
                                                            ? item.serialNumbers!.join(', ')
                                                            : 'Add when received'}
                                                    </span>
                                                )}
                                            </td>
                                            <td className="text-right">
                                                <input
                                                    type="number"
                                                    min={0}
                                                    step="0.01"
                                                    aria-label={`Unit price for row ${idx + 1}`}
                                                    value={item.unitPrice}
                                                    onChange={e => handleUpdateItemNumericField(idx, 'unitPrice', Number(e.target.value))}
                                                    className="form-input w-24 text-right text-xs !px-2 !py-1"
                                                />
                                            </td>
                                            <td className="text-right">
                                                <input
                                                    type="number"
                                                    min={0}
                                                    step="0.01"
                                                    aria-label={`MRP for row ${idx + 1}`}
                                                    value={item.mrp}
                                                    onChange={e => handleUpdateItemNumericField(idx, 'mrp', Number(e.target.value))}
                                                    className="form-input w-24 text-right text-xs !px-2 !py-1"
                                                />
                                            </td>
                                            <td className="text-right">
                                                <div className="flex flex-col items-end gap-0.5">
                                                    <input
                                                        type="number"
                                                        min={0}
                                                        max={28}
                                                        step="0.5"
                                                        aria-label={`Tax rate for row ${idx + 1}`}
                                                        value={item.taxRate}
                                                        onChange={e => handleUpdateItemNumericField(idx, 'taxRate', Number(e.target.value))}
                                                        className="form-input w-16 text-right text-xs !px-1.5 !py-1"
                                                    />
                                                    <span className="text-[11px] text-text-muted">{item.taxAmount.toFixed(2)}</span>
                                                </div>
                                            </td>
                                            <td className="text-right font-medium">{item.total.toFixed(2)}</td>
                                            <td className="text-center"><button type="button" onClick={() => handleRemoveItem(idx)} className="btn-icon text-negative" aria-label="Remove item"><IconTrash className="h-4 w-4"/></button></td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>
                        </div>
                    )}

                    {/* Footer / Summary */}
                    <div className="flex justify-end border-t border-border-color pt-4">
                        <div className="w-full sm:w-2/3 md:w-1/2 lg:w-1/3 space-y-2 text-right">
                            <div className="flex justify-between text-text-secondary"><span>Subtotal:</span> <span>{activeFirm?.financials.currencySymbol}{totals.subtotal.toFixed(2)}</span></div>
                            <div className="flex justify-between text-text-secondary"><span>Total Tax:</span> <span>{activeFirm?.financials.currencySymbol}{totals.tax.toFixed(2)}</span></div>
                            {supply.isInterstate ? (
                                <div className="flex justify-between text-xs text-text-muted"><span>IGST:</span> <span>{activeFirm?.financials.currencySymbol}{totals.igst.toFixed(2)}</span></div>
                            ) : (
                                <>
                                    <div className="flex justify-between text-xs text-text-muted"><span>CGST:</span> <span>{activeFirm?.financials.currencySymbol}{totals.cgst.toFixed(2)}</span></div>
                                    <div className="flex justify-between text-xs text-text-muted"><span>SGST:</span> <span>{activeFirm?.financials.currencySymbol}{totals.sgst.toFixed(2)}</span></div>
                                </>
                            )}
                            <div className="flex justify-between font-bold text-lg text-text-primary"><span>Total Amount:</span> <span>{activeFirm?.financials.currencySymbol}{totals.total.toFixed(2)}</span></div>
                            
                            <div className="pt-4 space-y-2">
                                <FormField label="Payment Status:" layout="horizontal" className="justify-end" labelClassName="text-sm">
                                    <FormSelect
                                        {...register('paymentStatus', {
                                            onChange: e => {
                                                if (e.target.value === 'Due') setValue('paidAmount', '');
                                                if (e.target.value !== 'Paid' && !isEdit && !dueDateTouchedRef.current && !getValues('paymentDueDate')) {
                                                    const supplier = suppliers.find(s => s.id === getValues('supplierId'));
                                                    if (supplier?.defaultPaymentTermsDays !== undefined) {
                                                        setValue('paymentDueDate', resolveDefaultDueDate(getValues('date'), supplier.defaultPaymentTermsDays));
                                                    }
                                                }
                                            },
                                        })}
                                        className="form-input w-auto py-1"
                                    >
                                        <option value="Due">Credit / Due</option>
                                        <option value="Paid">Paid Fully</option>
                                        <option value="Partial">Partial</option>
                                    </FormSelect>
                                </FormField>
                                {watchedPaymentStatus !== 'Due' && (
                                    <>
                                    <FormField label="Paid Amount:" layout="horizontal" error={errors.paidAmount?.message} className="justify-end" labelClassName="text-sm">
                                        <FormInput
                                            type="number"
                                            step="0.01"
                                            {...register('paidAmount')}
                                            readOnly={watchedPaymentStatus === 'Paid'}
                                            className={`form-input w-32 text-right ${watchedPaymentStatus === 'Paid' ? 'bg-bg-tertiary/70 text-text-secondary' : ''}`}
                                        />
                                    </FormField>
                                    <FormField label="Payment Method:" layout="horizontal" className="justify-end" labelClassName="text-sm">
                                        <FormSelect {...register('paymentMethod')} className="form-input w-auto py-1">
                                            <option value="Bank Transfer">Bank Transfer</option>
                                            <option value="UPI">UPI</option>
                                            <option value="Cash">Cash</option>
                                            <option value="Card">Card</option>
                                        </FormSelect>
                                    </FormField>
                                    </>
                                )}
                                {watchedPaymentStatus !== 'Paid' && (
                                    <div>
                                        <FormField label="Payment Due Date:" layout="horizontal" className="justify-end" labelClassName="text-sm">
                                            <FormInput
                                                type="date"
                                                {...register('paymentDueDate', {
                                                    onChange: () => { dueDateTouchedRef.current = true; },
                                                })}
                                                className="form-input w-auto"
                                            />
                                        </FormField>
                                        <div className="flex items-center justify-end gap-1.5 mt-1.5">
                                            <span className="text-xs text-text-muted mr-1">Quick set:</span>
                                            {DUE_DATE_PRESETS.map(days => {
                                                const presetDate = addDaysToDateKey(watchedDate || todayKeyLocal(), days);
                                                const isSelected = watchedPaymentDueDate === presetDate;
                                                return (
                                                    <button
                                                        key={days}
                                                        type="button"
                                                        onClick={() => {
                                                            dueDateTouchedRef.current = true;
                                                            setValue('paymentDueDate', presetDate, { shouldDirty: true });
                                                        }}
                                                        className={`px-2 py-0.5 rounded text-xs font-semibold border transition-colors ${
                                                            isSelected
                                                                ? 'bg-brand-red/15 text-brand-red border-brand-red/40'
                                                                : 'bg-bg-tertiary text-text-secondary border-border-color hover:border-text-muted'
                                                        }`}
                                                    >
                                                        +{days}d
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </main>
                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} />
                        <button type="submit" className="btn-primary">{isEdit ? 'Update Purchase' : 'Save Purchase'}</button>
                    </div>
                </ModalFooter>
                </form>
            <QuickCreateEntityDrawer
                request={quickCreateRequest}
                onClose={() => setQuickCreateRequest(null)}
            />
            {pendingPrefill && (
                <ConfirmationModal
                    variant="default"
                    title="Replace staged OCR rows?"
                    message={`The new extraction has ${pendingPrefill.stagedRows.length} staged row(s). Applying it will replace your current edited staged rows (already-committed bill items will remain untouched).`}
                    confirmText="Replace Staged Rows"
                    onConfirm={() => {
                        releaseStagedSerials(stagedOcrRows);
                        stageOcrPrefill(pendingPrefill);
                        setPendingPrefill(null);
                    }}
                    onCancel={() => setPendingPrefill(null)}
                />
            )}
        </Modal>
    );
};

export const PurchasePage: React.FC = () => {
    const { purchases, addPurchase, updatePurchase, deletePurchase, purchaseInvoiceQueue, removePurchaseInvoiceUpload } = useAppData();
    const { suppliers, productTypes } = useMasterData();
    const { config } = useConfig();
    const { userRole } = useAuth();
    const { addToast } = useToast();
    const { t, subtitle } = useTerminology();
    const [advancedBackupOpen, setAdvancedBackupOpen] = useState(false);
    const advancedBackupRef = useRef<HTMLDivElement>(null);
    const advancedBackupMenuId = useId();
    const [isModalOpen, setModalOpen] = useState(false);
    const [pendingDraftPrompt, setPendingDraftPrompt] = useState(false);
    const [restoreDraft, setRestoreDraft] = useState(false);
    const [editingPurchase, setEditingPurchase] = useState<Purchase | null>(null);
    const [purchaseToDelete, setPurchaseToDelete] = useState<Purchase | null>(null);
    const [uploadToDelete, setUploadToDelete] = useState<PurchaseInvoiceUpload | null>(null);
    const [importFormat, setImportFormat] = useState<'csv' | 'json' | null>(null);
    const [pendingUpload, setPendingUpload] = useState<PurchaseInvoiceUpload | null>(null);
    const [viewingImage, setViewingImage] = useState<string | null>(null);
    const [attachUpload, setAttachUpload] = useState<PurchaseInvoiceUpload | null>(null);
    const [attachPurchaseId, setAttachPurchaseId] = useState('');
    const [ocrPrefill, setOcrPrefill] = useState<PurchaseOcrPrefill | null>(null);
    const [scanningUploadId, setScanningUploadId] = useState<string | null>(null);
    const [batchScanning, setBatchScanning] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [supplierFilter, setSupplierFilter] = useState('');
    const [paymentFilter, setPaymentFilter] = useState<'all' | 'Paid' | 'Due' | 'Partial'>('all');
    const [currentPage, setCurrentPage] = useState(1);
    const [itemsPerPage, setItemsPerPage] = useState(25);

    const aiEnabled = userRole === 'admin' && (config.preferences.aiSettings?.enabled ?? false);

    const filteredPurchases = useMemo(() => {
        return purchases.filter(p => {
            if (supplierFilter && p.supplierId !== supplierFilter) return false;
            if (paymentFilter !== 'all' && p.paymentStatus !== paymentFilter) return false;
            if (!searchQuery.trim()) return true;
            const q = searchQuery.toLowerCase();
            const supplier = suppliers.find(s => s.id === p.supplierId);
            return (
                p.supplierInvoiceNumber?.toLowerCase().includes(q) ||
                p.id.toLowerCase().includes(q) ||
                supplier?.name.toLowerCase().includes(q) ||
                p.notes?.toLowerCase().includes(q)
            );
        }).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    }, [purchases, searchQuery, supplierFilter, paymentFilter, suppliers]);

    const totalPages = Math.ceil(filteredPurchases.length / itemsPerPage) || 1;

    useEffect(() => {
        setCurrentPage(1);
    }, [searchQuery, supplierFilter, paymentFilter, itemsPerPage]);

    useEffect(() => {
        if (currentPage > totalPages) {
            setCurrentPage(totalPages);
        }
    }, [currentPage, totalPages]);

    useEffect(() => {
        if (!advancedBackupOpen) return;
        const handleClickOutside = (event: MouseEvent) => {
            if (advancedBackupRef.current && !advancedBackupRef.current.contains(event.target as Node)) {
                setAdvancedBackupOpen(false);
            }
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setAdvancedBackupOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleKeyDown);
        };
    }, [advancedBackupOpen]);

    const paginatedPurchases = useMemo(() => {
        const startIndex = (currentPage - 1) * itemsPerPage;
        return filteredPurchases.slice(startIndex, startIndex + itemsPerPage);
    }, [filteredPurchases, currentPage, itemsPerPage]);

    const openNewPurchase = useCallback((upload?: PurchaseInvoiceUpload | null, prefill?: PurchaseOcrPrefill | null, fromDraft = false) => {
        setEditingPurchase(null);
        setPendingUpload(upload ?? null);
        setOcrPrefill(prefill ?? null);
        setRestoreDraft(fromDraft);
        if (!fromDraft && !upload && !prefill) clearPurchaseDraft();
        setModalOpen(true);
    }, []);

    const tryOpenNewPurchase = useCallback(() => {
        if (hasPurchaseDraft()) {
            setPendingDraftPrompt(true);
        } else {
            openNewPurchase(null, null, false);
        }
    }, [openNewPurchase]);

    useEffect(() => {
        const { open, uploadId } = consumeOpenPurchaseRequest();
        if (!open) return;
        if (uploadId) {
            const upload = purchaseInvoiceQueue.find(u => u.id === uploadId);
            if (upload) openNewPurchase(upload);
            else tryOpenNewPurchase();
        } else {
            tryOpenNewPurchase();
        }
    }, [openNewPurchase, tryOpenNewPurchase, purchaseInvoiceQueue]);

    const handleCloseModal = () => {
        setModalOpen(false);
        setEditingPurchase(null);
        setPendingUpload(null);
        setOcrPrefill(null);
        setRestoreDraft(false);
    };

    const handleScanWithAI = async (upload: PurchaseInvoiceUpload) => {
        if (!config.preferences.aiSettings?.enabled) {
            addToast('Enable AI in Settings before scanning invoices.', 'warning');
            return;
        }
        setScanningUploadId(upload.id);
        try {
            const uploadFirm = config.firms.find(f => f.id === upload.firmId);
            const prefill = await extractPurchaseFromImage(
                upload.image,
                config.preferences.aiSettings,
                { suppliers, productTypes, firmGstin: uploadFirm?.shopDetails.gstin },
            );
            openNewPurchase(upload, prefill);
            if (prefill.warnings.length > 0) {
                addToast(`Scanned with ${prefill.warnings.length} warning(s). Review before saving.`, 'warning');
            } else {
                addToast('Invoice scanned successfully.', 'success');
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'AI scan failed.';
            addToast(message.includes('disabled') ? 'AI assistant is disabled in Settings.' : message, 'error');
        } finally {
            setScanningUploadId(null);
        }
    };

    const handleScanAllPending = async () => {
        if (!config.preferences.aiSettings?.enabled || purchaseInvoiceQueue.length === 0) return;
        const first = purchaseInvoiceQueue[0];
        setBatchScanning(true);
        setScanningUploadId(first.id);
        try {
            const firstFirm = config.firms.find(f => f.id === first.firmId);
            const prefill = await extractPurchaseFromImage(
                first.image,
                config.preferences.aiSettings,
                { suppliers, productTypes, firmGstin: firstFirm?.shopDetails.gstin },
            );
            openNewPurchase(first, prefill);
            addToast(
                purchaseInvoiceQueue.length > 1
                    ? `Scanned first of ${purchaseInvoiceQueue.length} pending invoices. Save this bill, then scan the next.`
                    : 'Invoice scanned successfully.',
                prefill.warnings.length > 0 ? 'warning' : 'success',
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Batch scan failed.';
            addToast(message, 'error');
        } finally {
            setBatchScanning(false);
            setScanningUploadId(null);
        }
    };

    const openFromUpload = (upload: PurchaseInvoiceUpload) => {
        openNewPurchase(upload);
    };

    const handleExport = (format: 'csv' | 'json') => {
        if (purchases.length === 0) {
            addToast('No purchases to export.', 'warning');
            return;
        }
        const stamp = new Date().toISOString().split('T')[0];
        if (format === 'csv') {
            downloadTextFile(
                exportPurchasesCsv(purchases, suppliers, productTypes),
                `purchases-${stamp}.csv`,
                'text/csv;charset=utf-8;',
            );
        } else {
            downloadTextFile(
                exportPurchasesJson(purchases, suppliers, productTypes),
                `purchases-${stamp}.json`,
                'application/json',
            );
        }
        addToast(`Exported ${purchases.length} purchase bill${purchases.length === 1 ? '' : 's'}.`, 'success');
    };

    const attachablePurchases = useMemo(
        () => purchases.filter(p => !p.invoiceImage).slice(0, 50),
        [purchases],
    );

    const handleAttachPhoto = async () => {
        if (!attachUpload || !attachPurchaseId) {
            addToast('Select a purchase bill to attach the photo.', 'warning');
            return;
        }
        const target = purchases.find(p => p.id === attachPurchaseId);
        if (!target) {
            addToast('Purchase not found.', 'error');
            return;
        }
        const ok = await updatePurchase({
            ...target,
            invoiceImage: attachUpload.image,
            supplierInvoiceNumber: target.supplierInvoiceNumber || attachUpload.supplierInvoiceNumber || '',
            notes: [target.notes, attachUpload.notes].filter(Boolean).join('\n') || target.notes,
        });
        if (!ok) return;
        removePurchaseInvoiceUpload(attachUpload.id);
        setAttachUpload(null);
        setAttachPurchaseId('');
    };

    return (
        <div className="page-shell">
            <PageHeader title="Purchase Management">
                <div className="flex flex-wrap gap-2">
                    <button onClick={() => handleExport('csv')} className="btn-secondary inline-flex items-center gap-2">
                        <IconDownload className="h-4 w-4" /> Export CSV
                    </button>
                    <button onClick={() => setImportFormat('csv')} className="btn-secondary inline-flex items-center gap-2">
                        <IconUpload className="h-4 w-4" /> Import CSV
                    </button>
                    <div className="relative" ref={advancedBackupRef}>
                        <button
                            type="button"
                            onClick={() => setAdvancedBackupOpen(prev => !prev)}
                            aria-expanded={advancedBackupOpen}
                            aria-haspopup="menu"
                            aria-controls={advancedBackupMenuId}
                            className="btn-secondary inline-flex items-center gap-1.5"
                        >
                            <span>{t('advancedBackup')}</span>
                            <IconChevronDown className={`h-3.5 w-3.5 transition-transform duration-150 ${advancedBackupOpen ? 'rotate-180' : ''}`} />
                        </button>
                        {advancedBackupOpen && (
                            <div
                                id={advancedBackupMenuId}
                                role="menu"
                                className="absolute right-0 mt-1.5 w-60 rounded-lg border border-border-color bg-bg-secondary shadow-xl p-1.5 z-30 space-y-1"
                            >
                                <p className="px-2.5 py-1 text-[11px] text-text-muted">
                                    {subtitle('advancedBackup')}
                                </p>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => { setAdvancedBackupOpen(false); handleExport('json'); }}
                                    className="w-full flex items-center gap-2 px-2.5 py-2 text-sm text-left text-text-primary rounded-md hover:bg-bg-tertiary transition-colors"
                                >
                                    <IconDownload className="h-4 w-4 text-text-muted" />
                                    <span>{t('exportJson')}</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => { setAdvancedBackupOpen(false); setImportFormat('json'); }}
                                    className="w-full flex items-center gap-2 px-2.5 py-2 text-sm text-left text-text-primary rounded-md hover:bg-bg-tertiary transition-colors"
                                >
                                    <IconUpload className="h-4 w-4 text-text-muted" />
                                    <span>{t('importJson')}</span>
                                </button>
                            </div>
                        )}
                    </div>
                    <button onClick={tryOpenNewPurchase} className="btn-primary">
                        <IconPlus className="h-4 w-4" /> New Purchase Bill
                    </button>
                </div>
            </PageHeader>

            {purchaseInvoiceQueue.length > 0 && (
                <div className="card-section mb-6 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                        <div>
                            <h3 className="font-semibold text-text-primary">Mobile Invoice Photos</h3>
                            <p className="text-sm text-text-muted">Captured from the mobile companion — create a purchase bill from each photo.</p>
                        </div>
                        <div className="flex items-center gap-2">
                            {aiEnabled && purchaseInvoiceQueue.length > 1 && (
                                <button
                                    type="button"
                                    onClick={handleScanAllPending}
                                    disabled={batchScanning || scanningUploadId !== null}
                                    className="btn-info btn-sm whitespace-nowrap"
                                >
                                    {batchScanning ? 'Scanning…' : 'Scan next pending'}
                                </button>
                            )}
                            <span className="text-sm font-bold text-brand-red">{purchaseInvoiceQueue.length} pending</span>
                        </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        {purchaseInvoiceQueue.map(upload => {
                            const firm = config.firms.find(f => f.id === upload.firmId);
                            return (
                                <div key={upload.id} className="bg-bg-secondary border border-border-color rounded-xl overflow-hidden">
                                    <button type="button" onClick={() => setViewingImage(upload.image)} className="w-full">
                                        <img src={upload.image} alt="Pending invoice" className="w-full h-36 object-cover bg-bg-tertiary" />
                                    </button>
                                    <div className="p-3 space-y-2">
                                        <p className="text-xs text-text-muted">{firm?.shopDetails.name || 'Unknown firm'}</p>
                                        {upload.supplierInvoiceNumber && (
                                            <p className="text-sm font-mono text-text-primary">{upload.supplierInvoiceNumber}</p>
                                        )}
                                        {upload.notes && <p className="text-xs text-text-secondary line-clamp-2">{upload.notes}</p>}
                                        {upload.scannedSerials && upload.scannedSerials.length > 0 && (
                                            <p className="text-xs font-mono text-brand-red">{upload.scannedSerials.length} serial(s) scanned</p>
                                        )}
                                        <p className="text-xs text-text-muted">{new Date(upload.capturedAt).toLocaleString()}</p>
                                        <div className="flex flex-col gap-2">
                                            <button onClick={() => openFromUpload(upload)} className="btn-primary btn-sm w-full">Create Bill</button>
                                            {aiEnabled && (
                                                <button
                                                    onClick={() => handleScanWithAI(upload)}
                                                    disabled={scanningUploadId === upload.id}
                                                    className="btn-info btn-sm w-full"
                                                >
                                                    {scanningUploadId === upload.id ? 'Scanning…' : 'Scan with AI'}
                                                </button>
                                            )}
                                            <button
                                                onClick={() => { setAttachUpload(upload); setAttachPurchaseId(''); }}
                                                className="btn-secondary btn-sm w-full"
                                                disabled={attachablePurchases.length === 0}
                                            >
                                                Attach to Bill
                                            </button>
                                            <button onClick={() => setUploadToDelete(upload)} className="btn-secondary btn-sm w-full text-red-600">Delete</button>
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {purchases.length === 0 ? (
                <EmptyState icon={<IconShoppingBag />} title="No Purchases Recorded" message="Start recording your vendor bills to track Input GST and Accounts Payable." action={{label: 'Record First Purchase', onClick: tryOpenNewPurchase}} />
            ) : (
                <div className="card-section space-y-4">
                    <div className="flex flex-col md:flex-row flex-wrap gap-3 p-4 pb-0">
                        <SearchInput
                            value={searchQuery}
                            onChange={setSearchQuery}
                            placeholder="Search invoice #, supplier, notes..."
                            className="md:flex-1 md:min-w-[200px]"
                        />
                        <select
                            value={supplierFilter}
                            onChange={e => setSupplierFilter(e.target.value)}
                            className="form-input md:w-48"
                            aria-label="Filter by supplier"
                        >
                            <option value="">All Suppliers</option>
                            {suppliers.map(s => (
                                <option key={s.id} value={s.id}>{s.name}</option>
                            ))}
                        </select>
                        <select
                            value={paymentFilter}
                            onChange={e => setPaymentFilter(e.target.value as typeof paymentFilter)}
                            className="form-input md:w-40"
                            aria-label="Filter by payment status"
                        >
                            <option value="all">All Payments</option>
                            <option value="Paid">Paid</option>
                            <option value="Due">Due</option>
                            <option value="Partial">Partial</option>
                        </select>
                        {(searchQuery || supplierFilter || paymentFilter !== 'all') && (
                            <span className="text-sm text-text-muted self-center">{filteredPurchases.length} of {purchases.length}</span>
                        )}
                    </div>
                    <div className="table-wrap rounded-lg border border-border-color overflow-hidden">
                    <table className="data-table">
                        <thead>
                            <tr>
                                <th scope="col">Date</th>
                                <th scope="col">Invoice #</th>
                                <th scope="col">Supplier</th>
                                <th scope="col" className="text-right">Tax (Input GST)</th>
                                <th scope="col" className="text-right">Total Amount</th>
                                <th scope="col" className="text-center">Status</th>
                                <th scope="col" className="text-center">Payment</th>
                                <th scope="col" className="text-center">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredPurchases.length === 0 ? (
                                <tr>
                                    <td colSpan={8} className="p-0">
                                        <EmptyState
                                            compact
                                            icon={<IconShoppingBag />}
                                            title="No matching purchases"
                                            message="Try adjusting your search or filters."
                                        />
                                    </td>
                                </tr>
                            ) : paginatedPurchases.map(p => {
                                const supplier = suppliers.find(s => s.id === p.supplierId);
                                const firm = config.firms.find(f => f.id === p.firmId);
                                return (
                                    <tr key={p.id}>
                                        <td>{new Date(p.date).toLocaleDateString()}</td>
                                        <td className="font-mono">
                                            {p.supplierInvoiceNumber}
                                            {p.invoiceImage && (
                                                <button
                                                    type="button"
                                                    onClick={() => setViewingImage(p.invoiceImage!)}
                                                    className="block text-xs text-info hover:underline mt-1"
                                                >
                                                    View photo
                                                </button>
                                            )}
                                        </td>
                                        <td className="font-bold text-text-primary">{supplier?.name || 'Unknown'}</td>
                                        <td className="text-right text-text-muted">{firm?.financials.currencySymbol}{p.totalTax.toFixed(2)}</td>
                                        <td className="text-right font-bold text-text-primary">{firm?.financials.currencySymbol}{p.totalAmount.toFixed(2)}</td>
                                        <td className="text-center">
                                            <span className="badge badge-blue">{p.status}</span>
                                        </td>
                                        <td className="text-center">
                                            <span className={`badge ${p.paymentStatus === 'Paid' ? 'badge-green' : p.paymentStatus === 'Partial' ? 'badge-yellow' : 'badge-red'}`}>
                                                {p.paymentStatus}
                                            </span>
                                            {p.paymentDueDate && p.paymentStatus !== 'Paid' && (
                                                <p className="text-xs text-text-muted mt-1">Due: {new Date(p.paymentDueDate).toLocaleDateString()}</p>
                                            )}
                                        </td>
                                        <td className="text-center">
                                            <div className="flex justify-center gap-3">
                                                <button
                                                    type="button"
                                                    onClick={() => { setEditingPurchase(p); setModalOpen(true); }}
                                                    className="text-sm text-info hover:underline font-medium"
                                                >
                                                    Edit
                                                </button>
                                                {true && (
                                                    <button
                                                        type="button"
                                                        onClick={() => setPurchaseToDelete(p)}
                                                        className="text-sm text-negative hover:underline font-medium"
                                                    >
                                                        Delete
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    </div>
                    <PaginationBar
                        currentPage={currentPage}
                        totalPages={totalPages}
                        onPageChange={setCurrentPage}
                        itemsPerPage={itemsPerPage}
                        onItemsPerPageChange={setItemsPerPage}
                    />
                </div>
            )}

            {(isModalOpen || editingPurchase) && (
                <PurchaseFormModal
                    onClose={handleCloseModal}
                    onSave={addPurchase}
                    onUpdate={updatePurchase}
                    existingPurchase={editingPurchase}
                    initialInvoiceImage={pendingUpload?.image}
                    linkedUploadId={pendingUpload?.id}
                    onConsumeUpload={removePurchaseInvoiceUpload}
                    initialDraft={pendingUpload ? {
                        firmId: pendingUpload.firmId,
                        supplierInvoiceNumber: pendingUpload.supplierInvoiceNumber,
                        notes: pendingUpload.notes,
                        scannedSerials: pendingUpload.scannedSerials,
                    } : undefined}
                    ocrPrefill={ocrPrefill}
                    aiEnabled={aiEnabled}
                    restoreDraft={restoreDraft}
                />
            )}

            {pendingDraftPrompt && (
                <ConfirmationModal
                    title="Resume Unfinished Purchase?"
                    message="You have an unfinished purchase draft. Resume where you left off or start fresh?"
                    variant="default"
                    confirmText="Resume Draft"
                    cancelText="Start Fresh"
                    onConfirm={() => {
                        setPendingDraftPrompt(false);
                        openNewPurchase(null, null, true);
                    }}
                    onCancel={() => {
                        clearPurchaseDraft();
                        setPendingDraftPrompt(false);
                        openNewPurchase(null, null, false);
                    }}
                    onDismiss={() => setPendingDraftPrompt(false)}
                />
            )}

            {importFormat && (
                <PurchaseImportModal format={importFormat} onClose={() => setImportFormat(null)} />
            )}

            {viewingImage && (
                <Modal onClose={() => setViewingImage(null)} size="lg" ariaLabel="Invoice photo">
                    <ModalHeader title="Invoice Photo" onClose={() => setViewingImage(null)} />
                    <main className="p-6">
                        <img src={viewingImage} alt="Invoice" className="max-h-[70vh] w-full object-contain rounded-lg bg-bg-tertiary" />
                    </main>
                </Modal>
            )}

            {attachUpload && (
                <Modal onClose={() => { setAttachUpload(null); setAttachPurchaseId(''); }} size="md" ariaLabel="Attach invoice photo">
                    <ModalHeader title="Attach Photo to Purchase" onClose={() => { setAttachUpload(null); setAttachPurchaseId(''); }} />
                    <main className="p-6 space-y-4">
                        <img src={attachUpload.image} alt="Invoice preview" className="max-h-40 w-full object-contain rounded-lg border border-border-color bg-bg-tertiary" />
                        <FormField label="Select purchase bill" labelClassName="block text-xs font-medium text-text-muted mb-1">
                            <FormSelect value={attachPurchaseId} onChange={e => setAttachPurchaseId(e.target.value)}>
                                <option value="">Choose a bill...</option>
                                {attachablePurchases.map(p => {
                                    const supplier = suppliers.find(s => s.id === p.supplierId);
                                    return (
                                        <option key={p.id} value={p.id}>
                                            {p.supplierInvoiceNumber} · {supplier?.name || 'Supplier'} · {new Date(p.date).toLocaleDateString()}
                                        </option>
                                    );
                                })}
                            </FormSelect>
                            {attachablePurchases.length === 0 && (
                                <p className="text-xs text-text-muted mt-2">All purchases already have photos attached.</p>
                            )}
                        </FormField>
                    </main>
                    <ModalFooter>
                        <div className="flex gap-3 ml-auto">
                            <button type="button" onClick={() => { setAttachUpload(null); setAttachPurchaseId(''); }} className="btn-secondary">Cancel</button>
                            <button type="button" onClick={handleAttachPhoto} disabled={!attachPurchaseId} className="btn-primary">Attach Photo</button>
                        </div>
                    </ModalFooter>
                </Modal>
            )}

            {purchaseToDelete && (
                <ConfirmationModal
                    title="Delete Purchase"
                    message={`Delete purchase ${purchaseToDelete.supplierInvoiceNumber}? Stock will be reversed if received.`}
                    confirmText="Delete"
                    onConfirm={async () => {
                        await deletePurchase(purchaseToDelete.id, userRole!, true);
                        setPurchaseToDelete(null);
                    }}
                    onCancel={() => setPurchaseToDelete(null)}
                />
            )}

            {uploadToDelete && (
                <ConfirmationModal
                    title="Delete Invoice Photo"
                    message={`Are you sure you want to delete this pending invoice photo${uploadToDelete.supplierInvoiceNumber ? ` (${uploadToDelete.supplierInvoiceNumber})` : ''}? This cannot be undone.`}
                    confirmText="Delete"
                    onConfirm={() => {
                        removePurchaseInvoiceUpload(uploadToDelete.id);
                        setUploadToDelete(null);
                    }}
                    onCancel={() => setUploadToDelete(null)}
                />
            )}
        </div>
    );
};
