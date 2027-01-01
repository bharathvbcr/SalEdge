import React, { useState, useMemo } from 'react';
import {
    PaymentMethod,
    ServiceJob,
    StandbyBatteryCondition,
} from '../types.ts';
import { StandbyReturnInput } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { Modal, ModalHeader, ModalFooter, ModalCloseButton } from './Modal.tsx';
import {
    calculateStandbyRentalDays,
    calculateStandbySettlement,
} from '../utils/standbyPool.ts';

interface StandbyReturnModalProps {
    job: ServiceJob;
    /** Settling is the first step of delivery; billing follows. */
    continuesToDelivery?: boolean;
    onConfirm: (input: StandbyReturnInput) => void;
    onClose: () => void;
}

export const StandbyReturnModal: React.FC<StandbyReturnModalProps> = ({
    job,
    continuesToDelivery = false,
    onConfirm,
    onClose,
}) => {
    const { defaultFirm } = useConfig();
    const currency = defaultFirm?.financials.currencySymbol || '₹';
    const loaner = job.standbyLoaner!;

    const daysOut = useMemo(
        () => calculateStandbyRentalDays(loaner.checkoutDate, new Date()),
        [loaner.checkoutDate]
    );
    const defaultRentalFee = daysOut * (loaner.dailyRentalRate || 0);

    const [returnCondition, setReturnCondition] = useState<StandbyBatteryCondition>('Good');
    const [postReturnPoolStatus, setPostReturnPoolStatus] = useState<'Available' | 'Maintenance' | 'Retired'>('Available');
    const [forfeitDeposit, setForfeitDeposit] = useState(false);
    const [rentalFee, setRentalFee] = useState(String(defaultRentalFee));
    const [damageDeduction, setDamageDeduction] = useState('0');
    const [applyDepositToService, setApplyDepositToService] = useState(false);
    const [refundPaymentMethod, setRefundPaymentMethod] = useState<PaymentMethod>(loaner.depositPaymentMethod || 'Cash');
    const [balancePaymentMethod, setBalancePaymentMethod] = useState<NonNullable<StandbyReturnInput['balancePaymentMethod']>>('Cash');
    const [forfeitureReason, setForfeitureReason] = useState('');

    const isDirty = useMemo(() => {
        return (
            returnCondition !== 'Good' ||
            postReturnPoolStatus !== 'Available' ||
            forfeitDeposit !== false ||
            rentalFee !== String(defaultRentalFee) ||
            damageDeduction !== '0' ||
            applyDepositToService !== false ||
            refundPaymentMethod !== (loaner.depositPaymentMethod || 'Cash') ||
            balancePaymentMethod !== 'Cash' ||
            forfeitureReason.trim().length > 0
        );
    }, [
        returnCondition,
        postReturnPoolStatus,
        forfeitDeposit,
        rentalFee,
        defaultRentalFee,
        damageDeduction,
        applyDepositToService,
        refundPaymentMethod,
        loaner.depositPaymentMethod,
        balancePaymentMethod,
        forfeitureReason,
    ]);

    const settlement = useMemo(
        () =>
            calculateStandbySettlement({
                depositAmount: loaner.depositAmount,
                serviceCharge: job.chargeAmount ?? 0,
                rentalFee: Number(rentalFee) || 0,
                damageDeduction: Number(damageDeduction) || 0,
                applyDepositToService,
                forfeitDeposit,
            }),
        [loaner.depositAmount, job.chargeAmount, rentalFee, damageDeduction, applyDepositToService, forfeitDeposit]
    );

    const handleConditionChange = (cond: StandbyBatteryCondition) => {
        setReturnCondition(cond);
        if (cond === 'Damaged' && postReturnPoolStatus === 'Available') {
            setPostReturnPoolStatus('Maintenance');
        }
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        onConfirm({
            jobId: job.id,
            returnCondition,
            postReturnPoolStatus,
            rentalFeeCharged: Math.max(0, Number(rentalFee) || 0),
            damageDeduction: Math.max(0, Number(damageDeduction) || 0),
            applyDepositToService,
            forfeitDeposit,
            refundPaymentMethod,
            balancePaymentMethod,
            forfeitureReason: forfeitDeposit ? forfeitureReason : undefined,
        });
    };

    return (
        <Modal
            onClose={onClose}
            size="lg"
            ariaLabel="Standby Battery Return & Deposit Settlement"
            isDirty={isDirty}
            dirtyTitle="Discard Standby Settlement?"
            dirtyMessage="You have modified standby battery return and deposit settlement details. Closing will discard them."
        >
            <ModalHeader
                title={continuesToDelivery ? 'Return Standby & Settle Deposit for Delivery' : 'Return Standby Battery & Settle Deposit'}
                onClose={onClose}
            />
            <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[75vh] overflow-y-auto">
                {/* Unit & Checkout Summary */}
                <div className="p-3.5 rounded-lg bg-status-blue-bg border border-status-blue-text/20 flex flex-wrap justify-between gap-2 text-sm">
                    <div>
                        <p className="text-xs font-semibold uppercase text-status-blue-text">Standby Battery</p>
                        <p className="font-bold text-text-primary">{loaner.label} · <span className="font-mono">{loaner.serialNumber}</span></p>
                        <p className="text-xs text-text-secondary">
                            Checked out {new Date(loaner.checkoutDate).toLocaleDateString()} ({daysOut} day{daysOut === 1 ? '' : 's'})
                            {loaner.dailyRentalRate > 0 ? ` · Rate ${currency}${loaner.dailyRentalRate}/day` : ''}
                        </p>
                    </div>
                    <div className="text-right">
                        <p className="text-xs text-text-muted">Deposit Held ({loaner.depositPaymentMethod})</p>
                        <p className="text-lg font-bold text-text-primary font-mono">{currency}{loaner.depositAmount.toLocaleString('en-IN')}</p>
                    </div>
                </div>

                {/* Settlement Mode */}
                <div className="grid grid-cols-2 gap-2">
                    <button
                        type="button"
                        onClick={() => setForfeitDeposit(false)}
                        className={`p-2.5 rounded-lg border text-sm font-semibold transition-colors ${
                            !forfeitDeposit
                                ? 'bg-status-green-bg text-status-green-text border-positive'
                                : 'bg-bg-secondary text-text-secondary border-border-color'
                        }`}
                    >
                        Return & Settle Deposit
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setForfeitDeposit(true);
                            setPostReturnPoolStatus('Retired');
                        }}
                        className={`p-2.5 rounded-lg border text-sm font-semibold transition-colors ${
                            forfeitDeposit
                                ? 'bg-status-red-bg text-status-red-text border-negative'
                                : 'bg-bg-secondary text-text-secondary border-border-color'
                        }`}
                    >
                        Forfeit Deposit (Lost / Damaged)
                    </button>
                </div>

                {/* Inspection & Pool Status */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="form-group">
                        <label>Returned Condition</label>
                        <select
                            value={returnCondition}
                            onChange={e => handleConditionChange(e.target.value as StandbyBatteryCondition)}
                        >
                            <option value="Good">Good</option>
                            <option value="Fair">Fair</option>
                            <option value="Weak">Weak</option>
                            <option value="Damaged">Damaged</option>
                        </select>
                    </div>
                    <div className="form-group">
                        <label>Post-Return Pool Status</label>
                        <select
                            value={postReturnPoolStatus}
                            onChange={e => setPostReturnPoolStatus(e.target.value as 'Available' | 'Maintenance' | 'Retired')}
                        >
                            <option value="Available">Available (Ready to lend)</option>
                            <option value="Maintenance">Maintenance (Needs recharge/repair)</option>
                            <option value="Retired">Retired (Lost / Beyond repair)</option>
                        </select>
                    </div>
                </div>

                {/* Financial Deductions & Refund Controls */}
                {!forfeitDeposit ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div className="form-group">
                            <label>Accrued Rental Fee ({currency})</label>
                            <input
                                type="number"
                                min="0"
                                step="1"
                                value={rentalFee}
                                onChange={e => setRentalFee(e.target.value)}
                            />
                        </div>
                        <div className="form-group">
                            <label>Damage / Other Deduction ({currency})</label>
                            <input
                                type="number"
                                min="0"
                                step="1"
                                value={damageDeduction}
                                onChange={e => setDamageDeduction(e.target.value)}
                            />
                        </div>
                        {!job.transactionId && (job.chargeAmount ?? 0) > 0 && loaner.depositAmount > 0 && (
                            <div className="sm:col-span-2 flex items-center gap-2">
                                <input
                                    type="checkbox"
                                    id="applyDepositToService"
                                    checked={applyDepositToService}
                                    onChange={e => setApplyDepositToService(e.target.checked)}
                                    className="h-4 w-4"
                                />
                                <label htmlFor="applyDepositToService" className="text-sm font-medium text-text-primary cursor-pointer">
                                    Apply remaining deposit toward service charge ({currency}{(job.chargeAmount ?? 0).toLocaleString('en-IN')})
                                </label>
                            </div>
                        )}
                        {settlement.standbyBalanceDue > 0 && (
                            <div className="form-group sm:col-span-2">
                                <label>Collect {currency}{settlement.standbyBalanceDue.toFixed(2)} beyond the deposit by</label>
                                <select
                                    value={balancePaymentMethod}
                                    onChange={e => setBalancePaymentMethod(e.target.value as typeof balancePaymentMethod)}
                                >
                                    <option value="Cash">Cash</option>
                                    <option value="UPI">UPI</option>
                                    <option value="Card">Card</option>
                                    <option value="Due">Due (Udhaar)</option>
                                </select>
                            </div>
                        )}
                        {settlement.depositRefundedAmount > 0 && (
                            <div className="form-group sm:col-span-2">
                                <label>Refund Payment Method (creates linked Payment voucher)</label>
                                <select
                                    value={refundPaymentMethod}
                                    onChange={e => setRefundPaymentMethod(e.target.value as PaymentMethod)}
                                >
                                    <option value="Cash">Cash</option>
                                    <option value="UPI">UPI</option>
                                    <option value="Card">Card</option>
                                    <option value="Bank Transfer">Bank Transfer</option>
                                </select>
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="form-group">
                        <label>Forfeiture Reason *</label>
                        <input
                            type="text"
                            value={forfeitureReason}
                            onChange={e => setForfeitureReason(e.target.value)}
                            placeholder="e.g. Standby battery not returned / casing cracked"
                            required
                        />
                    </div>
                )}

                {/* Settlement Summary */}
                <div className="p-4 rounded-xl bg-bg-tertiary border border-border-color space-y-1.5 text-sm">
                    <p className="text-xs font-bold uppercase text-text-muted mb-2">Settlement Breakdown</p>
                    <div className="flex justify-between">
                        <span>Service Charge</span>
                        <span className="font-mono">{currency}{(job.chargeAmount ?? 0).toFixed(2)}</span>
                    </div>
                    {settlement.rentalFeeCharged > 0 && (
                        <div className="flex justify-between">
                            <span>Standby Rental Fee</span>
                            <span className="font-mono">{currency}{settlement.rentalFeeCharged.toFixed(2)}</span>
                        </div>
                    )}
                    {settlement.damageDeduction > 0 && (
                        <div className="flex justify-between">
                            <span>Damage Deduction</span>
                            <span className="font-mono">{currency}{settlement.damageDeduction.toFixed(2)}</span>
                        </div>
                    )}
                    <div className="flex justify-between text-text-secondary border-t border-border-color pt-1.5 mt-1.5">
                        <span>Security Deposit Held</span>
                        <span className="font-mono">{currency}{settlement.depositAmount.toFixed(2)}</span>
                    </div>
                    {forfeitDeposit ? (
                        <div className="flex justify-between font-bold text-negative">
                            <span>Deposit Forfeited (Retained)</span>
                            <span className="font-mono">{currency}{settlement.forfeitedAmount.toFixed(2)}</span>
                        </div>
                    ) : (
                        <>
                            {settlement.depositAppliedToService > 0 && (
                                <div className="flex justify-between text-positive">
                                    <span>Deposit Kept for Service Charge</span>
                                    <span className="font-mono">-{currency}{settlement.depositAppliedToService.toFixed(2)}</span>
                                </div>
                            )}
                            <div className="flex justify-between font-bold text-text-primary pt-1 border-t border-border-color">
                                <span>Deposit Refund to Customer ({refundPaymentMethod})</span>
                                <span className="font-mono text-positive">{currency}{settlement.depositRefundedAmount.toFixed(2)}</span>
                            </div>
                        </>
                    )}
                </div>

                <ModalFooter>
                    <div className="flex gap-3 ml-auto">
                        <ModalCloseButton onFallbackClose={onClose} className="btn-secondary">Cancel</ModalCloseButton>
                        <button type="submit" className={forfeitDeposit ? 'btn-danger' : 'btn-success'}>
                            {forfeitDeposit
                                ? (continuesToDelivery ? 'Forfeit Deposit & Continue' : 'Confirm Forfeiture')
                                : (continuesToDelivery ? 'Settle Deposit & Continue' : 'Confirm Return & Settle')}
                        </button>
                    </div>
                </ModalFooter>
            </form>
        </Modal>
    );
};
