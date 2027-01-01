import React, { useState, useMemo } from 'react';
import {
    ServiceJob,
    StandbyBattery,
    StandbyBatteryCondition,
    StandbyBatteryStatus,
} from '../types.ts';
import { useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { IconPlus, IconTool, IconAlertTriangle } from './icons.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { DraftRestoreBanner } from './DraftRestoreBanner.tsx';
import { useModalDraft } from '../hooks/useModalDraft.ts';
import { computeRecordVersion } from '../utils/modalDraft.ts';
import { SearchInput } from './SearchInput.tsx';
import { EmptyState } from './EmptyState.tsx';
import { isStandbyLoanerOverdue } from '../utils/standbyPool.ts';
import { useAsyncAction } from '../hooks/useAsyncAction.ts';

interface StandbyPoolPanelProps {
    onOpenJob?: (job: ServiceJob) => void;
}

const STATUS_BADGE: Record<StandbyBatteryStatus, string> = {
    Available: 'bg-status-green-bg text-status-green-text',
    'Checked Out': 'bg-status-blue-bg text-status-blue-text',
    Maintenance: 'bg-status-yellow-bg text-status-yellow-text',
    Retired: 'bg-bg-tertiary text-text-muted',
};

const CONDITION_BADGE: Record<StandbyBatteryCondition, string> = {
    Good: 'text-positive',
    Fair: 'text-text-secondary',
    Weak: 'text-amber-600 dark:text-amber-400',
    Damaged: 'text-negative',
};

interface UnitFormState {
    serialNumber: string;
    label: string;
    capacity: string;
    condition: StandbyBatteryCondition;
    status: StandbyBatteryStatus;
    defaultDeposit: string;
    defaultDailyRentalRate: string;
    notes: string;
}

const EMPTY_FORM: UnitFormState = {
    serialNumber: '',
    label: '',
    capacity: '',
    condition: 'Good',
    status: 'Available',
    defaultDeposit: '1000',
    defaultDailyRentalRate: '50',
    notes: '',
};

export const StandbyPoolPanel: React.FC<StandbyPoolPanelProps> = ({ onOpenJob }) => {
    const { busy, run } = useAsyncAction();
    const {
        standbyBatteries,
        serviceJobs,
        addStandbyBattery,
        updateStandbyBattery,
        retireStandbyBattery,
    } = useAppData();
    const { defaultFirm } = useConfig();
    const currency = defaultFirm?.financials.currencySymbol || '₹';

    const [search, setSearch] = useState('');
    const [statusFilter, setStatusFilter] = useState<'All' | StandbyBatteryStatus>('All');
    const [isFormOpen, setIsFormOpen] = useState(false);
    const [editingUnit, setEditingUnit] = useState<StandbyBattery | null>(null);
    const [form, setForm] = useState<UnitFormState>(EMPTY_FORM);
    const [initialFormSnapshot, setInitialFormSnapshot] = useState<string>(() => JSON.stringify(EMPTY_FORM));

    const isFormDirty = useMemo(
        () => isFormOpen && JSON.stringify(form) !== initialFormSnapshot,
        [isFormOpen, form, initialFormSnapshot]
    );
    const unitRecordVersion = useMemo(
        () => (editingUnit ? computeRecordVersion(editingUnit) : undefined),
        [editingUnit]
    );

    const {
        hasDraft,
        savedAt: draftSavedAt,
        isStale: isDraftStale,
        staleReason: draftStaleReason,
        restoreDraft,
        discardDraft,
        clearDraft,
    } = useModalDraft<UnitFormState>({
        modalId: 'standby-unit',
        entityId: editingUnit?.id ?? 'new',
        firmId: defaultFirm?.id,
        data: form,
        isDirty: isFormDirty,
        enabled: isFormOpen,
        recordVersion: unitRecordVersion,
    });

    const handleRestoreDraft = () => {
        const d = restoreDraft();
        if (d) setForm(d);
    };

    const jobById = useMemo(() => {
        const map = new Map<string, ServiceJob>();
        serviceJobs.forEach(j => map.set(j.id, j));
        return map;
    }, [serviceJobs]);

    const counts = useMemo(() => {
        const c = { total: standbyBatteries.length, available: 0, checkedOut: 0, maintenance: 0, retired: 0 };
        for (const u of standbyBatteries) {
            if (u.status === 'Available') c.available++;
            else if (u.status === 'Checked Out') c.checkedOut++;
            else if (u.status === 'Maintenance') c.maintenance++;
            else if (u.status === 'Retired') c.retired++;
        }
        return c;
    }, [standbyBatteries]);

    const filteredUnits = useMemo(() => {
        const q = search.trim().toLowerCase();
        return standbyBatteries.filter(u => {
            if (statusFilter !== 'All' && u.status !== statusFilter) return false;
            if (!q) return true;
            const job = u.currentJobId ? jobById.get(u.currentJobId) : undefined;
            return (
                u.serialNumber.toLowerCase().includes(q) ||
                u.label.toLowerCase().includes(q) ||
                u.capacity.toLowerCase().includes(q) ||
                (u.notes?.toLowerCase().includes(q) ?? false) ||
                (job?.customerName.toLowerCase().includes(q) ?? false) ||
                (job?.id.toLowerCase().includes(q) ?? false)
            );
        });
    }, [standbyBatteries, statusFilter, search, jobById]);

    const openAddForm = () => {
        setEditingUnit(null);
        setForm(EMPTY_FORM);
        setInitialFormSnapshot(JSON.stringify(EMPTY_FORM));
        setIsFormOpen(true);
    };

    const openEditForm = (unit: StandbyBattery) => {
        const nextForm: UnitFormState = {
            serialNumber: unit.serialNumber,
            label: unit.label,
            capacity: unit.capacity,
            condition: unit.condition,
            status: unit.status,
            defaultDeposit: String(unit.defaultDeposit),
            defaultDailyRentalRate: String(unit.defaultDailyRentalRate),
            notes: unit.notes || '',
        };
        setEditingUnit(unit);
        setForm(nextForm);
        setInitialFormSnapshot(JSON.stringify(nextForm));
        setIsFormOpen(true);
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!form.serialNumber.trim() || !form.label.trim()) return;
        await run(saveUnit);
    };

    const saveUnit = async () => {
        if (editingUnit) {
            const ok = await updateStandbyBattery(editingUnit.id, {
                serialNumber: form.serialNumber,
                label: form.label,
                capacity: form.capacity,
                condition: form.condition,
                status: editingUnit.status === 'Checked Out' ? 'Checked Out' : form.status,
                defaultDeposit: Number(form.defaultDeposit) || 0,
                defaultDailyRentalRate: Number(form.defaultDailyRentalRate) || 0,
                notes: form.notes,
            });
            if (ok) {
                clearDraft();
                setIsFormOpen(false);
            }
        } else {
            const ok = await addStandbyBattery({
                serialNumber: form.serialNumber,
                label: form.label,
                capacity: form.capacity,
                condition: form.condition,
                status: form.status === 'Checked Out' ? 'Available' : form.status,
                defaultDeposit: Number(form.defaultDeposit) || 0,
                defaultDailyRentalRate: Number(form.defaultDailyRentalRate) || 0,
                notes: form.notes,
            });
            if (ok) {
                clearDraft();
                setIsFormOpen(false);
            }
        }
    };

    return (
        <div className="space-y-4">
            {/* Summary Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-bg-secondary p-3.5 rounded-xl border border-border-color">
                    <p className="text-xs font-semibold text-text-muted uppercase">Available</p>
                    <p className="text-2xl font-bold text-positive mt-0.5">{counts.available}</p>
                </div>
                <div className="bg-bg-secondary p-3.5 rounded-xl border border-border-color">
                    <p className="text-xs font-semibold text-text-muted uppercase">Checked Out</p>
                    <p className="text-2xl font-bold text-info mt-0.5">{counts.checkedOut}</p>
                </div>
                <div className="bg-bg-secondary p-3.5 rounded-xl border border-border-color">
                    <p className="text-xs font-semibold text-text-muted uppercase">Maintenance</p>
                    <p className="text-2xl font-bold text-amber-600 dark:text-amber-400 mt-0.5">{counts.maintenance}</p>
                </div>
                <div className="bg-bg-secondary p-3.5 rounded-xl border border-border-color">
                    <p className="text-xs font-semibold text-text-muted uppercase">Retired</p>
                    <p className="text-2xl font-bold text-text-muted mt-0.5">{counts.retired}</p>
                </div>
            </div>

            {/* Pool Table Card */}
            <div className="card-section">
                <div className="p-4 border-b border-border-color flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                        {(['All', 'Available', 'Checked Out', 'Maintenance', 'Retired'] as const).map(st => (
                            <button
                                key={st}
                                type="button"
                                onClick={() => setStatusFilter(st)}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                                    statusFilter === st
                                        ? 'bg-brand-red text-white'
                                        : 'bg-bg-tertiary text-text-secondary hover:text-text-primary'
                                }`}
                            >
                                {st}
                            </button>
                        ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                        <SearchInput
                            value={search}
                            onChange={setSearch}
                            placeholder="Search serial, label..."
                            className="w-full sm:w-52"
                        />
                        <button type="button" onClick={openAddForm} className="btn-primary flex-shrink-0 whitespace-nowrap">
                            <IconPlus className="h-4 w-4" /> Add Standby Unit
                        </button>
                    </div>
                </div>

                <div className="table-wrap">
                    <table className="data-table">
                        <thead>
                            <tr>
                                <th scope="col">Serial No.</th>
                                <th scope="col">Battery / Capacity</th>
                                <th scope="col">Condition</th>
                                <th scope="col" className="text-right">Deposit / Rate</th>
                                <th scope="col">Status</th>
                                <th scope="col">Assignment</th>
                                <th scope="col" className="text-right">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {filteredUnits.length > 0 ? filteredUnits.map(unit => {
                                const activeJob = unit.currentJobId ? jobById.get(unit.currentJobId) : undefined;
                                const overdue = activeJob ? isStandbyLoanerOverdue(activeJob) : false;
                                return (
                                    <tr key={unit.id}>
                                        <td className="font-mono font-semibold text-text-primary whitespace-nowrap">{unit.serialNumber}</td>
                                        <td>
                                            <div className="font-medium text-text-primary">{unit.label}</div>
                                            <div className="text-xs text-text-muted">
                                                {unit.capacity || '—'}{unit.notes ? ` · ${unit.notes}` : ''}
                                            </div>
                                        </td>
                                        <td>
                                            <span className={`font-semibold text-xs ${CONDITION_BADGE[unit.condition]}`}>
                                                {unit.condition}
                                            </span>
                                        </td>
                                        <td className="text-right font-mono whitespace-nowrap">
                                            <div>{currency}{unit.defaultDeposit.toLocaleString('en-IN')}</div>
                                            <div className="text-xs text-text-muted">{currency}{unit.defaultDailyRentalRate.toLocaleString('en-IN')}/day</div>
                                        </td>
                                        <td className="whitespace-nowrap">
                                            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${STATUS_BADGE[unit.status]}`}>
                                                {unit.status}
                                            </span>
                                        </td>
                                        <td>
                                            {activeJob ? (
                                                <div className="text-xs">
                                                    <button
                                                        type="button"
                                                        onClick={() => onOpenJob?.(activeJob)}
                                                        className="font-semibold text-brand-red hover:underline text-left"
                                                    >
                                                        {activeJob.customerName}
                                                    </button>
                                                    <div className="text-text-muted font-mono">{activeJob.id}</div>
                                                    {activeJob.standbyLoaner?.expectedReturnDate && (
                                                        <div className={`flex items-center gap-1 mt-0.5 ${overdue ? 'text-negative font-bold' : 'text-text-muted'}`}>
                                                            {overdue && <IconAlertTriangle className="h-3.5 w-3.5" />}
                                                            Due: {new Date(activeJob.standbyLoaner.expectedReturnDate).toLocaleDateString()}
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <span className="text-xs text-text-muted">—</span>
                                            )}
                                        </td>
                                        <td className="text-right whitespace-nowrap">
                                            <div className="inline-flex items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    onClick={() => openEditForm(unit)}
                                                    className="btn-secondary px-2.5 py-1 text-xs"
                                                >
                                                    Edit
                                                </button>
                                                {unit.status === 'Available' && (
                                                    <button
                                                        type="button"
                                                        onClick={() => updateStandbyBattery(unit.id, { status: 'Maintenance' })}
                                                        className="btn-secondary px-2.5 py-1 text-xs"
                                                        title="Move to Maintenance"
                                                    >
                                                        Maintenance
                                                    </button>
                                                )}
                                                {unit.status === 'Maintenance' && (
                                                    <button
                                                        type="button"
                                                        onClick={() => updateStandbyBattery(unit.id, { status: 'Available' })}
                                                        className="btn-success px-2.5 py-1 text-xs"
                                                    >
                                                        Mark Available
                                                    </button>
                                                )}
                                                {unit.status !== 'Checked Out' && unit.status !== 'Retired' && (
                                                    <button
                                                        type="button"
                                                        onClick={() => retireStandbyBattery(unit.id)}
                                                        className="btn-danger px-2.5 py-1 text-xs"
                                                    >
                                                        Retire
                                                    </button>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            }) : standbyBatteries.length === 0 ? (
                                <tr>
                                    <td colSpan={7} className="p-0">
                                        <EmptyState
                                            icon={<IconTool />}
                                            title="No Standby Batteries in Pool"
                                            message="Add dedicated loaner batteries here to track serial numbers, security deposits, and prevent double-issuing. Standby units never appear in saleable stock or GST reports."
                                        />
                                    </td>
                                </tr>
                            ) : (
                                <tr>
                                    <td colSpan={7} className="p-0">
                                        <EmptyState
                                            compact
                                            icon={<IconTool />}
                                            title="No matching standby units"
                                            message="Try clearing your search or switching status filters."
                                        />
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {isFormOpen && (
                <Modal
                    onClose={() => setIsFormOpen(false)}
                    size="md"
                    ariaLabel={editingUnit ? 'Edit Standby Battery' : 'Add Standby Battery'}
                    isDirty={isFormDirty}
                    dirtyTitle={editingUnit ? 'Discard Standby Unit Changes?' : 'Discard New Standby Unit?'}
                    dirtyMessage="You have unsaved standby battery details. Closing will discard them."
                    onDiscard={clearDraft}
                >
                    <ModalHeader
                        title={editingUnit ? `Edit Standby Unit: ${editingUnit.serialNumber}` : 'Add Standby Battery to Pool'}
                        onClose={() => setIsFormOpen(false)}
                    />
                    <form onSubmit={handleSubmit} className="p-6 space-y-4">
                        {hasDraft && (
                            <DraftRestoreBanner
                                savedAt={draftSavedAt}
                                isStale={isDraftStale}
                                staleReason={draftStaleReason}
                                onRestore={handleRestoreDraft}
                                onDiscard={discardDraft}
                            />
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div className="form-group">
                                <label>Serial Number *</label>
                                <input
                                    type="text"
                                    value={form.serialNumber}
                                    onChange={e => setForm(prev => ({ ...prev, serialNumber: e.target.value }))}
                                    placeholder="e.g. SBY-EXD-001"
                                    required
                                />
                            </div>
                            <div className="form-group">
                                <label>Capacity *</label>
                                <input
                                    type="text"
                                    value={form.capacity}
                                    onChange={e => setForm(prev => ({ ...prev, capacity: e.target.value }))}
                                    placeholder="e.g. 12V 100Ah"
                                    required
                                />
                            </div>
                            <div className="form-group sm:col-span-2">
                                <label>Label / Description *</label>
                                <input
                                    type="text"
                                    value={form.label}
                                    onChange={e => setForm(prev => ({ ...prev, label: e.target.value }))}
                                    placeholder="e.g. Exide Inverter Standby #1"
                                    required
                                />
                            </div>
                            <div className="form-group">
                                <label>Condition</label>
                                <select
                                    value={form.condition}
                                    onChange={e => setForm(prev => ({ ...prev, condition: e.target.value as StandbyBatteryCondition }))}
                                >
                                    <option value="Good">Good</option>
                                    <option value="Fair">Fair</option>
                                    <option value="Weak">Weak</option>
                                    <option value="Damaged">Damaged</option>
                                </select>
                            </div>
                            <div className="form-group">
                                <label>Pool Status</label>
                                {editingUnit?.status === 'Checked Out' ? (
                                    <input type="text" value="Checked Out (return via service job)" disabled />
                                ) : (
                                    <select
                                        value={form.status}
                                        onChange={e => setForm(prev => ({ ...prev, status: e.target.value as StandbyBatteryStatus }))}
                                    >
                                        <option value="Available">Available</option>
                                        <option value="Maintenance">Maintenance</option>
                                        <option value="Retired">Retired</option>
                                    </select>
                                )}
                            </div>
                            <div className="form-group">
                                <label>Default Deposit ({currency})</label>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={form.defaultDeposit}
                                    onChange={e => setForm(prev => ({ ...prev, defaultDeposit: e.target.value }))}
                                />
                            </div>
                            <div className="form-group">
                                <label>Default Daily Rental ({currency}/day)</label>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={form.defaultDailyRentalRate}
                                    onChange={e => setForm(prev => ({ ...prev, defaultDailyRentalRate: e.target.value }))}
                                />
                            </div>
                            <div className="form-group sm:col-span-2">
                                <label>Notes</label>
                                <textarea
                                    rows={2}
                                    value={form.notes}
                                    onChange={e => setForm(prev => ({ ...prev, notes: e.target.value }))}
                                    placeholder="Optional notes (gravity reading, terminal condition, etc.)"
                                />
                            </div>
                        </div>
                        <ModalFooter>
                            <div className="flex gap-3 ml-auto">
                                <ModalCloseButton onFallbackClose={() => setIsFormOpen(false)} className="btn-secondary">Cancel</ModalCloseButton>
                                <button type="submit" className="btn-primary" disabled={busy}>
                                    {editingUnit ? 'Save Changes' : 'Add to Pool'}
                                </button>
                            </div>
                        </ModalFooter>
                    </form>
                </Modal>
            )}
        </div>
    );
};
