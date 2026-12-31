import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isVisionCapableModel, resolveModelsFromList } from '../server/services/ai/ollamaModels.ts';
import { buildCatalogFingerprint, buildExtractionCacheKey, classifyExtractionError } from '../server/routes/ai.ts';
import { EXTRACTION_TIMEOUT_MS } from '../utils/api.ts';
import {
    assignProductToStagedRow,
    buildStagedOcrRows,
    canCommitStagedRow,
    getStagedRowStatuses,
    isStagedRowReady,
    rematchExtractionPrefill,
    rematchStagedRowWithProduct,
    stagedRowToPurchaseItem,
} from '../utils/purchaseOcr.ts';
import { groundAndNormalizeExtraction } from '../server/services/ai/purchaseOcrPipeline.ts';
import type { ProductType, PurchaseExtractionResult, Supplier } from '../types.ts';

function makeProduct(id: string, brandName: string, name: string): ProductType {
    return {
        id,
        brandName,
        name,
        category: 'Battery',
        lowStockThreshold: 5,
        specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' },
    } as unknown as ProductType;
}

const sampleSuppliers: Supplier[] = [
    { id: 'S1', name: 'Exide Industries', contactPerson: 'A', phone: '999', gstin: '29ABCDE1234F1Z5' },
];

const sampleProducts: ProductType[] = [
    makeProduct('P1', 'Exide', '150Ah Tubular Battery'),
    makeProduct('P2', 'Amaron', '100Ah Flat Plate Battery'),
];

describe('Ollama vision capability detection', () => {
    it('authorizes models with explicit vision capability metadata regardless of name', () => {
        assert.equal(isVisionCapableModel('custom-local-model:latest', ['completion', 'vision']), true);
        assert.equal(isVisionCapableModel('gemma3:12b', ['completion', 'vision']), true);
    });

    it('rejects models whose explicit capabilities omit vision', () => {
        assert.equal(isVisionCapableModel('gemma3:1b', ['completion']), false);
        assert.equal(isVisionCapableModel('llama3.2:3b', ['completion']), false);
    });

    it('falls back to expanded multimodal regex when capabilities are absent (including gemma3)', () => {
        assert.equal(isVisionCapableModel('gemma3:12b'), true);
        assert.equal(isVisionCapableModel('gemma3:latest'), true);
        assert.equal(isVisionCapableModel('llama3.2-vision:11b'), true);
        assert.equal(isVisionCapableModel('qwen2.5-vl:7b'), true);
        assert.equal(isVisionCapableModel('minicpm-v:8b'), true);
        assert.equal(isVisionCapableModel('llama3.2:3b'), false);
    });

    it('propagates visionModelCapabilities through resolveModelsFromList', () => {
        const resolved = resolveModelsFromList(
            [
                { name: 'llama3.2:3b', sizeBillions: 3, capabilities: ['completion'] },
                { name: 'gemma3:12b', sizeBillions: 12, capabilities: ['completion', 'vision'] },
            ],
            { visionModel: 'auto', textModel: 'auto' },
        );
        assert.equal(resolved.visionModel, 'gemma3:12b');
        assert.deepEqual(resolved.visionModelCapabilities, ['completion', 'vision']);
        assert.equal(resolved.textModel, 'llama3.2:3b');
    });
});

describe('Extraction cache scoping and error classification', () => {
    it('scopes cacheKey by image, provider, model, and catalog fingerprint', () => {
        const base = {
            imageBase64: 'iVBORw0KGgoAAAANSUhEUg==',
            provider: 'ollama',
            model: 'gemma3:12b',
            catalog: {
                suppliers: [{ name: 'Exide Industries' }],
                productTypes: [{ brandName: 'Exide', name: '150Ah Tubular Battery' }],
            },
        };
        const k1 = buildExtractionCacheKey(base);
        const kSameOrderIndependent = buildExtractionCacheKey({
            ...base,
            catalog: {
                suppliers: [{ name: ' exide industries ' }],
                productTypes: [{ brandName: 'EXIDE', name: '150ah tubular battery' }],
            },
        });
        assert.equal(k1, kSameOrderIndependent);

        const kDiffProvider = buildExtractionCacheKey({ ...base, provider: 'gemini' });
        const kDiffModel = buildExtractionCacheKey({ ...base, model: 'llama3.2-vision:11b' });
        const kDiffCatalog = buildExtractionCacheKey({
            ...base,
            catalog: {
                suppliers: [{ name: 'Exide Industries' }, { name: 'Amaron' }],
                productTypes: base.catalog.productTypes,
            },
        });
        assert.notEqual(k1, kDiffProvider);
        assert.notEqual(k1, kDiffModel);
        assert.notEqual(k1, kDiffCatalog);
        assert.notEqual(buildCatalogFingerprint(base.catalog), buildCatalogFingerprint(undefined));
    });

    it('classifies errors into structured 400, 422, 502, 504, and 500 statuses', () => {
        assert.equal(classifyExtractionError(new Error('No vision-capable Ollama model found')).status, 400);
        assert.equal(classifyExtractionError(new Error('AI settings are required.')).status, 400);

        assert.equal(classifyExtractionError(new Error('AI response did not contain valid JSON.')).status, 422);
        assert.equal(classifyExtractionError(new Error('Item 1: invalid quantity.')).status, 422);
        assert.equal(classifyExtractionError(new Error('Empty response from Ollama.')).status, 422);
        // The router wraps provider errors; the classification must survive that.
        assert.equal(
            classifyExtractionError(new Error('AI extractPurchaseInvoice failed (ollama vision failed: Item 1: invalid quantity.).')).status,
            422,
        );

        assert.equal(classifyExtractionError(new Error('Ollama error (500): model runner crashed')).status, 502);
        assert.equal(classifyExtractionError(new Error('fetch failed: ECONNREFUSED')).status, 502);

        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        assert.equal(classifyExtractionError(timeoutErr).status, 504);

        assert.equal(classifyExtractionError(new Error('Something completely unexpected')).status, 500);
    });

    it('aligns client extraction timeout above Ollama 180s vision timeout', () => {
        assert.ok(EXTRACTION_TIMEOUT_MS >= 190_000, `Expected >= 190_000ms, got ${EXTRACTION_TIMEOUT_MS}`);
    });
});

describe('OCR staging rows and merge-safe rematching', () => {
    const extraction: PurchaseExtractionResult = {
        supplierName: 'Exide Industries',
        supplierInvoiceNumber: 'INV-42',
        date: '2026-08-15',
        confidence: 'medium',
        warnings: [],
        items: [
            { description: 'Exide 150Ah Tubular Battery', quantity: 2, unitPrice: 8500, mrp: 11500, taxRate: 28 },
            { description: 'Exide 150Ah Tubular Battery', quantity: 1, unitPrice: 8000 }, // missing mrp -> estimated
            { description: 'Unknown Solar 200Ah', quantity: 1, unitPrice: 0 }, // unmatched + zero price + estimated mrp
        ],
    };

    it('builds staged rows with stable extractionIndex, estimated MRP flag, and status badges', () => {
        const rows = buildStagedOcrRows(extraction, { suppliers: sampleSuppliers, productTypes: sampleProducts });
        assert.equal(rows.length, 3);
        assert.equal(rows[0]!.extractionIndex, 0);
        assert.equal(rows[0]!.mrpEstimated, false);
        assert.deepEqual(getStagedRowStatuses(rows[0]!, { requireSerials: false }), ['Ready']);
        assert.deepEqual(getStagedRowStatuses(rows[0]!, { requireSerials: true }), ['Missing serials']);

        assert.equal(rows[1]!.extractionIndex, 1);
        assert.equal(rows[1]!.mrpEstimated, true);
        assert.equal(rows[1]!.mrp, Math.round(8000 * 1.3));
        assert.deepEqual(getStagedRowStatuses(rows[1]!, { requireSerials: false }), ['Estimated MRP']);
        assert.equal(isStagedRowReady(rows[1]!, { requireSerials: false }), false);

        assert.equal(rows[2]!.extractionIndex, 2);
        assert.equal(rows[2]!.productTypeId, '');
        assert.deepEqual(
            getStagedRowStatuses(rows[2]!, { requireSerials: false }),
            ['Unmatched product', 'Needs price', 'Estimated MRP'],
        );
        assert.equal(canCommitStagedRow(rows[2]!).ok, false);
    });

    it('rematchStagedRowWithProduct updates only the targeted row and preserves all other edits', () => {
        const rows = buildStagedOcrRows(extraction, { suppliers: sampleSuppliers, productTypes: sampleProducts });
        // Simulate operator editing row 0 and row 1
        rows[0] = { ...rows[0]!, unitPrice: 8750, serialNumbers: ['SN-1', 'SN-2'], edited: true };
        rows[1] = { ...rows[1]!, mrp: 10900, mrpEstimated: false, edited: true };
        // Simulate operator entering a price on unmatched row 2 before creating the product
        rows[2] = { ...rows[2]!, unitPrice: 12000, mrp: 15000, mrpEstimated: false, edited: true };

        const newProduct = makeProduct('P3', 'Unknown', 'Solar 200Ah');
        const updated = rematchStagedRowWithProduct(rows, 2, newProduct);

        // Row 0 & Row 1 untouched
        assert.equal(updated[0]!.unitPrice, 8750);
        assert.deepEqual(updated[0]!.serialNumbers, ['SN-1', 'SN-2']);
        assert.equal(updated[1]!.mrp, 10900);
        assert.equal(updated[1]!.mrpEstimated, false);

        // Row 2 matched to P3 while preserving operator's edited unitPrice/mrp
        assert.equal(updated[2]!.productTypeId, 'P3');
        assert.equal(updated[2]!.unitPrice, 12000);
        assert.equal(updated[2]!.mrp, 15000);
        assert.equal(isStagedRowReady(updated[2]!, { requireSerials: false }), true);
    });

    it('rematchExtractionPrefill preserves edited staged rows when existingStagedRows is provided', () => {
        const rows = buildStagedOcrRows(extraction, { suppliers: sampleSuppliers, productTypes: sampleProducts });
        rows[0] = { ...rows[0]!, unitPrice: 9100, edited: true };

        const newProduct = makeProduct('P3', 'Unknown', 'Solar 200Ah');
        const rematched = rematchExtractionPrefill(
            extraction,
            { suppliers: sampleSuppliers, productTypes: [...sampleProducts, newProduct] },
            rows,
        );

        assert.equal(rematched.stagedRows[0]!.unitPrice, 9100);
        assert.equal(rematched.stagedRows[2]!.productTypeId, 'P3');
    });

    it('converts a validated staged row into a PurchaseItem with accurate tax and serials', () => {
        const rows = buildStagedOcrRows(extraction, { suppliers: sampleSuppliers, productTypes: sampleProducts });
        const readyRow = { ...rows[0]!, serialNumbers: ['EX-001', 'EX-002'] };
        const item = stagedRowToPurchaseItem(readyRow, 'Received');
        assert.equal(item.productTypeId, 'P1');
        assert.equal(item.quantity, 2);
        assert.equal(item.unitPrice, 8500);
        assert.equal(item.mrp, 11500);
        assert.equal(item.taxRate, 28);
        assert.equal(item.taxAmount, 4760);
        assert.equal(item.total, 21760);
        assert.deepEqual(item.serialNumbers, ['EX-001', 'EX-002']);
    });

    it('uses the server-grounded product and lets an unprinted GST rate follow the chosen product', () => {
        const leadAcid = { ...makeProduct('P-LA', 'Exide', 'Inva 150Ah'), hsnCode: '8507' };
        const lithium = { ...makeProduct('P-LI', 'Luminous', 'Li 100Ah'), hsnCode: '85076000' };
        const catalog = { suppliers: sampleSuppliers, productTypes: [leadAcid, lithium] };
        const grounded = groundAndNormalizeExtraction({
            ...extraction,
            items: [
                { description: 'Mystery cell pack', quantity: 1, unitPrice: 1000 },
                { description: 'Mystery cell pack', quantity: 1, unitPrice: 1000, taxRate: 12 },
            ],
        }, catalog).result;
        assert.equal(grounded.items[0]!.taxRateEstimated, true);
        assert.equal(grounded.items[1]!.taxRateEstimated, undefined);

        const rows = buildStagedOcrRows(grounded, catalog);
        assert.equal(rows[0]!.productTypeId, '');
        assert.equal(assignProductToStagedRow(rows[0]!, leadAcid).taxRate, 28);
        assert.equal(assignProductToStagedRow(rows[0]!, lithium).taxRate, 18);
        assert.equal(assignProductToStagedRow(rows[1]!, leadAcid).taxRate, 12, 'a printed rate always wins');

        const [preMatched] = buildStagedOcrRows({
            ...extraction,
            items: [{ description: 'Mystery cell pack', quantity: 1, unitPrice: 1000, matchedProductTypeId: 'P-LI' }],
        }, catalog);
        assert.equal(preMatched!.productTypeId, 'P-LI');
    });
});
