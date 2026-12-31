import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    calculateProRataQuote,
    computeElapsedMonths,
    detectBrandRule,
} from '../utils/warrantyProRata.ts';
import {
    applyCounterSwapTransition,
    applyProRataSaleCompletion,
    canStartWarrantyClaim,
    revertClaimsForDeletedTransaction,
    revertWarrantyLogsForDeletedTransaction,
} from '../utils/warrantyClaims.ts';
import { getExpiringSoonWarranties, getWarrantyStatus, reconcileTransactionWarrantyLogs } from '../utils/warrantyLookup.ts';
import { buildWarrantyClaimPdfLines } from '../utils/warrantyClaimPdf.ts';
import type { Firm, InventoryItem, Transaction, WarrantyClaim, WarrantyLog } from '../types.ts';

const baseWarrantyLog: WarrantyLog = {
    id: 'WTY-100',
    transactionId: 'TRN-100',
    inventoryId: 'INV-ORIG',
    productName: 'Exide Xpress 150Ah',
    serialNumber: 'EXD-FAIL-001',
    customerName: 'Ramesh Kumar',
    customerPhone: '9876543210',
    saleDate: '2024-01-15T10:00:00.000Z',
    saleCategory: 'Inverter',
    vehicleNumber: 'KA01AB1234',
    vehicleModel: 'Home UPS',
    guaranteePeriodMonths: 24,
    guaranteeEndDate: '2026-01-15T10:00:00.000Z',
    warrantyPeriodMonths: 24,
    warrantyEndDate: '2028-01-15T10:00:00.000Z',
};

const baseInventory: InventoryItem[] = [
    {
        id: 'INV-REP-1',
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        type: 'New',
        serialNumber: 'EXD-NEW-777',
        purchaseDate: '2025-12-01T00:00:00.000Z',
        purchasePrice: 9500,
        mrp: 12000,
        stock: 1,
    },
    {
        id: 'INV-OUT',
        firmId: 'SHARED',
        productTypeId: 'PT-1',
        type: 'New',
        serialNumber: 'EXD-SOLD-000',
        purchaseDate: '2025-10-01T00:00:00.000Z',
        purchasePrice: 9500,
        mrp: 12000,
        stock: 0,
    },
];

const sampleFirm: Firm = {
    id: 'FIRM-1',
    shopDetails: {
        name: 'SalEdge Battery House',
        address: 'MG Road, Bengaluru',
        phone: '9999999999',
        email: 'shop@saledge.local',
        gstin: '29ABCDE1234F1Z5',
    },
    financials: {
        taxRegime: 'Regular',
        gstRate: 28,
        currencySymbol: '₹',
    },
};

describe('warranty pro-rata calculation', () => {
    it('computes elapsed months accurately including partial month ceiling', () => {
        assert.equal(computeElapsedMonths('2024-01-15T00:00:00Z', '2026-01-15T00:00:00Z'), 24);
        assert.equal(computeElapsedMonths('2024-01-15T00:00:00Z', '2026-01-16T00:00:00Z'), 25);
        assert.equal(computeElapsedMonths('2024-01-15T00:00:00Z', '2024-01-10T00:00:00Z'), 0);
    });

    it('detects brand slab rule from product name and computes slab discount', () => {
        assert.equal(detectBrandRule('Exide Xpress 150Ah').id, 'exide');
        assert.equal(detectBrandRule('Amaron Flo 45Ah').id, 'amaron');
        assert.equal(detectBrandRule('Generic Tubular 150Ah').id, 'standard');

        // 30 months elapsed -> Exide 25-36 mo slab (40% off)
        const quote = calculateProRataQuote({
            warrantyLog: baseWarrantyLog,
            basisPrice: 12000,
            mode: 'slab',
            asOfDate: '2026-07-15T10:00:00.000Z',
        });
        assert.equal(quote.elapsedMonths, 30);
        assert.equal(quote.isWithinProRata, true);
        assert.equal(quote.discountPercent, 40);
        assert.equal(quote.customerPayable, 7200);
        assert.equal(quote.discountAmount, 4800);
    });

    it('supports linear pro-rata and manual OEM override', () => {
        // 36 / 48 months used -> 25% remaining discount -> payable 9000
        const linear = calculateProRataQuote({
            warrantyLog: baseWarrantyLog,
            basisPrice: 12000,
            mode: 'linear',
            asOfDate: '2027-01-15T10:00:00.000Z',
        });
        assert.equal(linear.elapsedMonths, 36);
        assert.equal(linear.discountPercent, 25);
        assert.equal(linear.customerPayable, 9000);

        const manual = calculateProRataQuote({
            warrantyLog: baseWarrantyLog,
            basisPrice: 12000,
            mode: 'manual',
            manualCustomerPayable: 6600,
            overrideReason: 'Distributor special approval',
            asOfDate: '2027-01-15T10:00:00.000Z',
        });
        assert.equal(manual.customerPayable, 6600);
        assert.equal(manual.discountPercent, 45);
        assert.equal(manual.overrideReason, 'Distributor special approval');
    });

    it('returns 100% discount during guarantee period', () => {
        const quote = calculateProRataQuote({
            warrantyLog: baseWarrantyLog,
            basisPrice: 12000,
            mode: 'slab',
            asOfDate: '2025-06-15T10:00:00.000Z',
        });
        assert.equal(quote.isWithinGuarantee, true);
        assert.equal(quote.discountPercent, 100);
        assert.equal(quote.customerPayable, 0);
    });
});

describe('warranty claim guards & atomic counter swap', () => {
    const baseClaim: WarrantyClaim = {
        id: 'RMA-1',
        createdAt: '2025-06-01T10:00:00.000Z',
        updatedAt: '2025-06-01T10:00:00.000Z',
        status: 'Open',
        claimType: 'Free Replacement',
        warrantyLogId: baseWarrantyLog.id,
        originalSerialNumber: baseWarrantyLog.serialNumber,
        productName: baseWarrantyLog.productName,
        customerName: baseWarrantyLog.customerName,
        customerPhone: baseWarrantyLog.customerPhone,
        originalTransactionId: baseWarrantyLog.transactionId,
    };

    it('blocks duplicate claims on active or replaced warranty logs', () => {
        assert.equal(canStartWarrantyClaim(baseWarrantyLog, []).allowed, true);

        const activeCheck = canStartWarrantyClaim(
            { ...baseWarrantyLog, claimStatus: 'Active', activeClaimId: 'RMA-1' },
            [baseClaim]
        );
        assert.equal(activeCheck.allowed, false);
        assert.equal(activeCheck.existingClaimId, 'RMA-1');

        const replacedLog: WarrantyLog = {
            ...baseWarrantyLog,
            claimStatus: 'Replaced',
            activeClaimId: 'RMA-1',
            replacedBySerialNumber: 'EXD-NEW-777',
        };
        const replacedCheck = canStartWarrantyClaim(replacedLog, [baseClaim]);
        assert.equal(replacedCheck.allowed, false);
        assert.equal(replacedCheck.replacedBySerialNumber, 'EXD-NEW-777');
        assert.equal(getWarrantyStatus(replacedLog).text, 'Replaced');
    });

    it('executes counter swap atomically, preserves expiry dates, and is idempotent on retry', () => {
        const result = applyCounterSwapTransition({
            claim: baseClaim,
            replacementInventoryId: 'INV-REP-1',
            inventory: baseInventory,
            warrantyLogs: [baseWarrantyLog],
            getProductName: () => 'Exide Xpress 150Ah',
            userRole: 'staff',
            // Staff override must be ignored
            overrideExpiry: {
                guaranteeEndDate: '2030-01-01T00:00:00.000Z',
                warrantyEndDate: '2032-01-01T00:00:00.000Z',
            },
        });

        assert.equal(result.ok, true);
        if (!result.ok) return;
        assert.equal(result.idempotent, false);

        // Replacement stock reduced from 1 to 0
        const updatedRep = result.updatedInventory.find(i => i.id === 'INV-REP-1');
        assert.equal(updatedRep?.stock, 0);
        assert.equal(result.inventoryLog?.change, -1);
        assert.equal(result.inventoryLog?.newQuantity, 0);

        // Failed log marked Replaced
        const failedLog = result.updatedWarrantyLogs.find(w => w.id === baseWarrantyLog.id);
        assert.equal(failedLog?.claimStatus, 'Replaced');
        assert.equal(failedLog?.replacedBySerialNumber, 'EXD-NEW-777');

        // Carried-over log preserves original expiry dates (staff override ignored)
        const carriedLog = result.replacementWarrantyLog;
        assert.ok(carriedLog);
        assert.equal(carriedLog.serialNumber, 'EXD-NEW-777');
        assert.equal(carriedLog.parentWarrantyLogId, baseWarrantyLog.id);
        assert.equal(carriedLog.guaranteeEndDate, baseWarrantyLog.guaranteeEndDate);
        assert.equal(carriedLog.warrantyEndDate, baseWarrantyLog.warrantyEndDate);

        // Retry on the already-swapped claim is idempotent (no second stock deduction or log)
        const retry = applyCounterSwapTransition({
            claim: result.updatedClaim,
            replacementInventoryId: 'INV-REP-1',
            inventory: result.updatedInventory,
            warrantyLogs: result.updatedWarrantyLogs,
            getProductName: () => 'Exide Xpress 150Ah',
            userRole: 'staff',
        });
        assert.equal(retry.ok, true);
        if (!retry.ok) return;
        assert.equal(retry.idempotent, true);
        assert.equal(retry.inventoryLog, undefined);
        assert.equal(retry.updatedWarrantyLogs.length, result.updatedWarrantyLogs.length);
    });

    it('rejects out-of-stock replacement serials cleanly', () => {
        const result = applyCounterSwapTransition({
            claim: baseClaim,
            replacementInventoryId: 'INV-OUT',
            inventory: baseInventory,
            warrantyLogs: [baseWarrantyLog],
            getProductName: () => 'Exide Xpress 150Ah',
            userRole: 'staff',
        });
        assert.equal(result.ok, false);
    });

    it('allows admin to explicitly override expiry dates on counter swap', () => {
        const result = applyCounterSwapTransition({
            claim: baseClaim,
            replacementInventoryId: 'INV-REP-1',
            inventory: baseInventory,
            warrantyLogs: [baseWarrantyLog],
            getProductName: () => 'Exide Xpress 150Ah',
            userRole: 'admin',
            overrideExpiry: {
                guaranteeEndDate: '2027-06-01T00:00:00.000Z',
                warrantyEndDate: '2029-06-01T00:00:00.000Z',
            },
        });
        assert.equal(result.ok, true);
        if (!result.ok) return;
        assert.equal(result.replacementWarrantyLog?.guaranteeEndDate, '2027-06-01T00:00:00.000Z');
        assert.equal(result.replacementWarrantyLog?.warrantyEndDate, '2029-06-01T00:00:00.000Z');
    });

    it('links pro-rata POS transaction back to claim and carries over warranty end dates', () => {
        const proRataClaim: WarrantyClaim = {
            ...baseClaim,
            id: 'RMA-PR-1',
            claimType: 'Pro-Rata',
            proRata: {
                elapsedMonths: 30,
                totalMonths: 48,
                basisPrice: 12000,
                discountPercent: 40,
                customerPayable: 7200,
                mode: 'slab',
            },
        };
        const freshlyCreatedPosLog: WarrantyLog = {
            ...baseWarrantyLog,
            id: 'WTY-POS-NEW',
            transactionId: 'TRN-PRORATA-99',
            inventoryId: 'INV-REP-1',
            serialNumber: 'EXD-NEW-777',
            saleDate: '2026-07-15T10:00:00.000Z',
            guaranteeEndDate: '2028-07-15T10:00:00.000Z',
            warrantyEndDate: '2030-07-15T10:00:00.000Z',
        };

        const { updatedClaim, updatedWarrantyLogs } = applyProRataSaleCompletion({
            claim: proRataClaim,
            transactionId: 'TRN-PRORATA-99',
            replacementInventoryId: 'INV-REP-1',
            replacementSerialNumber: 'EXD-NEW-777',
            warrantyLogs: [baseWarrantyLog, freshlyCreatedPosLog],
            userRole: 'staff',
        });

        assert.equal(updatedClaim.proRata?.transactionId, 'TRN-PRORATA-99');
        assert.equal(updatedClaim.replacementSerialNumber, 'EXD-NEW-777');
        assert.equal(updatedClaim.status, 'Swapped');

        const oldLog = updatedWarrantyLogs.find(w => w.id === baseWarrantyLog.id);
        assert.equal(oldLog?.claimStatus, 'Replaced');
        assert.equal(oldLog?.replacedBySerialNumber, 'EXD-NEW-777');

        const carried = updatedWarrantyLogs.find(w => w.id === 'WTY-POS-NEW');
        assert.equal(carried?.parentWarrantyLogId, baseWarrantyLog.id);
        assert.equal(carried?.guaranteeEndDate, baseWarrantyLog.guaranteeEndDate);
        assert.equal(carried?.warrantyEndDate, baseWarrantyLog.warrantyEndDate);
    });
});

describe('warranty claim PDF content', () => {
    it('includes claim type, pro-rata breakdown, replacement serial, sentDate, receivedDate, and OEM remarks', () => {
        const claim: WarrantyClaim = {
            id: 'RMA-PDF-1',
            createdAt: '2026-07-15T10:00:00.000Z',
            updatedAt: '2026-07-20T10:00:00.000Z',
            status: 'Settled',
            claimType: 'Pro-Rata',
            warrantyLogId: baseWarrantyLog.id,
            originalSerialNumber: baseWarrantyLog.serialNumber,
            productName: baseWarrantyLog.productName,
            customerName: baseWarrantyLog.customerName,
            customerPhone: baseWarrantyLog.customerPhone,
            originalTransactionId: baseWarrantyLog.transactionId,
            companyName: 'Exide Industries',
            oemTicketNumber: 'EXD-TKT-555',
            sentDate: '2026-07-16T00:00:00.000Z',
            receivedDate: '2026-07-20T00:00:00.000Z',
            approvalOutcome: 'Approved - Credit Note',
            oemRemarks: 'Cell short confirmed; credit note issued',
            replacementSerialNumber: 'EXD-NEW-777',
            proRata: {
                elapsedMonths: 30,
                totalMonths: 48,
                basisPrice: 12000,
                discountPercent: 40,
                customerPayable: 7200,
                mode: 'slab',
                slabLabel: 'Exide 25–36 mo (40% off)',
                transactionId: 'TRN-PRORATA-99',
            },
            settlementReference: 'CN-2026-441 (VCH999)',
            settlement: {
                type: 'Supplier Credit Note',
                date: '2026-07-20T00:00:00.000Z',
                referenceNumber: 'CN-2026-441',
                amount: 4800,
                voucherId: 'VCH999',
            },
        };

        const lines = buildWarrantyClaimPdfLines({
            claim,
            warrantyLog: baseWarrantyLog,
            firm: sampleFirm,
        }).map(l => l.text).join('\n');

        assert.match(lines, /Claim Type: Pro-Rata/);
        assert.match(lines, /Replacement Serial No: EXD-NEW-777/);
        assert.match(lines, /Sent Date:/);
        assert.match(lines, /Received Date:/);
        assert.match(lines, /OEM Outcome: Approved - Credit Note/);
        assert.match(lines, /OEM Remarks: Cell short confirmed; credit note issued/);
        assert.match(lines, /Customer Payable: ₹7,200/);
        assert.match(lines, /CN-2026-441/);
    });
});

describe('warranty claims across invoice edits and deletion', () => {
    const saleTx: Transaction = {
        id: 'TRN-100',
        firmId: 'FIRM-1',
        type: 'Sale',
        status: 'Paid',
        date: baseWarrantyLog.saleDate,
        customerName: baseWarrantyLog.customerName,
        customerPhone: baseWarrantyLog.customerPhone,
        items: [{
            id: 'INV-ORIG',
            name: baseWarrantyLog.productName,
            quantity: 1,
            price: 12000,
            serialNumbers: baseWarrantyLog.serialNumber,
            guaranteePeriodMonths: 24,
            warrantyPeriodMonths: 24,
        }],
        subtotal: 12000,
        gstAmount: 0,
        total: 12000,
        payments: [{ method: 'Cash', amount: 12000 }],
    } as unknown as Transaction;
    const claim: WarrantyClaim = {
        id: 'RMA-1',
        createdAt: '2025-06-01T10:00:00.000Z',
        updatedAt: '2025-06-01T10:00:00.000Z',
        status: 'Open',
        claimType: 'Pro-Rata',
        warrantyLogId: baseWarrantyLog.id,
        originalSerialNumber: baseWarrantyLog.serialNumber,
        productName: baseWarrantyLog.productName,
        customerName: baseWarrantyLog.customerName,
        customerPhone: baseWarrantyLog.customerPhone,
        originalTransactionId: baseWarrantyLog.transactionId,
        proRata: { elapsedMonths: 30, totalMonths: 48, basisPrice: 12000, discountPercent: 40, customerPayable: 7200, mode: 'slab' },
    };
    const swap = applyCounterSwapTransition({
        claim: { ...claim, claimType: 'Free Replacement', proRata: undefined },
        replacementInventoryId: 'INV-REP-1',
        inventory: baseInventory,
        warrantyLogs: [baseWarrantyLog],
        getProductName: () => 'Exide Xpress 150Ah',
        userRole: 'staff',
    });
    const complete = (logs: WarrantyLog[]) => applyProRataSaleCompletion({
        claim,
        transactionId: 'TRN-PR',
        replacementInventoryId: 'INV-REP-1',
        replacementSerialNumber: 'EXD-NEW-777',
        warrantyLogs: logs,
        userRole: 'staff',
    });

    it('keeps replaced state and the swapped unit when the original invoice is edited', () => {
        assert.ok(swap.ok);
        const logs = reconcileTransactionWarrantyLogs(swap.updatedWarrantyLogs, { ...saleTx, customerName: 'Ramesh K' });
        assert.equal(logs.length, 2);
        const original = logs.find(l => l.id === baseWarrantyLog.id);
        assert.equal(original?.customerName, 'Ramesh K');
        assert.equal(original?.claimStatus, 'Replaced');
        assert.equal(original?.replacedBySerialNumber, 'EXD-NEW-777');
        assert.equal(logs.find(l => l.parentWarrantyLogId)?.serialNumber, 'EXD-NEW-777');
    });

    it('drops the swapped unit once the unit it replaced leaves the invoice', () => {
        assert.ok(swap.ok);
        assert.deepEqual(reconcileTransactionWarrantyLogs(swap.updatedWarrantyLogs, { ...saleTx, items: [] }), []);
    });

    it('does not restart carried-over cover when the pro-rata invoice is edited', () => {
        const { updatedWarrantyLogs } = complete([baseWarrantyLog]);
        const prTx = {
            ...saleTx,
            id: 'TRN-PR',
            date: '2026-07-15T10:00:00.000Z',
            items: [{ ...saleTx.items[0], id: 'INV-REP-1', serialNumbers: 'EXD-NEW-777' }],
        };
        for (const items of [prTx.items, [{ ...prTx.items[0], guaranteePeriodMonths: 0, warrantyPeriodMonths: 0 }]]) {
            const carried = reconcileTransactionWarrantyLogs(updatedWarrantyLogs, { ...prTx, items })
                .filter(l => l.serialNumber === 'EXD-NEW-777');
            assert.equal(carried.length, 1);
            assert.equal(carried[0].warrantyEndDate, baseWarrantyLog.warrantyEndDate);
            assert.equal(carried[0].parentWarrantyLogId, baseWarrantyLog.id);
        }
    });

    it('is repeatable and refuses a counter swap on a claim that was already billed', () => {
        assert.deepEqual(complete([baseWarrantyLog]).updatedWarrantyLogs, complete([baseWarrantyLog]).updatedWarrantyLogs);
        const billed = complete([baseWarrantyLog]).updatedClaim;
        const second = applyCounterSwapTransition({
            claim: billed,
            replacementInventoryId: 'INV-REP-1',
            inventory: baseInventory,
            warrantyLogs: [baseWarrantyLog],
            getProductName: () => 'X',
            userRole: 'staff',
        });
        assert.equal(second.ok, false);
    });

    it('restores cover and reopens the claim when the pro-rata invoice is deleted', () => {
        const done = complete([baseWarrantyLog]);
        const logs = revertWarrantyLogsForDeletedTransaction(done.updatedWarrantyLogs, [done.updatedClaim], 'TRN-PR');
        assert.equal(logs.length, 1);
        assert.equal(logs[0].claimStatus, 'Active');
        assert.equal(logs[0].replacedBySerialNumber, undefined);
        const [reopened] = revertClaimsForDeletedTransaction([done.updatedClaim], 'TRN-PR', '2026-08-01T00:00:00.000Z');
        assert.equal(reopened.status, 'Open');
        assert.equal(reopened.proRata?.transactionId, undefined);
        assert.equal(reopened.replacementSerialNumber, undefined);
    });

    it('omits replaced units from expiry reminders and honours the whole expiry day', () => {
        const now = new Date('2028-01-10T10:00:00.000Z');
        assert.equal(getExpiringSoonWarranties([baseWarrantyLog], now).length, 1);
        assert.equal(getExpiringSoonWarranties([{ ...baseWarrantyLog, claimStatus: 'Replaced' }], now).length, 0);
        const lastDay = new Date(baseWarrantyLog.guaranteeEndDate);
        lastDay.setHours(23, 0, 0, 0);
        const quote = calculateProRataQuote({ warrantyLog: baseWarrantyLog, basisPrice: 12000, mode: 'slab', asOfDate: lastDay });
        assert.equal(quote.customerPayable, 0);
    });
});
