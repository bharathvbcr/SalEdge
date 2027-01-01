import React, { useState, useMemo } from 'react';
import { PaymentVoucher, WarrantyClaim } from '../../types.ts';
import { useAppData } from '../../context/AppDataContext.tsx';
import { useMasterData } from '../../context/MasterDataContext.tsx';
import { useConfig } from '../../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from '../Modal.tsx';
import { DraftRestoreBanner } from '../DraftRestoreBanner.tsx';
import { useModalDraft } from '../../hooks/useModalDraft.ts';
import { computeRecordVersion } from '../../utils/modalDraft.ts';
import { useAsyncAction } from '../../hooks/useAsyncAction.ts';

interface OemReconciliationModalProps {
    claim: WarrantyClaim;
    onClose: () => void;
}

type SettlementTab = 'stock' | 'credit' | 'reject';

export const OemReconciliationModal: React.FC<OemReconciliationModalProps> = ({ claim, onClose }) => {
    const { busy, run } = useAsyncAction();
    const { inventory, reconcileOemReplacementStock, reconcileOemCreditNote, updateWarrantyClaim } = useAppData();
    const { productTypes, suppliers } = useMasterData();
    const { config, defaultFirm } = useConfig();

    const activeFirm = defaultFirm ?? config.firms[0];
    const currency = activeFirm?.financials.currencySymbol || '₹';

    const originalInv = useMemo(
        () => inventory.find(i => (i.serialNumber || '').toLowerCase() === (claim.originalSerialNumber || '').toLowerCase()),
        [inventory, claim.originalSerialNumber]
    );

    const [tab, setTab] = useState<SettlementTab>('stock');
    const [receivedDate, setReceivedDate] = useState(
        claim.receivedDate ? claim.receivedDate.split('T')[0] : new Date().toISOString().split('T')[0]
    );
    const [oemRemarks, setOemRemarks] = useState(claim.oemRemarks ?? '');

    // Stock restock fields
    const [incomingSerial, setIncomingSerial] = useState('');
    const [productTypeId, setProductTypeId] = useState(
        claim.productTypeId ?? originalInv?.productTypeId ?? productTypes[0]?.id ?? ''
    );
    const [purchasePrice, setPurchasePrice] = useState<number>(originalInv?.purchasePrice ?? 0);
    const [mrp, setMrp] = useState<number>(originalInv?.mrp ?? claim.proRata?.basisPrice ?? 0);
    const [stockRefNumber, setStockRefNumber] = useState(claim.oemTicketNumber ?? '');

    // Credit note fields
    const [supplierId, setSupplierId] = useState(claim.supplierId ?? '');
    const [supplierName, setSupplierName] = useState(() => {
        if (claim.companyName) return claim.companyName;
        return suppliers.find(s => s.id === claim.supplierId)?.name ?? '';
    });
    const [creditNoteNumber, setCreditNoteNumber] = useState(claim.oemTicketNumber ?? '');
    const [creditAmount, setCreditAmount] = useState<number>(originalInv?.purchasePrice ?? 0);
    const [creditMethod, setCreditMethod] = useState<PaymentVoucher['method']>('Bank Transfer');

    const draftPayload = useMemo(() => ({
        tab,
        receivedDate,
        oemRemarks,
        incomingSerial,
        productTypeId,
        purchasePrice,
        mrp,
        stockRefNumber,
        supplierId,
        supplierName,
        creditNoteNumber,
        creditAmount,
        creditMethod,
    }), [
        tab, receivedDate, oemRemarks, incomingSerial, productTypeId, purchasePrice,
        mrp, stockRefNumber, supplierId, supplierName, creditNoteNumber, creditAmount, creditMethod,
    ]);

    const [initialSerialized] = useState<string>(() => JSON.stringify(draftPayload));
    const isDirty = useMemo(() => JSON.stringify(draftPayload) !== initialSerialized, [draftPayload, initialSerialized]);
    const recordVersion = useMemo(() => computeRecordVersion(claim), [claim]);

    const {
        hasDraft,
        savedAt: draftSavedAt,
        isStale: isDraftStale,
        staleReason: draftStaleReason,
        restoreDraft,
        discardDraft,
        clearDraft,
    } = useModalDraft({
        modalId: 'oem-reconciliation',
        entityId: claim.id,
        firmId: activeFirm?.id,
        data: draftPayload,
        isDirty,
        recordVersion,
    });

    const handleRestoreDraft = () => {
        const d = restoreDraft();
        if (!d) return;
        setTab(d.tab);
        setReceivedDate(d.receivedDate);
        setOemRemarks(d.oemRemarks);
        setIncomingSerial(d.incomingSerial);
        setProductTypeId(d.productTypeId);
        setPurchasePrice(d.purchasePrice);
        setMrp(d.mrp);
        setStockRefNumber(d.stockRefNumber);
        setSupplierId(d.supplierId);
        setSupplierName(d.supplierName);
        setCreditNoteNumber(d.creditNoteNumber);
        setCreditAmount(d.creditAmount);
        setCreditMethod(d.creditMethod);
    };

    const handleSubmit = () => run(async () => {
        const isoReceived = (receivedDate ? new Date(receivedDate) : new Date()).toISOString();
        if (tab === 'stock') {
            const res = await reconcileOemReplacementStock({
                claimId: claim.id,
                incomingSerialNumber: incomingSerial,
                productTypeId,
                supplierId: supplierId || claim.supplierId,
                purchasePrice,
                mrp,
                receivedDate: isoReceived,
                oemRemarks: oemRemarks.trim() || undefined,
                referenceNumber: stockRefNumber.trim() || undefined,
            });
            if (res.ok) {
                clearDraft();
                onClose();
            }
        } else if (tab === 'credit') {
            const res = await reconcileOemCreditNote({
                claimId: claim.id,
                amount: creditAmount,
                creditNoteNumber,
                supplierId: supplierId || claim.supplierId,
                supplierName: supplierName.trim() || 'OEM Supplier',
                method: creditMethod,
                receivedDate: isoReceived,
                oemRemarks: oemRemarks.trim() || undefined,
                firmId: activeFirm?.id,
            });
            if (res.ok) {
                clearDraft();
                onClose();
            }
        } else {
            const res = await updateWarrantyClaim({
                ...claim,
                status: 'OEM Rejected',
                approvalOutcome: 'Rejected',
                receivedDate: isoReceived,
                oemRemarks: oemRemarks.trim() || 'Rejected by OEM',
            });
            if (res.ok) {
                clearDraft();
                onClose();
            }
        }
    });

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel={`Reconcile OEM Claim ${claim.id}`}
            isDirty={isDirty}
            dirtyTitle="Discard OEM Reconciliation?"
            dirtyMessage="You have unsaved OEM settlement details. Closing will discard them."
            onDiscard={clearDraft}
        >
            <ModalHeader
                title={`OEM Settlement: ${claim.id}`}
                subtitle={`${claim.productName} · Failed SN: ${claim.originalSerialNumber}`}
                onClose={onClose}
            />

            <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
                {hasDraft && (
                    <DraftRestoreBanner
                        savedAt={draftSavedAt}
                        isStale={isDraftStale}
                        staleReason={draftStaleReason}
                        onRestore={handleRestoreDraft}
                        onDiscard={discardDraft}
                    />
                )}
                <div className="grid grid-cols-3 gap-2">
                    <button
                        type="button"
                        onClick={() => setTab('stock')}
                        className={`px-3 py-2 rounded-lg text-xs font-bold border transition-colors ${
                            tab === 'stock' ? 'bg-brand-red text-white border-brand-red' : 'bg-bg-secondary border-border-color text-text-primary'
                        }`}
                    >
                        Restock OEM Battery
                    </button>
                    <button
                        type="button"
                        onClick={() => setTab('credit')}
                        className={`px-3 py-2 rounded-lg text-xs font-bold border transition-colors ${
                            tab === 'credit' ? 'bg-brand-red text-white border-brand-red' : 'bg-bg-secondary border-border-color text-text-primary'
                        }`}
                    >
                        Log Supplier Credit Note
                    </button>
                    <button
                        type="button"
                        onClick={() => setTab('reject')}
                        className={`px-3 py-2 rounded-lg text-xs font-bold border transition-colors ${
                            tab === 'reject' ? 'bg-status-red-bg text-status-red-text border-red-400' : 'bg-bg-secondary border-border-color text-text-primary'
                        }`}
                    >
                        Mark OEM Rejected
                    </button>
                </div>

                {tab === 'stock' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div className="md:col-span-2">
                            <label className="block text-xs text-text-muted mb-1">Incoming Replacement Serial Number *</label>
                            <input
                                type="text"
                                value={incomingSerial}
                                onChange={e => setIncomingSerial(e.target.value)}
                                placeholder="Scan or enter new battery serial from OEM..."
                                className="form-input w-full font-mono"
                            />
                        </div>
                        <div className="md:col-span-2">
                            <label className="block text-xs text-text-muted mb-1">Product Model</label>
                            <select
                                value={productTypeId}
                                onChange={e => setProductTypeId(e.target.value)}
                                className="form-input w-full"
                            >
                                {productTypes.map(pt => (
                                    <option key={pt.id} value={pt.id}>
                                        {pt.brandName} {pt.name} ({pt.specifications.capacity})
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Dealer Cost ({currency})</label>
                            <input type="number" min={0} value={purchasePrice} onChange={e => setPurchasePrice(Number(e.target.value) || 0)} className="form-input w-full" />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">MRP ({currency})</label>
                            <input type="number" min={0} value={mrp} onChange={e => setMrp(Number(e.target.value) || 0)} className="form-input w-full" />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Received Date</label>
                            <input type="date" value={receivedDate} onChange={e => setReceivedDate(e.target.value)} className="form-input w-full" />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">OEM Challan / Ref No.</label>
                            <input type="text" value={stockRefNumber} onChange={e => setStockRefNumber(e.target.value)} placeholder="Optional reference" className="form-input w-full font-mono" />
                        </div>
                    </div>
                )}

                {tab === 'credit' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Supplier</label>
                            <select
                                value={supplierId}
                                onChange={e => {
                                    setSupplierId(e.target.value);
                                    const sup = suppliers.find(s => s.id === e.target.value);
                                    if (sup) setSupplierName(sup.name);
                                }}
                                className="form-input w-full"
                            >
                                <option value="">Select supplier...</option>
                                {suppliers.map(s => (
                                    <option key={s.id} value={s.id}>{s.name}</option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Supplier / OEM Name *</label>
                            <input type="text" value={supplierName} onChange={e => setSupplierName(e.target.value)} className="form-input w-full" />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Credit Note Number *</label>
                            <input type="text" value={creditNoteNumber} onChange={e => setCreditNoteNumber(e.target.value)} placeholder="e.g. CN-2026-441" className="form-input w-full font-mono" />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Credit Amount ({currency}) *</label>
                            <input type="number" min={1} value={creditAmount} onChange={e => setCreditAmount(Number(e.target.value) || 0)} className="form-input w-full" />
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Settlement Method</label>
                            <select value={creditMethod} onChange={e => setCreditMethod(e.target.value as PaymentVoucher['method'])} className="form-input w-full">
                                <option value="Bank Transfer">Bank Transfer</option>
                                <option value="UPI">UPI</option>
                                <option value="Cash">Cash</option>
                                <option value="Card">Card</option>
                            </select>
                        </div>
                        <div>
                            <label className="block text-xs text-text-muted mb-1">Received Date</label>
                            <input type="date" value={receivedDate} onChange={e => setReceivedDate(e.target.value)} className="form-input w-full" />
                        </div>
                    </div>
                )}

                {tab === 'reject' && (
                    <div>
                        <label className="block text-xs text-text-muted mb-1">Decision / Received Date</label>
                        <input type="date" value={receivedDate} onChange={e => setReceivedDate(e.target.value)} className="form-input w-full" />
                    </div>
                )}

                <div>
                    <label className="block text-xs text-text-muted mb-1">OEM Remarks</label>
                    <textarea
                        value={oemRemarks}
                        onChange={e => setOemRemarks(e.target.value)}
                        rows={2}
                        placeholder="OEM inspection notes or credit note remarks..."
                        className="form-input w-full"
                    />
                </div>
            </div>

            <ModalFooter>
                <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                <button
                    type="button"
                    disabled={
                        busy ||
                        (tab === 'stock' && (!incomingSerial.trim() || !productTypeId)) ||
                        (tab === 'credit' && (!(creditAmount > 0) || !supplierName.trim()))
                    }
                    onClick={handleSubmit}
                    className="btn-primary disabled:opacity-50"
                >
                    {tab === 'stock'
                        ? 'Restock Battery & Settle Claim'
                        : tab === 'credit'
                            ? 'Create Credit Voucher & Settle Claim'
                            : 'Mark OEM Rejected'}
                </button>
            </ModalFooter>
        </Modal>
    );
};
