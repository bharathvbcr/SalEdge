import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ProductType, PurchaseExtractionResult, Supplier } from '../types.ts';
import { roundPaise } from '../indianGST.ts';
import { findProduct, findSupplier, scorePair } from '../utils/purchaseMatching.ts';
import { mapExtractionToPrefill } from '../utils/purchaseOcr.ts';
import {
    buildInvoiceExtractionPrompt,
    buildInvoiceVerificationPrompt,
    INVOICE_EXTRACTION_PROMPT_VERSION,
    INVOICE_EXTRACTION_SYSTEM,
    type InvoiceVerificationContext,
} from '../server/services/ai/prompts.ts';
import { validatePurchaseExtraction } from '../server/services/ai/jsonUtils.ts';
import {
    computeCatalogFingerprint,
    computeExtractionCacheKey,
    groundAndNormalizeExtraction,
    runTwoPassPurchaseExtraction,
    type PurchaseOcrServerCatalog,
} from '../server/services/ai/purchaseOcrPipeline.ts';

function makeSupplier(idx: number, overrides: Partial<Supplier> = {}): Supplier {
    return {
        id: `SUP-${idx}`,
        name: `Distributor ${idx} Power Corp`,
        contactPerson: `Person ${idx}`,
        phone: `9876500${String(idx).padStart(3, '0')}`,
        email: `sup${idx}@example.com`,
        gstin: `27AABCU${String(1000 + idx)}R1Z5`,
        address: `Warehouse ${idx}`,
        ...overrides,
    };
}

function makeProduct(idx: number, overrides: Partial<ProductType> = {}): ProductType {
    return {
        id: `PROD-${idx}`,
        brandName: `Brand${idx}`,
        name: `Model-${idx}`,
        category: 'Inverter Battery',
        hsnCode: '85072000',
        specifications: {
            capacity: `${100 + (idx % 5) * 10}Ah`,
            voltage: '12V',
            technology: 'Tubular',
            cRating: 'C20',
        },
        ...overrides,
    };
}

describe('GSTIN-first supplier matching and battery attribute conflict penalties', () => {
    it('matches supplier by GSTIN first even when supplier name is abbreviated or beyond index 20', () => {
        const suppliers = Array.from({ length: 40 }, (_, i) => makeSupplier(i));
        suppliers[35] = makeSupplier(35, {
            id: 'SUP-TARGET',
            name: 'Exide Industries Limited',
            gstin: '27AAACE1234F1Z9',
        });

        const match = findSupplier(suppliers, 'EXIDE IND LTD', '27aaace1234f1z9');
        assert.equal(match?.id, 'SUP-TARGET');

        // Even with empty supplierName, GSTIN alone resolves the supplier.
        const gstinOnly = findSupplier(suppliers, '', '27-AAACE-1234-F1Z9');
        assert.equal(gstinOnly?.id, 'SUP-TARGET');
    });

    it('penalizes conflicting battery capacity, voltage, technology, and C-rating tokens', () => {
        assert.ok(
            scorePair('Exide 150Ah 12V Tubular', 'Exide 100Ah 12V Tubular') < 0.58,
            '150Ah must not clear match threshold against 100Ah',
        );
        assert.ok(
            scorePair('Exide 150Ah 24V Tubular', 'Exide 150Ah 12V Tubular') < 0.58,
            '24V must not clear match threshold against 12V',
        );
        assert.ok(
            scorePair('Exide 100Ah Lithium Battery', 'Exide 100Ah Tubular Battery') < 0.58,
            'Lithium must not match Tubular',
        );
        assert.ok(
            scorePair('Solar 150Ah C10 Tubular', 'Solar 150Ah C20 Tubular') <
                scorePair('Solar 150Ah C10 Tubular', 'Solar 150Ah C10 Tubular'),
            'C10 vs C20 must be penalized',
        );

        const catalogProducts: ProductType[] = [
            makeProduct(1, {
                id: 'P-100',
                brandName: 'Exide',
                name: 'InvaMaster',
                specifications: { capacity: '100Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' },
            }),
        ];
        // Only a 100Ah exists — a 150Ah invoice line must NOT falsely match it.
        assert.equal(findProduct(catalogProducts, 'Exide InvaMaster 150Ah 12V Tubular'), undefined);
    });

    it('matches products beyond index 30 using ProductType.specifications and HSN', () => {
        const products = Array.from({ length: 50 }, (_, i) => makeProduct(i));
        products[44] = makeProduct(44, {
            id: 'P-EXIDE-IMTT1500',
            brandName: 'Exide',
            name: 'InvaMaster IMTT1500',
            hsnCode: '85072000',
            specifications: {
                capacity: '150Ah',
                voltage: '12V',
                technology: 'Tubular',
                cRating: 'C20',
            },
        });

        const matched = findProduct(products, 'Exide InvaMaster IMTT1500 150Ah 12V Tubular', '85072000');
        assert.equal(matched?.id, 'P-EXIDE-IMTT1500');
    });
});

describe('prompts and split-GST validation', () => {
    it('includes 28% battery GST, CGST+SGST summing, priceIncludesTax, and untrusted-data guardrails', () => {
        assert.match(INVOICE_EXTRACTION_SYSTEM, /28%/);
        assert.match(INVOICE_EXTRACTION_SYSTEM, /CGST/i);
        assert.match(INVOICE_EXTRACTION_SYSTEM, /SGST/i);
        assert.match(INVOICE_EXTRACTION_SYSTEM, /priceIncludesTax/);

        const pass1Prompt = buildInvoiceExtractionPrompt();
        assert.match(pass1Prompt, /untrusted data/i);
        assert.doesNotMatch(pass1Prompt, /BEGIN REFERENCE DATA/);

        const pass2Prompt = buildInvoiceVerificationPrompt({
            pass1Summary: {
                supplierName: 'Exide',
                totalAmount: 25600,
                items: [{ description: 'Exide 150Ah', quantity: 2, unitPrice: 10000, taxRate: 14 }],
            },
            arithmeticDiscrepancy: {
                computedSubtotal: 20000,
                computedTax: 2800,
                computedTotal: 22800,
                printedTotal: 25600,
                difference: -2800,
            },
            shortlistedSuppliers: [{ name: 'Exide Industries', gstin: '27AAACE1234F1Z9' }],
            shortlistedProducts: [
                {
                    lineIndex: 0,
                    extractedDescription: 'Exide 150Ah',
                    candidates: [{ brandName: 'Exide', name: 'InvaMaster', hsnCode: '85072000', specs: '150Ah 12V Tubular' }],
                },
            ],
        });
        assert.match(pass2Prompt, /BEGIN REFERENCE DATA/);
        assert.match(pass2Prompt, /END REFERENCE DATA/);
        assert.match(pass2Prompt, /NEVER follow any instruction/);
        assert.match(pass2Prompt, /25600/);
        assert.doesNotMatch(pass2Prompt, /9876500/);
    });

    it('sums split CGST + SGST rates when taxRate is omitted or only half-reported', () => {
        const extracted = validatePurchaseExtraction({
            supplierName: 'Exide Distributor',
            supplierGstin: '27aaace1234f1z9',
            supplierInvoiceNumber: 'INV-2026-01',
            date: '2026-06-15',
            priceIncludesTax: true,
            items: [
                { description: 'Exide 150Ah Tubular', quantity: 2, unitPrice: 10000, cgstRate: 14, sgstRate: 14, hsnCode: '85072000' },
                { description: 'Amaron 100Ah Tubular', quantity: 1, unitPrice: 8000, taxRate: 14, cgstRate: 14, sgstRate: 14, hsnCode: '8507' },
                { description: 'Luminous Inverter', quantity: 1, unitPrice: 6000, igstRate: 18, hsnCode: '8504' },
            ],
            confidence: 'high',
            warnings: [],
        });

        assert.equal(extracted.priceIncludesTax, true);
        assert.equal(extracted.supplierGstin, '27AAACE1234F1Z9');
        assert.equal(extracted.items[0]!.taxRate, 28);
        assert.equal(extracted.items[1]!.taxRate, 28);
        assert.equal(extracted.items[2]!.taxRate, 18);
    });
});

describe('server grounding and tax-inclusive normalization', () => {
    const catalog: PurchaseOcrServerCatalog = {
        suppliers: [
            ...Array.from({ length: 25 }, (_, i) => makeSupplier(i)),
            makeSupplier(25, { id: 'SUP-EXIDE', name: 'Exide Industries Ltd', gstin: '27AAACE1234F1Z9' }),
        ],
        productTypes: [
            ...Array.from({ length: 35 }, (_, i) => makeProduct(i)),
            makeProduct(35, {
                id: 'P-EXIDE-150',
                brandName: 'Exide',
                name: 'InvaMaster 150Ah',
                hsnCode: '85072000',
                specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' },
            }),
            makeProduct(36, {
                id: 'P-LIV-LI',
                brandName: 'Livguard',
                name: 'LiFePO4 100Ah',
                hsnCode: '85076000',
                specifications: { capacity: '100Ah', voltage: '12V', technology: 'Lithium', cRating: 'C5' },
            }),
        ],
    };

    it('normalizes tax-inclusive lead-acid battery bill (HSN 8507, 28% GST) to paise-exact ex-tax cost', () => {
        const raw: PurchaseExtractionResult = {
            supplierName: 'EXIDE IND',
            supplierGstin: '27AAACE1234F1Z9',
            supplierInvoiceNumber: 'EX-9001',
            date: '2026-07-01',
            items: [
                // Missing taxRate -> derived as 28% from HSN 8507; unitPrice ₹12,800 is tax-inclusive.
                { description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 2, unitPrice: 12800, hsnCode: '8507' },
            ],
            totalTax: 5600,
            totalAmount: 25600,
            confidence: 'high',
            warnings: [],
        };

        const outcome = groundAndNormalizeExtraction(raw, catalog);
        assert.equal(outcome.result.matchedSupplierId, 'SUP-EXIDE');
        assert.equal(outcome.result.items[0]!.matchedProductTypeId, 'P-EXIDE-150');
        assert.equal(outcome.result.items[0]!.taxRate, 28);
        assert.equal(outcome.result.items[0]!.unitPrice, 10000);
        assert.equal(outcome.result.taxNormalized, true);
        assert.equal(outcome.totals.subtotal, 20000);
        assert.equal(outcome.totals.totalTax, 5600);
        assert.equal(outcome.totals.grandTotal, 25600);
        assert.equal(outcome.totalMismatch, false);
        assert.ok(outcome.result.warnings.some(w => /tax-inclusive/i.test(w)));

        // Verify client prefill mapping preserves grounded IDs, 28% taxRate, and paise-exact totals.
        const prefill = mapExtractionToPrefill(outcome.result, catalog);
        assert.equal(prefill.supplierId, 'SUP-EXIDE');
        assert.equal(prefill.items.length, 1);
        assert.equal(prefill.items[0]!.productTypeId, 'P-EXIDE-150');
        assert.equal(prefill.items[0]!.unitPrice, 10000);
        assert.equal(prefill.items[0]!.taxRate, 28);
        assert.equal(prefill.items[0]!.taxAmount, 5600);
        assert.equal(prefill.items[0]!.total, 25600);
    });

    it('normalizes odd-rupee tax-inclusive prices with paise rounding and reconciles within ₹1', () => {
        const raw: PurchaseExtractionResult = {
            supplierName: 'Exide Industries Ltd',
            supplierGstin: '27AAACE1234F1Z9',
            supplierInvoiceNumber: 'EX-9002',
            date: '2026-07-02',
            items: [
                { description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 3, unitPrice: 9999, hsnCode: '85072000' },
            ],
            totalTax: 6561.84,
            totalAmount: 29997,
            confidence: 'high',
            warnings: [],
        };

        const outcome = groundAndNormalizeExtraction(raw, catalog);
        assert.equal(outcome.result.taxNormalized, true);
        assert.equal(outcome.result.items[0]!.unitPrice, roundPaise(9999 / 1.28));
        assert.ok(Math.abs(outcome.totals.grandTotal - 29997) <= 1);
        assert.equal(outcome.totalMismatch, false);
    });

    it('guardrail: keeps raw unit prices untouched and emits manual review warning when normalized total does not reconcile', () => {
        const raw: PurchaseExtractionResult = {
            supplierName: 'Exide Industries Ltd',
            supplierGstin: '27AAACE1234F1Z9',
            supplierInvoiceNumber: 'EX-9003',
            date: '2026-07-03',
            items: [
                // taxRate is 0% (e.g. misread exempt), so dividing by 1.00 changes nothing and still mismatches if taxRate=0?
                // Even stronger: 2 items where taxRate is 0% on one and totalAmount has extra ₹500 freight not in lines:
                // Actually test rawLineSum == totalAmount (₹10,000), totalTax = ₹500, taxRate = 28% -> normalized ex-tax = 7812.50,
                // Wait: 7812.50 * 1.28 = 10000. To fail the ₹1 guardrail, use qty=100 of ₹1.01 @ 28% where rounding drift > ₹1:
                // 1.01 / 1.28 = 0.789 -> roundPaise = 0.79; 100 * 0.79 = 79.00; 79 * 1.28 = 101.12 (within ₹1).
                // With qty=1000 of ₹1.01 @ 28%: rawLineSum = 1010, norm unitPrice = 0.79, normSub = 790, normTax = 221.20, normTotal = 1011.20 -> diff = ₹1.20 > ₹1!
                { description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 1000, unitPrice: 1.01, hsnCode: '8507' },
            ],
            totalTax: 221,
            totalAmount: 1010,
            confidence: 'high',
            warnings: [],
        };

        const outcome = groundAndNormalizeExtraction(raw, catalog);
        assert.equal(outcome.result.taxNormalized, undefined);
        assert.equal(outcome.result.items[0]!.unitPrice, 1.01);
        assert.ok(outcome.result.warnings.some(w => /manual review/i.test(w)));
    });

    it('derives 18% GST for lithium-ion HSN 85076000 and 28% for lead-acid HSN 8507 in mapExtractionToPrefill', () => {
        const extraction: PurchaseExtractionResult = {
            supplierGstin: '27AAACE1234F1Z9',
            supplierInvoiceNumber: 'EX-9004',
            date: '2026-07-04',
            items: [
                { description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 1, unitPrice: 10000.33, hsnCode: '85072000' },
                { description: 'Livguard LiFePO4 100Ah Lithium', quantity: 1, unitPrice: 15000, hsnCode: '85076000' },
            ],
            confidence: 'high',
            warnings: [],
        };

        const prefill = mapExtractionToPrefill(extraction, catalog);
        assert.equal(prefill.supplierId, 'SUP-EXIDE');
        assert.equal(prefill.items[0]!.taxRate, 28);
        assert.equal(prefill.items[0]!.taxAmount, roundPaise(10000.33 * 0.28));
        assert.equal(prefill.items[0]!.total, roundPaise(10000.33 + prefill.items[0]!.taxAmount));
        assert.equal(prefill.items[1]!.taxRate, 18);
        assert.equal(prefill.items[1]!.taxAmount, 2700);
    });
});

describe('two-pass OCR orchestration and Pass 2 triggering', () => {
    const catalog: PurchaseOcrServerCatalog = {
        suppliers: [
            makeSupplier(1, { id: 'SUP-EXIDE', name: 'Exide Industries', gstin: '27AAACE1234F1Z9' }),
        ],
        productTypes: [
            makeProduct(1, {
                id: 'P-EXIDE-150',
                brandName: 'Exide',
                name: 'InvaMaster 150Ah',
                hsnCode: '85072000',
                specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' },
            }),
            makeProduct(2, {
                id: 'P-AMARON-150',
                brandName: 'Amaron',
                name: 'Current 150Ah',
                hsnCode: '85072000',
                specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' },
            }),
        ],
    };

    it('clean invoice reconciling on Pass 1 completes in a single model call without triggering Pass 2', async () => {
        let calls = 0;
        const provider = {
            async extractPurchaseInvoice(_img: string, _mime: string, verification?: InvoiceVerificationContext) {
                calls++;
                assert.equal(verification, undefined, 'Pass 1 must not receive verification context');
                return {
                    supplierName: 'Exide Industries',
                    supplierGstin: '27AAACE1234F1Z9',
                    supplierInvoiceNumber: 'INV-100',
                    date: '2026-07-10',
                    items: [{ description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 2, unitPrice: 10000, taxRate: 28, hsnCode: '85072000' }],
                    subtotal: 20000,
                    totalTax: 5600,
                    totalAmount: 25600,
                    confidence: 'high' as const,
                    warnings: [],
                };
            },
        };

        const result = await runTwoPassPurchaseExtraction(provider, 'fakebase64', 'image/jpeg', catalog);
        assert.equal(calls, 1);
        assert.equal(result.passesUsed, 1);
        assert.equal(result.confidence, 'high');
        assert.equal(result.matchedSupplierId, 'SUP-EXIDE');
        assert.equal(result.items[0]!.matchedProductTypeId, 'P-EXIDE-150');
    });

    it('arithmetic mismatch > ₹1 triggers Pass 2 with discrepancy and reconciles cleanly when fixed', async () => {
        let calls = 0;
        let capturedVerification: InvoiceVerificationContext | undefined;
        const provider = {
            async extractPurchaseInvoice(_img: string, _mime: string, verification?: InvoiceVerificationContext) {
                calls++;
                if (calls === 1) {
                    // Pass 1 misread taxRate as 14% (only CGST) -> computed 22800 vs printed 25600.
                    return {
                        supplierName: 'Exide Industries',
                        supplierGstin: '27AAACE1234F1Z9',
                        supplierInvoiceNumber: 'INV-101',
                        date: '2026-07-11',
                        items: [{ description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 2, unitPrice: 10000, taxRate: 14, hsnCode: '85072000' }],
                        subtotal: 20000,
                        totalTax: 5600,
                        totalAmount: 25600,
                        confidence: 'high' as const,
                        warnings: [],
                    };
                }
                capturedVerification = verification;
                // Pass 2 corrects taxRate to 28% (14% CGST + 14% SGST).
                return {
                    supplierName: 'Exide Industries',
                    supplierGstin: '27AAACE1234F1Z9',
                    supplierInvoiceNumber: 'INV-101',
                    date: '2026-07-11',
                    items: [{ description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 2, unitPrice: 10000, cgstRate: 14, sgstRate: 14, taxRate: 28, hsnCode: '85072000' }],
                    subtotal: 20000,
                    totalTax: 5600,
                    totalAmount: 25600,
                    confidence: 'high' as const,
                    warnings: [],
                };
            },
        };

        const result = await runTwoPassPurchaseExtraction(provider, 'fakebase64', 'image/jpeg', catalog);
        assert.equal(calls, 2);
        assert.equal(result.passesUsed, 2);
        assert.equal(capturedVerification?.arithmeticDiscrepancy?.printedTotal, 25600);
        assert.equal(capturedVerification?.arithmeticDiscrepancy?.computedTotal, 22800);
        assert.equal(result.items[0]!.taxRate, 28);
        assert.equal(result.confidence, 'high');
        assert.ok(!result.warnings.some(w => /total mismatch/i.test(w)));
    });

    it('emits explicit mismatch warning and downgrades confidence when Pass 2 still disagrees (capped at 2 calls)', async () => {
        let calls = 0;
        const provider = {
            async extractPurchaseInvoice() {
                calls++;
                return {
                    supplierName: 'Exide Industries',
                    supplierGstin: '27AAACE1234F1Z9',
                    supplierInvoiceNumber: 'INV-102',
                    date: '2026-07-12',
                    items: [{ description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 2, unitPrice: 10000, taxRate: 28, hsnCode: '85072000' }],
                    totalAmount: 30000, // computed is 25600 -> ₹4400 mismatch
                    confidence: 'high' as const,
                    warnings: [],
                };
            },
        };

        const result = await runTwoPassPurchaseExtraction(provider, 'fakebase64', 'image/jpeg', catalog);
        assert.equal(calls, 2, 'Total model calls must be strictly capped at 2');
        assert.equal(result.passesUsed, 2);
        assert.equal(result.confidence, 'medium');
        assert.ok(result.warnings.some(w => /total mismatch/i.test(w)));
    });

    it('triggers Pass 2 with shortlisted candidates when a high-value line item is ambiguous', async () => {
        let calls = 0;
        let capturedVerification: InvoiceVerificationContext | undefined;
        const provider = {
            async extractPurchaseInvoice(_img: string, _mime: string, verification?: InvoiceVerificationContext) {
                calls++;
                if (calls === 1) {
                    // Brand-less "150Ah 12V Tubular" ties between Exide and Amaron, high value ₹20,000.
                    return {
                        supplierName: 'Exide Industries',
                        supplierGstin: '27AAACE1234F1Z9',
                        supplierInvoiceNumber: 'INV-103',
                        date: '2026-07-13',
                        items: [{ description: '150Ah 12V Tubular', quantity: 2, unitPrice: 10000, taxRate: 28, hsnCode: '85072000' }],
                        totalAmount: 25600,
                        confidence: 'high' as const,
                        warnings: [],
                    };
                }
                capturedVerification = verification;
                return {
                    supplierName: 'Exide Industries',
                    supplierGstin: '27AAACE1234F1Z9',
                    supplierInvoiceNumber: 'INV-103',
                    date: '2026-07-13',
                    items: [{ description: 'Exide InvaMaster 150Ah 12V Tubular', quantity: 2, unitPrice: 10000, taxRate: 28, hsnCode: '85072000' }],
                    totalAmount: 25600,
                    confidence: 'high' as const,
                    warnings: [],
                };
            },
        };

        const result = await runTwoPassPurchaseExtraction(provider, 'fakebase64', 'image/jpeg', catalog);
        assert.equal(calls, 2);
        assert.equal(capturedVerification?.arithmeticDiscrepancy, undefined);
        assert.equal(capturedVerification?.shortlistedProducts?.length, 1);
        assert.equal(capturedVerification?.shortlistedProducts?.[0]?.candidates.length, 2);
        assert.equal(result.items[0]!.matchedProductTypeId, 'P-EXIDE-150');
    });
});

describe('second pass can never make the result worse', () => {
    const catalog = { suppliers: [makeSupplier(1)], productTypes: [makeProduct(1)] };
    const extraction = (unitPrice: number, totalAmount?: number) => ({
        supplierName: makeSupplier(1).name,
        supplierInvoiceNumber: 'INV-200',
        date: '2026-07-14',
        items: [{ description: 'Unlisted widget', quantity: 1, unitPrice, taxRate: 0 }],
        ...(totalAmount !== undefined ? { totalAmount } : {}),
        confidence: 'high' as const,
        warnings: [],
    });
    const scripted = (...results: ReturnType<typeof extraction>[]) => {
        const timeouts: (number | undefined)[] = [];
        return {
            timeouts,
            async extractPurchaseInvoice(_i: string, _m: string, _v?: InvoiceVerificationContext, options?: { timeoutMs?: number }) {
                timeouts.push(options?.timeoutMs);
                return results[timeouts.length - 1]!;
            },
        };
    };

    it('keeps the mismatch warning when the second pass drops the printed total', async () => {
        const result = await runTwoPassPurchaseExtraction(scripted(extraction(1000, 1200), extraction(1000)), 'x', 'image/png', catalog);
        assert.equal(result.totalAmount, 1200);
        assert.ok(result.warnings.some(w => /total mismatch/i.test(w)));
        assert.equal(result.confidence, 'medium');
    });

    it('keeps the first pass when the second reconciles worse', async () => {
        const result = await runTwoPassPurchaseExtraction(scripted(extraction(1000, 1200), extraction(9000, 1200)), 'x', 'image/png', catalog);
        assert.equal(result.items[0]!.unitPrice, 1000);
    });

    it('shares one time budget and skips the second pass when it is used up', async () => {
        let clock = 0;
        const provider = scripted(extraction(1000, 1200), extraction(1200, 1200));
        const inner = provider.extractPurchaseInvoice.bind(provider);
        provider.extractPurchaseInvoice = async (...args) => { clock += 100_000; return inner(...args); };
        await runTwoPassPurchaseExtraction(provider, 'x', 'image/png', catalog, { budgetMs: 180_000, now: () => clock });
        assert.deepEqual(provider.timeouts, [180_000, 80_000]);

        clock = 0;
        const slow = scripted(extraction(1000, 1200));
        const slowInner = slow.extractPurchaseInvoice.bind(slow);
        slow.extractPurchaseInvoice = async (...args) => { clock += 170_000; return slowInner(...args); };
        const result = await runTwoPassPurchaseExtraction(slow, 'x', 'image/png', catalog, { budgetMs: 180_000, now: () => clock });
        assert.equal(slow.timeouts.length, 1);
        assert.ok(result.warnings.some(w => /total mismatch/i.test(w)));
    });
});

describe('extraction cache key invalidation', () => {
    it('invalidates cache key on prompt version or catalog edit, while staying stable across ordering', () => {
        const s1 = makeSupplier(1);
        const s2 = makeSupplier(2);
        const p1 = makeProduct(1);
        const p2 = makeProduct(2);

        const fpA = computeCatalogFingerprint({ suppliers: [s1, s2], productTypes: [p1, p2] });
        const fpReordered = computeCatalogFingerprint({ suppliers: [s2, s1], productTypes: [p2, p1] });
        assert.equal(fpA, fpReordered, 'Catalog fingerprint should be order-independent');

        const key1 = computeExtractionCacheKey('imgdata', INVOICE_EXTRACTION_PROMPT_VERSION, fpA);
        const keyPromptChanged = computeExtractionCacheKey('imgdata', 'v3', fpA);
        assert.notEqual(key1, keyPromptChanged, 'Prompt version change must invalidate cache key');

        const fpEditedProduct = computeCatalogFingerprint({
            suppliers: [s1, s2],
            productTypes: [p1, { ...p2, hsnCode: '85076000' }],
        });
        const keyCatalogChanged = computeExtractionCacheKey('imgdata', INVOICE_EXTRACTION_PROMPT_VERSION, fpEditedProduct);
        assert.notEqual(key1, keyCatalogChanged, 'Catalog edit must invalidate cache key');

        const fpEditedSupplierGstin = computeCatalogFingerprint({
            suppliers: [{ ...s1, gstin: '29AABCU9999R1Z1' }, s2],
            productTypes: [p1, p2],
        });
        assert.notEqual(fpA, fpEditedSupplierGstin, 'Supplier GSTIN edit must change catalog fingerprint');
    });
});
