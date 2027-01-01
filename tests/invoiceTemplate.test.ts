import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    Firm,
    InvoicePaperSize,
    ServiceJob,
    ServiceJobStatus,
    Transaction,
} from '../types.ts';
import {
    buildInvoiceUpiLink,
    DEFAULT_INVOICE_TEMPLATE,
    formatPdfCurrency,
    getInvoiceCopyLabel,
    hasDistinctShippingAddress,
    hasTransportDetails,
    normalizeInvoiceDocumentFromServiceJob,
    normalizeInvoiceDocumentFromTransaction,
    PAPER_SIZE_META,
    resolveCopyTypes,
    resolveInvoiceTemplate,
    sanitizePdfText,
    supportsGstCopyLabels,
} from '../utils/invoiceTemplate.ts';
import { generateInvoicePdf } from '../utils/invoicePdfGenerator.ts';

function makeFirm(overrides: Partial<Firm> = {}): Firm {
    return {
        id: 'FIRM001',
        shopDetails: {
            name: 'Usha Traders',
            address: '123 Battery Lane, Charge City, 110011',
            phone: '+91 98100 12345',
            email: 'billing@ushatraders.com',
            gstin: '07AABCU9603R1ZM',
            invoiceTerms: '1. Goods once sold will not be taken back.',
        },
        financials: {
            taxRegime: 'Regular',
            gstRate: 18,
            currencySymbol: '₹',
            upiId: 'ushatraders@upi',
        },
        ...overrides,
    };
}

function makeTransaction(itemCount = 2): Transaction {
    const items = Array.from({ length: itemCount }, (_, i) => ({
        id: `ITEM-${i + 1}`,
        name: `Exide Mileage Battery Model ${i + 1}`,
        quantity: 2,
        price: 4500,
        serialNumbers: `SN-2026-${String(i + 1).padStart(4, '0')}`,
        hsnCode: '85071000',
        discount: { type: 'percentage' as const, value: 5 },
        specifications: { capacity: '35Ah', voltage: '12V', technology: 'Flat Plate' },
    }));
    const netSubtotal = items.reduce((s, it) => s + it.price * it.quantity * 0.95, 0);
    const taxAmount = Number((netSubtotal * 0.18).toFixed(2));
    const total = Number((netSubtotal + taxAmount).toFixed(2));

    return {
        id: 'TX-1001',
        invoiceNumber: 'INV-2026-0999',
        firmId: 'FIRM001',
        type: 'Sale',
        date: '2026-04-15T10:30:00.000Z',
        customerName: 'Apex Fleet Motors',
        customerPhone: '9876543210',
        customerGst: '07AAACA1234A1Z5',
        billingAddress: 'Plot 22, Okhla Phase 3, New Delhi',
        vehicleNumber: 'DL 01 AB 4321',
        vehicleModel: 'Tata Ace Gold',
        saleCategory: 'Commercial',
        placeOfSupply: '07',
        items,
        subtotal: netSubtotal,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        priceIncludesTax: false,
        taxAmount,
        total,
        payments: [{ method: 'UPI', amount: total }],
        status: 'Paid',
        notes: 'Deliver with warranty card.',
    };
}

function extractPdfPageText(pdf: ReturnType<typeof generateInvoicePdf>): string[] {
    // jsPDF stores 1-indexed page command arrays in internal.pages
    const pages = (pdf.internal as unknown as { pages: (string[] | undefined)[] }).pages;
    const result: string[] = [];
    for (let i = 1; i < pages.length; i++) {
        const cmds = pages[i];
        if (Array.isArray(cmds)) {
            result.push(cmds.join('\n'));
        }
    }
    return result;
}

describe('Invoice template defaults & backward compatibility', () => {
    it('populates full default invoiceTemplate when firm has none persisted', () => {
        const resolved = resolveInvoiceTemplate(undefined);
        assert.equal(resolved.theme, 'classic-gst');
        assert.equal(resolved.paperSize, 'a4');
        assert.equal(resolved.signatoryLabel, 'Authorized Signatory');
        assert.equal(resolved.fields.showLogo, true);
        assert.equal(resolved.fields.showHsnSac, true);
        assert.equal(resolved.fields.showBankDetails, true);
        assert.equal(resolved.fields.showSignature, true);
        assert.equal(resolved.fields.showTerms, true);
        assert.deepEqual(resolved.bankDetails, DEFAULT_INVOICE_TEMPLATE.bankDetails);
    });

    it('merges partial persisted template without clobbering defaults', () => {
        const resolved = resolveInvoiceTemplate({
            theme: 'compact-modern',
            paperSize: 'a5',
            bankDetails: {
                bankName: 'HDFC Bank',
                accountHolderName: 'Usha Traders',
                accountNumber: '50200012345678',
                ifscCode: 'HDFC0001234',
                branchName: 'CP Delhi',
            },
            fields: {
                ...DEFAULT_INVOICE_TEMPLATE.fields,
                showHsnSac: false,
                showVehicleDetails: false,
            },
        });
        assert.equal(resolved.theme, 'compact-modern');
        assert.equal(resolved.paperSize, 'a5');
        assert.equal(resolved.bankDetails.bankName, 'HDFC Bank');
        assert.equal(resolved.fields.showHsnSac, false);
        assert.equal(resolved.fields.showVehicleDetails, false);
        assert.equal(resolved.fields.showTerms, true);
    });
});

describe('PDF currency & text sanitization', () => {
    it('formats INR symbol safely as Rs. for built-in Helvetica without broken Unicode', () => {
        assert.equal(formatPdfCurrency(1250.5, '₹'), 'Rs. 1,250.50');
        assert.equal(formatPdfCurrency(-500, '₹'), '-Rs. 500.00');
        assert.equal(formatPdfCurrency(99.9, '$'), '$99.90');
    });

    it('sanitizes unsupported Unicode punctuation cleanly', () => {
        const cleaned = sanitizePdfText('Total ₹500 — 2× items • "paid"');
        assert.equal(cleaned.includes('₹'), false);
        assert.equal(cleaned.includes('Rs. 500'), true);
        assert.equal(cleaned.includes('2x items'), true);
    });
});

describe('Programmatic vector PDF generator', () => {
    it('matches exact page dimensions for A4, A5, 80mm, and 58mm formats', () => {
        const firm = makeFirm();
        const tx = makeTransaction(3);
        const doc = normalizeInvoiceDocumentFromTransaction(tx, firm);

        const formats: InvoicePaperSize[] = ['a4', 'a5', 'thermal-80mm', 'thermal-58mm'];
        for (const paperSize of formats) {
            const pdf = generateInvoicePdf(doc, firm, firm.invoiceTemplate, { paperSize });
            const width = Math.round(pdf.internal.pageSize.getWidth());
            const height = Math.round(pdf.internal.pageSize.getHeight());
            assert.equal(width, PAPER_SIZE_META[paperSize].widthMm, `Width mismatch for ${paperSize}`);
            if (PAPER_SIZE_META[paperSize].heightMm) {
                assert.equal(height, PAPER_SIZE_META[paperSize].heightMm, `Height mismatch for ${paperSize}`);
            }
        }
    });

    it('paginates cleanly across multiple pages with repeated headers on 25-item invoices', () => {
        const firm = makeFirm({
            invoiceTemplate: resolveInvoiceTemplate({
                theme: 'classic-gst',
                paperSize: 'a4',
                bankDetails: {
                    bankName: 'State Bank of India',
                    accountHolderName: 'Usha Traders',
                    accountNumber: '30123456789',
                    ifscCode: 'SBIN0001234',
                    branchName: 'Nehru Place',
                },
            }),
        });
        const tx = makeTransaction(25);
        const doc = normalizeInvoiceDocumentFromTransaction(tx, firm);
        const pdf = generateInvoicePdf(doc, firm, firm.invoiceTemplate, { paperSize: 'a4' });

        assert.ok(pdf.getNumberOfPages() >= 2, `Expected >=2 pages for 25 items, got ${pdf.getNumberOfPages()}`);

        const pagesText = extractPdfPageText(pdf);
        const fullText = pagesText.join('\n');

        // Selectable vector text assertions
        assert.ok(fullText.includes('INV-2026-0999'), 'Invoice number should be present as selectable text');
        assert.ok(fullText.includes('07AABCU9603R1ZM'), 'Firm GSTIN should be present');
        assert.ok(fullText.includes('Exide Mileage Battery Model 1'), 'First item should be present');
        assert.ok(fullText.includes('Exide Mileage Battery Model 25'), 'Last item should be present');
        assert.ok(fullText.includes('Rs. '), 'INR values should use safe Rs. formatting');
        assert.ok(!fullText.includes('₹'), 'Raw Rupee glyph should not appear in Helvetica PDF streams');
        assert.ok(fullText.includes('BANK DETAILS'), 'Bank details should render when configured');
        assert.ok(fullText.includes('SBIN0001234'), 'IFSC code should render');

        // Repeated table header on page 2
        assert.ok(pagesText[0].includes('ITEM DESCRIPTION'), 'Page 1 should have table header');
        assert.ok(pagesText[1].includes('ITEM DESCRIPTION'), 'Page 2 should repeat table header');

        // Compact size check (vector PDF should be small for WhatsApp sharing)
        const byteLength = pdf.output('arraybuffer').byteLength;
        assert.ok(byteLength < 60_000, `Expected compact vector PDF (<60KB), got ${byteLength} bytes`);
    });

    it('omits disabled optional fields while preserving mandatory GST fields on Regular GST invoices', () => {
        const firm = makeFirm({
            invoiceTemplate: resolveInvoiceTemplate({
                theme: 'compact-modern',
                paperSize: 'a4',
                bankDetails: {
                    bankName: 'HDFC Bank',
                    accountHolderName: 'Usha Traders',
                    accountNumber: '50200099998888',
                    ifscCode: 'HDFC0004321',
                    branchName: 'Saket',
                },
                fields: {
                    showLogo: false,
                    showHsnSac: false,
                    showItemDiscount: false,
                    showSerialNumbers: false,
                    showVehicleDetails: false,
                    showShippingDetails: false,
                    showTransportDetails: false,
                    showCopyLabel: false,
                    showUpiQr: false,
                    showBankDetails: false,
                    showSignature: false,
                    showAmountInWords: false,
                    showTerms: false,
                },
            }),
        });

        const tx = makeTransaction(2);
        const doc = normalizeInvoiceDocumentFromTransaction(tx, firm);
        const pdf = generateInvoicePdf(doc, firm, firm.invoiceTemplate, { paperSize: 'a4' });
        const fullText = extractPdfPageText(pdf).join('\n');

        // Disabled optional fields must NOT appear
        assert.equal(fullText.includes('HSN/SAC'), false, 'HSN/SAC column should be hidden');
        assert.equal(fullText.includes('DISCOUNT'), false, 'Item Discount column should be hidden');
        assert.equal(fullText.includes('SN-2026-0001'), false, 'Serial numbers should be hidden');
        assert.equal(fullText.includes('VEHICLE DETAILS'), false, 'Vehicle details should be hidden');
        assert.equal(fullText.includes('DL 01 AB 4321'), false, 'Vehicle number should be hidden');
        assert.equal(fullText.includes('BANK DETAILS'), false, 'Bank details should be hidden');
        assert.equal(fullText.includes('50200099998888'), false, 'Bank account should be hidden');
        assert.equal(fullText.includes('Authorized Signatory'), false, 'Signature should be hidden');
        assert.equal(fullText.includes('TERMS & CONDITIONS'), false, 'Terms should be hidden');
        assert.equal(fullText.includes('Rupees'), false, 'Amount in words should be hidden');

        // Mandatory GST fields MUST remain visible
        assert.ok(fullText.includes('07AABCU9603R1ZM'), 'Firm GSTIN is mandatory');
        assert.ok(fullText.includes('INV-2026-0999'), 'Invoice number is mandatory');
        assert.ok(fullText.includes('CGST'), 'CGST tax breakup is mandatory');
        assert.ok(fullText.includes('SGST'), 'SGST tax breakup is mandatory');
        assert.ok(fullText.includes('Total'), 'Grand Total is mandatory');
    });

    it('generates clean service receipts across 58mm, 80mm, A5, and A4 formats', () => {
        const firm = makeFirm();
        const job: ServiceJob = {
            id: 'JOB-555',
            customerName: 'Vikram Singh',
            customerPhone: '9811199900',
            vehicleDetails: 'Hyundai i20 - DL 08 CA 1122',
            issueDescription: '12V Battery Charging & Acid Level Check',
            receivedDate: '2026-04-15T11:00:00.000Z',
            status: ServiceJobStatus.COMPLETED,
            chargeAmount: 250,
            notes: 'Ready for pickup',
            priority: 'Medium',
        };
        const doc = normalizeInvoiceDocumentFromServiceJob(job, firm);

        for (const paperSize of ['thermal-58mm', 'thermal-80mm', 'a5', 'a4'] as InvoicePaperSize[]) {
            const pdf = generateInvoicePdf(doc, firm, firm.invoiceTemplate, { paperSize });
            const fullText = extractPdfPageText(pdf).join('\n');
            assert.ok(fullText.includes('SERVICE RECEIPT'), `Missing title in ${paperSize}`);
            assert.ok(fullText.includes('JOB-555'), `Missing job ID in ${paperSize}`);
            assert.ok(fullText.includes('Vikram Singh'), `Missing customer name in ${paperSize}`);
            assert.ok(fullText.includes('Rs. 250.00'), `Missing charge amount in ${paperSize}`);
        }
    });

    it('renders Composition sales as Bill of Supply with Rule 49 declaration and no GST breakup', () => {
        const firm = makeFirm({
            financials: {
                currencySymbol: '₹',
                taxRegime: 'Composition',
                gstRate: 0,
                upiId: 'usha@upi',
            },
        });
        const tx: Transaction = {
            ...makeTransaction(1),
            taxRegime: 'Composition',
            taxAmount: 0,
            total: 1000,
            subtotal: 1000,
        };
        const doc = normalizeInvoiceDocumentFromTransaction(tx, firm);
        assert.equal(doc.documentTitle, 'Bill of Supply');
        assert.equal(doc.isBillOfSupply, true);
        assert.ok(doc.compositionDeclaration?.includes('not eligible to collect tax'));

        for (const paperSize of ['a4', 'thermal-80mm'] as InvoicePaperSize[]) {
            const pdf = generateInvoicePdf(doc, firm, firm.invoiceTemplate, { paperSize });
            const fullText = extractPdfPageText(pdf).join('\n');
            assert.ok(fullText.includes('BILL OF SUPPLY'), `Missing Bill of Supply title in ${paperSize}`);
            assert.ok(fullText.includes('not eligible to collect tax'), `Missing Rule 49 declaration in ${paperSize}`);
            assert.equal(fullText.includes('CGST'), false, `CGST must not appear on Bill of Supply (${paperSize})`);
            assert.equal(fullText.includes('Tax (Composition)'), false, `Composition tax must not appear (${paperSize})`);
        }
    });
});

describe('Invoice document money and tax correctness', () => {
    const base = (): Transaction => ({ ...makeTransaction(1), payments: [], status: 'Due' });

    it('requests only the outstanding balance over UPI and nothing once settled', () => {
        const firm = makeFirm();
        const due = normalizeInvoiceDocumentFromTransaction(
            { ...base(), total: 1000, payments: [{ method: 'Cash', amount: 400 }] }, firm);
        assert.equal(due.amountPayable, 600);
        assert.ok(buildInvoiceUpiLink(due, firm).includes('am=600.00'));
        for (const tx of [
            { ...base(), total: 1000, payments: [{ method: 'Cash' as const, amount: 1000 }], status: 'Paid' as const },
            { ...base(), type: 'Return' as const },
            { ...base(), status: 'Quotation' as const },
        ]) {
            assert.equal(buildInvoiceUpiLink(normalizeInvoiceDocumentFromTransaction(tx, firm), firm), '');
        }
    });

    it('prints one GST pair per rate on mixed-rate invoices instead of the firm rate', () => {
        const firm = makeFirm();
        const tx: Transaction = {
            ...base(),
            priceIncludesTax: true,
            items: [
                { id: 'A', name: 'Lead acid', quantity: 1, price: 12800, hsnCode: '8507', discount: { type: 'fixed', value: 0 } },
                { id: 'B', name: 'Lithium', quantity: 1, price: 11800, hsnCode: '85076000', discount: { type: 'fixed', value: 0 } },
            ],
            taxAmount: 4600,
            total: 24600,
        };
        const pdf = generateInvoicePdf(normalizeInvoiceDocumentFromTransaction(tx, firm), firm, undefined, { paperSize: 'a4' });
        const text = extractPdfPageText(pdf).join('\n');
        assert.ok(text.includes('CGST \\(9%\\)'));
        assert.ok(text.includes('CGST \\(14%\\)'));
    });

    it('does not deduct a buyback twice in the printed subtotal', () => {
        const tx: Transaction = {
            ...base(),
            priceIncludesTax: true,
            items: [
                { id: 'A', name: 'Battery', quantity: 1, price: 10000, discount: { type: 'fixed', value: 0 } },
                { id: 'BB', name: 'Old Battery Buyback', quantity: 1, price: -500, isBuyback: true, discount: { type: 'fixed', value: 0 } },
            ],
            total: 9500,
        };
        const doc = normalizeInvoiceDocumentFromTransaction(tx, makeFirm());
        assert.equal(doc.netSubtotal + doc.buybackTotal - doc.overallDiscountAmount, doc.total);
    });

    it('keeps long notes on the page by breaking before the footer', () => {
        const tx = { ...makeTransaction(9), notes: Array.from({ length: 60 }, (_, i) => `Note line ${i}`).join('\n') };
        const doc = normalizeInvoiceDocumentFromTransaction(tx, makeFirm());
        const pdf = generateInvoicePdf(doc, makeFirm(), undefined, { paperSize: 'a5' });
        const ys = extractPdfPageText(pdf).join('\n').match(/[\d.-]+ [\d.-]+ Td/g)!.map(s => Number(s.split(' ')[1]));
        assert.ok(Math.min(...ys) >= 0, 'no text may be drawn below the page edge');
    });
});

describe('Shipping address, transport details, and CGST Rule 48 copy labels', () => {
    it('defaults showShippingDetails, showTransportDetails, and showCopyLabel to true for legacy persisted templates', () => {
        const resolved = resolveInvoiceTemplate({
            theme: 'classic-gst',
            fields: {
                showLogo: true,
                showHsnSac: true,
                showItemDiscount: true,
                showSerialNumbers: true,
                showVehicleDetails: true,
                showUpiQr: true,
                showBankDetails: true,
                showSignature: true,
                showAmountInWords: true,
                showTerms: true,
            } as unknown as typeof DEFAULT_INVOICE_TEMPLATE.fields,
        });
        assert.equal(resolved.fields.showShippingDetails, true);
        assert.equal(resolved.fields.showTransportDetails, true);
        assert.equal(resolved.fields.showCopyLabel, true);
    });

    it('normalizes shipping and transport fields independently from warranty vehicleNumber', () => {
        const firm = makeFirm();
        const tx: Transaction = {
            ...makeTransaction(1),
            billingAddress: 'Plot 22, Okhla Phase 3, New Delhi',
            shippingAddress: '  Warehouse 9, IMT Manesar, Gurugram  ',
            transporterName: '  VRL Logistics  ',
            lrNumber: '  LR-2026-9911 ',
            dispatchVehicleNumber: '  HR 55 AB 7788 ',
            vehicleNumber: 'DL 01 AB 4321',
        };
        const doc = normalizeInvoiceDocumentFromTransaction(tx, firm, [], undefined, 'original');
        assert.equal(doc.shippingAddress, 'Warehouse 9, IMT Manesar, Gurugram');
        assert.equal(doc.transporterName, 'VRL Logistics');
        assert.equal(doc.lrNumber, 'LR-2026-9911');
        assert.equal(doc.dispatchVehicleNumber, 'HR 55 AB 7788');
        assert.equal(doc.vehicleNumber, 'DL 01 AB 4321');
        assert.equal(doc.copyLabel, 'ORIGINAL FOR RECIPIENT');
        assert.equal(hasDistinctShippingAddress(doc.billingAddress, doc.shippingAddress), true);
        assert.equal(hasTransportDetails(doc), true);
    });

    it('detects matching or blank shipping addresses and empty transport metadata', () => {
        assert.equal(hasDistinctShippingAddress('Plot 22, Delhi', ''), false);
        assert.equal(hasDistinctShippingAddress('Plot 22, Delhi', '   '), false);
        assert.equal(hasDistinctShippingAddress('Plot 22, Delhi', '  plot 22,   delhi '), false);
        assert.equal(hasDistinctShippingAddress('Plot 22, Delhi', 'Warehouse 8, Noida'), true);
        assert.equal(hasTransportDetails({}), false);
        assert.equal(hasTransportDetails({ transporterName: '   ', lrNumber: '', dispatchVehicleNumber: undefined }), false);
        assert.equal(hasTransportDetails({ lrNumber: 'LR-101' }), true);
        assert.deepEqual(resolveCopyTypes('all'), ['original', 'duplicate', 'triplicate']);
        assert.deepEqual(resolveCopyTypes('duplicate'), ['duplicate']);
        assert.equal(getInvoiceCopyLabel('triplicate'), 'TRIPLICATE FOR SUPPLIER');
    });

    it('renders Shipped To, Transport & Dispatch, and GST copy badge on A4/A5 PDFs and omits them when empty or toggled off', () => {
        const firm = makeFirm();
        const tx: Transaction = {
            ...makeTransaction(1),
            shippingAddress: 'Warehouse 9, IMT Manesar, Gurugram',
            transporterName: 'VRL Logistics',
            lrNumber: 'LR-2026-9911',
            dispatchVehicleNumber: 'HR 55 AB 7788',
        };
        const doc = normalizeInvoiceDocumentFromTransaction(tx, firm, [], undefined, 'original');
        const pdf = generateInvoicePdf(doc, firm, undefined, { paperSize: 'a4' });
        const fullText = extractPdfPageText(pdf).join('\n');
        assert.ok(fullText.includes('ORIGINAL FOR RECIPIENT'));
        assert.ok(fullText.includes('SHIPPED TO'));
        assert.ok(fullText.includes('Warehouse 9, IMT Manesar, Gurugram'));
        assert.ok(fullText.includes('TRANSPORT & DISPATCH'));
        assert.ok(fullText.includes('VRL Logistics'));
        assert.ok(fullText.includes('LR-2026-9911'));
        assert.ok(fullText.includes('HR 55 AB 7788'));

        // Same shipping as billing + blank transport => omit both blocks
        const compactTx: Transaction = {
            ...makeTransaction(1),
            shippingAddress: 'Plot 22, Okhla Phase 3, New Delhi',
        };
        const compactDoc = normalizeInvoiceDocumentFromTransaction(compactTx, firm);
        const compactPdf = generateInvoicePdf(compactDoc, firm, undefined, { paperSize: 'a4' });
        const compactText = extractPdfPageText(compactPdf).join('\n');
        assert.equal(compactText.includes('SHIPPED TO'), false);
        assert.equal(compactText.includes('TRANSPORT & DISPATCH'), false);

        // Visibility flags off => suppress all three
        const hiddenPdf = generateInvoicePdf(doc, firm, {
            fields: {
                ...DEFAULT_INVOICE_TEMPLATE.fields,
                showShippingDetails: false,
                showTransportDetails: false,
                showCopyLabel: false,
            },
        }, { paperSize: 'a4' });
        const hiddenText = extractPdfPageText(hiddenPdf).join('\n');
        assert.equal(hiddenText.includes('ORIGINAL FOR RECIPIENT'), false);
        assert.equal(hiddenText.includes('SHIPPED TO'), false);
        assert.equal(hiddenText.includes('TRANSPORT & DISPATCH'), false);
    });

    it('exports all 3 CGST Rule 48 copies into a single multi-page PDF', () => {
        const firm = makeFirm();
        const doc = normalizeInvoiceDocumentFromTransaction(makeTransaction(1), firm);
        const pdf = generateInvoicePdf(doc, firm, undefined, {
            paperSize: 'a4',
            copyTypes: ['original', 'duplicate', 'triplicate'],
        });
        const pages = extractPdfPageText(pdf);
        assert.equal(pages.length, 3);
        assert.ok(pages[0].includes('ORIGINAL FOR RECIPIENT'));
        assert.ok(pages[1].includes('DUPLICATE FOR TRANSPORTER'));
        assert.ok(pages[2].includes('TRIPLICATE FOR SUPPLIER'));
    });

    it('hides GST copy labels on quotations, returns, service receipts, composition bills, and thermal receipts', () => {
        const firm = makeFirm();
        const quotationDoc = normalizeInvoiceDocumentFromTransaction({ ...makeTransaction(1), status: 'Quotation' }, firm, [], undefined, 'original');
        const returnDoc = normalizeInvoiceDocumentFromTransaction({ ...makeTransaction(1), type: 'Return' }, firm, [], undefined, 'original');
        const compDoc = normalizeInvoiceDocumentFromTransaction({ ...makeTransaction(1), taxRegime: 'Composition', taxAmount: 0 }, firm, [], undefined, 'original');
        const serviceJob: ServiceJob = {
            id: 'SRV-1',
            customerName: 'Asha',
            customerPhone: '9876543210',
            vehicleDetails: 'Honda Activa',
            issueDescription: 'Battery check',
            receivedDate: '2026-04-15T10:00:00.000Z',
            status: ServiceJobStatus.COMPLETED,
            chargeAmount: 300,
            priority: 'Medium',
        };
        const serviceDoc = normalizeInvoiceDocumentFromServiceJob(serviceJob, firm);
        const regularDoc = normalizeInvoiceDocumentFromTransaction(makeTransaction(1), firm, [], undefined, 'original');

        assert.equal(supportsGstCopyLabels(quotationDoc, 'a4'), false);
        assert.equal(supportsGstCopyLabels(returnDoc, 'a4'), false);
        assert.equal(supportsGstCopyLabels(compDoc, 'a4'), false);
        assert.equal(supportsGstCopyLabels(serviceDoc, 'a4'), false);
        assert.equal(supportsGstCopyLabels(regularDoc, 'thermal-80mm'), false);
        assert.equal(supportsGstCopyLabels(regularDoc, 'thermal-58mm'), false);
        assert.equal(supportsGstCopyLabels(regularDoc, 'a4'), true);
        assert.equal(supportsGstCopyLabels(regularDoc, 'a5'), true);

        for (const nonEligibleDoc of [quotationDoc, returnDoc, compDoc, serviceDoc]) {
            const pdf = generateInvoicePdf(nonEligibleDoc, firm, undefined, {
                paperSize: 'a4',
                copyTypes: ['original', 'duplicate', 'triplicate'],
            });
            const pages = extractPdfPageText(pdf);
            assert.equal(pages.length, 1);
            assert.equal(pages[0].includes('ORIGINAL FOR RECIPIENT'), false);
        }

        const thermalPdf = generateInvoicePdf(regularDoc, firm, undefined, {
            paperSize: 'thermal-80mm',
            copyTypes: ['original', 'duplicate', 'triplicate'],
        });
        const thermalPages = extractPdfPageText(thermalPdf);
        assert.equal(thermalPages.length, 1);
        assert.equal(thermalPages[0].includes('ORIGINAL FOR RECIPIENT'), false);
    });
});
