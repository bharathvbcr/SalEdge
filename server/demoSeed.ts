/**
 * Server-side sample dataset used exclusively to populate the isolated `demo`
 * workspace namespace. Never written to `live` books.
 */
import type { AppConfig, Expense, InventoryItem, ProductType, ServiceJob, Supplier, Transaction } from '../types.js';
import { ServiceJobStatus } from '../types.js';

const DEFAULT_SALE_CATEGORIES = [
    '2-Wheeler',
    '3-Wheeler',
    '4-Wheeler',
    'Truck',
    'Inverter',
    'Generator',
    'Solar',
    'E-Rickshaw',
    'Other',
];

export function buildDemoSeedData(): Record<string, unknown> {
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

    const config: AppConfig = {
        firms: [
            {
                id: 'DEMO_FIRM001',
                shopDetails: {
                    name: 'Usha Traders (Demo)',
                    address: '123 Battery Lane, Charge City, New Delhi 110011',
                    phone: '+91 98100 12345',
                    email: 'demo@ushatraders.example',
                    gstin: '07AABCU9603R1ZM',
                    stateCode: '07',
                    invoicePrefix: 'DEMO',
                    invoiceTerms: '1. Sample Demo Invoice — not for official GST filing.\n2. Warranty as per manufacturer policy.',
                },
                financials: {
                    taxRegime: 'Regular',
                    gstRate: 18,
                    currencySymbol: '₹',
                    financialYearStart: `${new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1}-04-01`,
                    upiId: 'ushatraders.demo@upi',
                    bankName: 'HDFC Bank (Demo)',
                    bankAccountNumber: '50200012345678',
                    bankIfsc: 'HDFC0000123',
                    bankBranch: 'Connaught Place, Delhi',
                },
            },
            {
                id: 'DEMO_FIRM002',
                shopDetails: {
                    name: 'Bharath Battery Care (Demo)',
                    address: '456 Power Street, Charge City, New Delhi 110011',
                    phone: '+91 98100 54321',
                    email: 'demo@bharathbattery.example',
                    gstin: '07AABCB4321R1Z5',
                    stateCode: '07',
                    invoicePrefix: 'BBC',
                    invoiceTerms: '1. Sample Demo Invoice — Composition Scheme.\n2. Subject to local jurisdiction.',
                },
                financials: {
                    taxRegime: 'Composition',
                    gstRate: 1,
                    currencySymbol: '₹',
                    financialYearStart: `${new Date().getMonth() >= 3 ? new Date().getFullYear() : new Date().getFullYear() - 1}-04-01`,
                    upiId: 'bharathcare.demo@upi',
                },
            },
        ],
        preferences: {
            defaultDashboardView: 'last7',
            defaultLowStockAlert: 5,
            defaultFirmId: 'DEMO_FIRM001',
            loyaltyProgram: {
                enabled: true,
                earnRate: 100,
                redemptionValue: 1,
                tiers: { silver: 0, gold: 20000, platinum: 50000 },
                tierDiscounts: { silver: 0, gold: 2, platinum: 5 },
            },
            saleCategories: DEFAULT_SALE_CATEGORIES,
            aiSettings: {
                enabled: false,
                provider: 'gemini',
                geminiModel: 'gemini-2.0-flash',
                ollamaBaseUrl: 'http://127.0.0.1:11434',
                ollamaVisionModel: 'auto',
                ollamaTextModel: 'auto',
            },
        },
    };

    const productTypes: ProductType[] = [
        { id: 'PROD001', brandName: 'Amaron', name: '150Ah Tubular Battery', category: 'Inverter', hsnCode: '8507', specifications: { capacity: '150Ah', voltage: '12V', technology: 'Tubular', cRating: 'C20' }, defaultGuaranteeMonths: 24, defaultWarrantyMonths: 12, lowStockThreshold: 10 },
        { id: 'PROD002', brandName: 'Exide', name: '100Ah Flat Plate Battery', category: 'Inverter', hsnCode: '8507', specifications: { capacity: '100Ah', voltage: '12V', technology: 'Flat Plate', cRating: 'C20' }, defaultGuaranteeMonths: 18, defaultWarrantyMonths: 18, lowStockThreshold: 20 },
        { id: 'PROD003', brandName: 'Luminous', name: '200Ah Solar Battery', category: 'Solar', hsnCode: '8507', specifications: { capacity: '200Ah', voltage: '12V', technology: 'Tubular', cRating: 'C10' }, defaultGuaranteeMonths: 36, defaultWarrantyMonths: 24, lowStockThreshold: 15 },
        { id: 'PROD004', brandName: 'Exide', name: '120Ah Battery (Refurbished)', category: 'Inverter', hsnCode: '8507', specifications: { capacity: '120Ah', voltage: '12V', technology: 'Flat Plate' }, defaultGuaranteeMonths: 6, defaultWarrantyMonths: 0, lowStockThreshold: 5 },
        { id: 'PROD005', brandName: 'SF Sonic', name: 'Car Battery (DIN60)', category: '4-Wheeler', hsnCode: '85071000', specifications: { capacity: '60Ah', voltage: '12V', technology: 'SMF' }, defaultGuaranteeMonths: 24, defaultWarrantyMonths: 24, lowStockThreshold: 10 },
        { id: 'PROD006', brandName: 'Exide', name: 'Xplore (2.5Ah 2-Wheeler)', category: '2-Wheeler', hsnCode: '85071000', specifications: { capacity: '2.5Ah', voltage: '12V', technology: 'SMF' }, defaultGuaranteeMonths: 12, defaultWarrantyMonths: 12, lowStockThreshold: 25 },
    ];

    const suppliers: Supplier[] = [
        {
            id: 'SUP001',
            name: 'Amara Raja Distributors (Demo)',
            contactPerson: 'Rajesh Verma',
            phone: '+91 98111 22334',
            email: 'orders@amararaja.example',
            gstin: '07AAACA1234B1Z5',
            address: 'Industrial Area Phase II, Delhi',
        },
        {
            id: 'SUP002',
            name: 'Exide Regional Depot (Demo)',
            contactPerson: 'Meena Nair',
            phone: '+91 98222 33445',
            email: 'depot@exide.example',
            gstin: '07AAACE5678C1Z2',
            address: 'Okhla Industrial Estate, Delhi',
        },
    ];

    const inventory: InventoryItem[] = [
        { id: 'INV001', firmId: 'SHARED', productTypeId: 'PROD001', supplierId: 'SUP001', type: 'New', serialNumber: 'DEMO-AMRN123456', batchNumber: 'BN-A150-2410', purchaseDate: daysAgo(20).slice(0, 10), purchasePrice: 11500, mrp: 14500, stock: 1 },
        { id: 'INV002', firmId: 'SHARED', productTypeId: 'PROD002', supplierId: 'SUP002', type: 'New', serialNumber: 'DEMO-EXD789012', batchNumber: 'BN-E100-2411', purchaseDate: daysAgo(15).slice(0, 10), purchasePrice: 8000, mrp: 9500, stock: 1 },
        { id: 'INV003', firmId: 'SHARED', productTypeId: 'PROD003', supplierId: 'SUP001', type: 'New', serialNumber: 'DEMO-LUM345678', purchaseDate: daysAgo(12).slice(0, 10), purchasePrice: 17500, mrp: 21000, stock: 1 },
        { id: 'INV004', firmId: 'SHARED', productTypeId: 'PROD004', supplierId: 'SUP002', type: 'Refurbished', serialNumber: 'DEMO-RF-998877', purchaseDate: daysAgo(8).slice(0, 10), purchasePrice: 3500, mrp: 5500, stock: 1 },
    ];

    const serviceJobs: ServiceJob[] = [
        { id: 'JOB001', customerName: 'Ramesh Kumar', customerPhone: '9876543210', vehicleDetails: 'Maruti Alto (DL-3C-1234)', issueDescription: 'Battery not holding charge', receivedDate: daysAgo(2), status: ServiceJobStatus.IN_PROGRESS, assignedTo: 'Suresh', estimatedCompletionDate: daysAgo(0), priority: 'High' },
        { id: 'JOB002', customerName: 'Sunita Sharma', customerPhone: '9988776655', vehicleDetails: 'Honda Activa (HR-26-5678)', issueDescription: 'Charging issue, check wiring', receivedDate: daysAgo(1), status: ServiceJobStatus.PENDING, priority: 'Medium' },
        { id: 'JOB003', customerName: 'Amit Singh', customerPhone: '9123456789', vehicleDetails: 'Inverter Battery', issueDescription: 'Low backup time', receivedDate: daysAgo(5), status: ServiceJobStatus.COMPLETED, chargeAmount: 500, notes: 'Water topped up and terminals cleaned.', priority: 'Low' },
    ];

    const transactions: Transaction[] = [
        {
            id: 'TRN001',
            invoiceNumber: 'DEMO-2026-001',
            type: 'Sale',
            firmId: 'DEMO_FIRM001',
            date: daysAgo(2),
            customerName: 'Vijay Sales Corp',
            customerPhone: '9876543210',
            items: [{ id: 'INV001', name: 'Amaron 150Ah Tubular Battery', quantity: 2, price: 14500, purchasePrice: 11500, serialNumbers: 'DEMO-AMRN123, DEMO-AMRN124', discount: { type: 'fixed', value: 0 }, hsnCode: '8507', gstRate: 28 }],
            subtotal: 29000,
            discount: { type: 'percentage', value: 5 },
            taxRegime: 'Regular',
            taxAmount: 4959,
            totalCgst: 2479.5,
            totalSgst: 2479.5,
            totalIgst: 0,
            total: 32509,
            payments: [{ method: 'UPI', amount: 32509 }],
            status: 'Paid',
            notes: 'Sample demo transaction.',
        },
        {
            id: 'TRN002',
            invoiceNumber: 'DEMO-2026-002',
            type: 'Sale',
            firmId: 'DEMO_FIRM001',
            date: daysAgo(1),
            customerName: 'Anil Kumar',
            customerPhone: '9988776655',
            items: [{ id: 'INV002', name: 'Exide 100Ah Flat Plate Battery', quantity: 1, price: 9000, purchasePrice: 8000, serialNumbers: 'DEMO-EXD789012', discount: { type: 'fixed', value: 0 }, hsnCode: '8507', gstRate: 28 }],
            subtotal: 9000,
            discount: { type: 'percentage', value: 0 },
            taxRegime: 'Composition',
            taxAmount: 0,
            total: 9000,
            payments: [{ method: 'Card', amount: 9000 }],
            status: 'Paid',
            saleCategory: '4-Wheeler',
            vehicleNumber: 'DL-10-AB-1234',
            vehicleModel: 'Maruti Swift',
        },
        {
            id: 'TRN003',
            invoiceNumber: 'BBC-2026-001',
            type: 'Sale',
            firmId: 'DEMO_FIRM002',
            date: daysAgo(0),
            customerName: 'Walk-in Customer',
            customerPhone: '',
            items: [{ id: 'INV004', name: 'Exide 120Ah Battery (Refurbished)', quantity: 1, price: 5500, purchasePrice: 3500, serialNumbers: 'DEMO-RF-998877', discount: { type: 'fixed', value: 0 }, hsnCode: '8507', gstRate: 18 }],
            subtotal: 5500,
            discount: { type: 'percentage', value: 0 },
            taxRegime: 'Regular',
            taxAmount: 990,
            total: 6490,
            payments: [],
            status: 'Quotation',
            notes: 'Sample demo quotation.',
        },
    ];

    const expenses: Expense[] = [
        { id: 'EXP001', date: daysAgo(5), category: 'Utilities', description: 'Electricity Bill (Demo)', amount: 5500, method: 'UPI' },
        { id: 'EXP002', date: daysAgo(10), category: 'Supplies', description: 'Distilled water & terminals (Demo)', amount: 800, method: 'Cash' },
        { id: 'EXP003', date: daysAgo(14), category: 'Rent', description: 'Shop Rent (Demo)', amount: 15000, method: 'Bank Transfer' },
    ];

    return {
        config,
        productTypes,
        suppliers,
        customerProfiles: [],
        inventory,
        scrapInventory: [],
        serviceJobs,
        transactions,
        warrantyLogs: [],
        expenses,
        inventoryLogs: [],
        purchases: [],
        purchaseInvoiceQueue: [],
        paymentVouchers: [],
        heldBills: [],
        dailyCloses: [],
        monthlyCloses: [],
        yearlyCloses: [],
        appNotifications: [],
    };
}
