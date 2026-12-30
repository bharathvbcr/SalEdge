import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateChargeAmount, validateServiceJobEdit } from '../utils/serviceJobValidation.ts';

describe('validateChargeAmount', () => {
    it('accepts zero for free warranty work', () => {
        assert.deepEqual(validateChargeAmount(0, { required: true }), { valid: true, value: 0 });
        assert.deepEqual(validateChargeAmount('0', { required: true }), { valid: true, value: 0 });
        assert.deepEqual(validateChargeAmount(' 0.00 ', { required: true }), { valid: true, value: 0 });
    });

    it('accepts positive integers and decimals', () => {
        assert.deepEqual(validateChargeAmount(500, { required: true }), { valid: true, value: 500 });
        assert.deepEqual(validateChargeAmount('250.5', { required: true }), { valid: true, value: 250.5 });
    });

    it('rejects negative charge values', () => {
        const negNum = validateChargeAmount(-1, { required: true });
        assert.equal(negNum.valid, false);
        assert.match(negNum.error ?? '', /negative/i);

        const negStr = validateChargeAmount('-50', { required: false });
        assert.equal(negStr.valid, false);
        assert.match(negStr.error ?? '', /negative/i);

        const negDecimal = validateChargeAmount(-0.01, { required: true });
        assert.equal(negDecimal.valid, false);
    });

    it('rejects non-numeric and non-finite inputs', () => {
        for (const bad of ['abc', '12px', NaN, Infinity, -Infinity]) {
            const res = validateChargeAmount(bad as any, { required: true });
            assert.equal(res.valid, false, `Expected ${String(bad)} to be invalid`);
            assert.match(res.error ?? '', /valid number/i);
        }
    });

    it('handles empty inputs based on required option', () => {
        assert.deepEqual(validateChargeAmount('', { required: false }), { valid: true, value: undefined });
        assert.deepEqual(validateChargeAmount('   ', { required: false }), { valid: true, value: undefined });
        assert.deepEqual(validateChargeAmount(undefined, { required: false }), { valid: true, value: undefined });

        const reqEmpty = validateChargeAmount('', { required: true });
        assert.equal(reqEmpty.valid, false);
        assert.match(reqEmpty.error ?? '', /required/i);

        const reqWhitespace = validateChargeAmount('   ', { required: true });
        assert.equal(reqWhitespace.valid, false);
    });
});

describe('validateServiceJobEdit', () => {
    const validBase = {
        customerName: 'Ramesh Kumar',
        customerPhone: '9876543210',
        issueDescription: 'Battery not holding charge',
        chargeAmount: '350',
    };

    it('accepts a valid job payload with positive, zero, or empty charge', () => {
        const resPositive = validateServiceJobEdit(validBase);
        assert.equal(resPositive.valid, true);
        assert.deepEqual(resPositive.errors, {});
        assert.equal(resPositive.parsedChargeAmount, 350);

        const resZero = validateServiceJobEdit({ ...validBase, chargeAmount: '0' });
        assert.equal(resZero.valid, true);
        assert.equal(resZero.parsedChargeAmount, 0);

        const resEmptyCharge = validateServiceJobEdit({ ...validBase, chargeAmount: '' });
        assert.equal(resEmptyCharge.valid, true);
        assert.equal(resEmptyCharge.parsedChargeAmount, undefined);
    });

    it('rejects missing or whitespace-only required fields', () => {
        const res = validateServiceJobEdit({
            customerName: '   ',
            customerPhone: '',
            issueDescription: '\t\n',
            chargeAmount: '100',
        });
        assert.equal(res.valid, false);
        assert.ok(res.errors.customerName);
        assert.ok(res.errors.customerPhone);
        assert.ok(res.errors.issueDescription);
        assert.equal(res.errors.chargeAmount, undefined);
    });

    it('rejects negative and non-numeric charges in edit form', () => {
        const resNeg = validateServiceJobEdit({ ...validBase, chargeAmount: '-10' });
        assert.equal(resNeg.valid, false);
        assert.ok(resNeg.errors.chargeAmount);

        const resNan = validateServiceJobEdit({ ...validBase, chargeAmount: 'free' });
        assert.equal(resNan.valid, false);
        assert.ok(resNan.errors.chargeAmount);
    });
});
