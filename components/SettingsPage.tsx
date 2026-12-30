import React, { useState, useRef, useEffect } from 'react';
import { useTheme } from '../context/ThemeContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useWorkspace } from '../context/WorkspaceContext.tsx';
import { useToast } from '../context/ToastContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { CollapsibleDisclosure } from './CollapsibleDisclosure.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { AuditLogViewer } from './AuditLogViewer.tsx';
import { UserManagement } from './UserManagement.tsx';
import { IconSun, IconMoon, IconX, IconPlus, IconTrash } from './icons.tsx';
import { INDIAN_STATES } from '../indianGST.ts';
import { api, aiTestConnection, aiOllamaModels, aiSemanticStatus } from '../utils/api.ts';
import { Firm, AiSettings, ReportPeriodPreference } from '../types.ts';
import { detectLegacyLocalStorage, readLegacyLocalStorageData, clearLegacyLocalStorage } from '../utils/localStorageMigration.ts';
import { PageHeader } from './PageHeader.tsx';
import { MobileConnectPanel } from './MobileConnectPanel.tsx';

const SettingsSection: React.FC<{ title: string; description: string; children: React.ReactNode }> = ({ title, description, children }) => (
    <div className="card-section-padded">
        <h3 className="text-lg font-bold text-text-primary mb-1">{title}</h3>
        <p className="text-sm text-text-muted mb-6">{description}</p>
        <div className="space-y-4">
            {children}
        </div>
    </div>
);

const FormField: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
    <div className="grid grid-cols-1 md:grid-cols-3 items-start gap-2">
        <div className="pt-1.5">
            <label className="font-medium text-text-secondary block">{label}</label>
            {hint && <p className="text-xs text-text-muted mt-0.5">{hint}</p>}
        </div>
        <div className="md:col-span-2">{children}</div>
    </div>
);


export const SettingsPage: React.FC = () => {
    const { theme, setTheme } = useTheme();
    const { config, addFirm, updateFirm, deleteFirm, updatePreferences } = useConfig();
    const { isDemoMode, refreshStatus } = useWorkspace();
    const { addToast } = useToast();
    const { userRole } = useAuth();
    const { mode: terminologyMode, setMode: setTerminologyMode, t, subtitle } = useTerminology();
    const importFileRef = useRef<HTMLInputElement>(null);
    const [legacyKeys, setLegacyKeys] = useState<string[]>([]);

    const [editingFirmId, setEditingFirmId] = useState<string>(config.firms[0]?.id || '');
    const [firmData, setFirmData] = useState<Firm | null>(config.firms.find(f => f.id === editingFirmId) || null);
    const [firmToDelete, setFirmToDelete] = useState<Firm | null>(null);
    const [preferences, setPreferences] = useState(config.preferences);
    const [newSaleCategory, setNewSaleCategory] = useState('');
    const [isResetModalOpen, setResetModalOpen] = useState(false);
    const [showImportConfirm, setShowImportConfirm] = useState(false);
    const [aiTesting, setAiTesting] = useState(false);

    // E-invoice GSP credentials are held server-side; the browser only ever
    // sees masked previews. Drafts here are cleared after a successful save.
    const [gspUrlDraft, setGspUrlDraft] = useState('');
    const [gspKeyDraft, setGspKeyDraft] = useState('');
    const [savingGsp, setSavingGsp] = useState(false);
    const [secretStatus, setSecretStatus] = useState<Record<string, { set: boolean; preview: string | null }>>({});
    const [backups, setBackups] = useState<{ name: string; sizeBytes: number; createdAt: string }[]>([]);
    const [creatingBackup, setCreatingBackup] = useState(false);
    const isAdmin = userRole === 'admin';

    useEffect(() => {
        if (!isAdmin) return;
        api.listSecrets().then(({ configured }) => setSecretStatus(configured)).catch(() => { /* admin-only */ });
        api.listBackups().then(({ backups: list }) => setBackups(list)).catch(() => { /* admin-only */ });
    }, [isAdmin]);

    const handleSaveGspCredentials = async () => {
        setSavingGsp(true);
        try {
            if (gspKeyDraft.trim()) await api.putSecret('eInvoiceApiKey', gspKeyDraft.trim());
            if (gspUrlDraft.trim()) await api.putSecret('eInvoiceGspUrl', gspUrlDraft.trim());
            setGspKeyDraft('');
            setGspUrlDraft('');
            const { configured } = await api.listSecrets();
            setSecretStatus(configured);
            addToast('GSP credentials saved server-side.', 'success');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Failed to save credentials', 'error');
        } finally {
            setSavingGsp(false);
        }
    };

    const handleCreateBackup = async () => {
        setCreatingBackup(true);
        try {
            const { file } = await api.createBackup();
            addToast(`Backup created: ${file.split('/').pop()}`, 'success');
            const { backups: list } = await api.listBackups();
            setBackups(list);
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Backup failed', 'error');
        } finally {
            setCreatingBackup(false);
        }
    };

    
    useEffect(() => {
        const match = config.firms.find(f => f.id === editingFirmId);
        if (match) {
            setFirmData(match);
        } else if (config.firms.length > 0) {
            setEditingFirmId(config.firms[0].id);
            setFirmData(config.firms[0]);
        } else {
            setFirmData(null);
        }
    }, [editingFirmId, config.firms]);

    useEffect(() => {
        setPreferences(config.preferences);
    }, [config.preferences]);

    useEffect(() => {
        setLegacyKeys(detectLegacyLocalStorage());
    }, []);

    const handleFirmDataChange = (field: 'shopDetails' | 'financials', key: string, value: any) => {
        if (!firmData) return;
        setFirmData({
            ...firmData,
            [field]: {
                ...firmData[field],
                [key]: value
            }
        });
    };
    
    const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (file) {
            if (file.size > 1024 * 1024) { // 1MB limit
                 addToast("File too large. Max 1MB.", 'error');
                 return;
            }
            try {
                const base64 = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result as string);
                    reader.onerror = reject;
                    reader.readAsDataURL(file);
                });
                handleFirmDataChange('shopDetails', 'logo', base64);
            } catch (error) {
                console.error(error);
                addToast("Failed to upload logo", 'error');
            }
        }
    };

    const handleSaveFirm = () => {
        if (firmData) {
            if (!firmData.shopDetails.name.trim()) {
                addToast('Firm name is required.', 'error');
                return;
            }
            updateFirm(firmData);
            addToast(`${firmData.shopDetails.name} settings saved!`, 'success');
        }
    };

    const handleAddFirm = () => {
        const nextNum = config.firms.length + 1;
        const created = addFirm({
            shopDetails: {
                name: `New Billing Firm ${nextNum}`,
                address: '',
                phone: '',
                email: '',
                gstin: '',
                stateCode: config.firms[0]?.shopDetails.stateCode || '27',
                invoicePrefix: `F${nextNum}`,
                invoiceTerms: '1. Goods once sold will not be taken back.\n2. Warranty as per manufacturer policy only.',
            },
            financials: {
                taxRegime: 'Regular',
                gstRate: 18,
                currencySymbol: '₹',
                financialYearStart: config.firms[0]?.financials.financialYearStart || '',
                upiId: '',
                bankName: '',
                bankAccountNumber: '',
                bankIfsc: '',
                bankBranch: '',
            },
        });
        setEditingFirmId(created.id);
        setFirmData(created);
        addToast(`Added "${created.shopDetails.name}". Update its details and click Save.`, 'info');
    };

    const handleConfirmDeleteFirm = () => {
        if (!firmToDelete) return;
        const deletedName = firmToDelete.shopDetails.name;
        const ok = deleteFirm(firmToDelete.id);
        setFirmToDelete(null);
        if (ok) {
            addToast(`Deleted firm "${deletedName}".`, 'warning');
        } else {
            addToast('At least one billing firm must remain configured.', 'error');
        }
    };

    const handleSavePreferences = () => {
        updatePreferences({
             ...preferences,
             defaultLowStockAlert: Number(preferences.defaultLowStockAlert),
             loyaltyProgram: {
                 ...preferences.loyaltyProgram,
                 earnRate: Number(preferences.loyaltyProgram.earnRate),
                 redemptionValue: Number(preferences.loyaltyProgram.redemptionValue),
                 tiers: {
                     silver: Number(preferences.loyaltyProgram.tiers.silver),
                     gold: Number(preferences.loyaltyProgram.tiers.gold),
                     platinum: Number(preferences.loyaltyProgram.tiers.platinum),
                 },
                 tierDiscounts: {
                     silver: Number(preferences.loyaltyProgram.tierDiscounts?.silver ?? 0),
                     gold: Number(preferences.loyaltyProgram.tierDiscounts?.gold ?? 2),
                     platinum: Number(preferences.loyaltyProgram.tierDiscounts?.platinum ?? 5),
                 }
             }
        });
        addToast('Preferences saved!', 'success');
    };

    const handleAddSaleCategory = () => {
        const trimmed = newSaleCategory.trim();
        if (!trimmed) return;
        const existing = preferences.saleCategories ?? [];
        if (existing.some(c => c.toLowerCase() === trimmed.toLowerCase())) {
            addToast('Category already exists.', 'warning');
            return;
        }
        setPreferences(p => ({ ...p, saleCategories: [...(p.saleCategories ?? []), trimmed] }));
        setNewSaleCategory('');
    };

    const handleRemoveSaleCategory = (category: string) => {
        setPreferences(p => ({
            ...p,
            saleCategories: (p.saleCategories ?? []).filter(c => c !== category),
        }));
    };

    const aiSettings: AiSettings = preferences.aiSettings ?? {
        enabled: false,
        provider: 'gemini',
        geminiModel: 'gemini-2.0-flash',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        ollamaVisionModel: 'auto',
        ollamaTextModel: 'auto',
        semanticLayerEnabled: true,
        semanticLayerUrl: 'http://127.0.0.1:8090',
    };

    const [ollamaModels, setOllamaModels] = useState<string[]>([]);
    const [ollamaModelsLoading, setOllamaModelsLoading] = useState(false);
    const [ollamaModelsError, setOllamaModelsError] = useState<string | null>(null);
    const [semanticStatus, setSemanticStatus] = useState<{
        enabled: boolean;
        available: boolean;
        url: string;
        message: string;
        latencyMs?: number;
    } | null>(null);
    const [semanticStatusLoading, setSemanticStatusLoading] = useState(false);

    useEffect(() => {
        if (!aiSettings.enabled || aiSettings.provider !== 'ollama') {
            setOllamaModels([]);
            setOllamaModelsError(null);
            setSemanticStatus(null);
            return;
        }

        let cancelled = false;
        const loadModels = async () => {
            setOllamaModelsLoading(true);
            setOllamaModelsError(null);
            try {
                const result = await aiOllamaModels({ aiSettings });
                if (cancelled) return;
                setOllamaModels(result.available ?? []);
            } catch (err) {
                if (cancelled) return;
                setOllamaModels([]);
                setOllamaModelsError(err instanceof Error ? err.message : 'Could not load Ollama models');
            } finally {
                if (!cancelled) setOllamaModelsLoading(false);
            }
        };

        const loadSemanticStatus = async () => {
            setSemanticStatusLoading(true);
            try {
                const result = await aiSemanticStatus({ aiSettings });
                if (!cancelled) setSemanticStatus(result);
            } catch (err) {
                if (!cancelled) {
                    setSemanticStatus({
                        enabled: !!aiSettings.semanticLayerEnabled,
                        available: false,
                        url: aiSettings.semanticLayerUrl || '',
                        message: err instanceof Error ? err.message : 'Status check failed',
                    });
                }
            } finally {
                if (!cancelled) setSemanticStatusLoading(false);
            }
        };

        const timer = window.setTimeout(() => {
            loadModels();
            loadSemanticStatus();
        }, 400);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [aiSettings.enabled, aiSettings.provider, aiSettings.ollamaBaseUrl, aiSettings.ollamaVisionModel, aiSettings.ollamaTextModel, aiSettings.semanticLayerEnabled, aiSettings.semanticLayerUrl]);

    const updateAiSettings = (partial: Partial<AiSettings>) => {
        setPreferences(p => ({
            ...p,
            aiSettings: { ...(p.aiSettings ?? aiSettings), ...partial },
        }));
    };

    const handleAiEnabledChange = (enabled: boolean) => {
        const nextAiSettings: AiSettings = { ...(preferences.aiSettings ?? aiSettings), enabled };
        setPreferences(p => ({ ...p, aiSettings: nextAiSettings }));
        updatePreferences({ aiSettings: nextAiSettings });
    };

    const handleSaveAiSettings = () => {
        updatePreferences({ aiSettings: preferences.aiSettings ?? aiSettings });
        addToast('AI settings saved!', 'success');
    };

    const handleTestAiConnection = async () => {
        setAiTesting(true);
        try {
            const result = await aiTestConnection({ aiSettings: preferences.aiSettings ?? aiSettings });
            addToast(result.message, result.ok ? 'success' : 'error');
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Connection test failed', 'error');
        } finally {
            setAiTesting(false);
        }
    };
    const handleImportLegacyLocalStorage = async () => {
        const data = readLegacyLocalStorageData();
        if (Object.keys(data).length === 0) {
            addToast('No legacy browser data found.', 'warning');
            return;
        }
        setShowImportConfirm(true);
    };

    const confirmImportLegacy = async () => {
        const data = readLegacyLocalStorageData();
        setShowImportConfirm(false);
        if (Object.keys(data).length === 0) return;
        try {
            await api.importData(data);
            clearLegacyLocalStorage();
            setLegacyKeys([]);
            addToast('Legacy data imported! Reload the page.', 'success');
            setTimeout(() => window.location.reload(), 1500);
        } catch (err) {
            addToast(err instanceof Error ? err.message : 'Import failed', 'error');
        }
    };

    const handleExportData = async () => {
        try {
            const data = await api.getAllData();
            const jsonString = `data:text/json;charset=utf-8,${encodeURIComponent(JSON.stringify(data, null, 2))}`;
            const link = document.createElement("a");
            link.href = jsonString;
            link.download = `bsms-backup-${new Date().toISOString().split('T')[0]}.json`;
            link.click();
            addToast('Data exported successfully!', 'success');
        } catch (error) {
            console.error("Failed to export data:", error);
            addToast('Failed to export data.', 'error');
        }
    };
    
    const handleImportData = (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const text = e.target?.result;
                if (typeof text !== 'string') throw new Error("Invalid file content");
                const data = JSON.parse(text);
                const expectedKeys = ['inventory', 'transactions', 'productTypes', 'config'];
                if (!expectedKeys.some(key => key in data)) {
                    throw new Error("Invalid backup file format.");
                }

                await api.importData(data);
                addToast('Data imported successfully! App will now reload.', 'success');
                setTimeout(() => window.location.reload(), 2000);
            } catch (error) {
                console.error("Failed to import data:", error);
                addToast(error instanceof Error ? error.message : 'Failed to import data.', 'error');
            }
        };
        reader.readAsText(file);
    };
    
    const confirmResetApp = async () => {
        try {
            await api.resetData();
            api.invalidateHydration();
            setResetModalOpen(false);
            addToast(
                isDemoMode
                    ? 'Demo Sandbox data has been cleared. Reloading...'
                    : 'Live Books have been reset. Redirecting to Company Setup...',
                'warning'
            );
            await refreshStatus();
            setTimeout(() => window.location.reload(), 1200);
        } catch (error) {
            console.error("Failed to reset data:", error);
            addToast('Failed to reset application data.', 'error');
        }
    };

    return (
        <div className="page-shell">
            <PageHeader title="Settings" />
            
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
                <div className="space-y-6">
                    {/* Firm Settings */}
                    <div className="card-section">
                        <div className="p-4 border-b border-border-color">
                            <div className="flex items-start justify-between gap-3">
                                <div>
                                    <h3 className="text-lg font-bold text-text-primary">Firm Management</h3>
                                    <p className="text-sm text-text-muted">Configure invoice, GST, and bank details for each billing entity.</p>
                                </div>
                                <button
                                    type="button"
                                    onClick={handleAddFirm}
                                    className="btn-secondary btn-sm flex items-center gap-1 flex-shrink-0"
                                >
                                    <IconPlus className="h-4 w-4" />
                                    <span>Add Firm</span>
                                </button>
                            </div>
                            {config.firms.length > 1 && (
                                <p className="text-xs text-status-blue-text mt-2 bg-status-blue-bg/40 border border-status-blue-text/20 rounded-lg px-3 py-2">
                                    Inventory is shared — all firms draw from the same physical stock. Firm settings only affect invoices, purchases, and reports.
                                </p>
                            )}
                            <div className="mt-4 firm-switcher">
                                {config.firms.map(firm => (
                                    <button 
                                        key={firm.id} 
                                        onClick={() => setEditingFirmId(firm.id)}
                                        className={`firm-switcher-btn ${editingFirmId === firm.id ? 'active' : ''}`}
                                    >
                                        {firm.shopDetails.name}
                                    </button>
                                ))}
                            </div>
                        </div>

                        {firmData && (
                            <div className="p-4 md:p-6 space-y-6">
                                <div className="space-y-4">
                                     <h4 className="font-bold text-text-primary">Shop & Invoice Details</h4>
                                    <FormField label="Shop Name"><input type="text" value={firmData.shopDetails.name} onChange={e => handleFirmDataChange('shopDetails', 'name', e.target.value)} className="form-input" /></FormField>
                                    <FormField label="Address"><input type="text" value={firmData.shopDetails.address} onChange={e => handleFirmDataChange('shopDetails', 'address', e.target.value)} className="form-input" /></FormField>
                                    <FormField label="Phone"><input type="text" value={firmData.shopDetails.phone} onChange={e => handleFirmDataChange('shopDetails', 'phone', e.target.value)} className="form-input" /></FormField>
                                    <FormField label="Email"><input type="email" value={firmData.shopDetails.email} onChange={e => handleFirmDataChange('shopDetails', 'email', e.target.value)} className="form-input" /></FormField>
                                    <FormField label="GSTIN"><input type="text" maxLength={15} value={firmData.shopDetails.gstin} onChange={e => handleFirmDataChange('shopDetails', 'gstin', e.target.value.toUpperCase())} className="form-input font-mono uppercase" placeholder="e.g. 27AABCU9603R1ZM" /></FormField>
                                    <FormField label="State (Place of Supply)">
                                        <select
                                            value={firmData.shopDetails.stateCode || ''}
                                            onChange={e => handleFirmDataChange('shopDetails', 'stateCode', e.target.value)}
                                            className="form-input"
                                        >
                                            <option value="">Select State</option>
                                            {INDIAN_STATES.map(s => (
                                                <option key={s.code} value={s.code}>{s.code} - {s.name}</option>
                                            ))}
                                        </select>
                                    </FormField>
                                    <FormField label="Invoice Prefix">
                                        <input
                                            type="text"
                                            maxLength={12}
                                            value={firmData.shopDetails.invoicePrefix || ''}
                                            onChange={e => handleFirmDataChange('shopDetails', 'invoicePrefix', e.target.value.toUpperCase())}
                                            className="form-input font-mono uppercase"
                                            placeholder="e.g. INV"
                                        />
                                    </FormField>
                                    <FormField label="Invoice Terms (Footer)">
                                        <textarea 
                                            value={firmData.shopDetails.invoiceTerms || ''} 
                                            onChange={e => handleFirmDataChange('shopDetails', 'invoiceTerms', e.target.value)} 
                                            className="form-input h-24"
                                            placeholder="e.g., Goods once sold will not be taken back."
                                        />
                                    </FormField>
                                    <FormField label="Shop Logo">
                                        <div className="flex items-center gap-4">
                                            {firmData.shopDetails.logo && (
                                                <div className="relative group">
                                                    <img src={firmData.shopDetails.logo} alt="Logo Preview" className="h-16 w-16 object-contain border border-border-color rounded bg-white" />
                                                    <button 
                                                        onClick={() => handleFirmDataChange('shopDetails', 'logo', undefined)}
                                                        className="absolute -top-2 -right-2 bg-red-500 text-white rounded-full p-1 opacity-0 group-hover:opacity-100 transition-opacity"
                                                        title="Remove Logo"
                                                    >
                                                        <IconX className="h-3 w-3" />
                                                    </button>
                                                </div>
                                            )}
                                            <label className="cursor-pointer bg-bg-tertiary hover:bg-border-color text-text-secondary px-4 py-2 rounded-lg text-sm font-medium transition">
                                                <span>Upload Logo</span>
                                                <input type="file" accept="image/*" className="hidden" onChange={handleLogoUpload} />
                                            </label>
                                            <span className="text-xs text-text-muted">Max 1MB</span>
                                        </div>
                                    </FormField>
                                </div>
                                <div className="space-y-4 pt-6 border-t border-border-color">
                                    <h4 className="font-bold text-text-primary">Financial, Tax & Bank Details</h4>
                                    <FormField label="Tax Regime" hint={firmData.financials.taxRegime === 'Composition' ? subtitle('taxRegimeComposition') : undefined}>
                                        <select value={firmData.financials.taxRegime} onChange={e => handleFirmDataChange('financials', 'taxRegime', e.target.value)} className="form-input">
                                            <option value="Regular">Regular</option><option value="Composition">{t('taxRegimeComposition')}</option>
                                        </select>
                                    </FormField>
                                    <FormField label="GST Rate (%)">
                                        <input type="number" value={firmData.financials.gstRate} onChange={e => handleFirmDataChange('financials', 'gstRate', Number(e.target.value))} className="form-input" />
                                    </FormField>
                                    <FormField label="Financial Year Start">
                                        <input
                                            type="date"
                                            value={firmData.financials.financialYearStart || ''}
                                            onChange={e => handleFirmDataChange('financials', 'financialYearStart', e.target.value)}
                                            className="form-input"
                                        />
                                    </FormField>
                                    <FormField label={t('upiIdLabel')}>
                                        <input 
                                            type="text" 
                                            value={firmData.financials.upiId || ''} 
                                            onChange={e => handleFirmDataChange('financials', 'upiId', e.target.value)} 
                                            className="form-input" 
                                            placeholder="e.g. mobile@upi"
                                        />
                                        <p className="text-xs text-text-muted mt-1">Customers can scan a generated QR code on the bill to pay directly to this ID.</p>
                                    </FormField>
                                    <FormField label="Bank Name">
                                        <input
                                            type="text"
                                            value={firmData.financials.bankName || ''}
                                            onChange={e => handleFirmDataChange('financials', 'bankName', e.target.value)}
                                            className="form-input"
                                            placeholder="e.g. State Bank of India"
                                        />
                                    </FormField>
                                    <FormField label="Account Number">
                                        <input
                                            type="text"
                                            value={firmData.financials.bankAccountNumber || ''}
                                            onChange={e => handleFirmDataChange('financials', 'bankAccountNumber', e.target.value)}
                                            className="form-input font-mono"
                                            placeholder="Account number"
                                        />
                                    </FormField>
                                    <FormField label="IFSC Code">
                                        <input
                                            type="text"
                                            value={firmData.financials.bankIfsc || ''}
                                            onChange={e => handleFirmDataChange('financials', 'bankIfsc', e.target.value.toUpperCase())}
                                            className="form-input font-mono uppercase"
                                            placeholder="e.g. SBIN0001234"
                                        />
                                    </FormField>
                                    <FormField label="Bank Branch">
                                        <input
                                            type="text"
                                            value={firmData.financials.bankBranch || ''}
                                            onChange={e => handleFirmDataChange('financials', 'bankBranch', e.target.value)}
                                            className="form-input"
                                            placeholder="e.g. MG Road Branch"
                                        />
                                    </FormField>
                                </div>
                                <div className="flex items-center justify-between gap-3 pt-2">
                                    {config.firms.length > 1 ? (
                                        <button
                                            type="button"
                                            onClick={() => setFirmToDelete(firmData)}
                                            className="btn-danger btn-sm flex items-center gap-1.5"
                                        >
                                            <IconTrash className="h-4 w-4" />
                                            <span>Delete Firm</span>
                                        </button>
                                    ) : <span />}
                                    <button onClick={handleSaveFirm} className="btn-primary btn-sm">Save {firmData.shopDetails.name} Details</button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div className="space-y-6">
                     <SettingsSection title="Appearance" description="Choose how the application looks.">
                        <FormField label="Theme">
                             <div className="flex items-center gap-2 p-1 bg-bg-primary rounded-lg border border-border-color">
                                <button onClick={() => setTheme('light')} className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition w-full justify-center ${theme === 'light' ? 'bg-bg-secondary shadow-sm text-text-primary' : 'text-text-muted hover:bg-bg-secondary/50'}`} aria-pressed={theme === 'light'}><IconSun className="h-5 w-5" /> Light</button>
                                <button onClick={() => setTheme('dark')} className={`flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium transition w-full justify-center ${theme === 'dark' ? 'bg-bg-secondary shadow-sm text-text-primary' : 'text-text-muted hover:bg-bg-secondary/50'}`} aria-pressed={theme === 'dark'}><IconMoon className="h-5 w-5" /> Dark</button>
                            </div>
                        </FormField>
                    </SettingsSection>

                    <SettingsSection title="Application Preferences" description="Customize your user experience.">
                        <FormField label={t('terminologyModeLabel')} hint={subtitle('terminologyModeLabel')}>
                            <div className="flex items-center gap-2 p-1 bg-bg-primary rounded-lg border border-border-color">
                                <button
                                    type="button"
                                    onClick={() => setTerminologyMode('simple')}
                                    aria-pressed={terminologyMode === 'simple'}
                                    className={`flex items-center justify-center px-3 py-1.5 rounded-md text-sm font-medium transition w-full ${terminologyMode === 'simple' ? 'bg-bg-secondary shadow-sm text-text-primary' : 'text-text-muted hover:bg-bg-secondary/50'}`}
                                >
                                    Simple
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setTerminologyMode('accounting')}
                                    aria-pressed={terminologyMode === 'accounting'}
                                    className={`flex items-center justify-center px-3 py-1.5 rounded-md text-sm font-medium transition w-full ${terminologyMode === 'accounting' ? 'bg-bg-secondary shadow-sm text-text-primary' : 'text-text-muted hover:bg-bg-secondary/50'}`}
                                >
                                    Accounting
                                </button>
                            </div>
                        </FormField>
                        <FormField label="Default Firm for New Sales">
                            <select value={preferences.defaultFirmId} onChange={e => setPreferences(p => ({...p, defaultFirmId: e.target.value as any}))} className="form-input">
                                {config.firms.map(f => <option key={f.id} value={f.id}>{f.shopDetails.name}</option>)}
                            </select>
                            {config.firms.length > 1 && (
                                <p className="text-xs text-text-muted mt-1">Default invoice firm only — stock is shared across all firms.</p>
                            )}
                        </FormField>
                        <FormField label="Default Dashboard View">
                            <select value={preferences.defaultDashboardView} onChange={e => setPreferences(p => ({...p, defaultDashboardView: e.target.value as ReportPeriodPreference}))} className="form-input">
                                <option value="today">Today</option>
                                <option value="last7">Last 7 Days</option>
                                <option value="last30">Last 30 Days</option>
                                <option value="this_week">This Week</option>
                                <option value="prev_week">Last Week</option>
                                <option value="month">This Month</option>
                                <option value="prev_month">Last Month</option>
                                <option value="this_year">This Year</option>
                                <option value="prev_year">Last Year</option>
                            </select>
                        </FormField>
                         <FormField label="Default Low Stock Alert">
                            <input type="number" value={preferences.defaultLowStockAlert} onChange={e => setPreferences(p => ({...p, defaultLowStockAlert: Number(e.target.value)}))} className="form-input" />
                        </FormField>
                        <FormField label="Browser Due-Date Notifications">
                            <div className="flex items-center gap-2 pt-2">
                                <input
                                    type="checkbox"
                                    checked={preferences.browserNotificationsEnabled || false}
                                    onChange={async e => {
                                        const enabled = e.target.checked;
                                        if (enabled && 'Notification' in window && Notification.permission === 'default') {
                                            const perm = await Notification.requestPermission();
                                            if (perm !== 'granted') {
                                                addToast('Browser notification permission denied.', 'warning');
                                                return;
                                            }
                                        }
                                        setPreferences(p => ({ ...p, browserNotificationsEnabled: enabled }));
                                    }}
                                    className="h-5 w-5 rounded border-border-color text-brand-red focus:ring-brand-red"
                                />
                                <span className="text-sm text-text-secondary">Show desktop alerts for due dates</span>
                            </div>
                        </FormField>
                    </SettingsSection>

                    <SettingsSection title="Sale Categories" description="Categories shown when recording a sale (2-Wheeler, Truck, Inverter, etc.).">
                        <div className="space-y-2">
                            {(preferences.saleCategories ?? []).map(cat => (
                                <div key={cat} className="flex items-center justify-between gap-2 p-2 bg-bg-primary rounded-lg border border-border-color">
                                    <span className="text-sm text-text-primary">{cat}</span>
                                    <button
                                        type="button"
                                        onClick={() => handleRemoveSaleCategory(cat)}
                                        className="text-xs text-red-500 hover:text-red-700 px-2 py-1"
                                    >
                                        Remove
                                    </button>
                                </div>
                            ))}
                            {(preferences.saleCategories ?? []).length === 0 && (
                                <p className="text-sm text-text-muted">No categories configured. Add one below.</p>
                            )}
                        </div>
                        <FormField label="Add Category">
                            <div className="flex gap-2">
                                <input
                                    type="text"
                                    value={newSaleCategory}
                                    onChange={e => setNewSaleCategory(e.target.value)}
                                    onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), handleAddSaleCategory())}
                                    className="form-input"
                                    placeholder="e.g. Truck, Inverter, Generator"
                                />
                                <button type="button" onClick={handleAddSaleCategory} className="btn-secondary btn-sm whitespace-nowrap">Add</button>
                            </div>
                            <p className="text-xs text-text-muted mt-1">These categories appear in sales, products, and reports.</p>
                        </FormField>
                        <div className="flex justify-end mt-4"><button onClick={handleSavePreferences} className="btn-primary btn-sm">Save Categories</button></div>
                    </SettingsSection>

                    {userRole === 'admin' && (
                    <SettingsSection title="AI Assistant" description={t('aiSectionDesc')}>
                        <FormField label="Enable AI">
                            <label className="flex items-center gap-2 pt-2 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={aiSettings.enabled}
                                    onChange={e => handleAiEnabledChange(e.target.checked)}
                                    className="h-5 w-5 rounded border-border-color text-brand-red focus:ring-brand-red"
                                />
                                <span className="text-sm text-text-secondary">Enable AI features</span>
                            </label>
                        </FormField>
                        {aiSettings.enabled && (
                            <>
                                <FormField label="Provider">
                                    <select
                                        value={aiSettings.provider}
                                        onChange={e => updateAiSettings({ provider: e.target.value as AiSettings['provider'] })}
                                        className="form-input w-auto"
                                    >
                                        <option value="gemini">Google Gemini</option>
                                        <option value="ollama">{t('aiProviderOllamaOption')}</option>
                                    </select>
                                </FormField>
                                <CollapsibleDisclosure
                                    title="Advanced technical setup"
                                    description="API keys, local AI server address, model selection, and smart caching."
                                    badge="Advanced"
                                >
                                    {aiSettings.provider === 'gemini' && (
                                        <>
                                            <FormField label={t('geminiApiKeyLabel')} hint={subtitle('geminiApiKeyLabel')}>
                                                <input
                                                    type="password"
                                                    value={aiSettings.geminiApiKey || ''}
                                                    onChange={e => updateAiSettings({ geminiApiKey: e.target.value })}
                                                    className="form-input"
                                                    placeholder={t('geminiApiKeyPlaceholder')}
                                                />
                                            </FormField>
                                            <FormField label="Gemini Model">
                                                <input
                                                    type="text"
                                                    value={aiSettings.geminiModel || 'gemini-2.0-flash'}
                                                    onChange={e => updateAiSettings({ geminiModel: e.target.value })}
                                                    className="form-input"
                                                    placeholder="gemini-2.0-flash"
                                                />
                                            </FormField>
                                        </>
                                    )}
                                    {aiSettings.provider === 'ollama' && (
                                        <>
                                            <FormField label={t('ollamaBaseUrlLabel')} hint={subtitle('ollamaBaseUrlLabel')}>
                                                <input
                                                    type="url"
                                                    value={aiSettings.ollamaBaseUrl || 'http://127.0.0.1:11434'}
                                                    onChange={e => updateAiSettings({ ollamaBaseUrl: e.target.value })}
                                                    className="form-input"
                                                    placeholder="http://127.0.0.1:11434"
                                                />
                                            </FormField>
                                            <FormField label="Vision Model">
                                                <select
                                                    value={aiSettings.ollamaVisionModel || 'auto'}
                                                    onChange={e => updateAiSettings({ ollamaVisionModel: e.target.value })}
                                                    className="form-input w-auto min-w-[16rem]"
                                                    disabled={ollamaModelsLoading}
                                                >
                                                    <option value="auto">Auto (recommended)</option>
                                                    {ollamaModels.map(model => (
                                                        <option key={`vision-${model}`} value={model}>{model}</option>
                                                    ))}
                                                </select>
                                                <p className="text-xs text-text-muted mt-1">
                                                    Used for reading supplier bills. Auto picks a vision-capable model if installed, otherwise your smallest model.
                                                </p>
                                                {ollamaModelsLoading && (
                                                    <p className="text-xs text-text-muted mt-1">Loading models from local AI server…</p>
                                                )}
                                                {ollamaModelsError && (
                                                    <p className="text-xs text-red-600 mt-1">{ollamaModelsError}</p>
                                                )}
                                            </FormField>
                                            <FormField label="Text Model">
                                                <select
                                                    value={aiSettings.ollamaTextModel || 'auto'}
                                                    onChange={e => updateAiSettings({ ollamaTextModel: e.target.value })}
                                                    className="form-input w-auto min-w-[16rem]"
                                                    disabled={ollamaModelsLoading}
                                                >
                                                    <option value="auto">Auto (recommended)</option>
                                                    {ollamaModels.map(model => (
                                                        <option key={`text-${model}`} value={model}>{model}</option>
                                                    ))}
                                                </select>
                                                <p className="text-xs text-text-muted mt-1">
                                                    Used for chat and insights when smart caching falls back to direct local AI. Auto picks the smallest non-vision model.
                                                </p>
                                            </FormField>
                                            <FormField label={t('semanticLayerLabel')} hint={subtitle('semanticLayerLabel')}>
                                                <div className="space-y-2">
                                                    <label className="inline-flex items-center gap-2 text-sm text-text-secondary">
                                                        <input
                                                            type="checkbox"
                                                            checked={aiSettings.semanticLayerEnabled !== false}
                                                            onChange={e => updateAiSettings({ semanticLayerEnabled: e.target.checked })}
                                                            className="h-4 w-4 rounded border-border-color text-brand-red focus:ring-brand-red"
                                                        />
                                                        {t('smartCacheRagLabel')}
                                                    </label>
                                                    {semanticStatusLoading ? (
                                                        <p className="text-xs text-text-muted">Checking cache status…</p>
                                                    ) : semanticStatus ? (
                                                        <p className={`text-xs ${semanticStatus.available ? 'text-green-600' : 'text-text-muted'}`}>
                                                            {semanticStatus.available ? 'Available' : 'Unavailable'}
                                                            {semanticStatus.url ? ` · ${semanticStatus.url}` : ''}
                                                            {semanticStatus.latencyMs != null ? ` · ${semanticStatus.latencyMs}ms` : ''}
                                                            {semanticStatus.message ? ` — ${semanticStatus.message}` : ''}
                                                        </p>
                                                    ) : null}
                                                </div>
                                            </FormField>
                                        </>
                                    )}
                                </CollapsibleDisclosure>
                                <div className="flex justify-end gap-2 mt-4">
                                    <button type="button" onClick={handleTestAiConnection} disabled={aiTesting} className="btn-secondary btn-sm">
                                        {aiTesting ? 'Testing…' : 'Test connection'}
                                    </button>
                                    <button type="button" onClick={handleSaveAiSettings} className="btn-primary btn-sm">Save AI Settings</button>
                                </div>
                            </>
                        )}
                        {!aiSettings.enabled && (
                            <div className="flex justify-end mt-4">
                                <button type="button" onClick={handleSaveAiSettings} className="btn-primary btn-sm">Save AI Settings</button>
                            </div>
                        )}
                    </SettingsSection>
                    )}

                    <SettingsSection title={t('eInvoiceSectionTitle')} description={t('eInvoiceSectionDesc')}>
                        <FormField label="Generation Mode">
                            <select
                                value={preferences.eInvoiceMode ?? 'mock'}
                                onChange={e => setPreferences(p => ({ ...p, eInvoiceMode: e.target.value as 'mock' | 'live' }))}
                                className="form-input"
                            >
                                <option value="mock">Sandbox / Mock (not filed)</option>
                                <option value="live">{t('eInvoiceLiveOption')}</option>
                            </select>
                        </FormField>
                        <FormField label="Turnover E-Invoice Mandate">
                            <div className="flex items-center gap-2 pt-1">
                                <input
                                    type="checkbox"
                                    checked={preferences.eInvoiceMandateApplied ?? false}
                                    onChange={e => setPreferences(p => ({ ...p, eInvoiceMandateApplied: e.target.checked }))}
                                    className="h-5 w-5 rounded border-border-color text-brand-red focus:ring-brand-red"
                                />
                                <span className="text-sm text-text-secondary">{t('eInvoiceMandateText')}</span>
                            </div>
                        </FormField>
                        <CollapsibleDisclosure
                            title="Advanced technical setup"
                            description="Configure live e-invoicing provider endpoint URL and API key."
                            badge="Advanced"
                        >
                            <FormField label={`${t('gspEndpointUrlLabel')} ${secretStatus.eInvoiceGspUrl?.set ? `(saved: ${secretStatus.eInvoiceGspUrl.preview})` : ''}`}>
                                <input type="url" value={gspUrlDraft} onChange={e => setGspUrlDraft(e.target.value)} className="form-input" placeholder={secretStatus.eInvoiceGspUrl?.set ? 'Saved — enter a new URL to replace' : 'https://gsp.example.com/api'} autoComplete="off" />
                            </FormField>
                            <FormField label={`${t('gspApiKeyLabel')} ${secretStatus.eInvoiceApiKey?.set ? `(saved: ${secretStatus.eInvoiceApiKey.preview})` : ''}`}>
                                <input type="password" value={gspKeyDraft} onChange={e => setGspKeyDraft(e.target.value)} className="form-input" placeholder={secretStatus.eInvoiceApiKey?.set ? 'Saved — enter a new key to replace' : 'Required for live generation'} autoComplete="new-password" />
                            </FormField>
                            <div className="flex justify-end">
                                <button onClick={handleSaveGspCredentials} disabled={savingGsp || (!gspKeyDraft.trim() && !gspUrlDraft.trim())} className="btn-primary btn-sm disabled:opacity-50">
                                    {savingGsp ? 'Saving…' : 'Save Credentials Securely'}
                                </button>
                            </div>
                        </CollapsibleDisclosure>
                        <div className="flex justify-end mt-4">
                            <button onClick={handleSavePreferences} className="btn-secondary btn-sm">Save Preferences</button>
                        </div>
                    </SettingsSection>

                    {isAdmin && (
                        <SettingsSection title="Data & Backups" description={t('backupSectionDesc')}>
                            <div className="flex items-center justify-between gap-4">
                                <p className="text-sm text-text-muted">{backups.length === 0 ? 'No server backups yet.' : `${backups.length} backup file(s) saved on server.`}</p>
                                <button onClick={handleCreateBackup} disabled={creatingBackup} className="btn-primary btn-sm disabled:opacity-50">
                                    {creatingBackup ? 'Backing up…' : 'Create Backup Now'}
                                </button>
                            </div>
                            <CollapsibleDisclosure
                                title="Advanced backup details"
                                description="Inspect backup storage details and individual server snapshot files."
                                badge="Advanced"
                            >
                                <p className="text-xs text-text-muted">{t('backupTechnicalDetails')}</p>
                                {backups.length > 0 ? (
                                    <ul className="text-xs text-text-muted space-y-1 max-h-32 overflow-y-auto">
                                        {backups.map(b => (
                                            <li key={b.name} className="flex justify-between font-mono">
                                                <span>{b.name}</span>
                                                <span>{(b.sizeBytes / 1024).toFixed(0)} KB</span>
                                            </li>
                                        ))}
                                    </ul>
                                ) : (
                                    <p className="text-xs text-text-muted">No snapshot files created yet.</p>
                                )}
                            </CollapsibleDisclosure>
                        </SettingsSection>
                    )}
                    
                    <SettingsSection title="Loyalty Program" description="Configure point system tiers.">
                        <FormField label="Enable Loyalty Program">
                             <div className="flex items-center gap-2 pt-2">
                                <input type="checkbox" checked={preferences.loyaltyProgram.enabled} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, enabled: e.target.checked}}))} className="h-5 w-5 rounded border-border-color text-brand-red focus:ring-brand-red" />
                                <span className="text-sm text-text-secondary">Enable Points</span>
                            </div>
                        </FormField>
                        {preferences.loyaltyProgram.enabled && (
                            <>
                                <FormField label="Spend to Earn 1 Point">
                                   <div className="flex items-center gap-2">
                                     <span className="text-sm text-text-muted">Spend</span>
                                     <input type="number" value={preferences.loyaltyProgram.earnRate} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, earnRate: Number(e.target.value)}}))} className="form-input w-24" />
                                     <span className="text-sm text-text-muted">to earn 1 Point</span>
                                   </div>
                                </FormField>
                                <FormField label="Value of 1 Point">
                                    <div className="flex items-center gap-2">
                                     <span className="text-sm text-text-muted">1 Point =</span>
                                     <input type="number" value={preferences.loyaltyProgram.redemptionValue} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, redemptionValue: Number(e.target.value)}}))} className="form-input w-24" />
                                     <span className="text-sm text-text-muted">Currency Units</span>
                                   </div>
                                </FormField>
                                <div className="border-t border-border-color pt-4 mt-2">
                                    <h4 className="text-sm font-bold text-text-primary mb-3">Tier Discount Benefits (%)</h4>
                                    <div className="grid grid-cols-3 gap-3">
                                        <FormField label="Silver %">
                                            <input type="number" value={preferences.loyaltyProgram.tierDiscounts?.silver ?? 0} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, tierDiscounts: {...(p.loyaltyProgram.tierDiscounts || { silver: 0, gold: 2, platinum: 5 }), silver: Number(e.target.value)}} }))} className="form-input" />
                                        </FormField>
                                        <FormField label="Gold %">
                                            <input type="number" value={preferences.loyaltyProgram.tierDiscounts?.gold ?? 2} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, tierDiscounts: {...(p.loyaltyProgram.tierDiscounts || { silver: 0, gold: 2, platinum: 5 }), gold: Number(e.target.value)}} }))} className="form-input" />
                                        </FormField>
                                        <FormField label="Platinum %">
                                            <input type="number" value={preferences.loyaltyProgram.tierDiscounts?.platinum ?? 5} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, tierDiscounts: {...(p.loyaltyProgram.tierDiscounts || { silver: 0, gold: 2, platinum: 5 }), platinum: Number(e.target.value)}} }))} className="form-input" />
                                        </FormField>
                                    </div>
                                </div>
                                <div className="border-t border-border-color pt-4 mt-2">
                                    <h4 className="text-sm font-bold text-text-primary mb-3">Tier Thresholds (Spend Amount)</h4>
                                    <div className="space-y-3">
                                        <FormField label="Silver Tier Starts At">
                                            <input type="number" value={preferences.loyaltyProgram.tiers.silver} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, tiers: {...p.loyaltyProgram.tiers, silver: Number(e.target.value)}} }))} className="form-input" />
                                        </FormField>
                                         <FormField label="Gold Tier Starts At">
                                            <input type="number" value={preferences.loyaltyProgram.tiers.gold} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, tiers: {...p.loyaltyProgram.tiers, gold: Number(e.target.value)}} }))} className="form-input" />
                                        </FormField>
                                         <FormField label="Platinum Tier Starts At">
                                            <input type="number" value={preferences.loyaltyProgram.tiers.platinum} onChange={e => setPreferences(p => ({...p, loyaltyProgram: {...p.loyaltyProgram, tiers: {...p.loyaltyProgram.tiers, platinum: Number(e.target.value)}} }))} className="form-input" />
                                        </FormField>
                                    </div>
                                </div>
                            </>
                        )}
                        <div className="flex justify-end mt-4"><button onClick={handleSavePreferences} className="btn-primary btn-sm">Save Preferences</button></div>
                    </SettingsSection>

                    <SettingsSection title="Data Management" description="Export, import, or reset all application data.">
                        {legacyKeys.length > 0 && (
                            <CollapsibleDisclosure
                                title="Advanced migration"
                                description="Older browser-saved data was detected on this device."
                                badge={`${legacyKeys.length} found`}
                            >
                                <div className="p-3 bg-yellow-500/10 border border-yellow-500/30 rounded-lg">
                                    <p className="text-sm text-yellow-700 dark:text-yellow-300 mb-2">
                                        Found {t('legacyBrowserStorageName')} ({legacyKeys.join(', ')}). Import it to the server?
                                    </p>
                                    <button onClick={handleImportLegacyLocalStorage} className="btn-warning btn-sm">
                                        Import from Browser Storage
                                    </button>
                                </div>
                            </CollapsibleDisclosure>
                        )}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <button onClick={handleExportData} className="btn-secondary w-full">Export All Data</button>
                            <div>
                                 <input type="file" ref={importFileRef} className="hidden" accept=".json" onChange={handleImportData} />
                                 <button onClick={() => importFileRef.current?.click()} className="btn-secondary w-full">Import from Backup</button>
                            </div>
                        </div>
                         <div className="p-4 bg-red-800/20 border border-red-500/30 rounded-lg mt-4">
                             <h4 className="font-bold text-red-400">Danger Zone ({isDemoMode ? 'Demo Sandbox' : 'Live Books'})</h4>
                             <p className="text-sm text-red-400/80 mt-1 mb-3">
                                 {isDemoMode
                                     ? 'Resetting will clear all Demo Sandbox collections. Your Live Books remain completely untouched.'
                                     : 'Resetting will clear all Live Books collections (sales, inventory, firms) and return to the Create Company wizard. A pre-reset snapshot is saved.'}
                             </p>
                             <button onClick={() => setResetModalOpen(true)} className="btn-danger w-full">
                                 {isDemoMode ? 'Reset Demo Sandbox' : 'Reset Application'}
                             </button>
                         </div>
                    </SettingsSection>

                    {userRole === 'admin' && (
                        <div className="hidden md:block">
                            <SettingsSection
                                title="Mobile Companion"
                                description="Pair a phone on the same Wi‑Fi for barcode scanning, stock counts, and invoice photos."
                            >
                                <MobileConnectPanel />
                            </SettingsSection>
                        </div>
                    )}

                    {userRole === 'admin' && (
                        <SettingsSection title="User Management" description="Create and manage staff accounts.">
                            <UserManagement />
                        </SettingsSection>
                    )}

                    <SettingsSection title="Audit Log" description="History of deletions and critical actions.">
                        <AuditLogViewer />
                    </SettingsSection>
                </div>
            </div>

            {isResetModalOpen && (
                <ConfirmationModal
                    title={isDemoMode ? 'Reset Demo Sandbox' : 'Reset Application'}
                    message={
                        isDemoMode
                            ? 'Are you sure you want to clear all Demo Sandbox data? Live Books will not be affected.'
                            : 'Are you sure you want to clear ALL Live Books data and restart company setup? This cannot be undone.'
                    }
                    confirmText={isDemoMode ? 'Yes, Reset Demo' : 'Yes, Delete Everything'}
                    onConfirm={confirmResetApp}
                    onCancel={() => setResetModalOpen(false)}
                />
            )}
            {firmToDelete && (
                <ConfirmationModal
                    title="Delete Billing Firm"
                    message={`Delete "${firmToDelete.shopDetails.name}"? Existing historical invoices will remain, but this firm will no longer be available for new billing.`}
                    confirmText="Delete Firm"
                    onConfirm={handleConfirmDeleteFirm}
                    onCancel={() => setFirmToDelete(null)}
                />
            )}
            {showImportConfirm && (
                <ConfirmationModal
                    title="Import Legacy Data"
                    message={`Import ${legacyKeys.length || Object.keys(readLegacyLocalStorageData()).length} dataset(s) from ${t('legacyBrowserStorageName')}? This merges into the server.`}
                    variant="default"
                    confirmText="Import"
                    onConfirm={confirmImportLegacy}
                    onCancel={() => setShowImportConfirm(false)}
                />
            )}
        </div>
    );
};