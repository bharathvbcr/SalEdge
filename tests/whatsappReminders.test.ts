import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildWhatsAppUrl,
    DEFAULT_WHATSAPP_TEMPLATES,
    mergeWhatsAppTemplates,
    normalizeIndianPhone,
    renderWhatsAppTemplate,
} from '../utils/whatsappShare.ts';
import { computeTransactionBalanceDue } from '../utils/transactionStatus.ts';
import { buildUpiPayLink } from '../utils/upiQr.ts';
import {
    appendReminderLog,
    buildCustomerKey,
    computeCustomerOverdueMeta,
    formatRelativeReminderTime,
    getLatestReminderForCustomer,
    getLatestReminderForTransaction,
    isWithinCooldown,
    MAX_REMINDER_LOGS,
    pruneReminderLogs,
} from '../utils/reminderLogs.ts';
import { computeCustomerStatement } from '../utils/partyLedger.ts';
import { escapeHtml } from '../utils/escapeHtml.ts';
import { hasUnsupportedPdfText } from '../utils/invoiceTemplate.ts';
import { ReminderLog, Transaction } from '../types.ts';

test('normalizeIndianPhone: normalizes Indian phone formats without duplicating 91', () => {
    assert.equal(normalizeIndianPhone('9876543210'), '919876543210');
    assert.equal(normalizeIndianPhone('+91 98765-43210'), '919876543210');
    assert.equal(normalizeIndianPhone('919876543210'), '919876543210');
    assert.equal(normalizeIndianPhone('09876543210'), '919876543210');
    assert.equal(normalizeIndianPhone('0091 98765 43210'), '919876543210');
    assert.equal(normalizeIndianPhone('91919876543210'), '919876543210');
    assert.equal(normalizeIndianPhone('12345'), '');
    assert.equal(normalizeIndianPhone(''), '');
    assert.equal(normalizeIndianPhone(undefined), '');
});

test('buildUpiPayLink: builds valid UPI URI for dues and never for quotations', () => {
    const link = buildUpiPayLink({
        upiId: 'ushatraders@upi',
        payeeName: 'Usha Traders',
        amount: 2450.5,
        note: 'Invoice INV-101',
        isQuotation: false,
    });
    assert.ok(link.startsWith('upi://pay?'));
    assert.ok(link.includes('pa=ushatraders@upi'));
    assert.ok(link.includes('pn=Usha%20Traders'));
    assert.ok(link.includes('am=2450.50'));
    assert.ok(link.includes('cu=INR'));
    assert.ok(link.includes('tn=Invoice%20INV-101'));

    // Quotations must NEVER include upi://pay links
    const quoteLink = buildUpiPayLink({
        upiId: 'ushatraders@upi',
        payeeName: 'Usha Traders',
        amount: 2450.5,
        note: 'Quote Q-101',
        isQuotation: true,
    });
    assert.equal(quoteLink, '');

    // Missing UPI ID or non-positive amount returns empty string
    assert.equal(buildUpiPayLink({ upiId: '', payeeName: 'Shop', amount: 100 }), '');
    assert.equal(buildUpiPayLink({ upiId: 'shop@upi', payeeName: 'Shop', amount: 0 }), '');
    assert.equal(buildUpiPayLink({ upiId: 'shop@upi', payeeName: 'Shop', amount: -50 }), '');
});

test('mergeWhatsAppTemplates: gracefully merges missing fields for schema migration', () => {
    const mergedEmpty = mergeWhatsAppTemplates(undefined);
    assert.equal(mergedEmpty.preset, 'english');
    assert.equal(mergedEmpty.invoice, DEFAULT_WHATSAPP_TEMPLATES.english.invoice);
    assert.equal(mergedEmpty.paymentReminder, DEFAULT_WHATSAPP_TEMPLATES.english.paymentReminder);

    const mergedPartial = mergeWhatsAppTemplates({
        preset: 'hinglish',
        paymentReminder: 'Custom Hinglish reminder for {customerName}: {amountDue}',
    });
    assert.equal(mergedPartial.preset, 'hinglish');
    assert.equal(mergedPartial.paymentReminder, 'Custom Hinglish reminder for {customerName}: {amountDue}');
    assert.equal(mergedPartial.invoice, DEFAULT_WHATSAPP_TEMPLATES.hinglish.invoice);
    assert.equal(mergedPartial.quotation, DEFAULT_WHATSAPP_TEMPLATES.hinglish.quotation);
    assert.equal(mergedPartial.ledgerStatement, DEFAULT_WHATSAPP_TEMPLATES.hinglish.ledgerStatement);
    assert.equal(mergedPartial.serviceReceipt, DEFAULT_WHATSAPP_TEMPLATES.hinglish.serviceReceipt);
});

test('renderWhatsAppTemplate: substitutes placeholders and strips empty optional UPI lines', () => {
    const withUpi = renderWhatsAppTemplate(DEFAULT_WHATSAPP_TEMPLATES.english.paymentReminder, {
        customerName: 'Asha Verma',
        shopName: 'Usha Traders',
        invoiceNumber: 'INV-42',
        overdueDays: '7 days overdue',
        amountDue: '₹1,500.00',
        upiLink: 'upi://pay?pa=usha@upi&pn=Usha&am=1500.00&cu=INR',
    });
    assert.ok(withUpi.includes('Asha Verma'));
    assert.ok(withUpi.includes('INV-42'));
    assert.ok(withUpi.includes('upi://pay?pa=usha@upi'));

    const withoutUpi = renderWhatsAppTemplate(DEFAULT_WHATSAPP_TEMPLATES.english.paymentReminder, {
        customerName: 'Asha Verma',
        shopName: 'Usha Traders',
        invoiceNumber: 'INV-42',
        overdueDays: '7 days overdue',
        amountDue: '₹1,500.00',
        upiLink: '',
    });
    assert.ok(!withoutUpi.includes('Pay via UPI:'));
    assert.ok(!withoutUpi.includes('upi://pay'));

    const url = buildWhatsAppUrl('+91 98765 43210', withUpi);
    assert.ok(url.startsWith('https://wa.me/919876543210?text='));
});

test('reminderLogs: prunes entries older than 180 days and caps at 2000 records', () => {
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    const oldLog: ReminderLog = {
        id: 'REM-OLD',
        customerId: 'alice|9876543210',
        sentAt: new Date(now - 181 * 86400000).toISOString(),
        amountDue: 500,
        channel: 'whatsapp',
        sentByRole: 'staff',
    };
    const recentLog: ReminderLog = {
        id: 'REM-NEW',
        customerId: 'alice|9876543210',
        transactionId: 'TX-1',
        sentAt: new Date(now - 2 * 3600000).toISOString(),
        amountDue: 500,
        channel: 'whatsapp',
        sentByRole: 'admin',
    };

    const pruned = pruneReminderLogs([oldLog, recentLog], now);
    assert.equal(pruned.length, 1);
    assert.equal(pruned[0].id, 'REM-NEW');

    // Cap at MAX_REMINDER_LOGS (2000)
    const manyLogs: ReminderLog[] = Array.from({ length: MAX_REMINDER_LOGS + 25 }, (_, i) => ({
        id: `REM-${i}`,
        customerId: `cust-${i}|9876543210`,
        sentAt: new Date(now - i * 1000).toISOString(),
        amountDue: 100,
        channel: 'whatsapp',
        sentByRole: 'staff',
    }));
    const capped = pruneReminderLogs(manyLogs, now);
    assert.equal(capped.length, MAX_REMINDER_LOGS);
    assert.equal(capped[0].id, 'REM-0');
});

test('reminderLogs: cooldown detection, latest lookup, and relative time formatting', () => {
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    const customerId = buildCustomerKey('  Ravi Kumar ', ' 9876543210 ');
    assert.equal(customerId, 'ravi kumar|9876543210');

    const logs = appendReminderLog(
        [],
        {
            id: 'REM-1',
            customerId,
            transactionId: 'TX-10',
            sentAt: new Date(now - 3 * 3600000).toISOString(),
            amountDue: 1200,
            channel: 'whatsapp',
            sentByRole: 'staff',
        },
        now
    );

    const latestByCustomer = getLatestReminderForCustomer(logs, customerId);
    const latestByTx = getLatestReminderForTransaction(logs, 'TX-10');
    assert.equal(latestByCustomer?.id, 'REM-1');
    assert.equal(latestByTx?.id, 'REM-1');
    assert.equal(isWithinCooldown(latestByCustomer, now), true);
    assert.equal(isWithinCooldown(latestByCustomer, now + 22 * 3600000), false);
    assert.equal(formatRelativeReminderTime(latestByCustomer!.sentAt, now), '3h ago');
});

test('computeCustomerOverdueMeta: identifies oldest unpaid invoice and overdue days', () => {
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    const makeTx = (overrides: Partial<Transaction>): Transaction => ({
        id: 'TX-1',
        firmId: 'FIRM001',
        type: 'Sale',
        date: new Date(now - 20 * 86400000).toISOString(),
        customerName: 'Ravi Kumar',
        customerPhone: '9876543210',
        items: [],
        subtotal: 1000,
        discount: { type: 'fixed', value: 0 },
        taxRegime: 'Regular',
        taxAmount: 0,
        total: 1000,
        payments: [],
        status: 'Due',
        ...overrides,
    });

    const paidTx = makeTx({ id: 'TX-PAID', status: 'Paid', payments: [{ method: 'Cash', amount: 1000 }] });
    const olderDue = makeTx({
        id: 'TX-OLD',
        invoiceNumber: 'INV-10',
        paymentDueDate: new Date(now - 12 * 86400000).toISOString(),
    });
    const newerDue = makeTx({
        id: 'TX-NEW',
        invoiceNumber: 'INV-20',
        paymentDueDate: new Date(now - 4 * 86400000).toISOString(),
        payments: [{ method: 'UPI', amount: 400 }],
    });
    const quoteTx = makeTx({ id: 'TX-Q', status: 'Quotation' });

    assert.equal(computeTransactionBalanceDue(quoteTx), 0);
    assert.equal(computeTransactionBalanceDue(newerDue), 600);

    const meta = computeCustomerOverdueMeta(
        { transactionIds: ['TX-PAID', 'TX-OLD', 'TX-NEW', 'TX-Q'], totalDue: 1600 },
        [paidTx, olderDue, newerDue, quoteTx],
        now
    );
    assert.equal(meta.overdueDays, 12);
    assert.equal(meta.oldestDueTransactionId, 'TX-OLD');
    assert.equal(meta.oldestInvoiceNumber, 'INV-10');
    assert.equal(meta.dueInvoiceCount, 2);
});

test('computeCustomerStatement: quotations are not debt and refunded returns net to zero', () => {
    const bill = (overrides: Partial<Transaction>): Transaction => ({
        id: 'S', firmId: 'F', type: 'Sale', date: '2026-01-01T00:00:00.000Z', customerName: 'Ravi', customerPhone: '9876543210',
        items: [], subtotal: 1000, discount: { type: 'fixed', value: 0 }, taxRegime: 'Regular', taxAmount: 0, total: 1000,
        payments: [{ method: 'Cash', amount: 1000 }], status: 'Paid', ...overrides,
    });
    const { entries: statement } = computeCustomerStatement({ customerId: 'ravi|9876543210', paymentVouchers: [], transactions: [
        bill({ id: 'S1' }),
        bill({ id: 'Q1', status: 'Quotation', payments: [] }),
        bill({ id: 'R1', type: 'Return', date: '2026-01-02T00:00:00.000Z' }),
    ] });
    assert.equal(statement.length, 4);
    assert.equal(statement.at(-1)!.balance, 0);
});

test('escapeHtml neutralises markup in customer-entered text', () => {
    assert.equal(escapeHtml('<img src=x onerror="a()">'), '&lt;img src=x onerror=&quot;a()&quot;&gt;');
});

test('hasUnsupportedPdfText flags Indic text the vector fonts cannot draw', () => {
    assert.equal(hasUnsupportedPdfText({ name: 'Ravi – ₹500' }), false);
    assert.equal(hasUnsupportedPdfText({ name: 'रवि' }), true);
});
