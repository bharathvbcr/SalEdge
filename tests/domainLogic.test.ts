import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeCustomerFinancials } from '../utils/customerStats.ts';
import { computeProfitLoss } from '../utils/reports.ts';
import { computeDayBook, computePeriodSummary } from '../utils/periodSummary.ts';
import { computeBalances } from '../utils/bankingBalances.ts';
import { addMonthsClamped, computeWarrantyEnds, calendarDaysUntil, isOnOrBeforeDay } from '../utils/warrantyDates.ts';
import {
    formatWarrantyVehicleDetails,
    getExpiringSoonWarranties,
    getWarrantyStatus,
    reconcileTransactionWarrantyLogs,
} from '../utils/warrantyLookup.ts';
import { toDateKey } from '../utils/reportPeriods.ts';
import { toDateKeyLocal, todayKeyLocal, addDaysToDateKey, resolveDefaultDueDate, DUE_DATE_PRESETS } from '../utils/localDate.ts';
import { formatUpiPayUri, generateUpiQrDataUrl } from '../utils/upiQr.ts';
import { setSaleQueue, getSaleQueue, MobileSaleQueueItem } from '../utils/mobileSaleQueue.ts';
import { Expense, PaymentVoucher, Transaction, WarrantyLog } from '../types.ts';

const LOYALTY = { enabled: true, earnRate: 1000 };

function txn(partial: Partial<Transaction>): Transaction {
    return {
        id: 'T1', firmId: 'F1', type: 'Sale', date: new Date().toISOString(),
        customerName: 'C', customerPhone: '9', items: [], subtotal: 0,
        discount: { type: 'fixed', value: 0 }, taxRegime: 'Regular',
        taxAmount: 0, total: 1000, payments: [{ method: 'Cash', amount: 1000 }],
        status: 'Paid', ...partial,
    };
}

describe('customerStats (canonical aggregates)', () => {
    it('ignores quotations entirely — no phantom dues or points', () => {
        const f = computeCustomerFinancials(
            [txn({ status: 'Quotation', total: 50000 })], [], LOYALTY,
        );
        assert.equal(f.totalSpent, 0);
        assert.equal(f.totalDue, 0);
        assert.equal(f.loyaltyPoints, 0);
    });

    it('returns REVERSE spend and dues instead of adding to them', () => {
        // Regression: returns were counted as positive sales (totals stay positive).
        const f = computeCustomerFinancials(
            [
                txn({ total: 10000, payments: [{ method: 'Cash', amount: 10000 }] }), // fully paid
                txn({ id: 'R1', type: 'Return', total: 4000, payments: [] }),
            ], [], LOYALTY,
        );
        assert.equal(f.totalSpent, 6000);
        assert.equal(f.totalDue, 0); // return leaves a credit position, clamped at zero
    });

    it('claws back loyalty points earned on refunded sales', () => {
        const f = computeCustomerFinancials(
            [
                txn({ total: 10000 }),                       // earns 10
                txn({ id: 'R1', type: 'Return', total: 5000, payments: [] }), // claw back 5
            ], [], LOYALTY,
        );
        assert.equal(f.loyaltyPoints, 5);
    });

    it('unpaid dues count only the unpaid remainder', () => {
        const f = computeCustomerFinancials(
            [txn({ status: 'Due', total: 12000, payments: [{ method: 'Cash', amount: 2000 }] })],
            [], LOYALTY,
        );
        assert.equal(f.totalDue, 10000);
    });

    it('voucher receipts settle dues (the udhaar-collection flow)', () => {
        const vouchers: PaymentVoucher[] = [{
            id: 'V1', date: new Date().toISOString(), type: 'Receipt', firmId: 'F1',
            partyType: 'Customer', partyId: 'c|9', partyName: 'C', amount: 3000,
            method: 'Cash',
        }];
        const f = computeCustomerFinancials(
            [txn({ status: 'Due', total: 8000, payments: [] })],
            vouchers, LOYALTY,
        );
        assert.equal(f.totalDue, 5000);
    });
});

describe('profit & loss with returns', () => {
    it('netRevenue SUBTRACTS returns — a return can no longer increase profit', () => {
        const pl = computeProfitLoss(
            [
                txn({ total: 11800, taxAmount: 1800 }),                    // ex-tax 10000
                txn({ id: 'R1', type: 'Return', total: 5900, taxAmount: 900, payments: [] }),
            ],
            [],
        );
        assert.equal(pl.revenue, 10000);
        assert.equal(pl.returns, 5000);          // ex-tax basis
        assert.equal(pl.netRevenue, 5000);       // was 10000 before the fix
    });
});

describe('daily close day book with vouchers', () => {
    it('includes cash Receipt vouchers in expected drawer cash', () => {
        // Regression: udhaar collections made every close look like a shortage.
        const db = computeDayBook([], [], '2026-08-22', 'all', [
            { id: 'V1', date: '2026-08-22T10:00:00Z', type: 'Receipt', firmId: 'F1', partyName: 'C', amount: 2500, method: 'Cash' },
        ]);
        assert.equal(db.cashIn, 2500);
        assert.equal(db.expectedCash, 2500);
    });

    it('Contra deposits move drawer cash OUT; non-cash Contra withdrawals move it IN', () => {
        const deposited = computeDayBook([], [], '2026-08-22', 'all', [
            { id: 'C1', date: '2026-08-22T10:00:00Z', type: 'Contra', firmId: 'F1', partyName: 'x', amount: 7000, method: 'Cash' },
        ]);
        assert.equal(deposited.expectedCash, -7000);
        assert.equal(deposited.bankIn, 7000);

        const withdrawn = computeDayBook([], [], '2026-08-22', 'all', [
            { id: 'C2', date: '2026-08-22T10:00:00Z', type: 'Contra', firmId: 'F1', partyName: 'x', amount: 3000, method: 'UPI' },
        ]);
        assert.equal(withdrawn.expectedCash, 3000);
        assert.equal(withdrawn.bankIn, -3000);
    });

    it('banking balances handle contra in BOTH directions (was silently ignored)', () => {
        const b = computeBalances([], [], [], [
            { id: 'C1', date: '', type: 'Contra', firmId: 'F1', partyName: 'x', amount: 1000, method: 'Cash' },
            { id: 'C2', date: '', type: 'Contra', firmId: 'F1', partyName: 'x', amount: 400, method: 'Bank Transfer' },
        ]);
        // Deposit moves cash→bank (−1000/+1000); withdrawal bank→cash (+400/−400).
        assert.equal(b.cashBalance, -1000 + 400);
        assert.equal(b.bankBalance, 1000 - 400);
    });

    it('aggregates Cheque vouchers into bankIn (not cardIn) while keeping Card in cardIn', () => {
        const db = computeDayBook([], [], '2026-08-22', 'all', [
            { id: 'V1', date: '2026-08-22T10:00:00Z', type: 'Receipt', firmId: 'F1', partyName: 'C1', amount: 8000, method: 'Cheque', referenceNumber: 'CHQ-1' },
            { id: 'V2', date: '2026-08-22T11:00:00Z', type: 'Payment', firmId: 'F1', partyName: 'S1', amount: 2500, method: 'Cheque', referenceNumber: 'CHQ-2' },
            { id: 'V3', date: '2026-08-22T12:00:00Z', type: 'Receipt', firmId: 'F1', partyName: 'C2', amount: 1200, method: 'Card' },
        ]);
        assert.equal(db.bankIn, 5500);
        assert.equal(db.cardIn, 1200);
        assert.equal(db.cashIn, 0);
        assert.equal(db.expectedCash, 0);

        const b = computeBalances([], [], [], [
            { id: 'V1', date: '2026-08-22T10:00:00Z', type: 'Receipt', firmId: 'F1', partyName: 'C1', amount: 8000, method: 'Cheque' },
            { id: 'V2', date: '2026-08-22T11:00:00Z', type: 'Payment', firmId: 'F1', partyName: 'S1', amount: 2500, method: 'Cheque' },
        ]);
        assert.equal(b.cashBalance, 0);
        assert.equal(b.bankBalance, 5500);
    });
});

describe('period summary with credit notes', () => {
    it('returns reduce revenue/profit instead of vanishing from closes', () => {
        const s = computePeriodSummary(
            [
                txn({ total: 10000 }),
                txn({ id: 'R1', type: 'Return', total: 2500, payments: [] }),
            ],
            [],
        );
        assert.equal(s.revenue, 7500);
    });

    it('rounds money accumulations to paise', () => {
        const s = computePeriodSummary([txn({ total: 999.999 })], []);
        assert.equal(s.revenue, Math.round(999.999 * 100) / 100);
    });
});

describe('warranty date math (month-end clamping)', () => {
    it('Jan 31 + 1 month ends Feb 28/29 — NOT Mar 3', () => {
        const end = addMonthsClamped(new Date(2026, 0, 31), 1);   // non-leap year
        assert.deepEqual([end.getMonth(), end.getDate()], [1, 28]);
        const leap = addMonthsClamped(new Date(2028, 0, 31), 1);
        assert.deepEqual([leap.getMonth(), leap.getDate()], [1, 29]);
    });

    it('Aug 31 + 1 month lands on Sep 30', () => {
        const end = addMonthsClamped(new Date(2026, 7, 31), 1);
        assert.deepEqual([end.getMonth(), end.getDate()], [8, 30]);
    });

    it('leap-day sale + 12 months stays in February', () => {
        const end = addMonthsClamped(new Date(2028, 1, 29), 12);
        assert.equal(end.getMonth(), 1); // February
        assert.ok(end.getDate() <= 28);
    });

    it('computeWarrantyEnds chains guarantee + pro-rata windows from the SALE date', () => {
        const w = computeWarrantyEnds(new Date(2026, 0, 31), 1, 11);
        // Guarantee ends Feb (clamped); warranty ends sale+12mo = Jan next year.
        assert.deepEqual(
            [new Date(w.guaranteeEndDate).getMonth(), new Date(w.warrantyEndDate).getMonth()],
            [1, 0],
        );
        assert.deepEqual(new Date(w.warrantyEndDate).getDate(), 31);
    });

    it('coverage does not lapse mid-morning of the expiry day', () => {
        // End stored as UTC instant 05:30 IST; "now" is earlier that same local day.
        const end = new Date(2027, 0, 31, 12, 0, 0);
        const nowSameDayEarlier = new Date(end.getFullYear(), end.getMonth(), end.getDate(), 0, 30, 0);
        assert.equal(isOnOrBeforeDay(nowSameDayEarlier, end), true);
        assert.equal(calendarDaysUntil(end, nowSameDayEarlier), 0);
    });

    it('getWarrantyStatus uses calendar-day comparison', () => {
        const log = {
            guaranteeEndDate: new Date(2030, 0, 15).toISOString(),
            warrantyEndDate: new Date(2031, 0, 15).toISOString(),
        } as WarrantyLog;
        const duringGuarantee = getWarrantyStatus(log);
        assert.equal(duringGuarantee.text, 'In Guarantee');
    });
});

describe('local-calendar day keys (IST midnight safety)', () => {
    it('keys derive from LOCAL getters, never UTC-shifted', () => {
        // Constructed via local getters → same key regardless of machine TZ.
        const d = new Date(2026, 7, 23, 2, 0, 0); // local Aug 23, 02:00
        assert.equal(toDateKey(d), '2026-08-23');
        assert.equal(toDateKeyLocal(d), '2026-08-23');
    });
});

describe('mobile scan queue storage failures', () => {
    it('quota/security errors do not break queue writes', () => {
        const original = globalThis.sessionStorage;
        Object.defineProperty(globalThis, 'sessionStorage', {
            configurable: true,
            value: {
                getItem: () => null,
                setItem: () => { throw new Error('QuotaExceededError'); },
            },
        });
        try {
            const item: MobileSaleQueueItem = {
                inventoryItemId: 'INV-1', firmId: 'SHARED', scannedCode: 'SN1', label: 'Battery',
            };
            assert.doesNotThrow(() => setSaleQueue([item]));
            assert.deepEqual(getSaleQueue(), []); // nothing persisted, no crash
        } finally {
            Object.defineProperty(globalThis, 'sessionStorage', {
                configurable: true,
                value: original,
            });
        }
    });
});

describe('warranty log reconciliation on invoice edits', () => {
    const baseItem = {
        id: 'INV-1',
        name: 'Exide Xpress 150Ah',
        quantity: 2,
        price: 12000,
        serialNumbers: 'SN-100, SN-200',
        guaranteePeriodMonths: 18,
        warrantyPeriodMonths: 18,
        discount: { type: 'fixed' as const, value: 0 },
    };

    const existingLogs: WarrantyLog[] = [
        {
            id: 'WTY-EXISTING-1',
            transactionId: 'T1',
            inventoryId: 'INV-1',
            productName: 'Exide Xpress 150Ah',
            serialNumber: 'SN-100',
            customerName: 'Old Name',
            customerPhone: '9000000001',
            saleDate: '2026-01-15T10:00:00.000Z',
            saleCategory: '4-Wheeler',
            vehicleModel: 'Swift',
            vehicleNumber: 'DL-01-AA-1111',
            guaranteePeriodMonths: 18,
            guaranteeEndDate: '2027-07-15T10:00:00.000Z',
            warrantyPeriodMonths: 18,
            warrantyEndDate: '2029-01-15T10:00:00.000Z',
        },
        {
            id: 'WTY-EXISTING-2',
            transactionId: 'T1',
            inventoryId: 'INV-1',
            productName: 'Exide Xpress 150Ah',
            serialNumber: 'SN-200',
            customerName: 'Old Name',
            customerPhone: '9000000001',
            saleDate: '2026-01-15T10:00:00.000Z',
            guaranteePeriodMonths: 18,
            guaranteeEndDate: '2027-07-15T10:00:00.000Z',
            warrantyPeriodMonths: 18,
            warrantyEndDate: '2029-01-15T10:00:00.000Z',
        },
        {
            id: 'WTY-OTHER-TX',
            transactionId: 'T2',
            inventoryId: 'INV-9',
            productName: 'Amaron 65Ah',
            serialNumber: 'SN-999',
            customerName: 'Other Customer',
            customerPhone: '9888888888',
            saleDate: '2026-01-10T10:00:00.000Z',
            guaranteePeriodMonths: 12,
            guaranteeEndDate: '2027-01-10T10:00:00.000Z',
            warrantyPeriodMonths: 12,
            warrantyEndDate: '2028-01-10T10:00:00.000Z',
        },
    ];

    it('preserves WarrantyLog IDs on routine invoice edits while updating mutable fields', () => {
        const edited = txn({
            id: 'T1',
            date: '2026-02-01T10:00:00.000Z',
            customerName: 'Updated Name',
            customerPhone: '9111111111',
            saleCategory: 'Inverter',
            vehicleModel: 'Luminous 900VA',
            vehicleNumber: 'INV-HOME',
            items: [{ ...baseItem, guaranteePeriodMonths: 24, warrantyPeriodMonths: 12 }],
        });

        const reconciled = reconcileTransactionWarrantyLogs(existingLogs, edited, i => `WTY-NEW-${i}`);
        assert.equal(reconciled.length, 3);
        assert.equal(reconciled[0].id, 'WTY-OTHER-TX');

        const sn100 = reconciled.find(l => l.serialNumber === 'SN-100');
        const sn200 = reconciled.find(l => l.serialNumber === 'SN-200');
        assert.equal(sn100?.id, 'WTY-EXISTING-1');
        assert.equal(sn200?.id, 'WTY-EXISTING-2');
        assert.equal(sn100?.customerName, 'Updated Name');
        assert.equal(sn100?.customerPhone, '9111111111');
        assert.equal(sn100?.saleCategory, 'Inverter');
        assert.equal(sn100?.vehicleModel, 'Luminous 900VA');
        assert.equal(sn100?.vehicleNumber, 'INV-HOME');
        assert.equal(sn100?.guaranteePeriodMonths, 24);
        assert.equal(sn100?.warrantyPeriodMonths, 12);
        assert.equal(new Date(sn100!.guaranteeEndDate).getFullYear(), 2028);
    });

    it('falls back to serialNumber within the same transaction if inventoryId changes', () => {
        const edited = txn({
            id: 'T1',
            date: '2026-01-15T10:00:00.000Z',
            items: [{ ...baseItem, id: 'INV-REPLACED', serialNumbers: 'SN-100' }],
        });

        const reconciled = reconcileTransactionWarrantyLogs(existingLogs, edited, i => `WTY-NEW-${i}`);
        const sn100 = reconciled.find(l => l.serialNumber === 'SN-100');
        assert.equal(sn100?.id, 'WTY-EXISTING-1');
        assert.equal(sn100?.inventoryId, 'INV-REPLACED');
    });

    it('mints new IDs only for newly added serials and drops removed serials', () => {
        const edited = txn({
            id: 'T1',
            date: '2026-01-15T10:00:00.000Z',
            items: [{ ...baseItem, serialNumbers: 'SN-100, SN-300' }],
        });

        const reconciled = reconcileTransactionWarrantyLogs(existingLogs, edited, i => `WTY-NEW-${i}`);
        const forT1 = reconciled.filter(l => l.transactionId === 'T1');
        assert.deepEqual(
            forT1.map(l => [l.serialNumber, l.id]),
            [
                ['SN-100', 'WTY-EXISTING-1'],
                ['SN-300', 'WTY-NEW-0'],
            ],
        );
        assert.equal(reconciled.find(l => l.serialNumber === 'SN-200'), undefined);
    });

    it('removes transaction warranty logs on Quotation or Return conversion without affecting other sales', () => {
        const quotation = txn({ id: 'T1', status: 'Quotation', items: [baseItem] });
        const afterQuotation = reconcileTransactionWarrantyLogs(existingLogs, quotation, i => `WTY-NEW-${i}`);
        assert.deepEqual(afterQuotation.map(l => l.id), ['WTY-OTHER-TX']);

        const returnTx = txn({ id: 'T1', type: 'Return', status: 'Paid', items: [baseItem] });
        const afterReturn = reconcileTransactionWarrantyLogs(existingLogs, returnTx, i => `WTY-NEW-${i}`);
        assert.deepEqual(afterReturn.map(l => l.id), ['WTY-OTHER-TX']);
    });
});

describe('warranty vehicle details formatting with transaction fallback', () => {
    it('formats category, model, and number directly from WarrantyLog', () => {
        const formatted = formatWarrantyVehicleDetails({
            transactionId: 'T1',
            saleCategory: '4-Wheeler',
            vehicleModel: 'Maruti Swift',
            vehicleNumber: 'DL-5C-1234',
        });
        assert.equal(formatted, '[4-Wheeler] Maruti Swift DL-5C-1234');
    });

    it('falls back to linked Transaction when legacy WarrantyLog lacks vehicle fields', () => {
        const txs = [
            txn({
                id: 'T-LEGACY',
                saleCategory: '2-Wheeler',
                vehicleModel: 'Honda Activa',
                vehicleNumber: 'KA-01-XY-9876',
            }),
        ];
        const formatted = formatWarrantyVehicleDetails({ transactionId: 'T-LEGACY' }, txs);
        assert.equal(formatted, '[2-Wheeler] Honda Activa KA-01-XY-9876');
    });

    it('returns empty string only when neither WarrantyLog nor Transaction has vehicle data', () => {
        const txs = [txn({ id: 'T-EMPTY' })];
        assert.equal(formatWarrantyVehicleDetails({ transactionId: 'T-EMPTY' }, txs), '');
    });
});

describe('dashboard expiring-soon warranty filter (0 to 30 calendar days)', () => {
    function logWithEnd(id: string, warrantyEndDate: string): WarrantyLog {
        return {
            id,
            transactionId: 'T1',
            inventoryId: 'INV-1',
            productName: 'Battery',
            serialNumber: id,
            customerName: 'Customer',
            customerPhone: '9876543210',
            saleDate: '2025-01-01T00:00:00.000Z',
            guaranteePeriodMonths: 12,
            guaranteeEndDate: '2026-01-01T00:00:00.000Z',
            warrantyPeriodMonths: 12,
            warrantyEndDate,
        };
    }

    it('includes same-day IST boundary expiry (0 days) and 30-day boundary, excludes -1 and 31 days', () => {
        // Local midday on 2026-06-15; a same-day end timestamp earlier that morning
        // (e.g. 05:30 IST from UTC midnight) must still count as 0 days remaining.
        const now = new Date(2026, 5, 15, 14, 30, 0);
        const yesterday = new Date(2026, 5, 14, 23, 59, 0).toISOString();
        const todayEarlier = new Date(2026, 5, 15, 5, 30, 0).toISOString();
        const in10Days = new Date(2026, 5, 25, 12, 0, 0).toISOString();
        const in30DaysLate = new Date(2026, 6, 15, 23, 59, 0).toISOString();
        const in31DaysEarly = new Date(2026, 6, 16, 0, 1, 0).toISOString();

        const logs = [
            logWithEnd('EXP-YESTERDAY', yesterday),
            logWithEnd('EXP-31', in31DaysEarly),
            logWithEnd('EXP-30', in30DaysLate),
            logWithEnd('EXP-TODAY', todayEarlier),
            logWithEnd('EXP-10', in10Days),
        ];

        const result = getExpiringSoonWarranties(logs, now, 30);
        assert.deepEqual(
            result.map(l => l.id),
            ['EXP-TODAY', 'EXP-10', 'EXP-30'],
        );
    });
});

describe('POS payment modes (Bank Transfer & Cheque)', () => {
    it('computeDayBook routes both Bank Transfer and Cheque into bankIn (and reverses on Return)', () => {
        const db = computeDayBook(
            [
                txn({
                    id: 'T-BT',
                    date: '2026-08-22T10:00:00Z',
                    total: 8000,
                    payments: [
                        { method: 'Bank Transfer', amount: 5000, referenceNumber: 'UTR123456' },
                        { method: 'Cheque', amount: 3000, referenceNumber: 'CHQ-00981' },
                    ],
                }),
                txn({
                    id: 'R-CHQ',
                    type: 'Return',
                    date: '2026-08-22T12:00:00Z',
                    total: 1000,
                    payments: [{ method: 'Cheque', amount: 1000, referenceNumber: 'CHQ-REF-1' }],
                }),
            ],
            [],
            '2026-08-22',
            'F1',
        );
        assert.equal(db.cashIn, 0);
        assert.equal(db.upiIn, 0);
        assert.equal(db.cardIn, 0);
        assert.equal(db.bankIn, 7000);
    });

    it('computeBalances routes Bank Transfer and Cheque payments to bankBalance', () => {
        const b = computeBalances(
            [
                txn({
                    id: 'T-MIX',
                    total: 12000,
                    payments: [
                        { method: 'Cash', amount: 2000 },
                        { method: 'Bank Transfer', amount: 6000, referenceNumber: 'NEFT-88' },
                        { method: 'Cheque', amount: 4000, referenceNumber: 'CHQ-77' },
                    ],
                }),
            ],
            [],
            [],
            [],
        );
        assert.equal(b.cashBalance, 2000);
        assert.equal(b.bankBalance, 10000);
    });
});

describe('local UPI QR helper', () => {
    it('formats a valid upi://pay URI with encoded payee name and note', () => {
        const uri = formatUpiPayUri({
            upiId: ' shop@okaxis ',
            payeeName: 'Power Cell & Co',
            amount: 4599.5,
            note: 'Invoice INV-101',
        });
        assert.equal(
            uri,
            'upi://pay?pa=shop@okaxis&pn=Power%20Cell%20%26%20Co&am=4599.50&cu=INR&tn=Invoice%20INV-101'
        );
    });

    it('omits tn parameter when note is empty', () => {
        const uri = formatUpiPayUri({
            upiId: 'merchant@upi',
            payeeName: 'SalEdge',
            amount: 100,
            note: '   ',
        });
        assert.equal(uri, 'upi://pay?pa=merchant@upi&pn=SalEdge&am=100.00&cu=INR');
    });

    it('generates a local PNG data URL offline via qrcode', async () => {
        const dataUrl = await generateUpiQrDataUrl({
            upiId: 'merchant@upi',
            payeeName: 'SalEdge',
            amount: 1250,
            note: 'POS Sale',
        });
        assert.ok(dataUrl.startsWith('data:image/png;base64,'));
        assert.ok(dataUrl.length > 100);
    });
});

describe('due-date preset calculation', () => {
    it('computes +7d, +15d, and +30d presets including month and year rollovers', () => {
        assert.deepEqual([...DUE_DATE_PRESETS], [7, 15, 30]);
        assert.equal(addDaysToDateKey('2026-08-22', 7), '2026-08-29');
        assert.equal(addDaysToDateKey('2026-08-22', 15), '2026-09-06');
        assert.equal(addDaysToDateKey('2026-08-22', 30), '2026-09-21');
        assert.equal(addDaysToDateKey('2026-12-20', 15), '2027-01-04');
    });

    it('resolves default due dates across party terms, zero-day terms, fallback days, and blank base dates', () => {
        assert.equal(resolveDefaultDueDate('2026-08-22', 30, 15), '2026-09-21');
        assert.equal(resolveDefaultDueDate('2026-08-22', 0, 15), '2026-08-22');
        assert.equal(resolveDefaultDueDate('2026-08-22', undefined, 15), '2026-09-06');
        assert.equal(resolveDefaultDueDate('2026-08-22', undefined), '');
        assert.equal(resolveDefaultDueDate('', 7), addDaysToDateKey(todayKeyLocal(), 7));
        assert.equal(resolveDefaultDueDate('', 0), todayKeyLocal());
    });
});
