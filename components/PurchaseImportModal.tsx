import React, { useMemo, useRef, useState } from 'react';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import { useAsyncAction } from '../hooks/useAsyncAction.ts';
import { useToast } from '../context/ToastContext.tsx';
import { useMasterData } from '../context/MasterDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAppData } from '../context/AppDataContext.tsx';
import {
    PURCHASE_IMPORT_FIELDS,
    PurchaseImportFieldKey,
    SerialDelimiterOption,
    StagingPurchaseRow,
    autoMapCsvHeaders,
    buildStagingRowsFromCsv,
    buildStagingRowsFromJson,
    exportFailedStagingRowsCsv,
    findDuplicatePurchases,
    parseRawCsvTable,
    parseSerialsWithDelimiter,
    purchaseCsvTemplate,
    validateStagingRows,
} from '../utils/purchaseImport.ts';
import { downloadTextFile, purchaseJsonTemplate } from '../utils/purchaseExport.ts';
import { QuickCreateEntityDrawer, QuickCreateEntityRequest } from './QuickCreateEntityDrawer.tsx';
import { IconDownload, IconPlus, IconTrash, IconUpload, IconAlertTriangle } from './icons.tsx';

interface PurchaseImportModalProps {
    format: 'csv' | 'json';
    onClose: () => void;
}

type WorkbenchStep = 1 | 2;
type RowFilter = 'all' | 'invalid' | 'valid';

export const PurchaseImportModal: React.FC<PurchaseImportModalProps> = ({ format, onClose }) => {
    const { suppliers, productTypes } = useMasterData();
    const { config } = useConfig();
    const { importPurchases, purchases, inventory } = useAppData();
    const { addToast } = useToast();
    const { busy, run } = useAsyncAction();
    const fileRef = useRef<HTMLInputElement>(null);

    const [step, setStep] = useState<WorkbenchStep>(1);
    const [fileName, setFileName] = useState('');
    const [fatalError, setFatalError] = useState<string | null>(null);

    // Step 1 CSV state
    const [rawHeaders, setRawHeaders] = useState<string[]>([]);
    const [rawRows, setRawRows] = useState<string[][]>([]);
    const [columnMapping, setColumnMapping] = useState<Record<PurchaseImportFieldKey, string>>(() => {
        const initial = {} as Record<PurchaseImportFieldKey, string>;
        for (const f of PURCHASE_IMPORT_FIELDS) initial[f.key] = '';
        return initial;
    });
    const [serialDelimiter, setSerialDelimiter] = useState<SerialDelimiterOption>('auto');
    const [showOptionalFields, setShowOptionalFields] = useState(false);

    // Step 2 staging state
    const [stagingRows, setStagingRows] = useState<StagingPurchaseRow[]>([]);
    const [rowFilter, setRowFilter] = useState<RowFilter>('all');
    const [skipDuplicates, setSkipDuplicates] = useState(true);
    const [quickCreateRequest, setQuickCreateRequest] = useState<QuickCreateEntityRequest | null>(null);

    const defaultFirmId = config.preferences.defaultFirmId || config.firms[0]?.id || '';

    const ctx = useMemo(
        () => ({
            suppliers,
            productTypes,
            defaultFirmId,
            firms: config.firms,
        }),
        [suppliers, productTypes, defaultFirmId, config.firms],
    );

    const validation = useMemo(
        () => validateStagingRows(stagingRows, ctx, inventory, serialDelimiter),
        [stagingRows, ctx, inventory, serialDelimiter],
    );

    const duplicates = useMemo(
        () => findDuplicatePurchases(validation.validDrafts, purchases),
        [validation.validDrafts, purchases],
    );

    const importable = useMemo(() => {
        if (!skipDuplicates || duplicates.length === 0) return validation.validDrafts;
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
        const dupKeys = new Set(
            duplicates.map(d => `${d.draft.firmId}::${d.draft.supplierId}::${norm(d.draft.supplierInvoiceNumber)}`),
        );
        return validation.validDrafts.filter(
            p => !dupKeys.has(`${p.firmId}::${p.supplierId}::${norm(p.supplierInvoiceNumber)}`),
        );
    }, [validation.validDrafts, duplicates, skipDuplicates]);

    const filteredRows = useMemo(() => {
        if (rowFilter === 'all') return stagingRows;
        if (rowFilter === 'invalid') return stagingRows.filter(r => validation.invalidRowIds.has(r.rowId));
        return stagingRows.filter(r => validation.validRowIds.has(r.rowId));
    }, [stagingRows, rowFilter, validation.invalidRowIds, validation.validRowIds]);

    const sampleRowByHeader = useMemo(() => {
        const map = new Map<string, string>();
        if (rawRows.length === 0) return map;
        rawHeaders.forEach((header, idx) => {
            const firstNonEmpty = rawRows.find(r => (r[idx] ?? '').trim() !== '')?.[idx] ?? '';
            map.set(header, firstNonEmpty.trim());
        });
        return map;
    }, [rawHeaders, rawRows]);

    const serialPreviewSample = useMemo(() => {
        const mappedHeader = columnMapping.serialNumbers;
        const rawSample = mappedHeader ? sampleRowByHeader.get(mappedHeader) || '' : '';
        const example = rawSample || (serialDelimiter === ';' ? 'SN001;SN002' : 'SN001|SN002');
        return {
            isFromFile: Boolean(rawSample),
            raw: example,
            tokens: parseSerialsWithDelimiter(example, serialDelimiter),
        };
    }, [columnMapping.serialNumbers, sampleRowByHeader, serialDelimiter]);

    const requiredFields = useMemo(() => PURCHASE_IMPORT_FIELDS.filter(f => f.required), []);
    const optionalFields = useMemo(() => PURCHASE_IMPORT_FIELDS.filter(f => !f.required), []);

    const mappedRequiredCount = useMemo(
        () => requiredFields.filter(f => Boolean(columnMapping[f.key])).length,
        [requiredFields, columnMapping],
    );

    const handleFile = (file: File) => {
        setFileName(file.name);
        setFatalError(null);
        const reader = new FileReader();
        reader.onload = () => {
            const text = reader.result;
            if (typeof text !== 'string') {
                setFatalError('Could not read the selected file.');
                return;
            }
            if (format === 'csv') {
                const parsed = parseRawCsvTable(text);
                if (parsed.headers.length === 0 || parsed.rows.length === 0) {
                    setFatalError('This CSV needs a header row and at least one data row.');
                    setRawHeaders([]);
                    setRawRows([]);
                    return;
                }
                setRawHeaders(parsed.headers);
                setRawRows(parsed.rows);
                setColumnMapping(autoMapCsvHeaders(parsed.headers));
            } else {
                const parsed = buildStagingRowsFromJson(text, ctx);
                if (parsed.fatalError) {
                    setFatalError(parsed.fatalError);
                    setStagingRows([]);
                    return;
                }
                setStagingRows(parsed.rows);
                setRowFilter('all');
                setStep(2);
            }
        };
        reader.readAsText(file);
    };

    const handleContinueToReview = () => {
        if (format === 'csv') {
            if (rawRows.length === 0) {
                addToast('Upload a CSV file first.', 'warning');
                return;
            }
            const built = buildStagingRowsFromCsv(rawRows, rawHeaders, columnMapping, ctx);
            setStagingRows(built);
            setRowFilter('all');
            setStep(2);
        }
    };

    const updateRow = (rowId: string, patch: Partial<StagingPurchaseRow>) => {
        setStagingRows(prev => prev.map(row => (row.rowId === rowId ? { ...row, ...patch } : row)));
    };

    const removeRow = (rowId: string) => {
        setStagingRows(prev => prev.filter(row => row.rowId !== rowId));
    };

    const openQuickCreateSupplierForRow = (row: StagingPurchaseRow) => {
        const rawMatchKey = row.rawSupplierName.trim().toLowerCase();
        setQuickCreateRequest({
            kind: 'supplier',
            initialName: row.rawSupplierName,
            subtitle: `Create a supplier for Row #${row.sourceRowNumber}. Any other unmatched rows with the same name will update automatically.`,
            onCreated: (created) => {
                setStagingRows(prev =>
                    prev.map(r => {
                        if (r.rowId === row.rowId) {
                            return { ...r, supplierId: created.id, rawSupplierName: created.name };
                        }
                        if (!r.supplierId && rawMatchKey && r.rawSupplierName.trim().toLowerCase() === rawMatchKey) {
                            return { ...r, supplierId: created.id, rawSupplierName: created.name };
                        }
                        return r;
                    }),
                );
            },
        });
    };

    const openQuickCreateProductForRow = (row: StagingPurchaseRow) => {
        const rawMatchKey = row.rawProductName.trim().toLowerCase();
        setQuickCreateRequest({
            kind: 'product',
            initialDescription: row.rawProductName,
            subtitle: `Create a product for Row #${row.sourceRowNumber}. Any other unmatched rows with the same item name will update automatically.`,
            onCreated: (created) => {
                const fullName = `${created.brandName} ${created.name}`;
                setStagingRows(prev =>
                    prev.map(r => {
                        if (r.rowId === row.rowId) {
                            return { ...r, productTypeId: created.id, rawProductName: fullName };
                        }
                        if (!r.productTypeId && rawMatchKey && r.rawProductName.trim().toLowerCase() === rawMatchKey) {
                            return { ...r, productTypeId: created.id, rawProductName: fullName };
                        }
                        return r;
                    }),
                );
            },
        });
    };

    const handleImport = () => run(async () => {
        if (importable.length === 0) {
            addToast(
                skipDuplicates && duplicates.length > 0
                    ? 'All valid bills are duplicates of existing purchases.'
                    : 'Fix at least one row before importing.',
                'warning',
            );
            return;
        }
        const count = await importPurchases(importable);
        if (count > 0) {
            onClose();
        }
    });

    const handleDownloadFailedRows = () => {
        if (validation.invalidCount === 0) return;
        const csv = exportFailedStagingRowsCsv(stagingRows, validation, ctx);
        const base = fileName ? fileName.replace(/\.[^.]+$/, '') : 'purchases';
        downloadTextFile(csv, `${base}-failed-rows.csv`, 'text/csv;charset=utf-8;');
        addToast(`Downloaded ${validation.invalidCount} unresolved row(s) as CSV.`, 'info');
    };

    const downloadTemplate = () => {
        const content = format === 'csv' ? purchaseCsvTemplate() : purchaseJsonTemplate();
        const mime = format === 'csv' ? 'text/csv;charset=utf-8;' : 'application/json';
        const filename = format === 'csv' ? 'purchase-import-template.csv' : 'purchase-import-template.json';
        downloadTextFile(content, filename, mime);
    };

    const isDirty = Boolean(fileName) || rawRows.length > 0 || stagingRows.length > 0;

    return (
        <Modal
            onClose={onClose}
            size="full"
            ariaLabel={`Import purchases from ${format.toUpperCase()}`}
            className="w-full flex flex-col"
            isDirty={isDirty}
            dirtyTitle="Discard Purchase Import?"
            dirtyMessage="You have uploaded and staged purchase rows that have not been imported yet. Closing will discard this session."
        >
            <ModalHeader
                title={`Purchase Import Workbench (${format.toUpperCase()})`}
                subtitle={
                    step === 1
                        ? 'Step 1 of 2: Upload your vendor file and match its columns to SalEdge fields.'
                        : 'Step 2 of 2: Review parsed rows, fix any highlighted issues inline, and import valid bills.'
                }
                onClose={onClose}
            />

            {/* Stepper bar */}
            <div className="px-6 py-3 border-b border-border-color bg-bg-tertiary/40 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 text-sm">
                    <button
                        type="button"
                        onClick={() => setStep(1)}
                        className={`inline-flex items-center gap-2 px-3 py-1 rounded-full font-medium transition-colors ${
                            step === 1
                                ? 'bg-brand-red text-white'
                                : 'bg-bg-secondary text-text-secondary border border-border-color hover:text-text-primary'
                        }`}
                    >
                        <span className="text-xs font-bold">1</span>
                        Upload and Map Columns
                    </button>
                    <span className="text-text-muted">→</span>
                    <button
                        type="button"
                        disabled={stagingRows.length === 0}
                        onClick={() => stagingRows.length > 0 && setStep(2)}
                        className={`inline-flex items-center gap-2 px-3 py-1 rounded-full font-medium transition-colors disabled:opacity-50 ${
                            step === 2
                                ? 'bg-brand-red text-white'
                                : 'bg-bg-secondary text-text-secondary border border-border-color hover:text-text-primary'
                        }`}
                    >
                        <span className="text-xs font-bold">2</span>
                        Review and Fix Rows
                        {stagingRows.length > 0 && (
                            <span className="text-xs opacity-90">({stagingRows.length})</span>
                        )}
                    </button>
                </div>

                {fileName && (
                    <span className="text-xs text-text-muted truncate max-w-xs">
                        File: <strong className="text-text-primary">{fileName}</strong>
                    </span>
                )}
            </div>

            <main className="flex-1 overflow-y-auto p-6 space-y-5 min-h-[55vh] max-h-[72vh]">
                {step === 1 && (
                    <div className="space-y-5 max-w-5xl mx-auto">
                        {/* Plain-language format guidance */}
                        <div className="rounded-xl border border-border-color bg-bg-primary/50 p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
                            <div className="space-y-1">
                                <h3 className="text-sm font-semibold text-text-primary">
                                    {format === 'csv'
                                        ? 'Upload any vendor spreadsheet (CSV)'
                                        : 'Upload a saved SalEdge purchase backup (JSON)'}
                                </h3>
                                <p className="text-sm text-text-muted">
                                    {format === 'csv'
                                        ? 'Each row represents one purchased line item. Rows sharing the same invoice number are automatically grouped into one bill. You do not need to rename vendor columns — map them below.'
                                        : 'Upload a purchase export or backup file created by SalEdge. Every bill and line item will open in the interactive review table so you can fix missing suppliers, products, or serial numbers before importing.'}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={downloadTemplate}
                                className="btn-secondary btn-sm inline-flex items-center gap-2 whitespace-nowrap flex-shrink-0"
                            >
                                <IconDownload className="h-4 w-4" />
                                Download {format.toUpperCase()} template
                            </button>
                        </div>

                        {/* File dropzone */}
                        <div className="border-2 border-dashed border-border-color rounded-xl p-6 text-center bg-bg-secondary/40 space-y-2">
                            <input
                                ref={fileRef}
                                type="file"
                                accept={format === 'csv' ? '.csv,text/csv' : '.json,application/json'}
                                className="hidden"
                                onChange={e => {
                                    const file = e.target.files?.[0];
                                    if (file) handleFile(file);
                                    e.target.value = '';
                                }}
                            />
                            <button
                                type="button"
                                onClick={() => fileRef.current?.click()}
                                className="btn-primary inline-flex items-center gap-2"
                            >
                                <IconUpload className="h-4 w-4" />
                                {fileName ? `Choose another ${format.toUpperCase()} file` : `Choose ${format.toUpperCase()} file`}
                            </button>
                            <p className="text-xs text-text-muted">
                                {rawRows.length > 0
                                    ? `Loaded ${rawRows.length} row${rawRows.length === 1 ? '' : 's'} with ${rawHeaders.length} column${rawHeaders.length === 1 ? '' : 's'} from ${fileName}.`
                                    : format === 'csv'
                                        ? 'Supports up to 500 line items per file with plain-language or vendor column names.'
                                        : 'Select a .json file exported from SalEdge Purchases.'}
                            </p>
                        </div>

                        {fatalError && (
                            <div className="rounded-lg bg-status-red-bg text-status-red-text p-3 text-sm flex items-center gap-2">
                                <IconAlertTriangle className="h-4 w-4 flex-shrink-0" />
                                <span>{fatalError}</span>
                            </div>
                        )}

                        {/* CSV Column Mapper + Serial Delimiter Preview */}
                        {format === 'csv' && rawHeaders.length > 0 && (
                            <div className="space-y-5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <h4 className="font-semibold text-text-primary">
                                            Column Mapping ({mappedRequiredCount}/{requiredFields.length} required fields matched)
                                        </h4>
                                        <p className="text-xs text-text-muted">
                                            SalEdge auto-matched recognized columns. Adjust any dropdown below — unmapped fields can still be edited row-by-row in Step 2.
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setShowOptionalFields(prev => !prev)}
                                        className="btn-secondary btn-sm"
                                    >
                                        {showOptionalFields
                                            ? 'Hide optional fields'
                                            : `Show optional fields (${optionalFields.length})`}
                                    </button>
                                </div>

                                <div className="table-wrap rounded-lg border border-border-color overflow-hidden">
                                    <table className="data-table">
                                        <thead>
                                            <tr>
                                                <th scope="col">SalEdge Field</th>
                                                <th scope="col">Your CSV Column</th>
                                                <th scope="col">Sample Value</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {[...requiredFields, ...(showOptionalFields ? optionalFields : optionalFields.filter(f => f.key === 'taxRate' || f.key === 'serialNumbers' || f.key === 'date' || f.key === 'status' || Boolean(columnMapping[f.key])))].map(field => {
                                                const mapped = columnMapping[field.key];
                                                const sample = mapped ? sampleRowByHeader.get(mapped) || '' : '';
                                                return (
                                                    <tr key={field.key}>
                                                        <td>
                                                            <div className="flex items-center gap-2">
                                                                <span className="font-medium text-text-primary">{field.label}</span>
                                                                {field.required && (
                                                                    <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-status-blue-bg text-status-blue-text">
                                                                        Required
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <span className="text-xs text-text-muted block">{field.hint}</span>
                                                        </td>
                                                        <td>
                                                            <select
                                                                aria-label={`Map column for ${field.label}`}
                                                                value={mapped}
                                                                onChange={e =>
                                                                    setColumnMapping(prev => ({
                                                                        ...prev,
                                                                        [field.key]: e.target.value,
                                                                    }))
                                                                }
                                                                className={`form-input text-sm ${
                                                                    field.required && !mapped ? 'border-yellow-500' : ''
                                                                }`}
                                                            >
                                                                <option value="">— Not mapped —</option>
                                                                {rawHeaders.map((header, idx) => (
                                                                    <option key={`${header}-${idx}`} value={header}>
                                                                        {header}
                                                                    </option>
                                                                ))}
                                                            </select>
                                                        </td>
                                                        <td className="text-xs font-mono text-text-secondary max-w-[220px] truncate">
                                                            {sample || <span className="italic text-text-muted">—</span>}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>

                                {/* Serial Delimiter Rules & Live Preview */}
                                <div className="rounded-xl border border-border-color bg-bg-primary/50 p-4 space-y-3">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div>
                                            <h4 className="text-sm font-semibold text-text-primary">
                                                Serial Number Separator Rule
                                            </h4>
                                            <p className="text-xs text-text-muted">
                                                For Received orders, put multiple battery serials in one cell separated by a pipe (<code>|</code>) or semicolon (<code>;</code>).
                                            </p>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <label className="text-xs font-medium text-text-muted" htmlFor="serial-delimiter-select">
                                                Separator:
                                            </label>
                                            <select
                                                id="serial-delimiter-select"
                                                value={serialDelimiter}
                                                onChange={e => setSerialDelimiter(e.target.value as SerialDelimiterOption)}
                                                className="form-input text-xs py-1 w-auto"
                                            >
                                                <option value="auto">Auto (pipe | or semicolon ;)</option>
                                                <option value="|">Pipe only (|)</option>
                                                <option value=";">Semicolon only (;)</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 text-xs bg-bg-secondary rounded-lg border border-border-color px-3 py-2">
                                        <span className="text-text-muted">
                                            {serialPreviewSample.isFromFile ? 'Preview from your file:' : 'Example:'}
                                        </span>
                                        <code className="px-1.5 py-0.5 rounded bg-bg-tertiary text-text-primary">
                                            {serialPreviewSample.raw}
                                        </code>
                                        <span className="text-text-muted">→</span>
                                        {serialPreviewSample.tokens.length > 0 ? (
                                            serialPreviewSample.tokens.map((tok, i) => (
                                                <span
                                                    key={`${tok}-${i}`}
                                                    className="px-2 py-0.5 rounded-full bg-status-blue-bg text-status-blue-text font-mono"
                                                >
                                                    {tok}
                                                </span>
                                            ))
                                        ) : (
                                            <span className="italic text-text-muted">No serials detected</span>
                                        )}
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {step === 2 && (
                    <div className="space-y-4">
                        {/* Summary & filter strip */}
                        <div className="flex flex-wrap items-center justify-between gap-3 bg-bg-primary/50 border border-border-color rounded-xl p-3">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                                <button
                                    type="button"
                                    onClick={() => setRowFilter('all')}
                                    className={`px-3 py-1.5 rounded-lg font-medium border transition-colors ${
                                        rowFilter === 'all'
                                            ? 'bg-text-primary text-bg-primary border-text-primary'
                                            : 'bg-bg-secondary text-text-secondary border-border-color hover:text-text-primary'
                                    }`}
                                >
                                    All rows ({stagingRows.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRowFilter('invalid')}
                                    className={`px-3 py-1.5 rounded-lg font-medium border transition-colors ${
                                        rowFilter === 'invalid'
                                            ? 'bg-red-600 text-white border-red-600'
                                            : 'bg-bg-secondary text-text-secondary border-border-color hover:text-text-primary'
                                    }`}
                                >
                                    Needs fix ({validation.invalidCount})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRowFilter('valid')}
                                    className={`px-3 py-1.5 rounded-lg font-medium border transition-colors ${
                                        rowFilter === 'valid'
                                            ? 'bg-green-600 text-white border-green-600'
                                            : 'bg-bg-secondary text-text-secondary border-border-color hover:text-text-primary'
                                    }`}
                                >
                                    Ready ({validation.validCount})
                                </button>
                            </div>

                            <div className="flex flex-wrap items-center gap-4 text-xs text-text-secondary">
                                <span>
                                    Valid bills ready: <strong className="text-text-primary">{importable.length}</strong>
                                </span>
                                {duplicates.length > 0 && (
                                    <label className="inline-flex items-center gap-1.5 text-yellow-700 dark:text-yellow-300 font-medium">
                                        <input
                                            type="checkbox"
                                            checked={skipDuplicates}
                                            onChange={e => setSkipDuplicates(e.target.checked)}
                                        />
                                        Skip {duplicates.length} duplicate bill{duplicates.length === 1 ? '' : 's'}
                                    </label>
                                )}
                            </div>
                        </div>

                        {validation.invalidCount > 0 && (
                            <div className="rounded-lg bg-status-yellow-bg/60 border border-yellow-300 dark:border-yellow-800 px-3 py-2 text-xs text-yellow-900 dark:text-yellow-200 flex flex-wrap items-center justify-between gap-2">
                                <span>
                                    <strong>{validation.invalidCount}</strong> row{validation.invalidCount === 1 ? '' : 's'} need attention. Edit highlighted cells inline or use <strong>+ New</strong> to create missing suppliers/products. You can still import all ready bills now and download unresolved rows as CSV.
                                </span>
                            </div>
                        )}

                        {/* Editable Staging Table */}
                        <div className="table-wrap rounded-xl border border-border-color overflow-x-auto">
                            <table className="data-table text-xs min-w-[1260px]">
                                <thead>
                                    <tr>
                                        <th scope="col" className="!px-2 w-20">Row</th>
                                        <th scope="col" className="!px-2 min-w-[115px]">Invoice #</th>
                                        <th scope="col" className="!px-2 min-w-[105px]">Status</th>
                                        <th scope="col" className="!px-2 min-w-[220px]">Supplier</th>
                                        <th scope="col" className="!px-2 min-w-[240px]">Product</th>
                                        <th scope="col" className="!px-2 w-20 text-center">Qty</th>
                                        <th scope="col" className="!px-2 w-28 text-right">Rate</th>
                                        <th scope="col" className="!px-2 w-28 text-right">MRP</th>
                                        <th scope="col" className="!px-2 w-20 text-right">GST %</th>
                                        <th scope="col" className="!px-2 min-w-[180px]">Serial Numbers (| or ;)</th>
                                        <th scope="col" className="!px-2 w-24 text-right">Total</th>
                                        <th scope="col" className="!px-2 w-12 text-center">Del</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {filteredRows.length === 0 ? (
                                        <tr>
                                            <td colSpan={12} className="text-center py-8 text-text-muted italic">
                                                No rows match this filter.
                                            </td>
                                        </tr>
                                    ) : (
                                        filteredRows.map(row => {
                                            const res = validation.rowResults.get(row.rowId);
                                            const fe = res?.fieldErrors ?? {};
                                            return (
                                                <tr
                                                    key={row.rowId}
                                                    className={res?.valid ? '' : 'bg-red-50/40 dark:bg-red-950/15'}
                                                >
                                                    <td className="align-top !px-2 !py-2">
                                                        <div className="flex flex-col gap-1">
                                                            <span className="font-mono text-text-muted">#{row.sourceRowNumber}</span>
                                                            {res?.valid ? (
                                                                <span className="inline-flex w-fit items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300">
                                                                    Ready
                                                                </span>
                                                            ) : (
                                                                <span className="inline-flex w-fit items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300">
                                                                    Fix ({res?.errors.length ?? 0})
                                                                </span>
                                                            )}
                                                        </div>
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <input
                                                            type="text"
                                                            aria-label={`Invoice number row ${row.sourceRowNumber}`}
                                                            value={row.supplierInvoiceNumber}
                                                            onChange={e => updateRow(row.rowId, { supplierInvoiceNumber: e.target.value })}
                                                            className={`form-input text-xs !px-2 !py-1.5 w-full ${
                                                                fe.supplierInvoiceNumber ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                            }`}
                                                        />
                                                        {fe.supplierInvoiceNumber && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.supplierInvoiceNumber}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <select
                                                            aria-label={`Order status row ${row.sourceRowNumber}`}
                                                            value={row.status}
                                                            onChange={e =>
                                                                updateRow(row.rowId, {
                                                                    status: e.target.value as 'Received' | 'Ordered',
                                                                })
                                                            }
                                                            className="form-input text-xs !px-2 !py-1.5 w-full"
                                                        >
                                                            <option value="Received">Received</option>
                                                            <option value="Ordered">Ordered</option>
                                                        </select>
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <div className="flex items-center gap-1">
                                                            <select
                                                                aria-label={`Supplier row ${row.sourceRowNumber}`}
                                                                value={row.supplierId}
                                                                onChange={e => updateRow(row.rowId, { supplierId: e.target.value })}
                                                                className={`form-input text-xs !px-2 !py-1.5 flex-1 min-w-[140px] ${
                                                                    fe.supplierId ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                                }`}
                                                            >
                                                                <option value="">
                                                                    {row.rawSupplierName
                                                                        ? `Unmatched: ${row.rawSupplierName}`
                                                                        : 'Select supplier…'}
                                                                </option>
                                                                {suppliers.map(s => (
                                                                    <option key={s.id} value={s.id}>
                                                                        {s.name}
                                                                    </option>
                                                                ))}
                                                            </select>
                                                            <button
                                                                type="button"
                                                                onClick={() => openQuickCreateSupplierForRow(row)}
                                                                title="Create new supplier"
                                                                className="btn-secondary !px-2 !py-1.5 text-xs whitespace-nowrap inline-flex items-center gap-0.5 flex-shrink-0"
                                                            >
                                                                <IconPlus className="h-3.5 w-3.5" /> New
                                                            </button>
                                                        </div>
                                                        {fe.supplierId && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.supplierId}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <div className="flex items-center gap-1">
                                                            <select
                                                                aria-label={`Product row ${row.sourceRowNumber}`}
                                                                value={row.productTypeId}
                                                                onChange={e => updateRow(row.rowId, { productTypeId: e.target.value })}
                                                                className={`form-input text-xs !px-2 !py-1.5 flex-1 min-w-[160px] ${
                                                                    fe.productTypeId ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                                }`}
                                                            >
                                                                <option value="">
                                                                    {row.rawProductName
                                                                        ? `Unmatched: ${row.rawProductName}`
                                                                        : 'Select product…'}
                                                                </option>
                                                                {productTypes.map(p => (
                                                                    <option key={p.id} value={p.id}>
                                                                        {p.brandName} {p.name}
                                                                    </option>
                                                                ))}
                                                            </select>
                                                            <button
                                                                type="button"
                                                                onClick={() => openQuickCreateProductForRow(row)}
                                                                title="Create new product"
                                                                className="btn-secondary !px-2 !py-1.5 text-xs whitespace-nowrap inline-flex items-center gap-0.5 flex-shrink-0"
                                                            >
                                                                <IconPlus className="h-3.5 w-3.5" /> New
                                                            </button>
                                                        </div>
                                                        {fe.productTypeId && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.productTypeId}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <input
                                                            type="number"
                                                            min={1}
                                                            step={1}
                                                            aria-label={`Quantity row ${row.sourceRowNumber}`}
                                                            value={row.quantity}
                                                            onChange={e => updateRow(row.rowId, { quantity: e.target.value })}
                                                            className={`form-input text-xs !px-1.5 !py-1.5 !w-16 min-w-[64px] text-center ${
                                                                fe.quantity ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                            }`}
                                                        />
                                                        {fe.quantity && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.quantity}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <input
                                                            type="number"
                                                            min={0}
                                                            step="0.01"
                                                            aria-label={`Unit price row ${row.sourceRowNumber}`}
                                                            value={row.unitPrice}
                                                            onChange={e => updateRow(row.rowId, { unitPrice: e.target.value })}
                                                            className={`form-input text-xs !px-2 !py-1.5 !w-24 min-w-[92px] text-right ${
                                                                fe.unitPrice ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                            }`}
                                                        />
                                                        {fe.unitPrice && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.unitPrice}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <input
                                                            type="number"
                                                            min={0}
                                                            step="0.01"
                                                            aria-label={`MRP row ${row.sourceRowNumber}`}
                                                            value={row.mrp}
                                                            onChange={e => updateRow(row.rowId, { mrp: e.target.value })}
                                                            className={`form-input text-xs !px-2 !py-1.5 !w-24 min-w-[92px] text-right ${
                                                                fe.mrp ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                            }`}
                                                        />
                                                        {fe.mrp && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.mrp}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <input
                                                            type="number"
                                                            min={0}
                                                            max={28}
                                                            step="0.5"
                                                            aria-label={`GST rate row ${row.sourceRowNumber}`}
                                                            value={row.taxRate}
                                                            onChange={e => updateRow(row.rowId, { taxRate: e.target.value })}
                                                            className={`form-input text-xs !px-1.5 !py-1.5 !w-16 min-w-[64px] text-right ${
                                                                fe.taxRate ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                            }`}
                                                        />
                                                        {fe.taxRate && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.taxRate}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2">
                                                        <input
                                                            type="text"
                                                            aria-label={`Serial numbers row ${row.sourceRowNumber}`}
                                                            placeholder={
                                                                row.status === 'Ordered'
                                                                    ? 'Optional (Ordered)'
                                                                    : 'SN001|SN002'
                                                            }
                                                            value={row.serialNumbersRaw}
                                                            onChange={e => updateRow(row.rowId, { serialNumbersRaw: e.target.value })}
                                                            className={`form-input text-xs font-mono !px-2 !py-1.5 w-full ${
                                                                fe.serialNumbersRaw ? 'border-red-500 ring-1 ring-red-500/40' : ''
                                                            }`}
                                                        />
                                                        {fe.serialNumbersRaw && (
                                                            <span className="text-[11px] text-red-600 dark:text-red-400 block mt-0.5">
                                                                {fe.serialNumbersRaw}
                                                            </span>
                                                        )}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2 text-right font-medium text-text-primary pt-3 whitespace-nowrap">
                                                        {res?.computedTotal !== null && res?.computedTotal !== undefined
                                                            ? res.computedTotal.toFixed(2)
                                                            : '—'}
                                                    </td>

                                                    <td className="align-top !px-2 !py-2 text-center">
                                                        <button
                                                            type="button"
                                                            onClick={() => removeRow(row.rowId)}
                                                            className="btn-icon text-negative"
                                                            aria-label={`Remove row ${row.sourceRowNumber}`}
                                                        >
                                                            <IconTrash className="h-4 w-4" />
                                                        </button>
                                                    </td>
                                                </tr>
                                            );
                                        })
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}
            </main>

            <ModalFooter>
                <div className="flex flex-wrap items-center gap-2">
                    {step === 2 && format === 'csv' && (
                        <button
                            type="button"
                            onClick={() => setStep(1)}
                            className="btn-secondary"
                        >
                            Back to Mapping
                        </button>
                    )}
                    {step === 2 && validation.invalidCount > 0 && (
                        <button
                            type="button"
                            onClick={handleDownloadFailedRows}
                            className="btn-secondary inline-flex items-center gap-1.5"
                        >
                            <IconDownload className="h-4 w-4" />
                            Download remaining failed rows (CSV)
                        </button>
                    )}
                </div>

                <div className="flex items-center gap-3 ml-auto">
                    <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">
                        Cancel
                    </ModalCloseButton>
                    {step === 1 ? (
                        <button
                            type="button"
                            onClick={handleContinueToReview}
                            disabled={format === 'csv' ? rawRows.length === 0 : stagingRows.length === 0}
                            className="btn-primary"
                        >
                            Continue to Review & Fix
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={handleImport}
                            disabled={busy || importable.length === 0}
                            className="btn-primary"
                        >
                            Import {importable.length > 0 ? importable.length : ''} Valid Bill{importable.length === 1 ? '' : 's'}
                        </button>
                    )}
                </div>
            </ModalFooter>

            <QuickCreateEntityDrawer
                request={quickCreateRequest}
                onClose={() => setQuickCreateRequest(null)}
            />
        </Modal>
    );
};
