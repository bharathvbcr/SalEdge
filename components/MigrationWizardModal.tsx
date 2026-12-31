import React, { useCallback, useState, useMemo, useRef } from 'react';
import { Modal, ModalCloseButton, ModalHeader, ModalFooter } from './Modal.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useOfflineOutbox } from '../context/OfflineOutboxContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { CustomerMaster, InventoryItem, InventoryLog, ProductType, Supplier } from '../types.ts';
import { api } from '../utils/api.ts';
import {
    MigrationEntityType,
    MigrationFormat,
    MigrationPreset,
    MAX_MIGRATION_FILE_BYTES,
    ParsedTabularSheet,
    ParsedWorkbook,
    TARGET_FIELDS,
    autoMapColumns,
    detectPresetFromHeaders,
    parseCsvText,
    parseExcelBuffer,
} from '../utils/migrationParsers.ts';
import { TallyXmlParseResult, parseTallyMastersXml } from '../utils/tallyXmlParser.ts';
import {
    ExistingMigrationData,
    MigrationDryRunResult,
    buildAtomicImportPayload,
    buildDryRunFromMappedRows,
    buildDryRunFromTallyXml,
} from '../utils/migrationEngine.ts';
import { IconAlertTriangle, IconShieldCheck, IconX } from './icons.tsx';

type WizardStep = 1 | 2 | 3;

const FORMAT_OPTIONS: { id: MigrationFormat; title: string; subtitle: string; accept: string }[] = [
    {
        id: 'excel',
        title: 'Excel Workbook',
        subtitle: '.xlsx / .xls from Vyapar, myBillBook, or spreadsheets',
        accept: '.xlsx,.xls',
    },
    {
        id: 'csv',
        title: 'CSV File',
        subtitle: '.csv with custom headers & column mapping',
        accept: '.csv,text/csv',
    },
    {
        id: 'tally_xml',
        title: 'TallyPrime XML',
        subtitle: 'Masters .xml (STOCKITEM + Sundry Debtors & Creditors)',
        accept: '.xml,text/xml,application/xml',
    },
];

const ENTITY_OPTIONS: { id: MigrationEntityType; label: string; hint: string }[] = [
    { id: 'products', label: 'Products & Opening Stock', hint: 'Catalog items, HSN, cost, MRP & initial qty' },
    { id: 'customers', label: 'Customers', hint: 'Party profiles, GSTIN, phone & opening receivables' },
    { id: 'suppliers', label: 'Suppliers', hint: 'Vendors, GSTIN, phone & opening payables' },
];

const PRESET_OPTIONS: { id: MigrationPreset; label: string }[] = [
    { id: 'auto', label: 'Auto-detect' },
    { id: 'vyapar', label: 'Vyapar' },
    { id: 'mybillbook', label: 'myBillBook' },
    { id: 'saledge', label: 'SalEdge' },
];

export const MigrationWizardModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
    const { productTypes, suppliers, customerRecords } = useMasterData();
    const { inventory, inventoryLogs } = useAppData();
    const { defaultFirm } = useConfig();
    const { userRole } = useAuth();
    const { addToast } = useToast();
    const { pendingCount } = useOfflineOutbox();
    const currency = defaultFirm?.financials.currencySymbol || '₹';
    const isAdmin = userRole === 'admin';

    const fileInputRef = useRef<HTMLInputElement>(null);
    const [step, setStep] = useState<WizardStep>(1);
    const [format, setFormat] = useState<MigrationFormat>('excel');
    const [entityType, setEntityType] = useState<MigrationEntityType>('products');
    const [preset, setPreset] = useState<MigrationPreset>('auto');
    const [asOfDate, setAsOfDate] = useState<string>(() => new Date().toISOString().split('T')[0]);

    const [fileName, setFileName] = useState<string>('');
    const [parseError, setParseError] = useState<string | null>(null);
    const [isParsing, setIsParsing] = useState(false);

    // Tabular state (Excel / CSV)
    const [workbook, setWorkbook] = useState<ParsedWorkbook | null>(null);
    const [selectedSheetName, setSelectedSheetName] = useState<string>('');
    const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});

    // Tally XML state
    const [tallyData, setTallyData] = useState<TallyXmlParseResult | null>(null);
    const [tallyPreviewTab, setTallyPreviewTab] = useState<'stock' | 'customers' | 'suppliers'>('stock');

    // Commit state
    const [isCommitting, setIsCommitting] = useState(false);
    const [commitError, setCommitError] = useState<string | null>(null);

    const activeSheet: ParsedTabularSheet | null = useMemo(() => {
        if (!workbook || !selectedSheetName) return null;
        return workbook.sheets[selectedSheetName] ?? null;
    }, [workbook, selectedSheetName]);

    const existingData = useMemo(
        () => ({ productTypes, inventory, inventoryLogs, suppliers, customers: customerRecords }),
        [productTypes, inventory, inventoryLogs, suppliers, customerRecords]
    );

    const buildDryRun = useCallback((existing: ExistingMigrationData): MigrationDryRunResult | null => {
        if (format === 'tally_xml' && tallyData) {
            return buildDryRunFromTallyXml(tallyData, existing, asOfDate || undefined);
        }
        if (activeSheet) {
            return buildDryRunFromMappedRows(activeSheet.rows, entityType, columnMapping, existing, asOfDate || undefined);
        }
        return null;
    }, [format, tallyData, activeSheet, entityType, columnMapping, asOfDate]);

    const dryRun = useMemo(() => (step === 3 ? buildDryRun(existingData) : null), [step, buildDryRun, existingData]);

    const resetFileState = () => {
        setFileName('');
        setParseError(null);
        setWorkbook(null);
        setSelectedSheetName('');
        setColumnMapping({});
        setTallyData(null);
        setCommitError(null);
        if (fileInputRef.current) fileInputRef.current.value = '';
    };

    const handleFormatChange = (nextFormat: MigrationFormat) => {
        setFormat(nextFormat);
        resetFileState();
    };

    const handleEntityTypeChange = (nextEntity: MigrationEntityType) => {
        setEntityType(nextEntity);
        if (activeSheet) {
            setColumnMapping(autoMapColumns(activeSheet.headers, nextEntity, preset));
        }
    };

    const handlePresetChange = (nextPreset: MigrationPreset) => {
        setPreset(nextPreset);
        if (activeSheet) {
            setColumnMapping(autoMapColumns(activeSheet.headers, entityType, nextPreset));
        }
    };

    const handleSheetChange = (sheetName: string) => {
        setSelectedSheetName(sheetName);
        const sheet = workbook?.sheets[sheetName];
        if (sheet) {
            const effectivePreset = preset === 'auto' ? detectPresetFromHeaders(sheet.headers) : preset;
            setColumnMapping(autoMapColumns(sheet.headers, entityType, effectivePreset));
        }
    };

    const handleFileSelected = async (file: File | undefined) => {
        if (!file) return;
        setParseError(null);
        setCommitError(null);

        if (file.size > MAX_MIGRATION_FILE_BYTES) {
            setParseError(`File "${file.name}" is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). Maximum supported size is 10 MB.`);
            return;
        }

        setIsParsing(true);
        try {
            if (format === 'tally_xml') {
                const text = await file.text();
                const parsed = parseTallyMastersXml(text);
                setTallyData(parsed);
                setWorkbook(null);
                setFileName(file.name);
                if (parsed.stockItems.length > 0) setTallyPreviewTab('stock');
                else if (parsed.customers.length > 0) setTallyPreviewTab('customers');
                else setTallyPreviewTab('suppliers');
            } else if (format === 'csv') {
                const text = await file.text();
                const sheet = parseCsvText(text, file.name);
                const wb: ParsedWorkbook = { sheetNames: [sheet.sheetName], sheets: { [sheet.sheetName]: sheet } };
                setWorkbook(wb);
                setSelectedSheetName(sheet.sheetName);
                setTallyData(null);
                setFileName(file.name);
                const detected = preset === 'auto' ? detectPresetFromHeaders(sheet.headers) : preset;
                if (preset === 'auto' && detected !== 'auto') setPreset(detected);
                setColumnMapping(autoMapColumns(sheet.headers, entityType, detected));
            } else {
                const buffer = await file.arrayBuffer();
                const wb = parseExcelBuffer(buffer);
                const firstSheetName = wb.sheetNames[0];
                const firstSheet = wb.sheets[firstSheetName];
                setWorkbook(wb);
                setSelectedSheetName(firstSheetName);
                setTallyData(null);
                setFileName(file.name);
                const detected = preset === 'auto' ? detectPresetFromHeaders(firstSheet.headers) : preset;
                if (preset === 'auto' && detected !== 'auto') setPreset(detected);
                setColumnMapping(autoMapColumns(firstSheet.headers, entityType, detected));
            }
        } catch (err) {
            setParseError(err instanceof Error ? err.message : 'Failed to parse file.');
            setWorkbook(null);
            setTallyData(null);
            setFileName('');
        } finally {
            setIsParsing(false);
        }
    };

    const canProceedStep1 = Boolean(
        !parseError && !isParsing && ((format === 'tally_xml' && tallyData) || (format !== 'tally_xml' && activeSheet))
    );

    const requiredFieldsMissing = useMemo(() => {
        if (format === 'tally_xml') return [];
        return TARGET_FIELDS[entityType].filter(f => f.required && !columnMapping[f.key]).map(f => f.label);
    }, [format, entityType, columnMapping]);

    const canProceedStep2 = format === 'tally_xml' ? Boolean(tallyData) : requiredFieldsMissing.length === 0;

    const totalNewRecords = dryRun
        ? dryRun.newProducts.length + dryRun.newCustomers.length + dryRun.newSuppliers.length
        : 0;

    const handleCommit = async () => {
        if (!dryRun || !isAdmin) return;
        if (pendingCount > 0) {
            setCommitError('Some offline edits have not reached the server yet. Sync them before importing.');
            return;
        }

        setIsCommitting(true);
        setCommitError(null);
        let committed = false;
        try {
            // The import replaces whole collections, so merge into what the server
            // holds now rather than what this tab loaded earlier.
            const versions: Record<string, number> = {};
            const latest = async <T,>(key: string): Promise<T[]> => {
                const envelope = await api.refetchData<T[]>(key);
                versions[key] = envelope?.version ?? 0;
                return envelope?.data ?? [];
            };
            const [latestProducts, latestInventory, latestLogs, latestSuppliers, latestCustomers] = await Promise.all([
                latest<ProductType>('productTypes'),
                latest<InventoryItem>('inventory'),
                latest<InventoryLog>('inventoryLogs'),
                latest<Supplier>('suppliers'),
                latest<CustomerMaster>('customers'),
            ]);
            const current: ExistingMigrationData = {
                productTypes: latestProducts,
                inventory: latestInventory,
                inventoryLogs: latestLogs,
                suppliers: latestSuppliers,
                customers: latestCustomers,
            };
            const latestRun = buildDryRun(current);
            const payload = latestRun ? buildAtomicImportPayload(current, latestRun) : {};
            if (!latestRun || Object.keys(payload).length === 0) {
                setCommitError('There are no new records to import.');
                return;
            }
            const importedCount = latestRun.newProducts.length + latestRun.newCustomers.length + latestRun.newSuppliers.length;
            const res = await api.importData(
                payload,
                Object.fromEntries(Object.keys(payload).map(key => [key, versions[key]])),
            );
            committed = true;
            const snapMsg = res?.snapshotKey ? ` Snapshot saved (${res.snapshotKey}).` : '';
            addToast(`Migration complete! Imported ${importedCount} record(s).${snapMsg} Reloading...`, 'success');
            api.invalidateHydration();
            setTimeout(() => window.location.reload(), 1200);
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to commit migration.';
            setCommitError(msg);
            addToast(msg, 'error');
        } finally {
            // Stay locked until the reload so a second click cannot import twice.
            if (!committed) setIsCommitting(false);
        }
    };

    const activeFormatMeta = FORMAT_OPTIONS.find(f => f.id === format)!;

    return (
        <Modal
            onClose={onClose}
            size="xl"
            ariaLabel="Data Migration Wizard"
            onBeforeClose={() => !isCommitting}
            isDirty={Boolean(fileName) && !isCommitting}
            dirtyTitle="Leave Migration Wizard?"
            dirtyMessage="Nothing has been imported yet. The file and column mapping will need to be chosen again."
        >
            <ModalHeader
                title="Migration Wizard"
                subtitle="Import products, opening stock, customers, suppliers & opening balances from Excel, CSV, or Tally XML"
                onClose={onClose}
            />

            {/* Stepper */}
            <div className="px-6 py-3 bg-bg-tertiary/60 border-b border-border-color flex items-center gap-3 text-xs font-semibold">
                {[
                    { num: 1 as WizardStep, label: '1. Upload File' },
                    { num: 2 as WizardStep, label: format === 'tally_xml' ? '2. Preview & Validate' : '2. Map Columns' },
                    { num: 3 as WizardStep, label: '3. Confirm & Import' },
                ].map((item, idx) => (
                    <React.Fragment key={item.num}>
                        <div
                            className={`flex items-center gap-2 px-3 py-1 rounded-full ${
                                step === item.num
                                    ? 'bg-brand-red text-white'
                                    : step > item.num
                                    ? 'bg-status-green-bg text-status-green-text'
                                    : 'bg-bg-secondary text-text-muted border border-border-color'
                            }`}
                        >
                            <span>{item.label}</span>
                        </div>
                        {idx < 2 && <span className="text-text-muted">→</span>}
                    </React.Fragment>
                ))}
            </div>

            <div className="p-6 overflow-y-auto max-h-[68vh] space-y-5">
                {/* STEP 1: UPLOAD */}
                {step === 1 && (
                    <div className="space-y-5">
                        <div>
                            <label className="block text-sm font-semibold text-text-primary mb-2">1. Choose Source Format</label>
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                {FORMAT_OPTIONS.map(opt => (
                                    <button
                                        key={opt.id}
                                        type="button"
                                        onClick={() => handleFormatChange(opt.id)}
                                        className={`p-3.5 rounded-lg border text-left transition-all ${
                                            format === opt.id
                                                ? 'border-brand-red bg-brand-red/5 ring-1 ring-brand-red'
                                                : 'border-border-color bg-bg-secondary hover:border-text-muted'
                                        }`}
                                    >
                                        <p className="font-bold text-sm text-text-primary">{opt.title}</p>
                                        <p className="text-xs text-text-muted mt-1">{opt.subtitle}</p>
                                    </button>
                                ))}
                            </div>
                        </div>

                        {format !== 'tally_xml' && (
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className="block text-sm font-semibold text-text-primary mb-2">2. What are you importing?</label>
                                    <div className="space-y-2">
                                        {ENTITY_OPTIONS.map(opt => (
                                            <label
                                                key={opt.id}
                                                className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer ${
                                                    entityType === opt.id
                                                        ? 'border-brand-red bg-brand-red/5'
                                                        : 'border-border-color bg-bg-secondary'
                                                }`}
                                            >
                                                <input
                                                    type="radio"
                                                    name="migrationEntity"
                                                    checked={entityType === opt.id}
                                                    onChange={() => handleEntityTypeChange(opt.id)}
                                                    className="mt-1 text-brand-red focus:ring-brand-red"
                                                />
                                                <div>
                                                    <p className="text-sm font-semibold text-text-primary">{opt.label}</p>
                                                    <p className="text-xs text-text-muted">{opt.hint}</p>
                                                </div>
                                            </label>
                                        ))}
                                    </div>
                                </div>

                                <div className="space-y-4">
                                    <div>
                                        <label className="block text-sm font-semibold text-text-primary mb-1">Source App Preset</label>
                                        <select
                                            aria-label="Source app preset"
                                            value={preset}
                                            onChange={e => handlePresetChange(e.target.value as MigrationPreset)}
                                            className="form-input"
                                        >
                                            {PRESET_OPTIONS.map(p => (
                                                <option key={p.id} value={p.id}>{p.label}</option>
                                            ))}
                                        </select>
                                        <p className="text-xs text-text-muted mt-1">
                                            Pre-maps Vyapar, myBillBook, or SalEdge headers automatically. You can override any column in Step 2.
                                        </p>
                                    </div>

                                    <div>
                                        <label className="block text-sm font-semibold text-text-primary mb-1">Opening Balance / Stock Date</label>
                                        <input
                                            type="date"
                                            aria-label="Opening balance and stock date"
                                            value={asOfDate}
                                            onChange={e => setAsOfDate(e.target.value)}
                                            className="form-input"
                                        />
                                    </div>
                                </div>
                            </div>
                        )}

                        {format === 'tally_xml' && (
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
                                <div className="p-3 bg-bg-tertiary rounded-lg text-xs text-text-secondary space-y-1">
                                    <p className="font-semibold text-text-primary">TallyPrime Masters XML Support</p>
                                    <p>• <code className="font-mono">STOCKITEM</code> nodes → Product Catalog + Opening Stock</p>
                                    <p>• <code className="font-mono">LEDGER</code> under Sundry Debtors → Customers + Opening Receivables</p>
                                    <p>• <code className="font-mono">LEDGER</code> under Sundry Creditors → Suppliers + Opening Payables</p>
                                </div>
                                <div>
                                    <label className="block text-sm font-semibold text-text-primary mb-1">Opening Balance / Stock Date</label>
                                    <input
                                        type="date"
                                        aria-label="Opening balance and stock date"
                                        value={asOfDate}
                                        onChange={e => setAsOfDate(e.target.value)}
                                        className="form-input"
                                    />
                                </div>
                            </div>
                        )}

                        {/* File Upload Area */}
                        <div>
                            <label className="block text-sm font-semibold text-text-primary mb-2">
                                {format === 'tally_xml' ? '2. Select Tally XML File' : '3. Upload File'} (parsed locally in browser)
                            </label>
                            <label
                                className="block border-2 border-dashed border-border-color hover:border-brand-red focus-within:border-brand-red rounded-xl p-6 text-center cursor-pointer transition-colors bg-bg-tertiary/30"
                            >
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept={activeFormatMeta.accept}
                                    className="sr-only"
                                    onChange={e => handleFileSelected(e.target.files?.[0])}
                                />
                                <p className="text-sm font-semibold text-text-primary">
                                    {isParsing
                                        ? 'Parsing file locally...'
                                        : fileName
                                        ? `Loaded: ${fileName}`
                                        : `Click to choose a ${activeFormatMeta.title} file`}
                                </p>
                                <p className="text-xs text-text-muted mt-1">
                                    Accepted: {activeFormatMeta.accept} · Max 10 MB · All files stay on your device
                                </p>
                            </label>
                        </div>

                        {workbook && workbook.sheetNames.length > 1 && (
                            <div>
                                <label className="block text-sm font-semibold text-text-primary mb-1">Select Worksheet</label>
                                <select
                                    aria-label="Worksheet"
                                    value={selectedSheetName}
                                    onChange={e => handleSheetChange(e.target.value)}
                                    className="form-input"
                                >
                                    {workbook.sheetNames.map(name => (
                                        <option key={name} value={name}>
                                            {name} ({workbook.sheets[name].rows.length} rows)
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}

                        {parseError && (
                            <div className="p-3.5 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-600 dark:text-red-400 flex items-start gap-2">
                                <IconAlertTriangle className="h-5 w-5 flex-shrink-0 mt-0.5" />
                                <span>{parseError}</span>
                            </div>
                        )}

                        {canProceedStep1 && (
                            <div className="p-3.5 rounded-lg bg-status-green-bg border border-status-green-text/20 text-sm text-status-green-text flex items-center gap-2">
                                <IconShieldCheck className="h-5 w-5 flex-shrink-0" />
                                {format === 'tally_xml' && tallyData ? (
                                    <span>
                                        Parsed {tallyData.stockItems.length} stock item(s), {tallyData.customers.length} customer(s), and {tallyData.suppliers.length} supplier(s).
                                    </span>
                                ) : (
                                    <span>
                                        Loaded {activeSheet?.rows.length} row(s) and {activeSheet?.headers.length} column(s) from "{selectedSheetName}".
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                )}

                {/* STEP 2: MAP & VALIDATE */}
                {step === 2 && format !== 'tally_xml' && activeSheet && (
                    <div className="space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                                <h4 className="font-bold text-text-primary">Map Source Columns to SalEdge Fields</h4>
                                <p className="text-xs text-text-muted">
                                    Verify auto-mapped columns below or reassign any field manually before dry-run validation.
                                </p>
                            </div>
                            <div className="flex items-center gap-2">
                                <span className="text-xs font-medium text-text-muted">Preset:</span>
                                <select
                                    aria-label="Source app preset"
                                    value={preset}
                                    onChange={e => handlePresetChange(e.target.value as MigrationPreset)}
                                    className="form-input py-1 text-xs w-36"
                                >
                                    {PRESET_OPTIONS.map(p => (
                                        <option key={p.id} value={p.id}>{p.label}</option>
                                    ))}
                                </select>
                            </div>
                        </div>

                        {requiredFieldsMissing.length > 0 && (
                            <div className="p-3 rounded-lg bg-yellow-500/10 border border-yellow-500/30 text-xs text-yellow-700 dark:text-yellow-300">
                                Required field(s) not mapped: <strong>{requiredFieldsMissing.join(', ')}</strong>
                            </div>
                        )}

                        <div className="border border-border-color rounded-lg overflow-hidden">
                            <table className="w-full text-sm text-left">
                                <thead className="bg-bg-tertiary text-xs uppercase text-text-muted">
                                    <tr>
                                        <th className="p-3">SalEdge Field</th>
                                        <th className="p-3">Source Column</th>
                                        <th className="p-3">Sample Values</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-border-color">
                                    {TARGET_FIELDS[entityType].map(field => {
                                        const mappedCol = columnMapping[field.key] || '';
                                        const samples = mappedCol
                                            ? activeSheet.rows
                                                  .slice(0, 3)
                                                  .map(r => r[mappedCol])
                                                  .filter(Boolean)
                                            : [];
                                        return (
                                            <tr key={field.key} className="hover:bg-bg-tertiary/40">
                                                <td className="p-3">
                                                    <div className="font-medium text-text-primary">
                                                        {field.label}
                                                        {field.required && <span className="text-brand-red ml-1">*</span>}
                                                    </div>
                                                    {field.description && (
                                                        <p className="text-xs text-text-muted">{field.description}</p>
                                                    )}
                                                </td>
                                                <td className="p-3">
                                                    <select
                                                        aria-label={`Map ${field.label}`}
                                                        value={mappedCol}
                                                        onChange={e =>
                                                            setColumnMapping(prev => ({
                                                                ...prev,
                                                                [field.key]: e.target.value,
                                                            }))
                                                        }
                                                        className="form-input py-1.5 text-sm"
                                                    >
                                                        <option value="">-- Ignore / Not Mapped --</option>
                                                        {activeSheet.headers.map(h => (
                                                            <option key={h} value={h}>{h}</option>
                                                        ))}
                                                    </select>
                                                </td>
                                                <td className="p-3 text-xs text-text-muted font-mono max-w-xs truncate">
                                                    {samples.length > 0 ? samples.join(' · ') : '—'}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {step === 2 && format === 'tally_xml' && tallyData && (
                    <div className="space-y-4">
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                            <div className="p-3 rounded-lg bg-bg-tertiary">
                                <p className="text-xs text-text-muted">Stock Items</p>
                                <p className="text-xl font-bold text-text-primary">{tallyData.stockItems.length}</p>
                            </div>
                            <div className="p-3 rounded-lg bg-bg-tertiary">
                                <p className="text-xs text-text-muted">Sundry Debtors</p>
                                <p className="text-xl font-bold text-text-primary">{tallyData.customers.length}</p>
                            </div>
                            <div className="p-3 rounded-lg bg-bg-tertiary">
                                <p className="text-xs text-text-muted">Sundry Creditors</p>
                                <p className="text-xl font-bold text-text-primary">{tallyData.suppliers.length}</p>
                            </div>
                            <div className="p-3 rounded-lg bg-bg-tertiary">
                                <p className="text-xs text-text-muted">Other Ledgers Skipped</p>
                                <p className="text-xl font-bold text-text-muted">{tallyData.skippedOtherLedgers}</p>
                            </div>
                        </div>

                        <div className="tab-bar">
                            <button
                                type="button"
                                onClick={() => setTallyPreviewTab('stock')}
                                className={`tab-btn ${tallyPreviewTab === 'stock' ? 'active' : ''}`}
                            >
                                Stock Items ({tallyData.stockItems.length})
                            </button>
                            <button
                                type="button"
                                onClick={() => setTallyPreviewTab('customers')}
                                className={`tab-btn ${tallyPreviewTab === 'customers' ? 'active' : ''}`}
                            >
                                Customers / Debtors ({tallyData.customers.length})
                            </button>
                            <button
                                type="button"
                                onClick={() => setTallyPreviewTab('suppliers')}
                                className={`tab-btn ${tallyPreviewTab === 'suppliers' ? 'active' : ''}`}
                            >
                                Suppliers / Creditors ({tallyData.suppliers.length})
                            </button>
                        </div>

                        <div className="border border-border-color rounded-lg overflow-x-auto max-h-72">
                            {tallyPreviewTab === 'stock' && (
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-bg-tertiary text-text-muted uppercase">
                                        <tr>
                                            <th className="p-2.5">Brand & Item</th>
                                            <th className="p-2.5">HSN</th>
                                            <th className="p-2.5 text-right">Opening Qty</th>
                                            <th className="p-2.5 text-right">Rate</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border-color">
                                        {tallyData.stockItems.slice(0, 50).map((item, i) => (
                                            <tr key={i}>
                                                <td className="p-2.5 font-medium text-text-primary">{item.brandName} {item.name}</td>
                                                <td className="p-2.5 font-mono text-text-muted">{item.hsnCode || '—'}</td>
                                                <td className="p-2.5 text-right font-mono">{item.openingQty}</td>
                                                <td className="p-2.5 text-right font-mono">{currency}{item.openingRate.toLocaleString('en-IN')}</td>
                                            </tr>
                                        ))}
                                        {tallyData.stockItems.length === 0 && (
                                            <tr><td colSpan={4} className="p-4 text-center text-text-muted">No stock items in XML.</td></tr>
                                        )}
                                    </tbody>
                                </table>
                            )}

                            {tallyPreviewTab === 'customers' && (
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-bg-tertiary text-text-muted uppercase">
                                        <tr>
                                            <th className="p-2.5">Customer Name</th>
                                            <th className="p-2.5">Phone</th>
                                            <th className="p-2.5">GSTIN</th>
                                            <th className="p-2.5 text-right">Opening Receivable</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border-color">
                                        {tallyData.customers.slice(0, 50).map((c, i) => (
                                            <tr key={i}>
                                                <td className="p-2.5 font-medium text-text-primary">{c.name}</td>
                                                <td className="p-2.5 font-mono">{c.phone || '—'}</td>
                                                <td className="p-2.5 font-mono">{c.gstin || '—'}</td>
                                                <td className="p-2.5 text-right font-mono">{currency}{c.openingBalance.toLocaleString('en-IN')}</td>
                                            </tr>
                                        ))}
                                        {tallyData.customers.length === 0 && (
                                            <tr><td colSpan={4} className="p-4 text-center text-text-muted">No Sundry Debtors ledgers in XML.</td></tr>
                                        )}
                                    </tbody>
                                </table>
                            )}

                            {tallyPreviewTab === 'suppliers' && (
                                <table className="w-full text-xs text-left">
                                    <thead className="bg-bg-tertiary text-text-muted uppercase">
                                        <tr>
                                            <th className="p-2.5">Supplier Name</th>
                                            <th className="p-2.5">Phone</th>
                                            <th className="p-2.5">GSTIN</th>
                                            <th className="p-2.5 text-right">Opening Payable</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border-color">
                                        {tallyData.suppliers.slice(0, 50).map((s, i) => (
                                            <tr key={i}>
                                                <td className="p-2.5 font-medium text-text-primary">{s.name}</td>
                                                <td className="p-2.5 font-mono">{s.phone || '—'}</td>
                                                <td className="p-2.5 font-mono">{s.gstin || '—'}</td>
                                                <td className="p-2.5 text-right font-mono">{currency}{s.openingBalance.toLocaleString('en-IN')}</td>
                                            </tr>
                                        ))}
                                        {tallyData.suppliers.length === 0 && (
                                            <tr><td colSpan={4} className="p-4 text-center text-text-muted">No Sundry Creditors ledgers in XML.</td></tr>
                                        )}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    </div>
                )}

                {/* STEP 3: DRY-RUN SUMMARY & CONFIRM */}
                {step === 3 && dryRun && (
                    <div className="space-y-4">
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                            <div className="p-3.5 rounded-lg bg-bg-tertiary border border-border-color">
                                <p className="text-xs text-text-muted">New Products</p>
                                <p className="text-2xl font-bold text-text-primary">{dryRun.newProducts.length}</p>
                                <p className="text-xs text-text-muted mt-0.5">{dryRun.totals.openingStockUnits} opening unit(s)</p>
                            </div>
                            <div className="p-3.5 rounded-lg bg-bg-tertiary border border-border-color">
                                <p className="text-xs text-text-muted">New Customers</p>
                                <p className="text-2xl font-bold text-text-primary">{dryRun.newCustomers.length}</p>
                                <p className="text-xs text-text-muted mt-0.5">
                                    Receivables: {currency}{dryRun.totals.openingReceivables.toLocaleString('en-IN')}
                                </p>
                            </div>
                            <div className="p-3.5 rounded-lg bg-bg-tertiary border border-border-color">
                                <p className="text-xs text-text-muted">New Suppliers</p>
                                <p className="text-2xl font-bold text-text-primary">{dryRun.newSuppliers.length}</p>
                                <p className="text-xs text-text-muted mt-0.5">
                                    Payables: {currency}{dryRun.totals.openingPayables.toLocaleString('en-IN')}
                                </p>
                            </div>
                            <div className="p-3.5 rounded-lg bg-bg-tertiary border border-border-color">
                                <p className="text-xs text-text-muted">Opening Stock Value</p>
                                <p className="text-2xl font-bold text-positive">
                                    {currency}{dryRun.totals.openingStockValue.toLocaleString('en-IN')}
                                </p>
                                <p className="text-xs text-text-muted mt-0.5">
                                    {dryRun.skippedDuplicates.length} duplicate(s) skipped
                                </p>
                            </div>
                        </div>

                        {dryRun.errors.length > 0 && (
                            <div className="p-3.5 rounded-lg bg-red-500/10 border border-red-500/30 space-y-2">
                                <p className="text-sm font-bold text-red-600 dark:text-red-400">
                                    Row-Level Validation Errors ({dryRun.errors.length}) — these rows will be skipped
                                </p>
                                <ul className="text-xs text-red-600 dark:text-red-300 space-y-1 max-h-32 overflow-y-auto">
                                    {dryRun.errors.slice(0, 50).map((err, i) => (
                                        <li key={i}>
                                            Row {err.row} ({err.entity}): {err.message}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}

                        {dryRun.skippedDuplicates.length > 0 && (
                            <div className="p-3.5 rounded-lg bg-yellow-500/10 border border-yellow-500/30 space-y-2">
                                <p className="text-sm font-bold text-yellow-700 dark:text-yellow-300">
                                    Skipped Duplicates ({dryRun.skippedDuplicates.length})
                                </p>
                                <ul className="text-xs text-yellow-800 dark:text-yellow-200 space-y-1 max-h-32 overflow-y-auto">
                                    {dryRun.skippedDuplicates.slice(0, 50).map((dup, i) => (
                                        <li key={i}>
                                            Row {dup.row} ({dup.entity}): "{dup.name}" matched existing "{dup.matchedExisting}"
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}

                        <div className="p-3.5 rounded-lg bg-status-blue-bg/60 border border-status-blue-text/20 text-xs text-status-blue-text">
                            <strong>Safe Atomic Import:</strong> Committing merges {totalNewRecords} new record(s) with your existing books without deleting current data, automatically saves a pre-import snapshot on the server, and records a <code className="font-mono">DATA_IMPORT</code> audit log entry.
                        </div>

                        {!isAdmin && (
                            <div className="p-3.5 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-600 dark:text-red-400">
                                Only Admin users can commit bulk migrations. Please ask an administrator to complete this import.
                            </div>
                        )}

                        {commitError && (
                            <div className="p-3.5 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-600 dark:text-red-400 flex items-center gap-2">
                                <IconX className="h-4 w-4 flex-shrink-0" />
                                <span>{commitError}</span>
                            </div>
                        )}
                    </div>
                )}
            </div>

            <ModalFooter>
                {step > 1 && (
                    <button
                        type="button"
                        onClick={() => setStep(prev => (prev - 1) as WizardStep)}
                        disabled={isCommitting}
                        className="btn-secondary"
                    >
                        Back
                    </button>
                )}
                <div className="flex gap-2 ml-auto">
                    {!isCommitting && <ModalCloseButton onFallbackClose={onClose} className="btn-secondary" />}
                    {step === 1 && (
                        <button
                            type="button"
                            disabled={!canProceedStep1}
                            onClick={() => setStep(2)}
                            className="btn-primary disabled:opacity-50"
                        >
                            Next: {format === 'tally_xml' ? 'Preview & Validate' : 'Map Columns'}
                        </button>
                    )}
                    {step === 2 && (
                        <button
                            type="button"
                            disabled={!canProceedStep2}
                            onClick={() => setStep(3)}
                            className="btn-primary disabled:opacity-50"
                        >
                            Next: Dry-Run Summary
                        </button>
                    )}
                    {step === 3 && (
                        <button
                            type="button"
                            disabled={!isAdmin || isCommitting || totalNewRecords === 0}
                            onClick={handleCommit}
                            className="btn-primary disabled:opacity-50"
                        >
                            {isCommitting ? 'Importing...' : `Import ${totalNewRecords} Record(s)`}
                        </button>
                    )}
                </div>
            </ModalFooter>
        </Modal>
    );
};
