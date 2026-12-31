import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_TERMINOLOGY_MODE,
    TERMINOLOGY_DICTIONARY,
    TerminologyKey,
    formatBatteryTechnology,
    getTermLabel,
    getTermSubtitle,
    getTerminologyStorageKey,
    readTerminologyMode,
    writeTerminologyMode,
} from '../utils/terminology.ts';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
    const store = new Map<string, string>();
    return {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
    };
}

describe('terminology mode preferences and dictionary', () => {
    it('defaults to simple mode when no preference is saved', () => {
        const storage = createMemoryStorage();
        assert.equal(DEFAULT_TERMINOLOGY_MODE, 'simple');
        assert.equal(readTerminologyMode(storage, 1), 'simple');
        assert.equal(readTerminologyMode(storage, null), 'simple');
        assert.equal(readTerminologyMode(null, 1), 'simple');
    });

    it('persists preferences per user across reloads without cross-user leakage', () => {
        const storage = createMemoryStorage();
        assert.notEqual(getTerminologyStorageKey(1), getTerminologyStorageKey(2));

        writeTerminologyMode(storage, 1, 'accounting');
        writeTerminologyMode(storage, 2, 'simple');

        assert.equal(readTerminologyMode(storage, 1), 'accounting');
        assert.equal(readTerminologyMode(storage, 2), 'simple');
        assert.equal(readTerminologyMode(storage, 999), 'simple');
    });

    it('falls back to simple mode if stored value is malformed', () => {
        const storage = createMemoryStorage();
        storage.setItem(getTerminologyStorageKey(42), 'invalid-mode');
        assert.equal(readTerminologyMode(storage, 42), 'simple');
    });

    it('keeps simple mode labels free of unexplained accounting and developer acronyms', () => {
        const forbiddenInSimple: Array<{ key: TerminologyKey; forbidden: RegExp }> = [
            { key: 'upiIdLabel', forbidden: /\bVPA\b/ },
            { key: 'cogs', forbidden: /\bCOGS\b/ },
            { key: 'grossProfitSubvalue', forbidden: /\bCOGS\b/ },
            { key: 'contra', forbidden: /\bContra\b/ },
            { key: 'dailyCloseFormula', forbidden: /\bContra\b/ },
            { key: 'smf', forbidden: /\bSMF\b/ },
            { key: 'companyWarrantyClaimRma', forbidden: /\bRMA\b/ },
            { key: 'momTrendAvailable', forbidden: /\bMoM\b/ },
            { key: 'monthlyRevenueMom', forbidden: /\bMoM\b/ },
            { key: 'momSuffix', forbidden: /\bMoM\b/ },
            { key: 'seasonalYoY', forbidden: /\bYoY\b/ },
            { key: 'smartCacheRagLabel', forbidden: /\bRAG\b/ },
            { key: 'legacyBrowserStorageName', forbidden: /\blocalStorage\b/ },
            { key: 'geminiApiKeyPlaceholder', forbidden: /\bGEMINI_API_KEY\b/ },
            { key: 'ollamaBaseUrlLabel', forbidden: /\bOllama\b/ },
            { key: 'eInvoiceSectionTitle', forbidden: /\bGSP\b/ },
            { key: 'eInvoiceLiveOption', forbidden: /\b(GSP|IRP)\b/ },
            { key: 'eInvoiceMandateText', forbidden: /\bIRN\b/ },
            { key: 'backupSectionDesc', forbidden: /\bSQLite\b/ },
            { key: 'hsnCodeLabel', forbidden: /\bHSN\b/ },
            { key: 'taxRegimeComposition', forbidden: /\bComposition\b/ },
        ];

        for (const { key, forbidden } of forbiddenInSimple) {
            const label = getTermLabel(key, 'simple');
            assert.ok(label.trim().length > 0, `Simple label for ${key} must be non-empty`);
            assert.doesNotMatch(label, forbidden, `Simple label for ${key} ("${label}") must not contain ${forbidden}`);
        }
    });

    it('preserves standard Indian GST and Tally labels in accounting mode', () => {
        assert.equal(getTermLabel('gstr1Button', 'accounting'), 'GSTR-1');
        assert.equal(getTermLabel('gstr3bButton', 'accounting'), 'GSTR-3B');
        assert.equal(getTermLabel('inputTaxCredit', 'accounting'), 'Input Tax Credit');
        assert.equal(getTermLabel('hsnCodeLabel', 'accounting'), 'HSN Code');
        assert.equal(getTermLabel('hsnColumn', 'accounting'), 'HSN');
        assert.equal(getTermLabel('voucherRegister', 'accounting'), 'Voucher Register (Ledger)');
        assert.equal(getTermLabel('cogs', 'accounting'), 'COGS');
        assert.equal(getTermLabel('contra', 'accounting'), 'Contra');
        assert.equal(getTermLabel('smf', 'accounting'), 'SMF');
        assert.equal(getTermLabel('taxRegimeComposition', 'accounting'), 'Composition');
    });

    it('uses Vendor Bill in both modes for the mobile companion tab', () => {
        assert.equal(getTermLabel('vendorBillTab', 'simple'), 'Vendor Bill');
        assert.equal(getTermLabel('vendorBillTab', 'accounting'), 'Vendor Bill');
    });

    it('formats SMF battery technology for display while leaving other technologies unchanged', () => {
        assert.equal(formatBatteryTechnology('SMF', 'simple'), 'Sealed Maintenance-Free');
        assert.equal(formatBatteryTechnology('SMF', 'accounting'), 'SMF');
        assert.equal(formatBatteryTechnology('Tubular', 'simple'), 'Tubular');
        assert.equal(formatBatteryTechnology('Lithium', 'accounting'), 'Lithium');
    });

    it('ensures every dictionary entry has non-empty simple and accounting labels', () => {
        for (const key of Object.keys(TERMINOLOGY_DICTIONARY) as TerminologyKey[]) {
            assert.ok(getTermLabel(key, 'simple').trim().length > 0, `${key}.simple must not be empty`);
            assert.ok(getTermLabel(key, 'accounting').trim().length > 0, `${key}.accounting must not be empty`);
        }
        assert.ok(getTermSubtitle('voucherRegister')?.length);
        assert.ok(getTermSubtitle('hsnCodeLabel')?.length);
        assert.ok(getTermSubtitle('companyWarrantyClaimRma')?.length);
    });
});
