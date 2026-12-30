import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    hasChargeAmount,
    needsLoanerReturn,
    evaluateDeliveryGuards,
} from '../utils/serviceJobGuards.ts';

describe('hasChargeAmount', () => {
    it('accepts zero-rupee warranty charges and positive finite numbers', () => {
        assert.equal(hasChargeAmount(0), true);
        assert.equal(hasChargeAmount(1), true);
        assert.equal(hasChargeAmount(250), true);
        assert.equal(hasChargeAmount(499.75), true);
    });

    it('rejects missing, negative, non-finite, and non-numeric values', () => {
        assert.equal(hasChargeAmount(undefined), false);
        assert.equal(hasChargeAmount(null), false);
        assert.equal(hasChargeAmount(NaN), false);
        assert.equal(hasChargeAmount(Infinity), false);
        assert.equal(hasChargeAmount(-Infinity), false);
        assert.equal(hasChargeAmount(-1), false);
        assert.equal(hasChargeAmount(-0.01), false);
        assert.equal(hasChargeAmount('0'), false);
        assert.equal(hasChargeAmount('500'), false);
        assert.equal(hasChargeAmount(''), false);
    });
});

describe('needsLoanerReturn', () => {
    it('returns true when a standby battery is issued and not marked Returned', () => {
        assert.equal(
            needsLoanerReturn({ loanerItemDetails: 'Exide 100Ah - SN 123', loanerStatus: 'Given' }),
            true
        );
        assert.equal(
            needsLoanerReturn({ loanerItemDetails: 'Amaron 65Ah', loanerStatus: undefined }),
            true
        );
    });

    it('returns false when the standby battery is marked Returned', () => {
        assert.equal(
            needsLoanerReturn({ loanerItemDetails: 'Exide 100Ah - SN 123', loanerStatus: 'Returned' }),
            false
        );
    });

    it('returns false when no standby battery details are present', () => {
        assert.equal(needsLoanerReturn({ loanerItemDetails: undefined, loanerStatus: 'Given' }), false);
        assert.equal(needsLoanerReturn({ loanerItemDetails: '', loanerStatus: 'Given' }), false);
        assert.equal(needsLoanerReturn({ loanerItemDetails: '   ', loanerStatus: 'Given' }), false);
    });
});

describe('evaluateDeliveryGuards', () => {
    it('blocks delivery when chargeAmount is missing, negative, or NaN', () => {
        assert.deepEqual(
            evaluateDeliveryGuards({ chargeAmount: undefined }),
            { allowed: false, reason: 'missing_charge' }
        );
        assert.deepEqual(
            evaluateDeliveryGuards({ chargeAmount: NaN }),
            { allowed: false, reason: 'missing_charge' }
        );
        assert.deepEqual(
            evaluateDeliveryGuards({ chargeAmount: -50 }),
            { allowed: false, reason: 'missing_charge' }
        );
    });

    it('prioritizes missing_charge over loaner_unreturned when both fail', () => {
        assert.deepEqual(
            evaluateDeliveryGuards({
                chargeAmount: undefined,
                loanerItemDetails: 'Exide 100Ah',
                loanerStatus: 'Given',
            }),
            { allowed: false, reason: 'missing_charge' }
        );
    });

    it('blocks delivery for unreturned standby battery even with valid ₹0 charge', () => {
        assert.deepEqual(
            evaluateDeliveryGuards({
                chargeAmount: 0,
                loanerItemDetails: 'Exide 100Ah',
                loanerStatus: 'Given',
            }),
            { allowed: false, reason: 'loaner_unreturned' }
        );
        assert.deepEqual(
            evaluateDeliveryGuards({
                chargeAmount: 300,
                loanerItemDetails: 'Exide 100Ah',
            }),
            { allowed: false, reason: 'loaner_unreturned' }
        );
    });

    it('allows delivery for ₹0 and positive charges when no loaner is outstanding', () => {
        assert.deepEqual(
            evaluateDeliveryGuards({ chargeAmount: 0 }),
            { allowed: true, reason: 'ready' }
        );
        assert.deepEqual(
            evaluateDeliveryGuards({
                chargeAmount: 0,
                loanerItemDetails: 'Exide 100Ah',
                loanerStatus: 'Returned',
            }),
            { allowed: true, reason: 'ready' }
        );
        assert.deepEqual(
            evaluateDeliveryGuards({
                chargeAmount: 450,
                loanerItemDetails: 'Amaron 65Ah',
                loanerStatus: 'Returned',
            }),
            { allowed: true, reason: 'ready' }
        );
    });
});
