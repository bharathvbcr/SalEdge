import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    buildModalDraftKey,
    clearModalDraft,
    computeRecordVersion,
    createDebouncedDraftWriter,
    getSessionStorageSafe,
    loadModalDraft,
    sanitizeDraftValue,
    saveModalDraft,
} from '../utils/modalDraft.ts';

function createMemoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
        get length() {
            return map.size;
        },
        clear() {
            map.clear();
        },
        getItem(key: string) {
            return map.has(key) ? map.get(key)! : null;
        },
        key(index: number) {
            return Array.from(map.keys())[index] ?? null;
        },
        removeItem(key: string) {
            map.delete(key);
        },
        setItem(key: string, value: string) {
            map.set(key, String(value));
        },
    };
}

function createQuotaThrowingStorage(): Storage {
    const err = new Error('QuotaExceededError');
    err.name = 'QuotaExceededError';
    return {
        length: 0,
        clear() {
            throw err;
        },
        getItem() {
            throw err;
        },
        key() {
            return null;
        },
        removeItem() {
            throw err;
        },
        setItem() {
            throw err;
        },
    };
}

describe('modalDraft utilities', () => {
    it('scopes draft keys by firmId, modalId, entityId, and schemaVersion', () => {
        const keyA = buildModalDraftKey({ firmId: 'firm-1', modalId: 'service-job-detail', entityId: 'JOB-101', schemaVersion: 1 });
        const keyB = buildModalDraftKey({ firmId: 'firm-2', modalId: 'service-job-detail', entityId: 'JOB-101', schemaVersion: 1 });
        const keyC = buildModalDraftKey({ firmId: 'firm-1', modalId: 'service-job-detail', entityId: 'JOB-202', schemaVersion: 1 });
        const keyV2 = buildModalDraftKey({ firmId: 'firm-1', modalId: 'service-job-detail', entityId: 'JOB-101', schemaVersion: 2 });
        const keyDefault = buildModalDraftKey({ modalId: 'product-form' });

        assert.notEqual(keyA, keyB);
        assert.notEqual(keyA, keyC);
        assert.notEqual(keyA, keyV2);
        assert.equal(keyA, 'bsms_modal_draft:v1:firm-1:service-job-detail:JOB-101');
        assert.equal(keyDefault, 'bsms_modal_draft:v1:default:product-form:new');

        // Special characters are normalized
        const keySpecial = buildModalDraftKey({ firmId: 'firm/1', modalId: 'a b', entityId: 'id:99' });
        assert.equal(keySpecial, 'bsms_modal_draft:v1:firm_1:a_b:id_99');
    });

    it('serializes and restores draft payloads while stripping non-serializable values', () => {
        const storage = createMemoryStorage();
        const key = buildModalDraftKey({ firmId: 'f1', modalId: 'warranty-claim', entityId: 'CLM-1' });
        const blob = new Blob(['binary'], { type: 'application/octet-stream' });

        const saved = saveModalDraft(
            key,
            {
                companyName: 'Exide',
                notes: 'Customer reported low backup',
                basisPrice: 4500,
                nested: [1, () => 'ignored', { ok: true, file: blob }],
                fn: () => {},
                sym: Symbol('x'),
            },
            { storage, now: 1_700_000_000_000, schemaVersion: 1 }
        );
        assert.equal(saved, true);

        const loaded = loadModalDraft<Record<string, unknown>>(key, {
            storage,
            now: 1_700_000_001_000,
            schemaVersion: 1,
        });
        assert.ok(loaded);
        assert.equal(loaded.isStale, false);
        assert.equal(loaded.data.companyName, 'Exide');
        assert.equal(loaded.data.notes, 'Customer reported low backup');
        assert.equal(loaded.data.basisPrice, 4500);
        assert.equal('fn' in loaded.data, false);
        assert.equal('sym' in loaded.data, false);
        assert.deepEqual(loaded.data.nested, [1, { ok: true }]);

        // Clear removes key from storage
        clearModalDraft(key, storage);
        assert.equal(storage.getItem(key), null);
        assert.equal(loadModalDraft(key, { storage }), null);
    });

    it('invalidates and cleans up drafts with mismatched schemaVersion, expiry, corrupt JSON, or failed validator', () => {
        const storage = createMemoryStorage();
        const key = buildModalDraftKey({ firmId: 'f1', modalId: 'product-form', entityId: 'new' });

        // 1. Schema mismatch
        saveModalDraft(key, { name: '150Ah' }, { storage, schemaVersion: 1, now: 1_000 });
        assert.equal(loadModalDraft(key, { storage, schemaVersion: 2, now: 2_000 }), null);
        assert.equal(storage.getItem(key), null);

        // 2. Expiry
        saveModalDraft(key, { name: '150Ah' }, { storage, ttlMs: 5_000, now: 1_000 });
        assert.ok(loadModalDraft(key, { storage, now: 5_999 }));
        assert.equal(loadModalDraft(key, { storage, now: 6_001 }), null);
        assert.equal(storage.getItem(key), null);

        // 3. Corrupt JSON
        storage.setItem(key, '{not valid json');
        assert.equal(loadModalDraft(key, { storage }), null);
        assert.equal(storage.getItem(key), null);

        // 4. Non-object envelope
        storage.setItem(key, '[]');
        assert.equal(loadModalDraft(key, { storage }), null);
        assert.equal(storage.getItem(key), null);

        // 5. Custom validator rejection
        saveModalDraft(key, { name: 123 }, { storage, now: 1_000 });
        const rejected = loadModalDraft<{ name: string }>(key, {
            storage,
            now: 2_000,
            validate: (d): d is { name: string } => typeof (d as { name?: unknown })?.name === 'string',
        });
        assert.equal(rejected, null);
        assert.equal(storage.getItem(key), null);
    });

    it('flags stale drafts when recordVersion mismatches or server recordUpdatedAt is newer', () => {
        const storage = createMemoryStorage();
        const key = buildModalDraftKey({ firmId: 'f1', modalId: 'service-job-detail', entityId: 'JOB-9' });

        const v1 = computeRecordVersion({ status: 'Pending', chargeAmount: 500 });
        const v2 = computeRecordVersion({ status: 'Completed', chargeAmount: 750 });
        assert.notEqual(v1, v2);

        saveModalDraft(key, { notes: 'draft notes' }, {
            storage,
            recordVersion: v1,
            now: Date.parse('2026-06-01T10:00:00.000Z'),
        });

        // Matching version -> fresh
        const fresh = loadModalDraft(key, {
            storage,
            currentRecordVersion: v1,
            now: Date.parse('2026-06-01T10:05:00.000Z'),
        });
        assert.ok(fresh);
        assert.equal(fresh.isStale, false);

        // Different version -> stale
        const staleByVersion = loadModalDraft(key, {
            storage,
            currentRecordVersion: v2,
            now: Date.parse('2026-06-01T10:05:00.000Z'),
        });
        assert.ok(staleByVersion);
        assert.equal(staleByVersion.isStale, true);
        assert.ok(staleByVersion.staleReason);

        // Newer updatedAt timestamp -> stale
        const staleByTimestamp = loadModalDraft(key, {
            storage,
            currentRecordUpdatedAt: '2026-06-01T10:02:00.000Z',
            now: Date.parse('2026-06-01T10:05:00.000Z'),
        });
        assert.ok(staleByTimestamp);
        assert.equal(staleByTimestamp.isStale, true);
        assert.ok(staleByTimestamp.staleReason);
    });

    it('handles QuotaExceededError and disabled storage gracefully without throwing', () => {
        const throwingStorage = createQuotaThrowingStorage();
        const key = buildModalDraftKey({ firmId: 'f1', modalId: 'standby-unit', entityId: 'new' });

        assert.equal(saveModalDraft(key, { label: 'Unit 1' }, { storage: throwingStorage }), false);
        assert.equal(loadModalDraft(key, { storage: throwingStorage }), null);
        assert.doesNotThrow(() => clearModalDraft(key, throwingStorage));

        // Explicit null storage (disabled environment)
        assert.equal(getSessionStorageSafe(null), null);
        assert.equal(saveModalDraft(key, { label: 'Unit 1' }, { storage: null }), false);
        assert.equal(loadModalDraft(key, { storage: null }), null);
        assert.doesNotThrow(() => clearModalDraft(key, null));

        // Default environment in Node where global sessionStorage is undefined
        assert.equal(getSessionStorageSafe(), null);
        assert.equal(sanitizeDraftValue(null), null);
    });

    it('debounces writes, coalesces rapid updates, flushes synchronously, and cancels cleanly', async () => {
        const calls: string[] = [];
        const writer = createDebouncedDraftWriter(30);

        writer.schedule(() => calls.push('first'));
        writer.schedule(() => calls.push('second'));
        assert.equal(writer.isPending(), true);
        assert.deepEqual([...calls], []);

        // Synchronous flush executes latest scheduled write immediately
        writer.flush();
        assert.equal(writer.isPending(), false);
        assert.deepEqual([...calls], ['second']);

        // Cancel drops pending write
        writer.schedule(() => calls.push('third'));
        assert.equal(writer.isPending(), true);
        writer.cancel();
        assert.equal(writer.isPending(), false);
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual([...calls], ['second']);

        // Timer fires naturally when not flushed/cancelled
        writer.schedule(() => calls.push('fourth'));
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual([...calls], ['second', 'fourth']);
    });
});

describe('Modal dirty guards and draft recovery wiring', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');

    const guardedFormModalFiles = [
        'components/ServiceJobDetailModal.tsx',
        'components/warranty/WarrantyClaimModal.tsx',
        'components/warranty/OemReconciliationModal.tsx',
        'components/InventoryPage.tsx',
        'components/StandbyPoolPanel.tsx',
        'components/QuickCreateEntityDrawer.tsx',
        'components/PurchaseImportModal.tsx',
        'components/AddStockModal.tsx',
        'components/StandbyReturnModal.tsx',
        'components/SuppliersPage.tsx',
        'components/ExpenseForm.tsx',
        'components/BarcodeModal.tsx',
        'components/DailyCloseSection.tsx',
        'components/DeliverServiceJobModal.tsx',
        'components/MobileScanModal.tsx',
        'components/MonthlyYearlyCloseSection.tsx',
        'components/PurchasePage.tsx',
        'components/SalesPage.tsx',
        'components/SetChargeModal.tsx',
        'components/StockAdjustmentModal.tsx',
        'components/SupplierDetailModal.tsx',
        'components/TransactionDetailModal.tsx',
        'components/UserManagement.tsx',
    ];

    const draftEnabledOverlayFiles = [
        'components/ServiceJobDetailModal.tsx',
        'components/warranty/WarrantyClaimModal.tsx',
        'components/warranty/OemReconciliationModal.tsx',
        'components/InventoryPage.tsx',
        'components/QuickCreateEntityDrawer.tsx',
        'components/StandbyPoolPanel.tsx',
    ];

    it('wires explicit isDirty, dirtyTitle, and dirtyMessage across all 23 unguarded modals and QuickCreateEntityDrawer', () => {
        for (const rel of guardedFormModalFiles) {
            const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
            assert.match(src, /isDirty/, `${rel} must wire isDirty`);
            assert.match(src, /dirtyTitle/, `${rel} must wire dirtyTitle`);
            assert.match(src, /dirtyMessage/, `${rel} must wire dirtyMessage`);
        }
    });

    it('wires useModalDraft, DraftRestoreBanner, and onDiscard into all 6 high-field-count overlays', () => {
        for (const rel of draftEnabledOverlayFiles) {
            const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
            assert.match(src, /useModalDraft/, `${rel} must use useModalDraft`);
            assert.match(src, /DraftRestoreBanner/, `${rel} must render DraftRestoreBanner`);
            assert.match(src, /onDiscard/, `${rel} must clear draft on DiscardDialog confirm`);
            assert.match(src, /clearDraft\(\)/, `${rel} must clear draft on submit`);
        }
    });

    it('keeps password and File-upload modals excluded from sessionStorage draft storage', () => {
        const userMgmt = fs.readFileSync(path.join(repoRoot, 'components/UserManagement.tsx'), 'utf8');
        const purchaseImport = fs.readFileSync(path.join(repoRoot, 'components/PurchaseImportModal.tsx'), 'utf8');
        assert.doesNotMatch(userMgmt, /useModalDraft/, 'UserManagement must not persist passwords in drafts');
        assert.doesNotMatch(purchaseImport, /useModalDraft/, 'PurchaseImportModal must not persist File objects in drafts');
    });
});
