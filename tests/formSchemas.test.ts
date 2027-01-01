import { buildDemoSeedData } from '../server/demoSeed.js';
import type { Firm } from '../types.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    phoneSchema,
    optionalPhoneSchema,
    gstinSchema,
    optionalGstinSchema,
    hsnCodeSchema,
    optionalHsnCodeSchema,
    serialNumberSchema,
    expenseFormSchema,
    supplierFormSchema,
    productFormSchema,
    purchaseFormSchema,
    salesFormSchema,
    getFirstSalesErrorStep,
    SALES_FIELD_TO_STEP,
    forcePasswordChangeSchema,
    createStockAdjustmentSchema,
    firmDetailsSchema,
} from '../utils/formSchemas.ts';

describe('Shared Indian domain schemas', () => {
    it('validates 10-digit Indian phone numbers', () => {
        assert.equal(phoneSchema.safeParse('9876543210').success, true);
        assert.equal(phoneSchema.safeParse('98765 43210').success, false);
        assert.equal(phoneSchema.safeParse('12345').success, false);
        assert.equal(phoneSchema.safeParse('').success, false);

        assert.equal(optionalPhoneSchema.safeParse('').success, true);
        assert.equal(optionalPhoneSchema.safeParse('9876543210').success, true);
        assert.equal(optionalPhoneSchema.safeParse('98765').success, false);
    });

    it('validates 15-character Indian GSTIN format', () => {
        assert.equal(gstinSchema.safeParse('27ABCDE1234F1Z5').success, true);
        assert.equal(gstinSchema.safeParse('27abcde1234f1z5').success, true);
        assert.equal(gstinSchema.safeParse('INVALID').success, false);
        assert.equal(gstinSchema.safeParse('99ABCDE1234F1Z5').success, true);

        assert.equal(optionalGstinSchema.safeParse('').success, true);
        assert.equal(optionalGstinSchema.safeParse('27ABCDE1234F1Z5').success, true);
        assert.equal(optionalGstinSchema.safeParse('27ABC').success, false);
    });

    it('validates 4, 6, or 8 digit HSN codes', () => {
        assert.equal(hsnCodeSchema.safeParse('8507').success, true);
        assert.equal(hsnCodeSchema.safeParse('850710').success, true);
        assert.equal(hsnCodeSchema.safeParse('85071000').success, true);
        assert.equal(hsnCodeSchema.safeParse('850').success, false);
        assert.equal(hsnCodeSchema.safeParse('85071').success, false);
        assert.equal(hsnCodeSchema.safeParse('8507100').success, false);

        assert.equal(optionalHsnCodeSchema.safeParse('').success, true);
        assert.equal(optionalHsnCodeSchema.safeParse('85071000').success, true);
        assert.equal(optionalHsnCodeSchema.safeParse('12345').success, false);
    });

    it('validates battery serial numbers', () => {
        assert.equal(serialNumberSchema.safeParse('EX-2026-0001').success, true);
        assert.equal(serialNumberSchema.safeParse('   ').success, false);
    });
});

describe('Primary record form schemas', () => {
    it('validates expense form positive amount and required fields', () => {
        const valid = expenseFormSchema.safeParse({
            date: '2026-04-01',
            category: 'Rent',
            description: 'Shop rent',
            amount: '15000',
            method: 'UPI',
        });
        assert.equal(valid.success, true);

        const invalid = expenseFormSchema.safeParse({
            date: '2026-04-01',
            category: 'Rent',
            description: '',
            amount: '0',
            method: 'Cash',
        });
        assert.equal(invalid.success, false);
    });

    it('validates supplier form phone and optional GSTIN', () => {
        assert.equal(
            supplierFormSchema.safeParse({
                name: 'Exide Distributors',
                contactPerson: 'Rajesh',
                phone: '9876543210',
                email: 'rajesh@exide.in',
                address: 'Pune',
                gstin: '27ABCDE1234F1Z5',
            }).success,
            true
        );

        assert.equal(
            supplierFormSchema.safeParse({
                name: 'Exide Distributors',
                contactPerson: 'Rajesh',
                phone: '12345',
                email: 'bad-email',
                address: '',
                gstin: 'BADGSTIN',
            }).success,
            false
        );
    });

    it('accepts supplier landlines and +91 numbers', () => {
        for (const phone of ['022-12345678', '+91 98765 43210']) {
            assert.equal(supplierFormSchema.safeParse({
                name: 'Exide Distributors', contactPerson: 'Rajesh', phone, email: '', address: '', gstin: '',
            }).success, true, phone);
        }
    });

    it('requires an invoice number only once goods are received', () => {
        const base = {
            firmId: 'firm-1', supplierId: 'sup-1', supplierInvoiceNumber: '', date: '2026-04-01',
            paymentStatus: 'Due', paidAmount: '', paymentMethod: 'UPI', paymentDueDate: '',
        };
        assert.equal(purchaseFormSchema.safeParse({ ...base, status: 'Received' }).success, false);
        assert.equal(purchaseFormSchema.safeParse({ ...base, status: 'Ordered' }).success, true);
    });

    it('rejects a blank firm GST rate instead of saving 0%', () => {
        const firm = {
            name: 'Shop', address: '', phone: '', email: '', gstin: '', invoiceTerms: '',
            taxRegime: 'Regular', gstRate: '', upiId: '',
        };
        assert.equal(firmDetailsSchema.safeParse(firm).success, false);
        assert.equal(firmDetailsSchema.safeParse({ ...firm, gstRate: '0' }).success, true);
    });

    it('validates product form HSN and warranty numbers', () => {
        assert.equal(
            productFormSchema.safeParse({
                brandName: 'Amaron',
                name: 'Pro 150Ah',
                category: 'Inverter Battery',
                hsnCode: '85071000',
                defaultGuaranteeMonths: '24',
                defaultWarrantyMonths: '36',
                lowStockThreshold: '5',
                barcode: 'BAR-123',
                capacity: '150Ah',
                voltage: '12V',
                technology: 'Tubular',
                cRating: 'C20',
            }).success,
            true
        );

        assert.equal(
            productFormSchema.safeParse({
                brandName: '',
                name: 'Pro',
                category: 'Inverter',
                hsnCode: '123',
                defaultGuaranteeMonths: '-1',
                defaultWarrantyMonths: '36',
                lowStockThreshold: '5',
                barcode: '',
                capacity: '',
                voltage: '',
                technology: 'Tubular',
                cRating: 'C20',
            }).success,
            false
        );
    });

    it('validates purchase form paid amount when paymentStatus is not Due', () => {
        assert.equal(
            purchaseFormSchema.safeParse({
                firmId: 'firm-1',
                supplierId: 'sup-1',
                supplierInvoiceNumber: 'INV-101',
                date: '2026-04-01',
                paymentStatus: 'Due',
                paidAmount: '',
                paymentMethod: 'Bank Transfer',
                paymentDueDate: '2026-04-30',
            }).success,
            true
        );

        const missingPaid = purchaseFormSchema.safeParse({
            firmId: 'firm-1',
            supplierId: 'sup-1',
            supplierInvoiceNumber: 'INV-101',
            date: '2026-04-01',
            paymentStatus: 'Paid',
            paidAmount: '0',
            paymentMethod: 'UPI',
            paymentDueDate: '',
        });
        assert.equal(missingPaid.success, false);
    });

    it('enforces serial-tracked bounds in stock adjustment schema', () => {
        const serialSchema = createStockAdjustmentSchema(true);
        assert.equal(serialSchema.safeParse({ newQuantity: '1', reason: 'Found in rack' }).success, true);
        assert.equal(serialSchema.safeParse({ newQuantity: '2', reason: 'Found in rack' }).success, false);

        const bulkSchema = createStockAdjustmentSchema(false);
        assert.equal(bulkSchema.safeParse({ newQuantity: '12', reason: 'Recount' }).success, true);
    });

    it('enforces password rules in forcePasswordChangeSchema', () => {
        assert.equal(
            forcePasswordChangeSchema.safeParse({
                currentPassword: 'oldpassword',
                newPassword: 'newpassword123',
                confirmPassword: 'newpassword123',
            }).success,
            true
        );

        assert.equal(
            forcePasswordChangeSchema.safeParse({
                currentPassword: 'samepassword',
                newPassword: 'samepassword',
                confirmPassword: 'samepassword',
            }).success,
            false
        );
    });

    it('validates firmDetailsSchema in SettingsPage', () => {
        assert.equal(
            firmDetailsSchema.safeParse({
                name: 'SalEdge Battery House',
                address: 'MG Road',
                phone: '9876543210',
                email: 'shop@saledge.in',
                gstin: '27ABCDE1234F1Z5',
                invoiceTerms: 'Goods once sold...',
                taxRegime: 'Regular',
                gstRate: '28',
                upiId: 'shop@upi',
            }).success,
            true
        );
    });
});

describe('SalesForm schema and Step 3 -> Step 2 wizard routing', () => {
    it('maps Step 2 customer fields to wizard step 1 and Step 3 fields to step 2', () => {
        assert.equal(SALES_FIELD_TO_STEP.customerName, 1);
        assert.equal(SALES_FIELD_TO_STEP.customerPhone, 1);
        assert.equal(SALES_FIELD_TO_STEP.customerGst, 1);
        assert.equal(SALES_FIELD_TO_STEP.saleDate, 1);
        assert.equal(SALES_FIELD_TO_STEP.paymentDueDate, 2);
    });

    it('routes invalid Step 2 fields back to step 1 even when Step 3 errors also exist', () => {
        assert.deepEqual(getFirstSalesErrorStep(['paymentDueDate', 'customerPhone']), {
            step: 1,
            field: 'customerPhone',
        });
        assert.deepEqual(getFirstSalesErrorStep(['customerGst']), {
            step: 1,
            field: 'customerGst',
        });
        assert.deepEqual(getFirstSalesErrorStep(['paymentDueDate']), {
            step: 2,
            field: 'paymentDueDate',
        });
        assert.equal(getFirstSalesErrorStep([]), null);
    });

    it('rejects invalid phone or GSTIN in salesFormSchema', () => {
        const res = salesFormSchema.safeParse({
            saleDate: '2026-04-01',
            invoiceNumber: '',
            customerName: 'Ramesh',
            customerPhone: '12345',
            customerGst: 'BAD',
            placeOfSupply: '',
            billingAddress: '',
            vehicleNumber: '',
            vehicleModel: '',
            saleCategory: '',
            paymentDueDate: '',
            notes: '',
        });
        assert.equal(res.success, false);
        if (!res.success) {
            const fields = res.error.issues.map(i => String(i.path[0]));
            assert.ok(fields.includes('customerPhone'));
            assert.ok(fields.includes('customerGst'));
            assert.equal(getFirstSalesErrorStep(fields)?.step, 1);
        }
    });

    it('accepts optional shipping and transport fields and maps them to Step 2 (index 1)', () => {
        assert.equal(SALES_FIELD_TO_STEP.shippingAddress, 1);
        assert.equal(SALES_FIELD_TO_STEP.transporterName, 1);
        assert.equal(SALES_FIELD_TO_STEP.lrNumber, 1);
        assert.equal(SALES_FIELD_TO_STEP.dispatchVehicleNumber, 1);

        const base = {
            saleDate: '2026-04-01',
            invoiceNumber: 'INV-2026-001',
            customerName: 'Apex Fleet Motors',
            customerPhone: '9876543210',
            customerGst: '07AAACA1234A1Z5',
            placeOfSupply: '07',
            billingAddress: 'Plot 22, Okhla Phase 3, New Delhi',
            vehicleNumber: 'DL 01 AB 4321',
            vehicleModel: 'Tata Ace',
            saleCategory: 'Commercial',
            paymentDueDate: '',
            notes: '',
        };

        // Omitted shipping/transport fields remain valid
        assert.equal(salesFormSchema.safeParse(base).success, true);

        // Populated shipping/transport fields validate cleanly
        const withShipping = salesFormSchema.safeParse({
            ...base,
            shippingAddress: 'Warehouse 8, Sector 63, Noida',
            transporterName: 'VRL Logistics',
            lrNumber: 'LR-2026-0412',
            dispatchVehicleNumber: 'DL 01 GC 8842',
        });
        assert.equal(withShipping.success, true);
    });
});

describe('Shop settings validation', () => {
    const firm = {
        name: 'Usha Traders', address: '', email: '', gstin: '07AABCU9603R1ZM', invoiceTerms: '',
        taxRegime: 'Regular', gstRate: '28', upiId: '',
    };

    it('accepts the phone formats that company setup suggests', () => {
        for (const phone of ['', '9876543210', '+91 98765 43210', '011-23456789']) {
            assert.equal(firmDetailsSchema.safeParse({ ...firm, phone }).success, true, phone);
        }
        assert.equal(firmDetailsSchema.safeParse({ ...firm, phone: '12345' }).success, false);
    });

    it('accepts every demo firm, so demo settings can be saved', () => {
        const { firms } = buildDemoSeedData().config as { firms: Firm[] };
        for (const { shopDetails, financials } of firms) {
            const result = firmDetailsSchema.safeParse({
                ...shopDetails, taxRegime: financials.taxRegime, gstRate: String(financials.gstRate), upiId: '',
            });
            assert.equal(result.success, true, shopDetails.name);
        }
    });
});
