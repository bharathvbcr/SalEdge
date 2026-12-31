import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { InventoryItem, ProductType } from '../types.ts';
import {
    buildBarcodeLabelEntry,
    buildBarcodePrintHtml,
    escapeHtml,
    formatBatterySpecs,
    formatWarrantySummary,
    getPrintableLabelCount,
    normalizeCopyCount,
    resolveBarcodeValue,
    resolveLabelSku,
} from '../utils/barcodeLabels.ts';

function makeProduct(overrides: Partial<ProductType> = {}): ProductType {
    return {
        id: 'prod-internal-1',
        brandName: 'Exide',
        name: 'InvaTubular IT500',
        category: 'Inverter',
        barcode: 'EX-IT500-SKU',
        specifications: {
            capacity: '150Ah',
            voltage: '12V',
            technology: 'Tubular',
            cRating: 'C20',
        },
        defaultGuaranteeMonths: 36,
        defaultWarrantyMonths: 24,
        ...overrides,
    };
}

function makeItem(overrides: Partial<InventoryItem> = {}): InventoryItem {
    return {
        id: 'inv-1',
        firmId: 'shared',
        productTypeId: 'prod-internal-1',
        type: 'New',
        serialNumber: 'SN-001',
        batchNumber: 'BATCH-2026-A',
        purchaseDate: '2026-01-15',
        purchasePrice: 11000,
        mrp: 14500,
        stock: 2,
        ...overrides,
    };
}

describe('resolveLabelSku', () => {
    it('prefers product.barcode over batchNumber and item id', () => {
        const product = makeProduct({ barcode: '  EX-IT500-SKU  ' });
        const item = makeItem({ batchNumber: 'BATCH-1', id: 'inv-99' });
        assert.equal(resolveLabelSku(product, item), 'EX-IT500-SKU');
    });

    it('falls back to batchNumber when product.barcode is missing or blank', () => {
        const product = makeProduct({ barcode: '   ' });
        const item = makeItem({ batchNumber: 'BATCH-2026-B', id: 'inv-99' });
        assert.equal(resolveLabelSku(product, item), 'BATCH-2026-B');
    });

    it('falls back to item.id when both product.barcode and batchNumber are missing', () => {
        const product = makeProduct({ barcode: undefined });
        const item = makeItem({ batchNumber: undefined, id: 'inv-fallback-7' });
        assert.equal(resolveLabelSku(product, item), 'inv-fallback-7');
    });
});

describe('resolveBarcodeValue', () => {
    it('prefers serialNumber, then batchNumber, then id', () => {
        assert.equal(resolveBarcodeValue(makeItem({ serialNumber: 'SN-123', batchNumber: 'B1', id: 'ID1' })), 'SN-123');
        assert.equal(resolveBarcodeValue(makeItem({ serialNumber: '  ', batchNumber: 'B1', id: 'ID1' })), 'B1');
        assert.equal(resolveBarcodeValue(makeItem({ serialNumber: '', batchNumber: '', id: 'ID1' })), 'ID1');
    });
});

describe('formatBatterySpecs and formatWarrantySummary', () => {
    it('formats capacity, voltage, technology, and non-N/A cRating', () => {
        assert.equal(
            formatBatterySpecs({ capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C10' }),
            '150Ah · 12V · Tubular · C10',
        );
    });

    it('handles missing technology and N/A cRating cleanly', () => {
        assert.equal(
            formatBatterySpecs({ capacity: '100Ah', voltage: '12V', cRating: 'N/A' }),
            '100Ah · 12V',
        );
        assert.equal(formatBatterySpecs(undefined), '');
    });

    it('formats guarantee and warranty months cleanly', () => {
        assert.equal(
            formatWarrantySummary({ defaultGuaranteeMonths: 36, defaultWarrantyMonths: 24 }),
            '36m Guarantee + 24m Warranty',
        );
        assert.equal(
            formatWarrantySummary({ defaultGuaranteeMonths: 18, defaultWarrantyMonths: 0 }),
            '18m Guarantee',
        );
        assert.equal(
            formatWarrantySummary({ defaultGuaranteeMonths: 0, defaultWarrantyMonths: 12 }),
            '12m Warranty',
        );
        assert.equal(
            formatWarrantySummary({ defaultGuaranteeMonths: 0, defaultWarrantyMonths: 0 }),
            '',
        );
        assert.equal(formatWarrantySummary(undefined), '');
    });
});

describe('normalizeCopyCount and getPrintableLabelCount', () => {
    it('clamps invalid and negative copy counts and floors decimals', () => {
        assert.equal(normalizeCopyCount(-5), 0);
        assert.equal(normalizeCopyCount(Number.NaN), 0);
        assert.equal(normalizeCopyCount(3.9), 3);
        assert.equal(normalizeCopyCount(9999), 500);
    });

    it('skips zero-copy and empty-code entries when counting printable labels', () => {
        const product = makeProduct();
        const entries = [
            { ...buildBarcodeLabelEntry(makeItem({ id: 'a', serialNumber: 'SN-A' }), product), copies: 3 },
            { ...buildBarcodeLabelEntry(makeItem({ id: 'b', serialNumber: 'SN-B' }), product), copies: 0 },
            { ...buildBarcodeLabelEntry(makeItem({ id: 'c', serialNumber: '' }), product), code: '   ', copies: 4 },
        ];
        assert.equal(getPrintableLabelCount(entries), 3);
    });
});

describe('buildBarcodePrintHtml', () => {
    it('outputs thermal 50mm x 25mm @page rules for the thermal preset', () => {
        const entry = buildBarcodeLabelEntry(makeItem({ stock: 1 }), makeProduct());
        const html = buildBarcodePrintHtml({
            entries: [entry],
            barcodeDataUrls: { [entry.code]: 'data:image/png;base64,AAA' },
            preset: 'thermal-50x25',
            currencySymbol: '₹',
        });

        assert.match(html, /@page\s*\{\s*size:\s*50mm 25mm;\s*margin:\s*0;\s*\}/);
        assert.match(html, /width:\s*50mm;/);
        assert.match(html, /height:\s*25mm;/);
        assert.ok(html.includes('SKU: EX-IT500-SKU'));
        assert.ok(html.includes('150Ah · 12V · Tubular · C20'));
        assert.ok(html.includes('36m Guarantee + 24m Warranty'));
        assert.ok(html.includes('MRP: ₹14,500'));
    });

    it('outputs A4 portrait @page and 3-column grid CSS for the A4 preset', () => {
        const entry = buildBarcodeLabelEntry(makeItem({ stock: 1 }), makeProduct());
        const html = buildBarcodePrintHtml({
            entries: [entry],
            barcodeDataUrls: { [entry.code]: 'data:image/png;base64,AAA' },
            preset: 'a4-3col',
            currencySymbol: '₹',
        });

        assert.match(html, /@page\s*\{\s*size:\s*A4 portrait;\s*margin:\s*8mm;\s*\}/);
        assert.match(html, /grid-template-columns:\s*repeat\(3,\s*1fr\)/);
    });

    it('expands copy counts accurately and skips zero-copy or empty-code items', () => {
        const product = makeProduct();
        const e1 = { ...buildBarcodeLabelEntry(makeItem({ id: '1', serialNumber: 'SN-1' }), product), copies: 2 };
        const e2 = { ...buildBarcodeLabelEntry(makeItem({ id: '2', serialNumber: 'SN-2' }), product), copies: 3 };
        const eZero = { ...buildBarcodeLabelEntry(makeItem({ id: '3', serialNumber: 'SN-3' }), product), copies: 0 };
        const eEmpty = { ...buildBarcodeLabelEntry(makeItem({ id: '4', serialNumber: '' }), product), code: '', copies: 2 };

        const html = buildBarcodePrintHtml({
            entries: [e1, e2, eZero, eEmpty],
            barcodeDataUrls: {
                'SN-1': 'data:image/png;base64,ONE',
                'SN-2': 'data:image/png;base64,TWO',
                'SN-3': 'data:image/png;base64,THREE',
            },
            preset: 'a4-3col',
            currencySymbol: '₹',
        });

        const labelMatches = html.match(/class="label"/g) || [];
        assert.equal(labelMatches.length, 5);
        assert.equal((html.match(/data:image\/png;base64,ONE/g) || []).length, 2);
        assert.equal((html.match(/data:image\/png;base64,TWO/g) || []).length, 3);
        assert.ok(!html.includes('data:image/png;base64,THREE'));
    });

    it('respects display toggles for specs, warranty, and MRP', () => {
        const entry = buildBarcodeLabelEntry(makeItem({ stock: 1 }), makeProduct());
        const html = buildBarcodePrintHtml({
            entries: [entry],
            barcodeDataUrls: { [entry.code]: 'data:image/png;base64,AAA' },
            preset: 'a4-3col',
            currencySymbol: '₹',
            options: { showSpecs: false, showWarranty: false, showMrp: false },
        });

        assert.ok(!html.includes('class="specs"'));
        assert.ok(!html.includes('class="warranty"'));
        assert.ok(!html.includes('class="price"'));
    });

    it('escapes HTML special characters in product names, SKUs, and serials', () => {
        assert.equal(escapeHtml(`<script>"&'</script>`), '&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;');

        const product = makeProduct({
            brandName: 'Amaron & <Co>',
            name: '"Pro" 150Ah',
            barcode: 'SKU<1>&"2"',
        });
        const item = makeItem({ serialNumber: `SN'<img>"` });
        const entry = buildBarcodeLabelEntry(item, product);

        const html = buildBarcodePrintHtml({
            entries: [entry],
            barcodeDataUrls: { [entry.code]: 'data:image/png;base64,SAFE' },
            preset: 'thermal-50x25',
            currencySymbol: '₹',
        });

        assert.ok(html.includes('Amaron &amp; &lt;Co&gt; &quot;Pro&quot; 150Ah'));
        assert.ok(html.includes('SKU: SKU&lt;1&gt;&amp;&quot;2&quot;'));
        assert.ok(html.includes('alt="Barcode SN&#39;&lt;img&gt;&quot;"'));
        assert.ok(!html.includes('<script>'));
        assert.ok(!html.includes('<img>'));
    });
});
