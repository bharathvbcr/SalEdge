/** Shop workflows (`POST /api/commands/workflows/:name`) through the real app. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestAppHandle } from './helpers/testApp.ts';
import type { InventoryItem, PaymentVoucher, ScrapItem, ServiceJob, StandbyBattery, Transaction, WarrantyClaim, WarrantyLog } from '../types.ts';

describe('shop workflows (in-process API)', () => {
    let app: TestAppHandle;
    let admin: string;
    let staff: string;

    const post = (path: string, token: string, body: unknown) => app.request(path, { method: 'POST', token, body });
    const run = (name: string, body: unknown, token = staff) => post(`/api/commands/workflows/${name}`, token, body);
    const read = <T>(key: string): T[] => (app.db.getData<T[]>(key)?.value ?? []);
    const stockOf = (id: string) => read<InventoryItem>('inventory').find(i => i.id === id)?.stock;

    const battery = (id: string, serialNumber: string): InventoryItem => ({
        id, firmId: 'SHARED', productTypeId: 'PT-1', type: 'New', serialNumber, stock: 1,
        purchaseDate: '2026-01-01', purchasePrice: 4000, mrp: 6000,
    });

    const sell = async (item: { id: string; serialNumber: string }, extra: Partial<Transaction> = {}) => {
        const res = await post('/api/checkout', staff, {
            transaction: {
                firmId: 'FIRM-1', type: 'Sale', date: '2026-05-10T10:00:00.000Z', customerName: 'Asha', customerPhone: '9876543210',
                items: [{
                    id: item.id, name: 'Exide 150Ah', quantity: 1, price: 6000, serialNumbers: item.serialNumber,
                    guaranteePeriodMonths: 12, warrantyPeriodMonths: 24, discount: { type: 'fixed', value: 0 },
                }],
                subtotal: 6000, discount: { type: 'fixed', value: 0 }, taxRegime: 'Regular', taxAmount: 0, total: 6000,
                payments: [{ method: 'Cash', amount: 6000 }], status: 'Paid', ...extra,
            },
        });
        assert.equal(res.status, 201, res.text);
        return res.json.transaction as Transaction;
    };

    before(async () => {
        app = await startTestApp();
        admin = (await app.login('admin', 'admin123')).token;
        staff = (await app.login('staff', 'staff123')).token;
        app.db.setData('config', { firms: [{ id: 'FIRM-1', name: 'Battery House', address: 'x', phone: '1', gstin: '', logoUrl: '' }] });
        app.db.setData('productTypes', [{ id: 'PT-1', companyName: 'Exide', modelName: '150Ah', category: 'Inverter' }]);
        app.db.setData('inventory', ['1', '2', '3', '4', '5', '6', '7'].map(n => battery(`INV-${n}`, `SN-${n}`)));
    });
    after(() => app.close());

    it('answers 404 for an unknown workflow, including inherited names', async () => {
        assert.equal((await run('nope', {})).status, 404);
        assert.equal((await run('constructor', {})).status, 404);
    });

    it('lets staff cancel a bill, returning the stock and recording who and why', async () => {
        const sale = await sell({ id: 'INV-1', serialNumber: 'SN-1' });
        assert.equal(stockOf('INV-1'), 0);
        assert.equal((await run('cancel-transaction', { transactionId: sale.id, reason: ' ' })).status, 400);

        const res = await run('cancel-transaction', { transactionId: sale.id, reason: 'Wrong model' });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.transaction.status, 'Cancelled');
        assert.equal(res.json.transaction.cancelReason, 'Wrong model');
        assert.equal(stockOf('INV-1'), 1);
        assert.equal(read<WarrantyLog>('warrantyLogs').some(w => w.transactionId === sale.id), false);
        const entry = app.db.getAuditLogById(res.json.auditId)!;
        assert.equal(entry.action, 'CANCEL');
        assert.equal(entry.username, 'staff');

        assert.notEqual((await run('cancel-transaction', { transactionId: sale.id, reason: 'Again' })).status, 200);
        assert.equal(stockOf('INV-1'), 1);
    });

    it('restores a deleted bill once, from the server audit entry only', async () => {
        const sale = await sell({ id: 'INV-2', serialNumber: 'SN-2' });
        const deleted = await post('/api/commands/transactions/delete', admin, { transactionId: sale.id });
        assert.equal(deleted.status, 200, deleted.text);
        assert.equal(stockOf('INV-2'), 1);
        const auditId = app.db.listAuditLogs(20, 0).find(e => e.action === 'DELETE' && e.entity_id === sale.id)!.id;

        assert.equal((await run('restore-snapshot', { auditId }, staff)).status, 403);
        const forged = await post('/api/audit', staff, {
            action: 'DELETE', entityType: 'Expense', entityId: 'EXP-9', details: 'forged',
            snapshot: JSON.stringify({ id: 'EXP-9', amount: 1, description: 'x', date: '2026-01-01', category: 'Rent' }),
        });
        assert.equal(forged.status, 201, forged.text);
        const forgedId = app.db.listAuditLogs(20, 0).find(e => e.entity_id === 'EXP-9')!.id;
        const refused = await run('restore-snapshot', { auditId: forgedId }, admin);
        assert.equal(refused.status, 400);
        assert.equal(refused.json.code, 'not_restorable');

        const restored = await run('restore-snapshot', { auditId: `SRV-${auditId}` }, admin);
        assert.equal(restored.status, 200, restored.text);
        assert.equal(stockOf('INV-2'), 0);
        assert.equal(read<Transaction>('transactions').filter(t => t.id === sale.id).length, 1);
        assert.equal((await run('restore-snapshot', { auditId }, admin)).status, 400);
        assert.equal(stockOf('INV-2'), 0);
    });

    it('lends, settles and delivers a standby battery without showing staff the vouchers', async () => {
        const added = await run('add-standby-battery', { unit: { serialNumber: 'lnr-1', label: 'Loaner', capacity: '100Ah' } });
        assert.equal(added.status, 200, added.text);
        const standbyBatteryId = added.json.unit.id as string;
        assert.equal((await run('add-standby-battery', { unit: { serialNumber: 'LNR-1' } })).status, 400);

        const checkout = {
            standbyBatteryId, expectedReturnDate: '2026-06-01', depositAmount: 500, depositPaymentMethod: 'Cash', dailyRentalRate: 0,
        };
        const job = {
            customerName: 'Ravi', customerPhone: '9000000000', batteryDetails: 'Old', issueDescription: 'No charge', estimatedCost: 300,
        };
        const created = await run('add-service-job', { job: { ...job, transactionId: 'FORGED' }, standbyCheckout: checkout });
        assert.equal(created.status, 200, created.text);
        const jobId = created.json.serviceJob.id as string;
        assert.equal(created.json.serviceJob.transactionId, undefined);
        assert.equal(created.json.collections.paymentVouchers, undefined);
        assert.equal(read<PaymentVoucher>('paymentVouchers')[0].amount, 500);
        assert.equal(read<StandbyBattery>('standbyBatteries')[0].status, 'Checked Out');

        // The unit is out: a second job is refused and leaves nothing behind.
        const jobsBefore = read<ServiceJob>('serviceJobs').length;
        const second = await run('add-service-job', { job, standbyCheckout: checkout });
        assert.equal(second.status, 400);
        assert.equal(read<ServiceJob>('serviceJobs').length, jobsBefore);

        const confirmation = {
            firmId: 'FIRM-1', repairCharge: 300, amountReceived: 300, paymentMethod: 'Cash', deliveryNotes: '', loanerReturned: true,
        };
        assert.equal((await run('deliver-service-job', { jobId, confirmation })).status, 400, 'loaner must come back first');

        const settlement = {
            jobId, returnCondition: 'Good', postReturnPoolStatus: 'Available', rentalFeeCharged: 0, damageDeduction: 0,
            applyDepositToService: false, forfeitDeposit: false, refundPaymentMethod: 'Cash',
        };
        const settled = await run('settle-standby', settlement);
        assert.equal(settled.status, 200, settled.text);
        assert.ok(settled.json.serviceJob.standbyLoaner.returnedDate);
        assert.equal(settled.json.serviceJob.standbyLoaner.depositRefundedAmount, 500);
        assert.equal((await run('settle-standby', settlement)).status, 400, 'a deposit is settled once');
    });

    it('swaps a claimed battery once and settles the claim with the maker once', async () => {
        const sale = await sell({ id: 'INV-3', serialNumber: 'SN-3' }, { date: new Date().toISOString() });
        const log = read<WarrantyLog>('warrantyLogs').find(w => w.transactionId === sale.id)!;
        const settled = await run('create-warranty-claim', { warrantyLogId: log.id, claimType: 'Free Replacement', status: 'Settled' });
        assert.equal(settled.status, 400, 'only an admin may record a settled claim');
        const claimed = await run('create-warranty-claim', { warrantyLogId: log.id, claimType: 'Free Replacement' });
        assert.equal(claimed.status, 200, claimed.text);
        const claim = claimed.json.claim as WarrantyClaim;
        assert.equal((await run('create-warranty-claim', { warrantyLogId: log.id, claimType: 'Free Replacement' })).status, 400);

        const swap = await run('counter-swap', { claimId: claim.id, replacementInventoryId: 'INV-4' });
        assert.equal(swap.status, 200, swap.text);
        assert.equal(stockOf('INV-4'), 0);
        await run('counter-swap', { claimId: claim.id, replacementInventoryId: 'INV-5' });
        assert.equal(stockOf('INV-5'), 1, 'a second swap must not take another battery');

        // A form opened before the swap cannot wipe the replacement.
        const edited = await run('update-warranty-claim', { claim: { ...claim, oemRemarks: 'Sent' } });
        assert.equal(edited.status, 200, edited.text);
        assert.equal(edited.json.claim.replacementSerialNumber, 'SN-4');

        const stock = { claimId: claim.id, incomingSerialNumber: 'OEM-1', productTypeId: 'PT-1', purchasePrice: 0, mrp: 6000 };
        assert.equal((await run('reconcile-oem-stock', stock)).status, 403);
        const reconciled = await run('reconcile-oem-stock', stock, admin);
        assert.equal(reconciled.status, 200, reconciled.text);
        assert.equal((await run('reconcile-oem-stock', { ...stock, incomingSerialNumber: 'OEM-2' }, admin)).status, 400);
        assert.equal(read<InventoryItem>('inventory').some(i => i.serialNumber === 'OEM-2'), false);
    });

    it('does not double scrap that was sold on when its bill is restored', async () => {
        const buyback = {
            id: 'BB-1', name: 'Old battery', quantity: 1, price: -500, isBuyback: true, buybackBrand: 'Amaron', buybackCapacity: '100Ah',
            discount: { type: 'fixed', value: 0 },
        };
        const main = {
            id: 'INV-6', name: 'Exide 150Ah', quantity: 1, price: 6000, serialNumbers: 'SN-6', discount: { type: 'fixed', value: 0 },
        };
        const sale = await sell({ id: 'INV-6', serialNumber: 'SN-6' }, {
            items: [main, buyback] as Transaction['items'], subtotal: 5500, total: 5500, payments: [{ method: 'Cash', amount: 5500 }],
        });
        const scrap = () => read<ScrapItem>('scrapInventory').filter(s => s.sourceTransactionId === sale.id);
        assert.equal(scrap().length, 1);
        assert.equal((await post('/api/commands/transactions/delete', admin, { transactionId: sale.id })).status, 200);
        const auditId = app.db.listAuditLogs(20, 0).find(e => e.action === 'DELETE' && e.entity_id === sale.id)!.id;
        assert.equal((await run('restore-snapshot', { auditId }, admin)).status, 200);
        assert.equal(scrap().length, 1);
    });

    it('refuses a workflow that touches a closed period', async () => {
        const sale = await sell({ id: 'INV-5', serialNumber: 'SN-5' }, { date: '2026-04-15T10:00:00.000Z' });
        const quote = await sell({ id: 'INV-7', serialNumber: 'SN-7' }, { date: '2026-04-15T10:00:00.000Z', status: 'Quotation', payments: [] });
        const closed = await post('/api/closes', admin, {
            periodType: 'monthly', year: 2026, month: 4,
            snapshot: { revenue: 0, expenses: 0, grossProfit: 0, netProfit: 0, transactionCount: 1 },
        });
        assert.equal(closed.status, 201, closed.text);
        const res = await run('cancel-transaction', { transactionId: sale.id, reason: 'Late' });
        assert.equal(res.status, 423, res.text);
        assert.equal(stockOf('INV-5'), 0);

        // A quote from the closed month can still become a bill, but only a new one.
        const convert = (date: string) => post('/api/checkout', staff, {
            convertFromQuotationId: quote.id,
            transaction: { ...quote, id: undefined, date, status: 'Paid', payments: [{ method: 'Cash', amount: 6000 }] },
        });
        assert.equal((await convert('2026-04-20T10:00:00.000Z')).status, 423);
        const converted = await convert('2026-05-02T10:00:00.000Z');
        assert.equal(converted.status, 201, converted.text);
        assert.equal(stockOf('INV-7'), 0);
        assert.equal(read<Transaction>('transactions').find(t => t.id === quote.id)?.status, 'Converted');
    });

    it('removes service job and customer details that an edit clears', async () => {
        const job = await run('add-service-job', {
            job: { customerName: 'Ravi', customerPhone: '9876500000', vehicleDetails: '', issueDescription: 'Weak', priority: 'Medium', chargeAmount: 500 },
        });
        assert.equal(job.status, 200, job.text);
        const { id } = job.json.serviceJob ?? job.json.job;
        const jobPath = `/api/ops/service-jobs/${id}`;
        await app.request(jobPath, { method: 'PATCH', token: staff, body: { chargeAmount: 500 } });
        const cleared = await app.request(jobPath, { method: 'PATCH', token: staff, body: { chargeAmount: null } });
        assert.equal(cleared.json.serviceJob.chargeAmount, undefined);
        assert.equal(cleared.json.serviceJob.customerName, 'Ravi');

        const created = await post('/api/ops/customers', staff, { name: 'Leela', phone: '9876511111', gstin: '29ABCDE1234F1Z5' });
        const customer = await app.request(`/api/ops/customers/${created.json.customer.id}`, { method: 'PATCH', token: staff, body: { gstin: null } });
        assert.equal(customer.json.customer.gstin, undefined);
        assert.equal(customer.json.customer.name, 'Leela');
    });

    it('adds, edits and tombstones customers, keeping the directory shape', async () => {
        const created = await post('/api/ops/customers', staff, { name: ' Meera ', phone: '98765 43210', gstin: '29abcde1234f1z5' });
        assert.equal(created.status, 201, created.text);
        const { id } = created.json.customer;
        assert.equal(created.json.customer.name, 'Meera');
        assert.equal(created.json.customer.gstin, '29ABCDE1234F1Z5');
        const patched = await app.request(`/api/ops/customers/${id}`, { method: 'PATCH', token: staff, body: { address: 'Main Road' } });
        assert.equal(patched.json.customer.address, 'Main Road');
        assert.equal((await app.request(`/api/ops/customers/${id}`, { method: 'DELETE', token: staff })).status, 200);
        const stored = read<Record<string, unknown>>('customers').find(c => c.id === id)!;
        assert.ok(stored.deletedAt);
        assert.equal(stored.address, undefined);
        assert.equal((await app.request(`/api/ops/customers/${id}`, { method: 'PATCH', token: staff, body: { name: 'x' } })).status, 404);
    });
});
