/**
 * Database-layer tests for the mobile_sale_queue table and atomic operations
 * against an isolated temp SQLite file.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP_DB = path.join(os.tmpdir(), `saledge-salequeue-db-${process.pid}.sqlite`);
process.env.DATABASE_PATH = TMP_DB;

for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TMP_DB + suffix); } catch { /* absent */ }
}

const { initDb, getDefaultDb } = await import('../server/db.ts');

initDb();
const {
    listSaleQueue,
    addSaleQueueItem,
    removeSaleQueueItem,
    clearSaleQueue,
    claimSaleQueue,
    releaseSaleQueue,
    completeSaleQueue,
    releaseExpiredSaleQueueClaims,
} = getDefaultDb();

beforeEach(() => {
    clearSaleQueue({ includeClaimed: true });
});

describe('mobile_sale_queue atomic DB operations', () => {
    it('stores individual items with scanner identity, firmId, serial, and pending status', () => {
        const res = addSaleQueueItem({
            inventoryItemId: 'INV-100',
            firmId: 'FIRM-1',
            scannedCode: 'SN-100',
            label: 'Exide 150Ah',
            serialNumber: 'SN-100',
            scannedByUserId: 2,
            scannedByUsername: 'staff1',
            scannedByDisplayName: 'Warehouse Helper',
        });

        assert.equal(res.ok, true);
        if (!res.ok) return;
        assert.equal(res.item.inventory_item_id, 'INV-100');
        assert.equal(res.item.firm_id, 'FIRM-1');
        assert.equal(res.item.serial_number, 'SN-100');
        assert.equal(res.item.scanned_by_user_id, 2);
        assert.equal(res.item.scanned_by_username, 'staff1');
        assert.equal(res.item.scanned_by_display_name, 'Warehouse Helper');
        assert.equal(res.item.status, 'pending');
        assert.equal(res.item.claim_token, null);
    });

    it('rejects duplicate inventoryItemId and case-insensitive serialNumber across staff', () => {
        const first = addSaleQueueItem({
            inventoryItemId: 'INV-200',
            firmId: 'SHARED',
            scannedCode: 'AB-999',
            label: 'Amaron 100Ah',
            serialNumber: 'AB-999',
            scannedByUserId: 1,
            scannedByUsername: 'admin',
            scannedByDisplayName: 'Admin',
        });
        assert.equal(first.ok, true);

        const dupItem = addSaleQueueItem({
            inventoryItemId: 'INV-200',
            firmId: 'SHARED',
            scannedCode: 'OTHER-SERIAL',
            label: 'Amaron 100Ah',
            serialNumber: 'OTHER-SERIAL',
            scannedByUserId: 2,
            scannedByUsername: 'staff',
            scannedByDisplayName: 'Staff',
        });
        assert.equal(dupItem.ok, false);
        if (!dupItem.ok) assert.equal(dupItem.error, 'duplicate');

        const dupSerial = addSaleQueueItem({
            inventoryItemId: 'INV-201',
            firmId: 'SHARED',
            scannedCode: '  ab-999  ',
            label: 'Amaron 100Ah',
            serialNumber: '  ab-999  ',
            scannedByUserId: 2,
            scannedByUsername: 'staff',
            scannedByDisplayName: 'Staff',
        });
        assert.equal(dupSerial.ok, false);
        if (!dupSerial.ok) assert.equal(dupSerial.error, 'duplicate');

        assert.equal(listSaleQueue().length, 1);
    });

    it('keeps items from multiple staff members without overwriting each other', () => {
        addSaleQueueItem({
            inventoryItemId: 'INV-A',
            firmId: 'SHARED',
            scannedCode: 'SN-A',
            label: 'Battery A',
            serialNumber: 'SN-A',
            scannedByUserId: 1,
            scannedByUsername: 'staffA',
            scannedByDisplayName: 'Staff A',
        });
        addSaleQueueItem({
            inventoryItemId: 'INV-B',
            firmId: 'SHARED',
            scannedCode: 'SN-B',
            label: 'Battery B',
            serialNumber: 'SN-B',
            scannedByUserId: 2,
            scannedByUsername: 'staffB',
            scannedByDisplayName: 'Staff B',
        });

        const rows = listSaleQueue();
        assert.equal(rows.length, 2);
        assert.deepEqual(
            rows.map(r => [r.inventory_item_id, r.scanned_by_username]),
            [['INV-A', 'staffA'], ['INV-B', 'staffB']]
        );
    });

    it('claims pending items atomically, blocks a second counter, and supports release or completion', () => {
        addSaleQueueItem({
            inventoryItemId: 'INV-1',
            firmId: 'FIRM-1',
            scannedCode: 'SN-1',
            label: 'Battery 1',
            serialNumber: 'SN-1',
            scannedByUserId: 2,
            scannedByUsername: 'staff',
            scannedByDisplayName: 'Staff',
        });
        addSaleQueueItem({
            inventoryItemId: 'INV-2',
            firmId: 'FIRM-1',
            scannedCode: 'SN-2',
            label: 'Battery 2',
            serialNumber: 'SN-2',
            scannedByUserId: 2,
            scannedByUsername: 'staff',
            scannedByDisplayName: 'Staff',
        });

        // Counter 1 claims pending items
        const claim1 = claimSaleQueue({ userId: 1, username: 'cashier1' });
        assert.ok(claim1.claimToken.length > 0);
        assert.equal(claim1.items.length, 2);
        assert.ok(claim1.items.every(i => i.status === 'claimed' && i.claimed_by_username === 'cashier1'));

        // Counter 2 sees no pending items to claim
        const claim2 = claimSaleQueue({ userId: 3, username: 'cashier2' });
        assert.equal(claim2.claimToken, '');
        assert.equal(claim2.items.length, 0);

        // Mobile remove/clear does not touch claimed items
        assert.equal(removeSaleQueueItem('INV-1').removed, false);
        assert.equal(clearSaleQueue(), 0);

        // Cashier 1 cancels -> items are released back to pending
        const released = releaseSaleQueue(claim1.claimToken);
        assert.equal(released.releasedCount, 2);
        assert.ok(listSaleQueue().every(i => i.status === 'pending' && i.claim_token === null));

        // Counter 2 can now claim and complete the sale
        const claim3 = claimSaleQueue({ userId: 3, username: 'cashier2' });
        assert.equal(claim3.items.length, 2);
        const completed = completeSaleQueue(claim3.claimToken);
        assert.equal(completed.removedCount, 2);
        assert.equal(listSaleQueue().length, 0);
    });

    it('automatically releases stale claims after TTL expires', () => {
        addSaleQueueItem({
            inventoryItemId: 'INV-STALE',
            firmId: 'FIRM-1',
            scannedCode: 'SN-STALE',
            label: 'Stale Battery',
            serialNumber: 'SN-STALE',
            scannedByUserId: 2,
            scannedByUsername: 'staff',
            scannedByDisplayName: 'Staff',
        });

        const claimed = claimSaleQueue({ userId: 1, username: 'cashier1' });
        assert.equal(claimed.items.length, 1);

        // Not expired yet at +1s with 60s TTL
        const futureSoon = Date.now() + 1_000;
        assert.equal(releaseExpiredSaleQueueClaims(60_000, futureSoon), 0);

        // Expired at +65s with 60s TTL
        const futureLate = Date.now() + 65_000;
        assert.equal(releaseExpiredSaleQueueClaims(60_000, futureLate), 1);

        const rows = listSaleQueue();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'pending');
        assert.equal(rows[0].claim_token, null);
    });
});
