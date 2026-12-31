import React, { createContext, useContext, useMemo, useCallback, ReactNode } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { AppConfig, Firm, AppPreferences, AiSettings } from '../types.ts';
import { DEFAULT_SALE_CATEGORIES, LOYALTY_POINTS_EARN_RATE, LOYALTY_POINT_VALUE } from '../constants.ts';
import { hasBankDetails, resolveInvoiceTemplate } from '../utils/invoiceTemplate.ts';
import { DEFAULT_WHATSAPP_TEMPLATES, mergeWhatsAppTemplates } from '../utils/whatsappShare.ts';
import { mergeInvoiceNumbering } from '../utils/invoiceNumbering.ts';
import { useAuth } from './AuthContext.tsx';

const DEFAULT_TIER_DISCOUNTS = {
    silver: 0,
    gold: 2,
    platinum: 5,
};

export const DEFAULT_PREFERENCES: AppPreferences = {
    defaultDashboardView: 'last7',
    defaultLowStockAlert: 5,
    defaultFirmId: '',
    loyaltyProgram: {
        enabled: true,
        earnRate: LOYALTY_POINTS_EARN_RATE,
        redemptionValue: LOYALTY_POINT_VALUE,
        tiers: {
            silver: 0,
            gold: 20000,
            platinum: 50000,
        },
        tierDiscounts: DEFAULT_TIER_DISCOUNTS,
    },
    saleCategories: DEFAULT_SALE_CATEGORIES,
    aiSettings: {
        enabled: false,
        provider: 'gemini',
        geminiModel: 'gemini-2.0-flash',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        ollamaVisionModel: 'auto',
        ollamaTextModel: 'auto',
    },
    whatsappTemplates: { ...DEFAULT_WHATSAPP_TEMPLATES.english },
};

export const EMPTY_CONFIG: AppConfig = {
    firms: [],
    preferences: DEFAULT_PREFERENCES,
};

function stripGeminiApiKey(aiSettings?: AiSettings): AiSettings | undefined {
    if (!aiSettings) return undefined;
    const { geminiApiKey: _removed, ...rest } = aiSettings;
    return rest;
}

/** Invoices print the template's bank block; seed it from the details entered during company setup. */
function withFirmBankDetails(firm: Firm) {
    const template = resolveInvoiceTemplate(firm.invoiceTemplate);
    if (hasBankDetails(template.bankDetails)) return template;
    const { bankName, bankAccountNumber, bankIfsc, bankBranch } = firm.financials ?? {};
    return {
        ...template,
        bankDetails: {
            ...template.bankDetails,
            bankName: bankName || '',
            accountNumber: bankAccountNumber || '',
            ifscCode: bankIfsc || '',
            branchName: bankBranch || '',
        },
    };
}

export function mergeFirmWithDefaults(firm: Firm): Firm {
    return {
        ...firm,
        shopDetails: {
            ...firm.shopDetails,
            name: firm.shopDetails?.name || '',
            address: firm.shopDetails?.address || '',
            phone: firm.shopDetails?.phone || '',
            email: firm.shopDetails?.email || '',
            gstin: firm.shopDetails?.gstin || '',
            stateCode: firm.shopDetails?.stateCode || (/^\d{2}/.exec(firm.shopDetails?.gstin ?? '')?.[0] ?? ''),
            invoicePrefix: firm.shopDetails?.invoicePrefix || 'INV',
            invoiceTerms: firm.shopDetails?.invoiceTerms || '',
        },
        financials: {
            ...firm.financials,
            taxRegime: firm.financials?.taxRegime === 'Composition' ? 'Composition' : 'Regular',
            gstRate: typeof firm.financials?.gstRate === 'number' ? firm.financials.gstRate : 18,
            currencySymbol: firm.financials?.currencySymbol || '₹',
            financialYearStart: firm.financials?.financialYearStart || '',
            upiId: firm.financials?.upiId || '',
            bankName: firm.financials?.bankName || '',
            bankAccountNumber: firm.financials?.bankAccountNumber || '',
            bankIfsc: firm.financials?.bankIfsc || '',
            bankBranch: firm.financials?.bankBranch || '',
            invoiceNumbering: mergeInvoiceNumbering(firm.financials?.invoiceNumbering, firm.id),
        },
        invoiceTemplate: withFirmBankDetails(firm),
    };
}

interface ConfigContextType {
    isLoading: boolean;
    config: AppConfig;
    addFirm: (newFirm: Omit<Firm, 'id'>) => Firm;
    updateFirm: (updatedFirm: Firm) => void;
    deleteFirm: (firmId: string) => boolean;
    updatePreferences: (updatedPreferences: Partial<AppPreferences>) => void;
    defaultFirm: Firm | undefined;
    resetConfig: () => void;
}

const ConfigContext = createContext<ConfigContextType | undefined>(undefined);

export const ConfigProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { userRole } = useAuth();
    const [config, setConfig, configLoading] = useApiStorage<AppConfig>(
        'config',
        EMPTY_CONFIG,
        { disableAutoPut: userRole !== 'admin' },
    );

    // Merge with neutral schema defaults in case new fields are added.
    // Memoized so parent re-renders (e.g. auth activity ticks) do not recreate preferences and
    // wipe unsaved Settings form state.
    const effectiveConfig: AppConfig = useMemo(() => {
        const firms = Array.isArray(config.firms) ? config.firms.map(mergeFirmWithDefaults) : [];
        const fallbackDefaultFirmId = firms[0]?.id || '';
        const configuredDefaultFirmId = config.preferences?.defaultFirmId;
        const resolvedDefaultFirmId = firms.some(f => f.id === configuredDefaultFirmId)
            ? configuredDefaultFirmId
            : fallbackDefaultFirmId;

        return {
            ...config,
            firms,
            preferences: {
                ...DEFAULT_PREFERENCES,
                ...config.preferences,
                defaultFirmId: resolvedDefaultFirmId,
                loyaltyProgram: {
                    ...DEFAULT_PREFERENCES.loyaltyProgram,
                    ...(config.preferences?.loyaltyProgram || {}),
                    tiers: {
                        ...DEFAULT_PREFERENCES.loyaltyProgram.tiers,
                        ...(config.preferences?.loyaltyProgram?.tiers || {}),
                    },
                    tierDiscounts: {
                        ...DEFAULT_TIER_DISCOUNTS,
                        ...(config.preferences?.loyaltyProgram?.tierDiscounts || {}),
                    },
                },
                saleCategories: config.preferences?.saleCategories?.length
                    ? config.preferences.saleCategories
                    : DEFAULT_SALE_CATEGORIES,
                aiSettings: stripGeminiApiKey({
                    ...DEFAULT_PREFERENCES.aiSettings!,
                    ...(config.preferences?.aiSettings || {}),
                }),
                whatsappTemplates: mergeWhatsAppTemplates(config.preferences?.whatsappTemplates),
            },
        };
    }, [config]);

    const addFirm = useCallback((newFirm: Omit<Firm, 'id'>): Firm => {
        const created: Firm = mergeFirmWithDefaults({
            ...newFirm,
            id: `FIRM-${Date.now()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`,
        });
        setConfig(prev => {
            const existingFirms = Array.isArray(prev.firms) ? prev.firms : [];
            return {
                ...prev,
                firms: [...existingFirms, created],
                preferences: {
                    ...DEFAULT_PREFERENCES,
                    ...prev.preferences,
                    defaultFirmId: prev.preferences?.defaultFirmId || created.id,
                },
            };
        });
        return created;
    }, [setConfig]);

    const updateFirm = useCallback((updatedFirm: Firm) => {
        setConfig(prev => ({
            ...prev,
            firms: (prev.firms || []).map(f => f.id === updatedFirm.id ? mergeFirmWithDefaults(updatedFirm) : f),
        }));
    }, [setConfig]);

    const deleteFirm = useCallback((firmId: string): boolean => {
        if (effectiveConfig.firms.length <= 1) {
            return false;
        }
        setConfig(prev => {
            const remaining = (prev.firms || []).filter(f => f.id !== firmId);
            if (remaining.length === 0) return prev;
            const nextDefaultFirmId = prev.preferences?.defaultFirmId === firmId
                ? remaining[0].id
                : (prev.preferences?.defaultFirmId || remaining[0].id);
            return {
                ...prev,
                firms: remaining,
                preferences: {
                    ...DEFAULT_PREFERENCES,
                    ...prev.preferences,
                    defaultFirmId: nextDefaultFirmId,
                },
            };
        });
        return true;
    }, [effectiveConfig.firms.length, setConfig]);

    const updatePreferences = useCallback((updatedPreferences: Partial<AppPreferences>) => {
        setConfig(prev => {
            const mergedPreferences: AppPreferences = { ...DEFAULT_PREFERENCES, ...prev.preferences, ...updatedPreferences };
            if (mergedPreferences.aiSettings) {
                mergedPreferences.aiSettings = stripGeminiApiKey(mergedPreferences.aiSettings);
            }
            return {
                ...prev,
                preferences: mergedPreferences,
            };
        });
    }, [setConfig]);

    const resetConfig = useCallback(() => {
        setConfig(EMPTY_CONFIG);
    }, [setConfig]);

    const defaultFirm = effectiveConfig.firms.find(f => f.id === effectiveConfig.preferences.defaultFirmId)
        ?? effectiveConfig.firms[0];

    const contextValue = useMemo(() => ({
        isLoading: configLoading,
        config: effectiveConfig,
        addFirm,
        updateFirm,
        deleteFirm,
        updatePreferences,
        defaultFirm,
        resetConfig,
    }), [configLoading, effectiveConfig, addFirm, updateFirm, deleteFirm, updatePreferences, defaultFirm, resetConfig]);

    return (
        <ConfigContext.Provider value={contextValue}>
            {children}
        </ConfigContext.Provider>
    );
};

export const useConfig = () => {
    const context = useContext(ConfigContext);
    if (context === undefined) {
        throw new Error('useConfig must be used within a ConfigProvider');
    }
    return context;
};