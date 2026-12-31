import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    clearUserOutbox,
    configureOutboxForTesting,
    enqueueOutboxWrite,
    findRestorableEntry,
    getOutboxMetadata,
    listUserOutbox,
    mergeOfflineValue,
    MemoryOutboxAdapter,
    removeOutboxEntry,
    replayOutboxEntries,
    setOutboxActiveUser,
} from '../utils/offlineOutbox.ts';
import { ApiError } from '../utils/api.ts';
import { isPageAllowed } from '../utils/roleAccess.ts';
import { GLOBAL_SHORTCUTS, SALES_SHORTCUTS, SHORTCUT_GROUPS } from '../utils/shortcuts.ts';

describe('offlineOutbox', () => {
    beforeEach(() => {
        configureOutboxForTesting({
            adapter: new MemoryOutboxAdapter(),
            config: {
                maxTotalBytes: 4 * 1024 * 1024,
                maxEntryBytes: 2 * 1024 * 1024,
                maxEntriesPerUser: 32,
            },
        });
        setOutboxActiveUser(null);
    });

    it('scopes entries by authenticated userId and clears on logout without affecting other users', async () => {
        await enqueueOutboxWrite({
            userId: 1,
            key: 'transactions',
            value: [{ id: 't1', total: 5000 }],
            baseVersion: 4,
        });
        await enqueueOutboxWrite({
            userId: 2,
            key: 'transactions',
            value: [{ id: 't2', total: 9000 }],
            baseVersion: 7,
        });

        const user1Entries = await listUserOutbox(1);
        const user2Entries = await listUserOutbox(2);
        assert.equal(user1Entries.length, 1);
        assert.equal(user2Entries.length, 1);
        assert.equal(user1Entries[0].baseVersion, 4);
        assert.equal(user2Entries[0].baseVersion, 7);

        await clearUserOutbox(1);
        assert.equal((await listUserOutbox(1)).length, 0);
        assert.equal((await listUserOutbox(2)).length, 1);
    });

    it('keeps demo and live edits apart when listing, removing and replaying', async () => {
        await enqueueOutboxWrite({ userId: 1, key: 'expenses', value: ['live'], workspace: 'live', baseVersion: 3 });
        await enqueueOutboxWrite({ userId: 1, key: 'expenses', value: ['demo'], workspace: 'demo', baseVersion: 1 });

        assert.deepEqual((await listUserOutbox(1, 'live')).map(e => e.value), [['live']]);
        assert.deepEqual((await listUserOutbox(1, 'demo')).map(e => e.value), [['demo']]);

        // The live books are active by default, so only their edit is sent, labelled as live.
        const sent: unknown[] = [];
        await replayOutboxEntries({
            userId: 1,
            putData: async (key, value, version, workspace) => {
                sent.push([key, value, version, workspace]);
                return { version: 4 };
            },
        });
        assert.deepEqual(sent, [['expenses', ['live'], 3, 'live']]);
        assert.equal((await listUserOutbox(1, 'live')).length, 0);
        assert.equal((await listUserOutbox(1, 'demo')).length, 1);

        await removeOutboxEntry(1, 'expenses', 'demo');
        assert.equal((await listUserOutbox(1, 'demo')).length, 0);
    });

    it('coalesces repeated offline writes for the same key while preserving original baseVersion', async () => {
        await enqueueOutboxWrite({
            userId: 10,
            key: 'inventory',
            value: [{ id: 'inv-1', stock: 5 }],
            baseVersion: 12,
            timestamp: 1000,
        });
        await enqueueOutboxWrite({
            userId: 10,
            key: 'inventory',
            value: [{ id: 'inv-1', stock: 4 }, { id: 'inv-2', stock: 2 }],
            baseVersion: 99, // later in-memory version should not override original baseVersion
            timestamp: 2000,
        });

        const entries = await listUserOutbox(10);
        assert.equal(entries.length, 1);
        assert.equal(entries[0].baseVersion, 12);
        assert.equal((entries[0].value as unknown[]).length, 2);
        assert.equal(entries[0].timestamp, 2000);
    });

    it('enforces entry and total storage quota by evicting oldest entries or rejecting oversized payloads', async () => {
        configureOutboxForTesting({
            adapter: new MemoryOutboxAdapter(),
            config: {
                maxTotalBytes: 300,
                maxEntryBytes: 200,
                maxEntriesPerUser: 10,
            },
        });

        const huge = await enqueueOutboxWrite({
            userId: 1,
            key: 'inventory',
            value: 'x'.repeat(250),
            baseVersion: 1,
        });
        assert.equal(huge.ok, false);
        assert.match(huge.quotaError ?? '', /exceeds offline outbox limit/i);

        const first = await enqueueOutboxWrite({
            userId: 1,
            key: 'expenses',
            value: { note: 'a'.repeat(120) },
            baseVersion: 1,
            timestamp: 100,
        });
        assert.equal(first.ok, true);

        const second = await enqueueOutboxWrite({
            userId: 1,
            key: 'transactions',
            value: { note: 'b'.repeat(120) },
            baseVersion: 2,
            timestamp: 200,
        });
        assert.equal(second.ok, true);
        assert.deepEqual(second.evictedKeys, []);

        // Third entry pushes total over 300 bytes -> evicts oldest ('expenses')
        const third = await enqueueOutboxWrite({
            userId: 1,
            key: 'customerProfiles',
            value: { note: 'c'.repeat(120) },
            baseVersion: 3,
            timestamp: 300,
        });
        assert.equal(third.ok, true);
        assert.deepEqual(third.evictedKeys, ['expenses']);

        const remainingKeys = (await listUserOutbox(1)).map(e => e.key);
        assert.deepEqual(remainingKeys, ['transactions', 'customerProfiles']);
    });

    it('replays queued writes, clears synced entries, and surfaces HTTP 409 conflicts without overwriting', async () => {
        await enqueueOutboxWrite({
            userId: 5,
            key: 'expenses',
            value: [{ id: 'e1', amount: 300 }],
            baseVersion: 2,
            timestamp: 100,
        });
        await enqueueOutboxWrite({
            userId: 5,
            key: 'transactions',
            value: [{ id: 't1', total: 12000 }],
            baseVersion: 3,
            timestamp: 200,
        });
        await enqueueOutboxWrite({
            userId: 5,
            key: 'inventory',
            value: [{ id: 'i1', stock: 1 }],
            baseVersion: 8,
            timestamp: 300,
        });

        const calls: Array<{ key: string; version?: number }> = [];
        const summary = await replayOutboxEntries({
            userId: 5,
            putData: async (key, _value, version) => {
                calls.push({ key, version });
                if (key === 'expenses') {
                    return { version: 3 };
                }
                if (key === 'transactions') {
                    throw new ApiError('Data was modified by another user.', 409, {
                        conflictVersion: 5,
                        conflictData: [{ id: 't1', total: 12000 }, { id: 't2', total: 4000 }],
                    });
                }
                throw new Error('Failed to fetch');
            },
        });

        assert.deepEqual(summary.syncedKeys, ['expenses']);
        assert.equal(summary.conflicts.length, 1);
        assert.equal(summary.conflicts[0].entry.key, 'transactions');
        assert.equal(summary.conflicts[0].entry.baseVersion, 3);
        assert.equal(summary.conflicts[0].serverVersion, 5);
        assert.equal(summary.failed.length, 1);
        assert.equal(summary.failed[0].key, 'inventory');

        // Synced entry was removed; conflict & failed entries remain safely queued
        const remaining = await listUserOutbox(5);
        assert.deepEqual(remaining.map(e => e.key), ['transactions', 'inventory']);
        assert.equal(remaining[1].lastError, 'Failed to fetch');

        // Explicit removal after user decides "Keep Server Data"
        await removeOutboxEntry(5, 'transactions');
        const meta = await getOutboxMetadata(5);
        assert.equal(meta.count, 1);
        assert.equal(meta.entries[0].key, 'inventory');
        assert.equal('value' in meta.entries[0], false);
    });

    it('restores queued edits only for the same user on an unchanged server copy', async () => {
        await enqueueOutboxWrite({ userId: 1, key: 'transactions', value: [{ id: 't1' }], baseVersion: 4 });
        assert.equal(await findRestorableEntry('transactions', 4), null, 'signed out');
        setOutboxActiveUser(2);
        assert.equal(await findRestorableEntry('transactions', 4), null, 'another user');
        setOutboxActiveUser(1);
        assert.deepEqual((await findRestorableEntry('transactions', 4))?.value, [{ id: 't1' }]);
        assert.equal(await findRestorableEntry('transactions', 5), null, 'server moved on');
    });

    it('does not replace queued edits from an earlier session with unrelated new ones', async () => {
        await enqueueOutboxWrite({ userId: 1, key: 'transactions', value: ['earlier'], baseVersion: 4 });
        const result = await enqueueOutboxWrite({
            userId: 1, key: 'transactions', value: ['later'], baseVersion: 6, keepUnrelated: true,
        });
        assert.equal(result.ok, false);
        assert.match(result.quotaError ?? '', /still need review/);
        assert.deepEqual((await listUserOutbox(1))[0].value, ['earlier']);
    });

    it('keeps records only the server has when offline edits are applied over it', () => {
        assert.deepEqual(
            mergeOfflineValue(
                [{ id: 'a', total: 1 }, { id: 'other-device', total: 9 }],
                [{ id: 'mine', total: 5 }, { id: 'a', total: 2 }],
            ),
            [{ id: 'mine', total: 5 }, { id: 'a', total: 2 }, { id: 'other-device', total: 9 }],
        );
        assert.deepEqual(mergeOfflineValue({ firms: [] }, { firms: [1] }), { firms: [1] });
    });

    it('grants Support page access to both staff and admin and merges shortcuts cleanly', () => {
        assert.equal(isPageAllowed('admin', 'Support'), true);
        assert.equal(isPageAllowed('staff', 'Support'), true);
        assert.ok(GLOBAL_SHORTCUTS.some(s => s.keys === '?'));
        assert.ok(SHORTCUT_GROUPS.some(g => g.id === 'global'));
        assert.ok(SHORTCUT_GROUPS.some(g => g.id === 'sales' && g.shortcuts.length === SALES_SHORTCUTS.length));
    });
});
