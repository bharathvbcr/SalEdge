import React, { useState, useMemo, useCallback } from 'react';
import { Page, WarrantyClaim, WarrantyClaimStatus, WarrantyLog } from '../types.ts';
import { useAppData } from '../context/AppDataContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { EmptyState } from './EmptyState.tsx';
import { IconShieldCheck, IconDownload, IconAlertTriangle } from './icons.tsx';
import { getWarrantyStatus, searchWarrantyLogs } from '../utils/warrantyLookup.ts';
import { canStartWarrantyClaim } from '../utils/warrantyClaims.ts';
import { generateRmaClaimPdf } from '../utils/warrantyClaimPdf.ts';
import { PageHeader } from './PageHeader.tsx';
import { SearchInput } from './SearchInput.tsx';
import {
    consumeOpenWarrantyClaimRequest,
    consumeWarrantySearchRequest,
    requestViewReceipt,
} from '../utils/pageActions.ts';
import { usePageIntent } from '../hooks/usePageIntent.ts';
import { WarrantyClaimModal } from './warranty/WarrantyClaimModal.tsx';
import { OemReconciliationModal } from './warranty/OemReconciliationModal.tsx';

type WarrantyTab = 'registry' | 'claims' | 'oem';
type WarrantyStatusFilter = 'all' | 'guarantee' | 'warranty' | 'replaced' | 'expired';
type ClaimStatusFilter = 'all' | 'active' | 'swapped' | 'dispatched' | 'settled';

interface WarrantyPageProps {
    onNavigate?: (page: Page) => void;
}

const claimStatusPillClass = (status: WarrantyClaimStatus): string => {
    switch (status) {
        case 'Settled':
        case 'OEM Approved':
            return 'bg-status-green-bg text-status-green-text';
        case 'Swapped':
        case 'Dispatched to OEM':
            return 'bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200';
        case 'OEM Rejected':
            return 'bg-status-red-bg text-status-red-text';
        case 'Closed':
            return 'bg-bg-tertiary text-text-muted';
        default:
            return 'bg-status-yellow-bg text-status-yellow-text';
    }
};

export const WarrantyPage: React.FC<WarrantyPageProps> = ({ onNavigate }) => {
    const { warrantyLogs, warrantyClaims, serviceJobs, updateWarrantyClaim } = useAppData();
    const { suppliers } = useMasterData();
    const { userRole } = useAuth();
    const { config, defaultFirm } = useConfig();

    const isAdmin = userRole === 'admin';
    const activeFirm = defaultFirm ?? config.firms[0];
    const currency = activeFirm?.financials.currencySymbol || '₹';

    const [activeTab, setActiveTab] = useState<WarrantyTab>('registry');
    const [searchQuery, setSearchQuery] = useState('');
    const [statusFilter, setStatusFilter] = useState<WarrantyStatusFilter>('all');
    const [claimFilter, setClaimFilter] = useState<ClaimStatusFilter>('all');
    const [oemSupplierFilter, setOemSupplierFilter] = useState('');
    const [oemOnlyOpen, setOemOnlyOpen] = useState(true);

    const [modalState, setModalState] = useState<{ log: WarrantyLog; claim?: WarrantyClaim } | null>(null);
    const [reconcileClaim, setReconcileClaim] = useState<WarrantyClaim | null>(null);
    const [duplicateNotice, setDuplicateNotice] = useState<{ message: string; existingClaimId?: string } | null>(null);

    const openClaimById = useCallback((claimId: string) => {
        const claim = warrantyClaims.find(c => c.id === claimId);
        if (!claim) return;
        const log = warrantyLogs.find(w => w.id === claim.warrantyLogId);
        if (log) {
            setDuplicateNotice(null);
            setModalState({ log, claim });
        }
    }, [warrantyClaims, warrantyLogs]);

    const applyWarrantyIntent = useCallback(() => {
        const prefill = consumeWarrantySearchRequest();
        if (prefill) {
            setActiveTab('registry');
            setSearchQuery(prefill.query);
        }
        const claimIntent = consumeOpenWarrantyClaimRequest();
        if (claimIntent) {
            if (claimIntent.claimId) {
                openClaimById(claimIntent.claimId);
            } else if (claimIntent.warrantyLogId) {
                const log = warrantyLogs.find(w => w.id === claimIntent.warrantyLogId);
                if (log) {
                    const existing = warrantyClaims.find(
                        c => c.warrantyLogId === log.id && c.status !== 'Closed' && c.status !== 'OEM Rejected'
                    );
                    setModalState({ log, claim: existing });
                }
            } else if (claimIntent.serialNumber) {
                setSearchQuery(claimIntent.serialNumber);
            }
        }
    }, [openClaimById, warrantyLogs, warrantyClaims]);

    usePageIntent(applyWarrantyIntent);

    const filteredLogs = useMemo(() => {
        let logs = searchWarrantyLogs(searchQuery, warrantyLogs);
        if (statusFilter !== 'all') {
            logs = logs.filter(log => getWarrantyStatus(log).phase === statusFilter);
        }
        return logs;
    }, [warrantyLogs, searchQuery, statusFilter]);

    const filteredClaims = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return [...warrantyClaims]
            .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
            .filter(c => {
                if (claimFilter === 'active' && (c.status === 'Settled' || c.status === 'Closed' || c.status === 'OEM Rejected')) return false;
                if (claimFilter === 'swapped' && !c.replacementSerialNumber) return false;
                if (claimFilter === 'dispatched' && c.status !== 'Dispatched to OEM') return false;
                if (claimFilter === 'settled' && c.status !== 'Settled' && c.status !== 'Closed') return false;
                if (!q) return true;
                return (
                    c.id.toLowerCase().includes(q) ||
                    c.originalSerialNumber.toLowerCase().includes(q) ||
                    (c.replacementSerialNumber?.toLowerCase().includes(q) ?? false) ||
                    c.customerName.toLowerCase().includes(q) ||
                    c.customerPhone.includes(q) ||
                    c.productName.toLowerCase().includes(q) ||
                    (c.oemTicketNumber?.toLowerCase().includes(q) ?? false) ||
                    (c.companyName?.toLowerCase().includes(q) ?? false)
                );
            });
    }, [warrantyClaims, claimFilter, searchQuery]);

    const oemLedgerClaims = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return [...warrantyClaims]
            .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
            .filter(c => {
                if (oemOnlyOpen && (c.status === 'Settled' || c.status === 'Closed')) return false;
                if (oemSupplierFilter && c.supplierId !== oemSupplierFilter && c.companyName !== oemSupplierFilter) return false;
                if (!q) return true;
                return (
                    c.id.toLowerCase().includes(q) ||
                    c.originalSerialNumber.toLowerCase().includes(q) ||
                    (c.oemTicketNumber?.toLowerCase().includes(q) ?? false) ||
                    (c.companyName?.toLowerCase().includes(q) ?? false) ||
                    c.productName.toLowerCase().includes(q)
                );
            });
    }, [warrantyClaims, oemOnlyOpen, oemSupplierFilter, searchQuery]);

    const oemStats = useMemo(() => {
        let pendingDispatch = 0;
        let dispatched = 0;
        let settledStock = 0;
        let settledCredit = 0;
        let creditTotal = 0;
        for (const c of warrantyClaims) {
            if (c.status === 'Settled') {
                if (c.settlement?.type === 'OEM Stock Replacement') settledStock += 1;
                if (c.settlement?.type === 'Supplier Credit Note') {
                    settledCredit += 1;
                    creditTotal += c.settlement.amount || 0;
                }
            } else if (c.status === 'Dispatched to OEM') {
                dispatched += 1;
            } else if (c.status !== 'Closed' && c.status !== 'OEM Rejected') {
                pendingDispatch += 1;
            }
        }
        return { pendingDispatch, dispatched, settledStock, settledCredit, creditTotal };
    }, [warrantyClaims]);

    const handleStartClaimClick = (log: WarrantyLog) => {
        const check = canStartWarrantyClaim(log, warrantyClaims);
        if (!check.allowed) {
            setDuplicateNotice({
                message: check.reason || `Serial ${log.serialNumber} already has an active or completed claim.`,
                existingClaimId: check.existingClaimId,
            });
            return;
        }
        setDuplicateNotice(null);
        setModalState({ log });
    };

    const handleViewInvoice = (transactionId: string) => {
        requestViewReceipt(transactionId);
        onNavigate?.('Sales');
    };

    const handleDownloadClaimPdf = (claim: WarrantyClaim) => {
        if (!activeFirm) return;
        const log = warrantyLogs.find(w => w.id === claim.warrantyLogId);
        const job = claim.linkedServiceJobId ? serviceJobs.find(j => j.id === claim.linkedServiceJobId) : undefined;
        generateRmaClaimPdf(claim, log, activeFirm, job);
        updateWarrantyClaim({ ...claim, claimDocumentGeneratedAt: new Date().toISOString() });
    };

    const statusFilters: { id: WarrantyStatusFilter; label: string }[] = [
        { id: 'all', label: 'All' },
        { id: 'guarantee', label: 'In Guarantee' },
        { id: 'warranty', label: 'In Warranty' },
        { id: 'replaced', label: 'Replaced' },
        { id: 'expired', label: 'Expired' },
    ];

    const openClaimsCount = warrantyClaims.filter(c => c.status !== 'Settled' && c.status !== 'Closed' && c.status !== 'OEM Rejected').length;

    return (
        <div className="page-shell">
            <PageHeader
                title="Warranty & RMA Hub"
                subtitle="Serial lookup, counter swaps, pro-rata claims, and OEM settlement tracking"
            >
                <SearchInput
                    value={searchQuery}
                    onChange={setSearchQuery}
                    placeholder="Search serial, customer, ticket, OEM..."
                    className="md:w-80"
                />
            </PageHeader>

            {/* Top Hub Tabs */}
            <div className="flex flex-wrap items-center gap-2 mb-4 border-b border-border-color pb-3">
                <button
                    type="button"
                    onClick={() => setActiveTab('registry')}
                    className={`filter-pill ${activeTab === 'registry' ? 'active' : ''}`}
                >
                    Warranty Registry ({warrantyLogs.length})
                </button>
                <button
                    type="button"
                    onClick={() => setActiveTab('claims')}
                    className={`filter-pill ${activeTab === 'claims' ? 'active' : ''}`}
                >
                    RMA Claims ({openClaimsCount} active)
                </button>
                {isAdmin && (
                    <button
                        type="button"
                        onClick={() => setActiveTab('oem')}
                        className={`filter-pill ${activeTab === 'oem' ? 'active' : ''}`}
                    >
                        OEM Reconciliation Ledger
                    </button>
                )}
            </div>

            {duplicateNotice && (
                <div className="mb-4 p-4 rounded-xl bg-status-red-bg border border-red-300 dark:border-red-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5 text-status-red-text">
                        <IconAlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                        <div>
                            <p className="font-bold text-sm">Duplicate Claim Blocked</p>
                            <p className="text-xs mt-0.5">{duplicateNotice.message}</p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        {duplicateNotice.existingClaimId && (
                            <button
                                type="button"
                                onClick={() => openClaimById(duplicateNotice.existingClaimId!)}
                                className="btn-primary btn-sm"
                            >
                                View Existing Claim ({duplicateNotice.existingClaimId})
                            </button>
                        )}
                        <button type="button" onClick={() => setDuplicateNotice(null)} className="btn-secondary btn-sm">
                            Dismiss
                        </button>
                    </div>
                </div>
            )}

            {/* TAB 1: WARRANTY REGISTRY */}
            {activeTab === 'registry' && (
                <>
                    <div className="toolbar mb-4">
                        {statusFilters.map(f => (
                            <button
                                key={f.id}
                                type="button"
                                onClick={() => setStatusFilter(f.id)}
                                className={`filter-pill ${statusFilter === f.id ? 'active' : ''}`}
                            >
                                {f.label}
                            </button>
                        ))}
                    </div>

                    <div className="card-section-padded">
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm text-left text-text-secondary">
                                <thead className="text-xs text-text-primary uppercase bg-bg-tertiary sticky top-0 z-10">
                                    <tr>
                                        <th scope="col" className="px-4 py-3">Serial Number</th>
                                        <th scope="col" className="px-4 py-3">Product & Vehicle</th>
                                        <th scope="col" className="px-4 py-3">Customer</th>
                                        <th scope="col" className="px-4 py-3">Coverage Window</th>
                                        <th scope="col" className="px-4 py-3 text-center">Coverage</th>
                                        <th scope="col" className="px-4 py-3 text-center">Claim State</th>
                                        <th scope="col" className="px-4 py-3 text-right">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredLogs.length > 0 ? filteredLogs.map(log => {
                                        const status = getWarrantyStatus(log);
                                        const linkedClaim = (log.activeClaimId
                                            ? warrantyClaims.find(c => c.id === log.activeClaimId)
                                            : undefined) ?? warrantyClaims.find(
                                                c => c.warrantyLogId === log.id && c.status !== 'Closed' && c.status !== 'OEM Rejected'
                                            );
                                        const isBlocked = log.claimStatus === 'Replaced' || log.claimStatus === 'Active' || log.claimStatus === 'Voided' || Boolean(linkedClaim);

                                        return (
                                            <tr key={log.id} className="bg-bg-secondary border-b border-border-color hover:bg-bg-tertiary">
                                                <td className="px-4 py-3">
                                                    <div className="font-mono font-semibold text-text-primary">{log.serialNumber}</div>
                                                    {log.parentWarrantyLogId && (
                                                        <span className="inline-block mt-1 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200">
                                                            Carried-Over Replacement
                                                        </span>
                                                    )}
                                                    {log.replacedBySerialNumber && (
                                                        <div className="text-[11px] font-mono text-purple-700 dark:text-purple-300 mt-1">
                                                            → Replaced by {log.replacedBySerialNumber}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3">
                                                    <div className="font-medium text-text-primary">{log.productName}</div>
                                                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                                        {log.saleCategory && (
                                                            <span className="px-2 py-0.5 bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200 text-[11px] rounded-full">{log.saleCategory}</span>
                                                        )}
                                                        {(log.vehicleModel || log.vehicleNumber) && (
                                                            <span className="text-xs text-text-muted">{[log.vehicleModel, log.vehicleNumber].filter(Boolean).join(' · ')}</span>
                                                        )}
                                                    </div>
                                                </td>
                                                <td className="px-4 py-3">
                                                    <div className="font-medium text-text-primary">{log.customerName}</div>
                                                    <div className="text-xs text-text-muted">{log.customerPhone}</div>
                                                </td>
                                                <td className="px-4 py-3 text-xs space-y-0.5">
                                                    <div>Sold: <span className="font-medium text-text-primary">{new Date(log.saleDate).toLocaleDateString('en-IN')}</span></div>
                                                    <div>Guarantee: <span className="font-medium text-text-primary">{new Date(log.guaranteeEndDate).toLocaleDateString('en-IN')}</span></div>
                                                    <div>Warranty: <span className="font-medium text-text-primary">{new Date(log.warrantyEndDate).toLocaleDateString('en-IN')}</span></div>
                                                </td>
                                                <td className="px-4 py-3 text-center">
                                                    <span className={`inline-block whitespace-nowrap px-2.5 py-1 text-xs font-bold rounded-full ${status.className}`}>
                                                        {status.text}
                                                    </span>
                                                </td>
                                                <td className="px-4 py-3 text-center">
                                                    {linkedClaim ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => setModalState({ log, claim: linkedClaim })}
                                                            className={`inline-block whitespace-nowrap px-2.5 py-1 text-xs font-bold rounded-full hover:opacity-80 ${claimStatusPillClass(linkedClaim.status)}`}
                                                        >
                                                            {linkedClaim.status}
                                                        </button>
                                                    ) : (
                                                        <span className="text-xs text-text-muted">No Claim</span>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 text-right">
                                                    <div className="flex items-center justify-end gap-1.5 flex-wrap">
                                                        {linkedClaim ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => setModalState({ log, claim: linkedClaim })}
                                                                className="btn-secondary btn-sm"
                                                            >
                                                                View Claim
                                                            </button>
                                                        ) : (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleStartClaimClick(log)}
                                                                className={isBlocked ? 'btn-secondary btn-sm' : 'btn-primary btn-sm'}
                                                            >
                                                                Start Claim
                                                            </button>
                                                        )}
                                                        {onNavigate && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleViewInvoice(log.transactionId)}
                                                                className="btn-secondary btn-sm"
                                                            >
                                                                Invoice
                                                            </button>
                                                        )}
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }) : (
                                        <tr>
                                            <td colSpan={7}>
                                                <EmptyState
                                                    icon={<IconShieldCheck />}
                                                    title="No Warranty Records Found"
                                                    message="Warranty logs are created automatically when you sell an item with a serial number."
                                                />
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </>
            )}

            {/* TAB 2: RMA CLAIMS HUB */}
            {activeTab === 'claims' && (
                <>
                    <div className="toolbar mb-4">
                        {(
                            [
                                { id: 'all', label: 'All Claims' },
                                { id: 'active', label: 'Open / Pending' },
                                { id: 'swapped', label: 'Swapped' },
                                { id: 'dispatched', label: 'Dispatched to OEM' },
                                { id: 'settled', label: 'Settled / Closed' },
                            ] as { id: ClaimStatusFilter; label: string }[]
                        ).map(f => (
                            <button
                                key={f.id}
                                type="button"
                                onClick={() => setClaimFilter(f.id)}
                                className={`filter-pill ${claimFilter === f.id ? 'active' : ''}`}
                            >
                                {f.label}
                            </button>
                        ))}
                    </div>

                    <div className="card-section-padded">
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm text-left text-text-secondary">
                                <thead className="text-xs text-text-primary uppercase bg-bg-tertiary sticky top-0 z-10">
                                    <tr>
                                        <th scope="col" className="px-4 py-3">Claim / Type</th>
                                        <th scope="col" className="px-4 py-3">Serials & Product</th>
                                        <th scope="col" className="px-4 py-3">Customer</th>
                                        <th scope="col" className="px-4 py-3">OEM / Ticket</th>
                                        <th scope="col" className="px-4 py-3 text-center">Status</th>
                                        <th scope="col" className="px-4 py-3 text-right">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredClaims.length > 0 ? filteredClaims.map(claim => {
                                        const log = warrantyLogs.find(w => w.id === claim.warrantyLogId);
                                        return (
                                            <tr key={claim.id} className="bg-bg-secondary border-b border-border-color hover:bg-bg-tertiary">
                                                <td className="px-4 py-3">
                                                    <div className="font-mono font-bold text-text-primary text-xs">{claim.id}</div>
                                                    <span className={`inline-block mt-1 px-2 py-0.5 text-[11px] font-semibold rounded-full ${
                                                        claim.claimType === 'Free Replacement'
                                                            ? 'bg-status-green-bg text-status-green-text'
                                                            : 'bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200'
                                                    }`}>
                                                        {claim.claimType}
                                                    </span>
                                                    {claim.proRata && (
                                                        <div className="text-[11px] text-text-muted mt-0.5">
                                                            Payable: {currency}{claim.proRata.customerPayable.toLocaleString('en-IN')} ({claim.proRata.discountPercent}% off)
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3">
                                                    <div className="font-medium text-text-primary">{claim.productName}</div>
                                                    <div className="text-xs font-mono text-text-muted">Failed: {claim.originalSerialNumber}</div>
                                                    {claim.replacementSerialNumber && (
                                                        <div className="text-xs font-mono text-status-green-text font-semibold">
                                                            Replacement: {claim.replacementSerialNumber}
                                                        </div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3">
                                                    <div className="font-medium text-text-primary">{claim.customerName}</div>
                                                    <div className="text-xs text-text-muted">{claim.customerPhone}</div>
                                                </td>
                                                <td className="px-4 py-3 text-xs space-y-0.5">
                                                    <div className="font-medium text-text-primary">{claim.companyName || '—'}</div>
                                                    {claim.oemTicketNumber && <div className="font-mono text-text-muted">#{claim.oemTicketNumber}</div>}
                                                    {claim.sentDate && <div>Sent: {new Date(claim.sentDate).toLocaleDateString('en-IN')}</div>}
                                                    {claim.receivedDate && <div>Recvd: {new Date(claim.receivedDate).toLocaleDateString('en-IN')}</div>}
                                                </td>
                                                <td className="px-4 py-3 text-center">
                                                    <span className={`inline-block whitespace-nowrap px-2.5 py-1 text-xs font-bold rounded-full ${claimStatusPillClass(claim.status)}`}>
                                                        {claim.status}
                                                    </span>
                                                    {claim.settlementReference && (
                                                        <div className="text-[11px] font-mono text-text-muted mt-1">{claim.settlementReference}</div>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 text-right">
                                                    <div className="flex items-center justify-end gap-1.5 flex-wrap">
                                                        {log && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setModalState({ log, claim })}
                                                                className="btn-secondary btn-sm"
                                                            >
                                                                Manage
                                                            </button>
                                                        )}
                                                        {isAdmin && !claim.settlement && claim.status !== 'Closed' && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setReconcileClaim(claim)}
                                                                className="btn-primary btn-sm"
                                                            >
                                                                Reconcile
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            onClick={() => handleDownloadClaimPdf(claim)}
                                                            className="btn-secondary btn-sm"
                                                            aria-label={`Download PDF for ${claim.id}`}
                                                        >
                                                            <IconDownload className="h-3.5 w-3.5" />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }) : (
                                        <tr>
                                            <td colSpan={6}>
                                                <EmptyState
                                                    icon={<IconShieldCheck />}
                                                    title="No RMA Claims Yet"
                                                    message="Start a free replacement or pro-rata claim directly from the Warranty Registry tab."
                                                />
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </>
            )}

            {/* TAB 3: OEM RECONCILIATION LEDGER (ADMIN ONLY) */}
            {activeTab === 'oem' && isAdmin && (
                <div className="space-y-4">
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                        <div className="card-section-padded">
                            <p className="text-xs font-semibold uppercase text-text-muted">Pending Dispatch</p>
                            <p className="text-2xl font-bold text-text-primary mt-1">{oemStats.pendingDispatch}</p>
                        </div>
                        <div className="card-section-padded">
                            <p className="text-xs font-semibold uppercase text-text-muted">Dispatched to OEM</p>
                            <p className="text-2xl font-bold text-blue-600 dark:text-blue-400 mt-1">{oemStats.dispatched}</p>
                        </div>
                        <div className="card-section-padded">
                            <p className="text-xs font-semibold uppercase text-text-muted">Settled via Stock</p>
                            <p className="text-2xl font-bold text-status-green-text mt-1">{oemStats.settledStock}</p>
                        </div>
                        <div className="card-section-padded">
                            <p className="text-xs font-semibold uppercase text-text-muted">Credit Notes Recovered</p>
                            <p className="text-2xl font-bold text-status-green-text mt-1">
                                {currency}{oemStats.creditTotal.toLocaleString('en-IN')}
                            </p>
                            <p className="text-xs text-text-muted">{oemStats.settledCredit} claim(s)</p>
                        </div>
                    </div>

                    <div className="toolbar flex-wrap justify-between">
                        <div className="flex flex-wrap items-center gap-2">
                            <select
                                value={oemSupplierFilter}
                                onChange={e => setOemSupplierFilter(e.target.value)}
                                className="form-input text-sm"
                            >
                                <option value="">All Suppliers / OEMs</option>
                                {suppliers.map(s => (
                                    <option key={s.id} value={s.id}>{s.name}</option>
                                ))}
                            </select>
                            <button
                                type="button"
                                onClick={() => setOemOnlyOpen(true)}
                                className={`filter-pill ${oemOnlyOpen ? 'active' : ''}`}
                            >
                                Open OEM Claims
                            </button>
                            <button
                                type="button"
                                onClick={() => setOemOnlyOpen(false)}
                                className={`filter-pill ${!oemOnlyOpen ? 'active' : ''}`}
                            >
                                All (Incl. Settled)
                            </button>
                        </div>
                    </div>

                    <div className="card-section-padded">
                        <div className="overflow-x-auto">
                            <table className="w-full text-sm text-left text-text-secondary">
                                <thead className="text-xs text-text-primary uppercase bg-bg-tertiary sticky top-0 z-10">
                                    <tr>
                                        <th scope="col" className="px-4 py-3">Supplier / OEM</th>
                                        <th scope="col" className="px-4 py-3">Ticket & Claim</th>
                                        <th scope="col" className="px-4 py-3">Defective Unit</th>
                                        <th scope="col" className="px-4 py-3">Sent / Received</th>
                                        <th scope="col" className="px-4 py-3">Outcome & Settlement</th>
                                        <th scope="col" className="px-4 py-3 text-right">Actions</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {oemLedgerClaims.length > 0 ? oemLedgerClaims.map(claim => {
                                        const log = warrantyLogs.find(w => w.id === claim.warrantyLogId);
                                        const supplierName =
                                            suppliers.find(s => s.id === claim.supplierId)?.name ||
                                            claim.companyName ||
                                            'Unassigned OEM';
                                        return (
                                            <tr key={claim.id} className="bg-bg-secondary border-b border-border-color hover:bg-bg-tertiary">
                                                <td className="px-4 py-3 font-medium text-text-primary">{supplierName}</td>
                                                <td className="px-4 py-3">
                                                    <div className="font-mono text-xs font-bold text-text-primary">{claim.oemTicketNumber || 'No Ticket #'}</div>
                                                    <div className="font-mono text-[11px] text-text-muted">{claim.id} · {claim.claimType}</div>
                                                </td>
                                                <td className="px-4 py-3">
                                                    <div className="font-medium text-text-primary">{claim.productName}</div>
                                                    <div className="text-xs font-mono text-text-muted">SN: {claim.originalSerialNumber}</div>
                                                </td>
                                                <td className="px-4 py-3 text-xs space-y-0.5">
                                                    <div>Sent: {claim.sentDate ? new Date(claim.sentDate).toLocaleDateString('en-IN') : 'Not dispatched'}</div>
                                                    <div>Recvd: {claim.receivedDate ? new Date(claim.receivedDate).toLocaleDateString('en-IN') : 'Pending'}</div>
                                                </td>
                                                <td className="px-4 py-3 text-xs">
                                                    <span className={`px-2 py-0.5 rounded-full font-bold ${claimStatusPillClass(claim.status)}`}>
                                                        {claim.status}
                                                    </span>
                                                    {claim.settlement ? (
                                                        <div className="mt-1 text-text-primary">
                                                            {claim.settlement.type}
                                                            {claim.settlement.restockedSerialNumber && ` (SN: ${claim.settlement.restockedSerialNumber})`}
                                                            {claim.settlement.amount ? ` (${currency}${claim.settlement.amount.toLocaleString('en-IN')})` : ''}
                                                        </div>
                                                    ) : claim.oemRemarks ? (
                                                        <div className="mt-1 text-text-muted truncate max-w-[200px]">{claim.oemRemarks}</div>
                                                    ) : null}
                                                </td>
                                                <td className="px-4 py-3 text-right">
                                                    <div className="flex items-center justify-end gap-1.5 flex-wrap">
                                                        {!claim.settlement && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setReconcileClaim(claim)}
                                                                className="btn-primary btn-sm"
                                                            >
                                                                Settle OEM
                                                            </button>
                                                        )}
                                                        {log && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setModalState({ log, claim })}
                                                                className="btn-secondary btn-sm"
                                                            >
                                                                Details
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            onClick={() => handleDownloadClaimPdf(claim)}
                                                            className="btn-secondary btn-sm"
                                                            aria-label={`Download PDF for ${claim.id}`}
                                                        >
                                                            <IconDownload className="h-3.5 w-3.5" />
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        );
                                    }) : (
                                        <tr>
                                            <td colSpan={6}>
                                                <EmptyState
                                                    icon={<IconShieldCheck />}
                                                    title="No OEM Claims Matching Filter"
                                                    message="Dispatched and counter-swapped RMA claims appear here until settled via replacement stock or supplier credit note."
                                                />
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </div>
            )}

            {modalState && (
                <WarrantyClaimModal
                    warrantyLog={modalState.log}
                    existingClaim={modalState.claim}
                    onClose={() => setModalState(null)}
                    onNavigate={onNavigate}
                    onOpenExistingClaim={openClaimById}
                />
            )}

            {reconcileClaim && (
                <OemReconciliationModal
                    claim={reconcileClaim}
                    onClose={() => setReconcileClaim(null)}
                />
            )}
        </div>
    );
};
