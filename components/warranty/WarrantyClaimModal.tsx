import React, { useState, useMemo } from 'react';
import {
    OemApprovalOutcome,
    Page,
    WarrantyClaim,
    WarrantyClaimStatus,
    WarrantyClaimType,
    WarrantyLog,
} from '../../types.ts';
import { useAppData } from '../../context/AppDataContext.tsx';
import { useMasterData } from '../../context/MasterDataContext.tsx';
import { useConfig } from '../../context/ConfigContext.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from '../Modal.tsx';
import { DraftRestoreBanner } from '../DraftRestoreBanner.tsx';
import { useModalDraft } from '../../hooks/useModalDraft.ts';
import { computeRecordVersion } from '../../utils/modalDraft.ts';
import { IconDownload, IconAlertTriangle, IconShieldCheck } from '../icons.tsx';
import { getWarrantyStatus } from '../../utils/warrantyLookup.ts';
import { canStartWarrantyClaim } from '../../utils/warrantyClaims.ts';
import {
    calculateProRataQuote,
    DEFAULT_PRO_RATA_RULES,
    detectBrandRule,
} from '../../utils/warrantyProRata.ts';
import { generateRmaClaimPdf } from '../../utils/warrantyClaimPdf.ts';
import { requestProRataSalePrefill, requestViewReceipt } from '../../utils/pageActions.ts';
import { requestOpenSale } from '../../utils/mobileSaleQueue.ts';
import { useAsyncAction } from '../../hooks/useAsyncAction.ts';

interface WarrantyClaimModalProps {
    warrantyLog: WarrantyLog;
    existingClaim?: WarrantyClaim;
    onClose: () => void;
    onNavigate?: (page: Page) => void;
    onOpenExistingClaim?: (claimId: string) => void;
}

export const WarrantyClaimModal: React.FC<WarrantyClaimModalProps> = ({
    warrantyLog,
    existingClaim,
    onClose,
    onNavigate,
    onOpenExistingClaim,
}) => {
    const { busy, run } = useAsyncAction();
    const {
        inventory,
        transactions,
        serviceJobs,
        warrantyClaims,
        addServiceJob,
        createWarrantyClaim,
        updateWarrantyClaim,
        executeCounterSwap,
    } = useAppData();
    const { productTypes, suppliers } = useMasterData();
    const { config, defaultFirm } = useConfig();
    const { userRole } = useAuth();

    const activeFirm = defaultFirm ?? config.firms[0];
    const currency = activeFirm?.financials.currencySymbol || '₹';
    const isAdmin = userRole === 'admin';

    const [activeClaim, setActiveClaim] = useState<WarrantyClaim | undefined>(existingClaim);
    const warrantyStatus = useMemo(() => getWarrantyStatus(warrantyLog), [warrantyLog]);
    const duplicateCheck = useMemo(
        () => (activeClaim ? { allowed: true } : canStartWarrantyClaim(warrantyLog, warrantyClaims)),
        [activeClaim, warrantyLog, warrantyClaims]
    );

    const originalTx = useMemo(
        () => transactions.find(t => t.id === warrantyLog.transactionId),
        [transactions, warrantyLog.transactionId]
    );
    const originalInv = useMemo(
        () => inventory.find(i => i.id === warrantyLog.inventoryId),
        [inventory, warrantyLog.inventoryId]
    );
    const defaultBasisPrice = useMemo(() => {
        if (activeClaim?.proRata?.basisPrice) return activeClaim.proRata.basisPrice;
        if (originalInv?.mrp) return originalInv.mrp;
        const txLine = originalTx?.items.find(i => i.id === warrantyLog.inventoryId || i.name === warrantyLog.productName);
        if (txLine?.price) return txLine.price;
        const sameTypeStock = inventory.find(i => i.productTypeId === originalInv?.productTypeId && i.mrp > 0);
        return sameTypeStock?.mrp ?? 0;
    }, [activeClaim, originalInv, originalTx, warrantyLog, inventory]);

    const defaultClaimType: WarrantyClaimType =
        activeClaim?.claimType ?? (warrantyStatus.phase === 'warranty' ? 'Pro-Rata' : 'Free Replacement');

    const [claimType, setClaimType] = useState<WarrantyClaimType>(defaultClaimType);
    const [status, setStatus] = useState<WarrantyClaimStatus>(activeClaim?.status ?? 'Open');
    const [supplierId, setSupplierId] = useState(activeClaim?.supplierId ?? originalInv?.supplierId ?? '');
    const [companyName, setCompanyName] = useState(() => {
        if (activeClaim?.companyName) return activeClaim.companyName;
        const sup = suppliers.find(s => s.id === (originalInv?.supplierId ?? ''));
        if (sup) return sup.name;
        const pt = productTypes.find(p => p.id === originalInv?.productTypeId);
        return pt?.brandName ?? '';
    });
    const [oemTicketNumber, setOemTicketNumber] = useState(activeClaim?.oemTicketNumber ?? '');
    const [sentDate, setSentDate] = useState(activeClaim?.sentDate ? activeClaim.sentDate.split('T')[0] : '');
    const [receivedDate, setReceivedDate] = useState(activeClaim?.receivedDate ? activeClaim.receivedDate.split('T')[0] : '');
    const [approvalOutcome, setApprovalOutcome] = useState<OemApprovalOutcome>(activeClaim?.approvalOutcome ?? 'Pending');
    const [oemRemarks, setOemRemarks] = useState(activeClaim?.oemRemarks ?? '');
    const [linkedServiceJobId, setLinkedServiceJobId] = useState(activeClaim?.linkedServiceJobId ?? '');
    const [notes, setNotes] = useState(activeClaim?.notes ?? '');

    // Counter-swap state
    const [replacementSearch, setReplacementSearch] = useState('');
    const [selectedReplacementId, setSelectedReplacementId] = useState(activeClaim?.replacementInventoryId ?? '');
    const [overrideExpiryEnabled, setOverrideExpiryEnabled] = useState(false);
    const [overrideGuaranteeEnd, setOverrideGuaranteeEnd] = useState(warrantyLog.guaranteeEndDate.split('T')[0]);
    const [overrideWarrantyEnd, setOverrideWarrantyEnd] = useState(warrantyLog.warrantyEndDate.split('T')[0]);

    // Pro-rata calculator state
    const [basisPrice, setBasisPrice] = useState<number>(defaultBasisPrice);
    const [proRataMode, setProRataMode] = useState<'slab' | 'linear' | 'manual'>(activeClaim?.proRata?.mode ?? 'slab');
    const [brandRuleId, setBrandRuleId] = useState<string>(
        activeClaim?.proRata?.brandRule ?? detectBrandRule(warrantyLog.productName).id
    );
    const [manualDiscountPercent, setManualDiscountPercent] = useState<number>(activeClaim?.proRata?.discountPercent ?? 30);
    const [manualCustomerPayable, setManualCustomerPayable] = useState<string>(
        activeClaim?.proRata?.mode === 'manual' ? String(activeClaim.proRata.customerPayable) : ''
    );
    const [overrideReason, setOverrideReason] = useState(activeClaim?.proRata?.overrideReason ?? '');

    const draftPayload = useMemo(() => ({
        claimType,
        status,
        supplierId,
        companyName,
        oemTicketNumber,
        sentDate,
        receivedDate,
        approvalOutcome,
        oemRemarks,
        linkedServiceJobId,
        notes,
        replacementSearch,
        selectedReplacementId,
        overrideExpiryEnabled,
        overrideGuaranteeEnd,
        overrideWarrantyEnd,
        basisPrice,
        proRataMode,
        brandRuleId,
        manualDiscountPercent,
        manualCustomerPayable,
        overrideReason,
    }), [
        claimType, status, supplierId, companyName, oemTicketNumber, sentDate, receivedDate,
        approvalOutcome, oemRemarks, linkedServiceJobId, notes, replacementSearch,
        selectedReplacementId, overrideExpiryEnabled, overrideGuaranteeEnd, overrideWarrantyEnd,
        basisPrice, proRataMode, brandRuleId, manualDiscountPercent, manualCustomerPayable, overrideReason,
    ]);

    const [baselineSerialized, setBaselineSerialized] = useState<string>(() => JSON.stringify(draftPayload));
    const isDirty = useMemo(() => JSON.stringify(draftPayload) !== baselineSerialized, [draftPayload, baselineSerialized]);

    const recordVersion = useMemo(
        () => computeRecordVersion(existingClaim ?? { id: warrantyLog.id, claimStatus: warrantyLog.claimStatus, activeClaimId: warrantyLog.activeClaimId }),
        [existingClaim, warrantyLog]
    );

    const {
        hasDraft,
        savedAt: draftSavedAt,
        isStale: isDraftStale,
        staleReason: draftStaleReason,
        restoreDraft,
        discardDraft,
        clearDraft,
    } = useModalDraft({
        modalId: 'warranty-claim',
        entityId: activeClaim?.id ?? `log-${warrantyLog.id}`,
        firmId: activeFirm?.id,
        data: draftPayload,
        isDirty,
        recordVersion,
    });

    const handleRestoreDraft = () => {
        const d = restoreDraft();
        if (!d) return;
        setClaimType(d.claimType);
        setStatus(d.status);
        setSupplierId(d.supplierId);
        setCompanyName(d.companyName);
        setOemTicketNumber(d.oemTicketNumber);
        setSentDate(d.sentDate);
        setReceivedDate(d.receivedDate);
        setApprovalOutcome(d.approvalOutcome);
        setOemRemarks(d.oemRemarks);
        setLinkedServiceJobId(d.linkedServiceJobId);
        setNotes(d.notes);
        setReplacementSearch(d.replacementSearch);
        setSelectedReplacementId(d.selectedReplacementId);
        setOverrideExpiryEnabled(d.overrideExpiryEnabled);
        setOverrideGuaranteeEnd(d.overrideGuaranteeEnd);
        setOverrideWarrantyEnd(d.overrideWarrantyEnd);
        setBasisPrice(d.basisPrice);
        setProRataMode(d.proRataMode);
        setBrandRuleId(d.brandRuleId);
        setManualDiscountPercent(d.manualDiscountPercent);
        setManualCustomerPayable(d.manualCustomerPayable);
        setOverrideReason(d.overrideReason);
    };

    const proRataQuote = useMemo(() => {
        const parsedManualPayable = manualCustomerPayable.trim() !== '' ? Number(manualCustomerPayable) : undefined;
        return calculateProRataQuote({
            warrantyLog,
            basisPrice,
            mode: proRataMode,
            brandRuleId,
            manualDiscountPercent,
            manualCustomerPayable: Number.isFinite(parsedManualPayable) ? parsedManualPayable : undefined,
            overrideReason: overrideReason.trim() || undefined,
        });
    }, [warrantyLog, basisPrice, proRataMode, brandRuleId, manualDiscountPercent, manualCustomerPayable, overrideReason]);

    const inStockReplacements = useMemo(() => {
        const q = replacementSearch.trim().toLowerCase();
        const candidates = inventory
            .filter(i => i.stock > 0 && i.serialNumber && i.serialNumber.toLowerCase() !== warrantyLog.serialNumber.toLowerCase())
            .map(i => {
                const pt = productTypes.find(p => p.id === i.productTypeId);
                const fullName = pt ? `${pt.brandName} ${pt.name}` : 'Unknown Product';
                const sameProduct = originalInv?.productTypeId ? i.productTypeId === originalInv.productTypeId : false;
                return { item: i, fullName, sameProduct };
            })
            .filter(({ item, fullName }) =>
                !q ||
                item.serialNumber.toLowerCase().includes(q) ||
                fullName.toLowerCase().includes(q)
            )
            .sort((a, b) => Number(b.sameProduct) - Number(a.sameProduct));
        return candidates;
    }, [inventory, productTypes, replacementSearch, warrantyLog.serialNumber, originalInv?.productTypeId]);

    const customerServiceJobs = useMemo(
        () => serviceJobs.filter(j =>
            (warrantyLog.customerPhone && j.customerPhone === warrantyLog.customerPhone) ||
            j.customerName.toLowerCase() === warrantyLog.customerName.toLowerCase() ||
            j.id === linkedServiceJobId
        ),
        [serviceJobs, warrantyLog, linkedServiceJobId]
    );

    const handleSupplierChange = (newSupId: string) => {
        setSupplierId(newSupId);
        const sup = suppliers.find(s => s.id === newSupId);
        if (sup) setCompanyName(sup.name);
    };

    const buildProRataPayload = () =>
        claimType === 'Pro-Rata'
            ? {
                  elapsedMonths: proRataQuote.elapsedMonths,
                  totalMonths: proRataQuote.totalMonths,
                  basisPrice: proRataQuote.basisPrice,
                  discountPercent: proRataQuote.discountPercent,
                  customerPayable: proRataQuote.customerPayable,
                  mode: proRataQuote.mode,
                  brandRule: proRataQuote.brandRule,
                  slabLabel: proRataQuote.slabLabel,
                  overrideReason: proRataQuote.overrideReason,
                  transactionId: activeClaim?.proRata?.transactionId,
              }
            : undefined;

    const ensureClaimSaved = async (): Promise<WarrantyClaim | null> => {
        if (activeClaim) {
            const updated: WarrantyClaim = {
                ...activeClaim,
                claimType,
                status,
                supplierId: supplierId || undefined,
                companyName: companyName.trim() || undefined,
                oemTicketNumber: oemTicketNumber.trim() || undefined,
                sentDate: sentDate ? new Date(sentDate).toISOString() : undefined,
                receivedDate: receivedDate ? new Date(receivedDate).toISOString() : undefined,
                approvalOutcome,
                oemRemarks: oemRemarks.trim() || undefined,
                linkedServiceJobId: linkedServiceJobId || undefined,
                proRata: buildProRataPayload(),
                notes: notes.trim() || undefined,
            };
            const result = await updateWarrantyClaim(updated);
            if (!result.ok) return null;
            setActiveClaim(result.claim);
            return result.claim;
        }

        const created = await createWarrantyClaim({
            warrantyLogId: warrantyLog.id,
            claimType,
            status,
            approvalOutcome,
            supplierId: supplierId || undefined,
            companyName: companyName.trim() || undefined,
            oemTicketNumber: oemTicketNumber.trim() || undefined,
            sentDate: sentDate ? new Date(sentDate).toISOString() : undefined,
            receivedDate: receivedDate ? new Date(receivedDate).toISOString() : undefined,
            oemRemarks: oemRemarks.trim() || undefined,
            linkedServiceJobId: linkedServiceJobId || undefined,
            proRata: buildProRataPayload(),
            notes: notes.trim() || undefined,
        });
        if (!created.ok) return null;
        setActiveClaim(created.claim);
        return created.claim;
    };

    const handleSave = () => run(async () => {
        const saved = await ensureClaimSaved();
        if (saved) {
            clearDraft();
            onClose();
        }
    });

    const handleCounterSwap = () => run(async () => {
        if (!selectedReplacementId) return;
        const saved = await ensureClaimSaved();
        if (!saved) return;

        const result = await executeCounterSwap({
            claimId: saved.id,
            replacementInventoryId: selectedReplacementId,
            overrideExpiry: isAdmin && overrideExpiryEnabled
                ? {
                      guaranteeEndDate: overrideGuaranteeEnd ? new Date(overrideGuaranteeEnd).toISOString() : warrantyLog.guaranteeEndDate,
                      warrantyEndDate: overrideWarrantyEnd ? new Date(overrideWarrantyEnd).toISOString() : warrantyLog.warrantyEndDate,
                  }
                : undefined,
        });
        if (result.ok) {
            setActiveClaim(result.claim);
            setStatus(result.claim.status);
            setBaselineSerialized(JSON.stringify({ ...draftPayload, status: result.claim.status }));
            clearDraft();
        }
    });

    const handleLaunchProRataSale = () => run(async () => {
        const saved = await ensureClaimSaved();
        if (!saved) return;

        const chosenInv = inventory.find(i => i.id === selectedReplacementId && i.stock > 0);
        requestProRataSalePrefill({
            claimId: saved.id,
            customerName: warrantyLog.customerName,
            customerPhone: warrantyLog.customerPhone,
            vehicleNumber: warrantyLog.vehicleNumber,
            vehicleModel: warrantyLog.vehicleModel,
            saleCategory: warrantyLog.saleCategory,
            replacementInventoryId: chosenInv?.id,
            replacementSerialNumber: chosenInv?.serialNumber,
            proRataPayable: proRataQuote.customerPayable,
            basisPrice: proRataQuote.basisPrice,
            discountPercent: proRataQuote.discountPercent,
            notes: `Pro-Rata Warranty Claim ${saved.id} (Failed SN: ${warrantyLog.serialNumber}) — ${proRataQuote.slabLabel || proRataQuote.mode}`,
        });
        clearDraft();
        requestOpenSale();
        onClose();
        onNavigate?.('Sales');
    });

    const handleCreateBenchTestJob = () => run(async () => {
        const job = await addServiceJob({
            customerName: warrantyLog.customerName,
            customerPhone: warrantyLog.customerPhone,
            vehicleDetails: [warrantyLog.vehicleModel, warrantyLog.vehicleNumber].filter(Boolean).join(' ') || warrantyLog.productName,
            issueDescription: `Warranty bench test / loaner evaluation for ${warrantyLog.productName} (SN: ${warrantyLog.serialNumber})`,
            priority: 'High',
            warrantyClaim: {
                isClaim: true,
                claimId: activeClaim?.id,
                warrantyLogId: warrantyLog.id,
                claimType,
                companyName: companyName.trim() || undefined,
                supplierId: supplierId || undefined,
                ticketNumber: oemTicketNumber.trim() || undefined,
            },
        });
        if (!job) return;
        setLinkedServiceJobId(job.id);
        if (!activeClaim) setStatus('Testing');
    });

    const handleDownloadPdf = () => run(async () => {
        const saved = activeClaim ?? await ensureClaimSaved();
        if (!saved || !activeFirm) return;
        const linkedJob = saved.linkedServiceJobId
            ? serviceJobs.find(j => j.id === saved.linkedServiceJobId)
            : undefined;
        generateRmaClaimPdf(saved, warrantyLog, activeFirm, linkedJob);
        const stamped = { ...saved, claimDocumentGeneratedAt: new Date().toISOString() };
        const result = await updateWarrantyClaim(stamped);
        if (result.ok) setActiveClaim(result.claim);
    });

    const isSwapped = Boolean(activeClaim?.replacementSerialNumber || activeClaim?.proRata?.transactionId);

    return (
        <Modal
            onClose={onClose}
            size="xl"
            ariaLabel={activeClaim ? `Warranty Claim ${activeClaim.id}` : 'Start Warranty RMA Claim'}
            isDirty={isDirty}
            dirtyTitle="Discard Warranty Claim Changes?"
            dirtyMessage="You have unsaved RMA claim entries. Closing will discard them."
            onDiscard={clearDraft}
        >
            <ModalHeader
                title={activeClaim ? `RMA Claim: ${activeClaim.id}` : 'Start Warranty / RMA Claim'}
                subtitle={`${warrantyLog.productName} · SN: ${warrantyLog.serialNumber}`}
                onClose={onClose}
            />

            <div className="flex-1 overflow-y-auto p-5 space-y-5 max-h-[72vh]">
                {hasDraft && (
                    <DraftRestoreBanner
                        savedAt={draftSavedAt}
                        isStale={isDraftStale}
                        staleReason={draftStaleReason}
                        onRestore={handleRestoreDraft}
                        onDiscard={discardDraft}
                    />
                )}
                {!duplicateCheck.allowed && (
                    <div className="p-4 rounded-xl bg-status-red-bg border border-red-300 dark:border-red-800 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-start gap-2.5 text-status-red-text">
                            <IconAlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                            <div>
                                <p className="font-bold text-sm">Duplicate Claim Blocked</p>
                                <p className="text-xs mt-0.5">{duplicateCheck.reason}</p>
                            </div>
                        </div>
                        {duplicateCheck.existingClaimId && onOpenExistingClaim && (
                            <button
                                type="button"
                                onClick={() => onOpenExistingClaim(duplicateCheck.existingClaimId!)}
                                className="btn-primary btn-sm"
                            >
                                Open Existing Claim ({duplicateCheck.existingClaimId})
                            </button>
                        )}
                    </div>
                )}

                {/* Warranty Coverage Summary */}
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs bg-bg-tertiary rounded-xl p-3">
                    <div>
                        <span className="text-text-muted uppercase font-semibold block">Customer</span>
                        <span className="font-bold text-text-primary">{warrantyLog.customerName}</span>
                        <span className="block text-text-muted">{warrantyLog.customerPhone}</span>
                    </div>
                    <div>
                        <span className="text-text-muted uppercase font-semibold block">Coverage</span>
                        <span className={`inline-block mt-0.5 px-2 py-0.5 rounded-full font-bold ${warrantyStatus.className}`}>
                            {warrantyStatus.text}
                        </span>
                        {warrantyStatus.daysRemaining !== null && warrantyStatus.phase !== 'expired' && warrantyStatus.phase !== 'replaced' && (
                            <span className="block text-text-muted mt-0.5">{warrantyStatus.daysRemaining} days left</span>
                        )}
                    </div>
                    <div>
                        <span className="text-text-muted uppercase font-semibold block">Guarantee Until</span>
                        <span className="font-medium text-text-primary">{new Date(warrantyLog.guaranteeEndDate).toLocaleDateString('en-IN')}</span>
                        <span className="block text-text-muted">Sold {new Date(warrantyLog.saleDate).toLocaleDateString('en-IN')}</span>
                    </div>
                    <div>
                        <span className="text-text-muted uppercase font-semibold block">Warranty Until</span>
                        <span className="font-medium text-text-primary">{new Date(warrantyLog.warrantyEndDate).toLocaleDateString('en-IN')}</span>
                        {onNavigate && (
                            <button
                                type="button"
                                onClick={() => {
                                    requestViewReceipt(warrantyLog.transactionId);
                                    onClose();
                                    onNavigate('Sales');
                                }}
                                className="text-brand-red hover:underline font-semibold mt-0.5 block"
                            >
                                Invoice #{warrantyLog.transactionId}
                            </button>
                        )}
                    </div>
                </div>

                {/* Claim Type & Status */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                        <label className="block text-xs font-semibold uppercase text-text-muted mb-1">Claim Type</label>
                        <div className="grid grid-cols-2 gap-2">
                            {(['Free Replacement', 'Pro-Rata'] as WarrantyClaimType[]).map(t => (
                                <button
                                    key={t}
                                    type="button"
                                    disabled={isSwapped}
                                    onClick={() => setClaimType(t)}
                                    className={`px-3 py-2 rounded-lg text-sm font-semibold border transition-colors ${
                                        claimType === t
                                            ? 'bg-brand-red text-white border-brand-red'
                                            : 'bg-bg-secondary text-text-primary border-border-color hover:bg-bg-tertiary'
                                    } disabled:opacity-60`}
                                >
                                    {t}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div>
                        <label className="block text-xs font-semibold uppercase text-text-muted mb-1">Claim Status</label>
                        <select
                            value={status}
                            onChange={e => setStatus(e.target.value as WarrantyClaimStatus)}
                            className="form-input w-full"
                        >
                            {(['Open', 'Testing', 'Swapped', 'Dispatched to OEM', 'OEM Approved', 'OEM Rejected', 'Settled', 'Closed'] as WarrantyClaimStatus[]).map(s => (
                                <option key={s} value={s}>{s}</option>
                            ))}
                        </select>
                    </div>
                </div>

                {/* Free Replacement Counter Swap Panel */}
                {claimType === 'Free Replacement' && (
                    <div className="border border-border-color rounded-xl p-4 space-y-3 bg-bg-secondary">
                        <div className="flex items-center justify-between gap-2">
                            <h3 className="text-sm font-bold text-text-primary flex items-center gap-2">
                                <IconShieldCheck className="h-4 w-4 text-status-green-text" />
                                Counter Replacement Swap
                            </h3>
                            {isSwapped && (
                                <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-status-green-bg text-status-green-text">
                                    Swapped → {activeClaim?.replacementSerialNumber}
                                </span>
                            )}
                        </div>
                        {isSwapped ? (
                            <p className="text-xs text-text-secondary">
                                Replaced failed serial <span className="font-mono font-bold">{warrantyLog.serialNumber}</span> with{' '}
                                <span className="font-mono font-bold text-text-primary">{activeClaim?.replacementSerialNumber}</span>.
                                Stock deducted and original expiry dates carried over.
                            </p>
                        ) : (
                            <>
                                <p className="text-xs text-text-muted">
                                    Select or scan an in-stock replacement battery. Executing the swap deducts stock (1 → 0), marks{' '}
                                    <span className="font-mono">{warrantyLog.serialNumber}</span> as replaced, and carries over the original expiry dates.
                                </p>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <input
                                        type="text"
                                        value={replacementSearch}
                                        onChange={e => setReplacementSearch(e.target.value)}
                                        placeholder="Scan or search in-stock serial..."
                                        className="form-input font-mono"
                                    />
                                    <select
                                        value={selectedReplacementId}
                                        onChange={e => setSelectedReplacementId(e.target.value)}
                                        className="form-input"
                                    >
                                        <option value="">Select in-stock replacement serial...</option>
                                        {inStockReplacements.map(({ item, fullName, sameProduct }) => (
                                            <option key={item.id} value={item.id}>
                                                {sameProduct ? '★ ' : ''}{item.serialNumber} — {fullName} ({currency}{item.mrp})
                                            </option>
                                        ))}
                                    </select>
                                </div>
                                {isAdmin && (
                                    <div className="pt-2 border-t border-border-color space-y-2">
                                        <label className="flex items-center gap-2 text-xs font-medium text-text-secondary">
                                            <input
                                                type="checkbox"
                                                checked={overrideExpiryEnabled}
                                                onChange={e => setOverrideExpiryEnabled(e.target.checked)}
                                            />
                                            Admin override: customize carried-over expiry dates
                                        </label>
                                        {overrideExpiryEnabled && (
                                            <div className="grid grid-cols-2 gap-3">
                                                <div>
                                                    <label className="block text-[11px] text-text-muted">Guarantee End</label>
                                                    <input type="date" value={overrideGuaranteeEnd} onChange={e => setOverrideGuaranteeEnd(e.target.value)} className="form-input w-full" />
                                                </div>
                                                <div>
                                                    <label className="block text-[11px] text-text-muted">Warranty End</label>
                                                    <input type="date" value={overrideWarrantyEnd} onChange={e => setOverrideWarrantyEnd(e.target.value)} className="form-input w-full" />
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                )}
                                <button
                                    type="button"
                                    disabled={busy || (!selectedReplacementId || !duplicateCheck.allowed)}
                                    onClick={handleCounterSwap}
                                    className="btn-primary w-full md:w-auto disabled:opacity-50"
                                >
                                    Execute Counter Swap & Issue Carried-Over Warranty
                                </button>
                            </>
                        )}
                    </div>
                )}

                {/* Pro-Rata Calculator & POS Handoff Panel */}
                {claimType === 'Pro-Rata' && (
                    <div className="border border-border-color rounded-xl p-4 space-y-4 bg-bg-secondary">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-sm font-bold text-text-primary">Pro-Rata Quote & GST POS Handoff</h3>
                            {activeClaim?.proRata?.transactionId && (
                                <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-status-green-bg text-status-green-text">
                                    Billed: {activeClaim.proRata.transactionId}
                                </span>
                            )}
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                            <div>
                                <label className="block text-xs text-text-muted mb-1">Basis Price (MRP / Sale Price)</label>
                                <input
                                    type="number"
                                    min={0}
                                    value={basisPrice}
                                    onChange={e => setBasisPrice(Number(e.target.value) || 0)}
                                    className="form-input w-full"
                                />
                            </div>
                            <div>
                                <label className="block text-xs text-text-muted mb-1">Calculation Mode</label>
                                <select
                                    value={proRataMode}
                                    onChange={e => setProRataMode(e.target.value as 'slab' | 'linear' | 'manual')}
                                    className="form-input w-full"
                                >
                                    <option value="slab">Brand Slab Schedule</option>
                                    <option value="linear">Linear Pro-Rata</option>
                                    <option value="manual">Manual OEM Quote Override</option>
                                </select>
                            </div>
                            {proRataMode === 'slab' && (
                                <div>
                                    <label className="block text-xs text-text-muted mb-1">Brand Rule</label>
                                    <select
                                        value={brandRuleId}
                                        onChange={e => setBrandRuleId(e.target.value)}
                                        className="form-input w-full"
                                    >
                                        {DEFAULT_PRO_RATA_RULES.map(r => (
                                            <option key={r.id} value={r.id}>{r.label}</option>
                                        ))}
                                    </select>
                                </div>
                            )}
                        </div>

                        {proRataMode === 'manual' && (
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-bg-tertiary p-3 rounded-lg">
                                <div>
                                    <label className="block text-xs text-text-muted mb-1">OEM Discount %</label>
                                    <input
                                        type="number"
                                        min={0}
                                        max={100}
                                        value={manualDiscountPercent}
                                        onChange={e => {
                                            setManualDiscountPercent(Number(e.target.value) || 0);
                                            setManualCustomerPayable('');
                                        }}
                                        className="form-input w-full"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs text-text-muted mb-1">Or Exact Payable ({currency})</label>
                                    <input
                                        type="number"
                                        min={0}
                                        value={manualCustomerPayable}
                                        onChange={e => setManualCustomerPayable(e.target.value)}
                                        placeholder="Optional exact amount"
                                        className="form-input w-full"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs text-text-muted mb-1">Override Reason</label>
                                    <input
                                        type="text"
                                        value={overrideReason}
                                        onChange={e => setOverrideReason(e.target.value)}
                                        placeholder="e.g. Distributor email quote"
                                        className="form-input w-full"
                                    />
                                </div>
                            </div>
                        )}

                        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 bg-amber-500/10 border border-amber-500/30 rounded-lg p-3 text-xs">
                            <div>
                                <span className="text-text-muted block">Elapsed Usage</span>
                                <span className="font-bold text-sm text-text-primary">{proRataQuote.elapsedMonths} / {proRataQuote.totalMonths} mo</span>
                            </div>
                            <div>
                                <span className="text-text-muted block">Applied Rule</span>
                                <span className="font-semibold text-text-primary">{proRataQuote.slabLabel || proRataQuote.mode}</span>
                            </div>
                            <div>
                                <span className="text-text-muted block">Pro-Rata Discount</span>
                                <span className="font-bold text-sm text-status-green-text">
                                    {proRataQuote.discountPercent}% ({currency}{proRataQuote.discountAmount.toLocaleString('en-IN')})
                                </span>
                            </div>
                            <div>
                                <span className="text-text-muted block">Customer Payable (incl. GST)</span>
                                <span className="font-bold text-base text-brand-red">
                                    {currency}{proRataQuote.customerPayable.toLocaleString('en-IN')}
                                </span>
                            </div>
                        </div>

                        {!activeClaim?.proRata?.transactionId && (
                            <div className="space-y-2">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <select
                                        value={selectedReplacementId}
                                        onChange={e => setSelectedReplacementId(e.target.value)}
                                        className="form-input"
                                    >
                                        <option value="">Optional: pre-select replacement serial for POS...</option>
                                        {inStockReplacements.map(({ item, fullName, sameProduct }) => (
                                            <option key={item.id} value={item.id}>
                                                {sameProduct ? '★ ' : ''}{item.serialNumber} — {fullName} ({currency}{item.mrp})
                                            </option>
                                        ))}
                                    </select>
                                    <button
                                        type="button"
                                        disabled={busy || (!duplicateCheck.allowed || !onNavigate)}
                                        onClick={handleLaunchProRataSale}
                                        className="btn-primary disabled:opacity-50"
                                    >
                                        Launch Prefilled GST Sale ({currency}{proRataQuote.customerPayable.toLocaleString('en-IN')})
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* Optional Service Job Linkage */}
                <div className="border border-border-color rounded-xl p-4 space-y-3 bg-bg-secondary">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-text-primary">Bench Testing / Loaner Service Job (Optional)</h3>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={handleCreateBenchTestJob}
                            className="btn-secondary btn-sm"
                        >
                            + Create Bench-Test Job
                        </button>
                    </div>
                    <select
                        value={linkedServiceJobId}
                        onChange={e => setLinkedServiceJobId(e.target.value)}
                        className="form-input w-full"
                    >
                        <option value="">No linked service job</option>
                        {customerServiceJobs.map(j => (
                            <option key={j.id} value={j.id}>
                                {j.id} — {j.status} ({j.issueDescription.slice(0, 50)})
                            </option>
                        ))}
                    </select>
                </div>

                {/* OEM Dispatch & Tracking */}
                <div className="border border-border-color rounded-xl p-4 space-y-3 bg-bg-secondary">
                    <h3 className="text-sm font-bold text-text-primary">OEM / Distributor Dispatch Details</h3>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Supplier / Distributor</label>
                            <select
                                value={supplierId}
                                onChange={e => handleSupplierChange(e.target.value)}
                                className="form-input w-full"
                            >
                                <option value="">Select supplier (optional)...</option>
                                {suppliers.map(s => (
                                    <option key={s.id} value={s.id}>{s.name}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">OEM / Company Name</label>
                            <input
                                type="text"
                                value={companyName}
                                onChange={e => setCompanyName(e.target.value)}
                                placeholder="e.g. Exide Industries / Amaron"
                                className="form-input w-full"
                            />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">OEM Ticket / Claim Number</label>
                            <input
                                type="text"
                                value={oemTicketNumber}
                                onChange={e => setOemTicketNumber(e.target.value)}
                                placeholder="e.g. EXD-2026-9941"
                                className="form-input w-full font-mono"
                            />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">OEM Approval Outcome</label>
                            <select
                                value={approvalOutcome}
                                onChange={e => setApprovalOutcome(e.target.value as OemApprovalOutcome)}
                                className="form-input w-full"
                            >
                                <option value="Pending">Pending</option>
                                <option value="Approved - Replacement">Approved - Replacement</option>
                                <option value="Approved - Credit Note">Approved - Credit Note</option>
                                <option value="Rejected">Rejected</option>
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Sent Date</label>
                            <input
                                type="date"
                                value={sentDate}
                                onChange={e => setSentDate(e.target.value)}
                                className="form-input w-full"
                            />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Received Date</label>
                            <input
                                type="date"
                                value={receivedDate}
                                onChange={e => setReceivedDate(e.target.value)}
                                className="form-input w-full"
                            />
                        </div>
                        <div className="md:col-span-2">
                            <label className="block text-xs text-text-muted mb-1">OEM Remarks</label>
                            <textarea
                                value={oemRemarks}
                                onChange={e => setOemRemarks(e.target.value)}
                                rows={2}
                                placeholder="Inspection findings, approval reference, or rejection reason..."
                                className="form-input w-full"
                            />
                        </div>
                        <div className="md:col-span-2">
                            <label className="block text-xs text-text-muted mb-1">Internal Shop Notes</label>
                            <textarea
                                value={notes}
                                onChange={e => setNotes(e.target.value)}
                                rows={2}
                                placeholder="Optional counter notes..."
                                className="form-input w-full"
                            />
                        </div>
                    </div>
                </div>
            </div>

            <ModalFooter>
                <button
                    type="button"
                    disabled={busy || (!duplicateCheck.allowed && !activeClaim)}
                    onClick={handleDownloadPdf}
                    className="btn-secondary disabled:opacity-50"
                >
                    <IconDownload className="h-4 w-4" /> Download Claim PDF
                </button>
                <div className="flex gap-3 ml-auto">
                    <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                    <button
                        type="button"
                        disabled={busy || (!duplicateCheck.allowed && !activeClaim)}
                        onClick={handleSave}
                        className="btn-primary disabled:opacity-50"
                    >
                        {activeClaim ? 'Save Claim Changes' : 'Create RMA Claim'}
                    </button>
                </div>
            </ModalFooter>
        </Modal>
    );
};
