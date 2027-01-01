import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BarcodeWedgeBuffer } from '../utils/barcodeWedgeBuffer.ts';
import { ScanDispatcher, EditableElementLike, KeyboardEventLike } from '../utils/scanDispatcher.ts';
import { lookupByBarcode, selectAvailableInventoryUnit } from '../utils/inventoryLookup.ts';
import { InventoryItem, ProductType } from '../types.ts';

function makeClock(start = 1000) {
    let now = start;
    return {
        now: () => now,
        advance: (ms: number) => { now += ms; },
    };
}

function makeEvent(
    key: string,
    target: EditableElementLike | null = null,
    opts: Partial<KeyboardEventLike> = {},
): KeyboardEventLike & { prevented: boolean; stopped: boolean } {
    const ev = {
        key,
        target,
        ctrlKey: opts.ctrlKey ?? false,
        metaKey: opts.metaKey ?? false,
        altKey: opts.altKey ?? false,
        defaultPrevented: opts.defaultPrevented ?? false,
        prevented: false,
        stopped: false,
        preventDefault() {
            this.prevented = true;
        },
        stopPropagation() {
            this.stopped = true;
        },
    };
    return ev;
}

function sendBurst(
    dispatcher: ScanDispatcher,
    clock: { advance: (ms: number) => void },
    code: string,
    terminator: 'Enter' | 'Tab',
    target: EditableElementLike | null = null,
    intervalMs = 15,
) {
    for (const ch of code) {
        clock.advance(intervalMs);
        const ev = makeEvent(ch, target);
        dispatcher.handleKeyDown(ev);
        // Simulate the browser inserting the character into a focused text input.
        if (target && typeof target.value === 'string' && !ev.prevented) {
            target.value += ch;
        }
    }
    clock.advance(intervalMs);
    const termEv = makeEvent(terminator, target);
    const intercepted = dispatcher.handleKeyDown(termEv);
    return { intercepted, termEv };
}

describe('BarcodeWedgeBuffer', () => {
    it('emits a code on Enter and Tab for rapid bursts', () => {
        const clock = makeClock();
        const buf = new BarcodeWedgeBuffer({ gapMs: 90, minLength: 3 }, clock.now);

        for (const ch of 'EXIDE123') {
            clock.advance(10);
            assert.equal(buf.handleKey(ch), null);
        }
        clock.advance(10);
        assert.equal(buf.willEmitOnEnter(), true);
        assert.equal(buf.willEmitOnTerminator('Enter'), true);
        assert.equal(buf.willEmitOnTerminator('Tab'), true);
        assert.equal(buf.handleKey('Enter'), 'EXIDE123');

        for (const ch of 'AMARON99') {
            clock.advance(15);
            assert.equal(buf.handleKey(ch), null);
        }
        clock.advance(15);
        assert.equal(buf.willEmitOnTerminator('Tab'), true);
        assert.equal(buf.handleKey('Tab'), 'AMARON99');
    });

    it('expires stale buffered keystrokes before Enter and Tab checks', () => {
        const clock = makeClock();
        const buf = new BarcodeWedgeBuffer({ gapMs: 90, minLength: 3 }, clock.now);

        for (const ch of 'ABC123') {
            clock.advance(10);
            buf.handleKey(ch);
        }
        assert.equal(buf.hasActiveBurst(), true);

        // Idle pause exceeds gapMs
        clock.advance(150);
        assert.equal(buf.hasActiveBurst(), false);
        assert.equal(buf.willEmitOnEnter(), false);
        assert.equal(buf.willEmitOnTerminator('Tab'), false);
        assert.equal(buf.handleKey('Enter'), null);

        // Repeat with Tab terminator directly without calling willEmit first
        for (const ch of 'XYZ789') {
            clock.advance(10);
            buf.handleKey(ch);
        }
        clock.advance(120);
        assert.equal(buf.handleKey('Tab'), null);
    });

    it('does not emit for normal slow human typing followed by Enter or Tab', () => {
        const clock = makeClock();
        const buf = new BarcodeWedgeBuffer({ gapMs: 90, minLength: 3 }, clock.now);

        for (const ch of 'battery') {
            clock.advance(130);
            assert.equal(buf.handleKey(ch), null);
        }
        clock.advance(130);
        assert.equal(buf.willEmitOnTerminator('Enter'), false);
        assert.equal(buf.willEmitOnTerminator('Tab'), false);
        assert.equal(buf.handleKey('Enter'), null);
    });
});

describe('ScanDispatcher stack, modal pausing, and capture-phase input handling', () => {
    it('routes scans only to the topmost eligible consumer in LIFO order', () => {
        const clock = makeClock();
        const dispatcher = new ScanDispatcher({ gapMs: 90, minLength: 3 }, clock.now);
        const receivedA: string[] = [];
        const receivedB: string[] = [];

        const unregA = dispatcher.register({ id: 'page-a', ownerModalId: null, onScan: c => receivedA.push(c) });
        const unregB = dispatcher.register({ id: 'page-b', ownerModalId: null, onScan: c => receivedB.push(c) });

        const { intercepted, termEv } = sendBurst(dispatcher, clock, 'SN-1001', 'Enter');
        assert.equal(intercepted, true);
        assert.equal(termEv.prevented, true);
        assert.equal(termEv.stopped, true);
        assert.deepEqual(receivedA, []);
        assert.deepEqual(receivedB, ['SN-1001']);

        unregB();
        sendBurst(dispatcher, clock, 'SN-1002', 'Tab');
        assert.deepEqual(receivedA, ['SN-1002']);

        unregA();
        assert.equal(dispatcher.getActiveConsumer(), null);
    });

    it('automatically pauses page and modal consumers when another modal mounts above them', () => {
        const clock = makeClock();
        const dispatcher = new ScanDispatcher({ gapMs: 90, minLength: 3 }, clock.now);
        const inventoryScans: string[] = [];
        const salesCartScans: string[] = [];

        dispatcher.register({ id: 'inventory', ownerModalId: null, onScan: c => inventoryScans.push(c) });

        // No modal open: Inventory page receives scans
        assert.equal(dispatcher.getActiveConsumer()?.id, 'inventory');
        sendBurst(dispatcher, clock, 'INV-001', 'Enter');
        assert.deepEqual(inventoryScans, ['INV-001']);

        // SalesForm modal opens and registers its Cart consumer bound to its modal ID
        dispatcher.setTopModalId('sales-modal');
        dispatcher.register({ id: 'sales-cart', ownerModalId: 'sales-modal', onScan: c => salesCartScans.push(c) });
        assert.equal(dispatcher.getActiveConsumer()?.id, 'sales-cart');

        sendBurst(dispatcher, clock, 'SALE-001', 'Tab');
        assert.deepEqual(salesCartScans, ['SALE-001']);
        assert.deepEqual(inventoryScans, ['INV-001']);

        // Confirmation modal or scan modal opens on top of SalesForm
        dispatcher.setTopModalId('confirm-modal');
        assert.equal(dispatcher.getActiveConsumer(), null);
        const pausedResult = sendBurst(dispatcher, clock, 'SHOULD-IGNORE', 'Enter');
        assert.equal(pausedResult.intercepted, false);
        assert.equal(pausedResult.termEv.prevented, false);
        assert.deepEqual(salesCartScans, ['SALE-001']);

        // Confirmation modal closes -> SalesForm Cart resumes automatically
        dispatcher.setTopModalId('sales-modal');
        assert.equal(dispatcher.getActiveConsumer()?.id, 'sales-cart');
        sendBurst(dispatcher, clock, 'SALE-002', 'Enter');
        assert.deepEqual(salesCartScans, ['SALE-001', 'SALE-002']);

        // SalesForm closes -> Inventory page resumes automatically
        dispatcher.unregister('sales-cart');
        dispatcher.setTopModalId(null);
        assert.equal(dispatcher.getActiveConsumer()?.id, 'inventory');
        sendBurst(dispatcher, clock, 'INV-002', 'Enter');
        assert.deepEqual(inventoryScans, ['INV-001', 'INV-002']);
    });

    it('intercepts rapid bursts in focused text inputs and restores pre-existing manual search text', () => {
        const clock = makeClock();
        const dispatcher = new ScanDispatcher({ gapMs: 90, minLength: 3 }, clock.now);
        const scans: string[] = [];
        dispatcher.register({ id: 'cart', ownerModalId: null, onScan: c => scans.push(c) });

        const searchInput: EditableElementLike = {
            tagName: 'INPUT',
            type: 'text',
            value: 'Exide',
            getAttribute: () => null,
        };

        const { intercepted, termEv } = sendBurst(dispatcher, clock, 'SN-9988', 'Enter', searchInput, 12);
        assert.equal(intercepted, true);
        assert.equal(termEv.prevented, true);
        assert.deepEqual(scans, ['SN-9988']);
        // Pre-existing manual search text is preserved without the leaked barcode
        assert.equal(searchInput.value, 'Exide');
    });

    it('does not intercept normal human typing followed by Enter or Tab in focused inputs', () => {
        const clock = makeClock();
        const dispatcher = new ScanDispatcher({ gapMs: 90, minLength: 3 }, clock.now);
        const scans: string[] = [];
        dispatcher.register({ id: 'cart', ownerModalId: null, onScan: c => scans.push(c) });

        const searchInput: EditableElementLike = {
            tagName: 'INPUT',
            type: 'text',
            value: '',
            getAttribute: () => null,
        };

        const { intercepted, termEv } = sendBurst(dispatcher, clock, 'Custom Cable', 'Enter', searchInput, 130);
        assert.equal(intercepted, false);
        assert.equal(termEv.prevented, false);
        assert.deepEqual(scans, []);
        assert.equal(searchInput.value, 'Custom Cable');

        // Tab navigation when no burst is active is never prevented
        clock.advance(150);
        const tabEv = makeEvent('Tab', searchInput);
        assert.equal(dispatcher.handleKeyDown(tabEv), false);
        assert.equal(tabEv.prevented, false);
    });

    it('skips dedicated scan inputs (data-scan-input="true") to avoid double-handling', () => {
        const clock = makeClock();
        const dispatcher = new ScanDispatcher({ gapMs: 90, minLength: 3 }, clock.now);
        const scans: string[] = [];
        dispatcher.register({ id: 'cart', ownerModalId: null, onScan: c => scans.push(c) });

        const scanInput: EditableElementLike = {
            tagName: 'INPUT',
            type: 'text',
            value: '',
            getAttribute: (name) => (name === 'data-scan-input' ? 'true' : null),
        };

        const { intercepted, termEv } = sendBurst(dispatcher, clock, 'SN-5555', 'Enter', scanInput, 10);
        assert.equal(intercepted, false);
        assert.equal(termEv.prevented, false);
        assert.deepEqual(scans, []);
        assert.equal(scanInput.value, 'SN-5555');
    });

    it('preserves uppercase bursts with Shift keydowns and ignores modifier shortcuts', () => {
        const clock = makeClock();
        const dispatcher = new ScanDispatcher({ gapMs: 90, minLength: 3 }, clock.now);
        const scans: string[] = [];
        dispatcher.register({ id: 'cart', ownerModalId: null, onScan: c => scans.push(c) });

        // Simulate Shift before uppercase letters
        for (const key of ['Shift', 'A', 'Shift', 'B', '1', '2']) {
            clock.advance(10);
            dispatcher.handleKeyDown(makeEvent(key));
        }
        clock.advance(10);
        const enterEv = makeEvent('Enter');
        assert.equal(dispatcher.handleKeyDown(enterEv), true);
        assert.deepEqual(scans, ['AB12']);

        // Ctrl+Enter shortcut should never be swallowed
        clock.advance(10);
        const ctrlEnter = makeEvent('Enter', null, { ctrlKey: true });
        assert.equal(dispatcher.handleKeyDown(ctrlEnter), false);
        assert.equal(ctrlEnter.prevented, false);
    });
});

describe('lookupByBarcode & selectAvailableInventoryUnit multi-record batch resolution', () => {
    const productTypes: ProductType[] = [
        {
            id: 'pt-1',
            brandName: 'Exide',
            name: 'InvaTubular 150Ah',
            category: 'Inverter',
            specifications: { capacity: '150Ah', voltage: '12V' },
            defaultGuaranteeMonths: 36,
            defaultWarrantyMonths: 24,
            hsnCode: '8507',
        },
    ];

    const makeItem = (id: string, overrides: Partial<InventoryItem>): InventoryItem => ({
        id,
        productTypeId: 'pt-1',
        firmId: 'SHARED',
        type: 'New',
        serialNumber: '',
        stock: 1,
        purchasePrice: 10000,
        mrp: 15000,
        purchaseDate: '2026-01-01',
        ...overrides,
    });

    it('aggregates all matching batchNumber records into batches and sums totalStock', () => {
        const inventory: InventoryItem[] = [
            makeItem('inv-sold', { batchNumber: 'BATCH-42', stock: 0 }),
            makeItem('inv-live-1', { batchNumber: 'BATCH-42', stock: 2 }),
            makeItem('inv-live-2', { batchNumber: 'BATCH-42', stock: 3 }),
            makeItem('inv-other', { batchNumber: 'BATCH-99', stock: 5 }),
        ];

        const result = lookupByBarcode('batch-42', inventory, productTypes);
        assert.ok(result);
        assert.equal(result.matchType, 'batch');
        assert.equal(result.batches.length, 3);
        assert.deepEqual(result.batches.map(b => b.id), ['inv-sold', 'inv-live-1', 'inv-live-2']);
        assert.equal(result.totalStock, 5);
        assert.equal(result.inventoryItem?.id, 'inv-live-1');
    });

    it('selects an in-stock unit outside excludedIds when the first batch record has zero stock', () => {
        const inventory: InventoryItem[] = [
            makeItem('inv-sold', { batchNumber: 'BATCH-42', stock: 0 }),
            makeItem('inv-live-1', { batchNumber: 'BATCH-42', stock: 1 }),
            makeItem('inv-live-2', { batchNumber: 'BATCH-42', stock: 1 }),
        ];

        const result = lookupByBarcode('BATCH-42', inventory, productTypes);
        assert.ok(result);

        // No exclusions -> skips sold inv-sold and selects inv-live-1
        const firstPick = selectAvailableInventoryUnit(result, new Set<string>());
        assert.equal(firstPick?.id, 'inv-live-1');

        // inv-live-1 already in cart/queue -> selects inv-live-2
        const secondPick = selectAvailableInventoryUnit(result, new Set(['inv-live-1']));
        assert.equal(secondPick?.id, 'inv-live-2');

        // Both live records excluded -> returns undefined
        const thirdPick = selectAvailableInventoryUnit(result, new Set(['inv-live-1', 'inv-live-2']));
        assert.equal(thirdPick, undefined);
    });

    it('returns undefined when all matching batch records are out of stock', () => {
        const inventory: InventoryItem[] = [
            makeItem('inv-sold-1', { batchNumber: 'EMPTY-BATCH', stock: 0 }),
            makeItem('inv-sold-2', { batchNumber: 'EMPTY-BATCH', stock: 0 }),
        ];

        const result = lookupByBarcode('EMPTY-BATCH', inventory, productTypes);
        assert.ok(result);
        assert.equal(result.totalStock, 0);
        assert.equal(result.batches.length, 2);
        assert.equal(selectAvailableInventoryUnit(result, new Set<string>()), undefined);
    });
});
