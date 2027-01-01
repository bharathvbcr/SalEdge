import React, { useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useAppData } from '../context/AppDataContext.tsx';
import { useConfig } from '../context/ConfigContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { useTerminology } from '../context/TerminologyContext.tsx';
import { FormField, FormInput, FormTextarea } from './FormField.tsx';
import { Modal, ModalCloseButton } from './Modal.tsx';
import { ConfirmationModal } from './ConfirmationModal.tsx';
import { IconCalendar, IconLock } from './icons.tsx';
import { computeDayBook, computePeriodSummary } from '../utils/periodSummary.ts';
import { toDateKey } from '../utils/reportPeriods.ts';
import { dailyCloseSchema, DailyCloseFormValues } from '../utils/formSchemas.ts';

const ReportMetric: React.FC<{ label: string; value: string; subvalue?: string; colorClass?: string }> = ({
    label,
    value,
    subvalue,
    colorClass = 'text-text-primary',
}) => (
    <div className="bg-bg-tertiary p-4 rounded-lg">
        <p className="text-sm text-text-muted">{label}</p>
        <p className={`text-2xl font-bold ${colorClass}`}>{value}</p>
        {subvalue && <p className="text-xs text-text-secondary">{subvalue}</p>}
    </div>
);

type DailyCloseSectionProps = {
    firmFilter: string;
};

export const DailyCloseSection: React.FC<DailyCloseSectionProps> = ({ firmFilter }) => {
    const { transactions, expenses, purchases, paymentVouchers, dailyCloses, saveDailyClose, reopenDailyClose } = useAppData();
    const { defaultFirm } = useConfig();
    const { userRole } = useAuth();
    const { t } = useTerminology();
    const currency = defaultFirm?.financials.currencySymbol || '₹';

    const todayKey = toDateKey(new Date());
    const [closeDate, setCloseDate] = useState(todayKey);
    const [showConfirm, setShowConfirm] = useState(false);
    const [showReopenConfirm, setShowReopenConfirm] = useState(false);

    const {
        register,
        handleSubmit,
        watch,
        reset,
        formState: { errors, isDirty },
    } = useForm<DailyCloseFormValues>({
        resolver: zodResolver(dailyCloseSchema),
        mode: 'onBlur',
        defaultValues: {
            countedCash: '',
            countedUpi: '',
            countedCard: '',
            notes: '',
        },
    });

    const countedUpi = watch('countedUpi');
    const countedCard = watch('countedCard');

    const dayBook = useMemo(
        () => computeDayBook(transactions, expenses, closeDate, firmFilter, paymentVouchers, purchases),
        [transactions, expenses, closeDate, firmFilter, paymentVouchers, purchases]
    );

    const existingClose = useMemo(
        () => dailyCloses.find(c => c.date === closeDate && (c.firmId || 'all') === (firmFilter === 'all' ? 'all' : firmFilter)),
        [dailyCloses, closeDate, firmFilter]
    );

    // Sub-paise float residue must not read as a shortage.
    const isSettled = (v: number) => Math.abs(v) <= 0.01;

    const upiCountedForVariance = showConfirm
        ? (countedUpi ? Number(countedUpi) : dayBook.upiIn)
        : (existingClose?.countedUpi ?? dayBook.upiIn);
    const cardCountedForVariance = showConfirm
        ? (countedCard ? Number(countedCard) : dayBook.cardIn)
        : (existingClose?.countedCard ?? dayBook.cardIn);
    const upiVariance = Math.round((upiCountedForVariance - dayBook.upiIn) * 100) / 100;
    const cardVariance = Math.round((cardCountedForVariance - dayBook.cardIn) * 100) / 100;

    const isClosed = Boolean(existingClose);

    const onValidClose = async (values: DailyCloseFormValues) => {
        const cash = Number(values.countedCash);

        const dayTxns = transactions.filter(t => {
            const inDay = t.date.startsWith(closeDate);
            const inFirm = firmFilter === 'all' || t.firmId === firmFilter;
            return inDay && inFirm;
        });
        const dayExps = expenses.filter(e => e.date.startsWith(closeDate));
        const snapshot = computePeriodSummary(dayTxns, dayExps);

        const saved = await saveDailyClose({
            date: closeDate,
            firmId: firmFilter === 'all' ? undefined : firmFilter,
            expectedCash: dayBook.expectedCash,
            countedCash: cash,
            countedUpi: values.countedUpi ? Number(values.countedUpi) : undefined,
            countedCard: values.countedCard ? Number(values.countedCard) : undefined,
            variance: cash - dayBook.expectedCash,
            notes: values.notes.trim() || undefined,
            snapshot,
        });

        if (!saved) return;
        setShowConfirm(false);
        reset({ countedCash: '', countedUpi: '', countedCard: '', notes: '' });
    };

    const openCloseForm = () => {
        if (existingClose) {
            reset({
                countedCash: String(existingClose.countedCash),
                countedUpi: existingClose.countedUpi != null ? String(existingClose.countedUpi) : '',
                countedCard: existingClose.countedCard != null ? String(existingClose.countedCard) : '',
                notes: existingClose.notes || '',
            });
        } else {
            reset({
                countedCash: String(Math.max(0, Math.round(dayBook.expectedCash))),
                countedUpi: dayBook.upiIn ? String(Math.round(dayBook.upiIn)) : '',
                countedCard: dayBook.cardIn ? String(Math.round(dayBook.cardIn)) : '',
                notes: '',
            });
        }
        setShowConfirm(true);
    };

    const recentCloses = useMemo(
        () => [...dailyCloses].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 10),
        [dailyCloses]
    );

    return (
        <div className="card-section-padded">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <h3 className="text-lg font-bold text-text-primary flex items-center gap-2">
                    <IconCalendar /> Daily Close
                    {isClosed && (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-1 rounded-full bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
                            <IconLock className="h-3 w-3" /> Day Closed
                        </span>
                    )}
                </h3>
                <div className="flex items-center gap-2">
                    <input
                        type="date"
                        value={closeDate}
                        onChange={e => setCloseDate(e.target.value)}
                        className="form-input text-sm py-2 w-auto"
                    />
                    {isClosed ? (
                        <>
                            {userRole === 'admin' && (
                                <>
                                    <button type="button" onClick={openCloseForm} className="btn-secondary text-sm">
                                        Edit Close
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setShowReopenConfirm(true)}
                                        className="btn-secondary text-sm text-amber-600 border-amber-200"
                                    >
                                        Reopen Day
                                    </button>
                                </>
                            )}
                        </>
                    ) : (
                        <button type="button" onClick={openCloseForm} className="btn-primary text-sm">
                            Close Day
                        </button>
                    )}
                </div>
            </div>

            <p className="text-xs text-text-muted mb-4">
                {t('dailyCloseFormula')}
            </p>

            <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-6">
                <ReportMetric label="Cash In" value={`${currency}${dayBook.cashIn.toLocaleString('en-IN')}`} colorClass="text-green-600" />
                <ReportMetric label="UPI In" value={`${currency}${dayBook.upiIn.toLocaleString('en-IN')}`} colorClass="text-blue-600"
                    subvalue={!isSettled(upiVariance) ? `Counted differs by ${currency}${upiVariance.toFixed(2)}` : undefined} />
                <ReportMetric label="Card In" value={`${currency}${dayBook.cardIn.toLocaleString('en-IN')}`} colorClass="text-purple-600"
                    subvalue={!isSettled(cardVariance) ? `Counted differs by ${currency}${cardVariance.toFixed(2)}` : undefined} />
                <ReportMetric label="Cash Expenses" value={`${currency}${dayBook.cashExpenses.toLocaleString('en-IN')}`} colorClass="text-red-500" />
                <ReportMetric
                    label="Expected Cash"
                    value={`${currency}${dayBook.expectedCash.toLocaleString('en-IN')}`}
                    subvalue={isClosed ? `Counted: ${currency}${existingClose!.countedCash.toLocaleString('en-IN')}` : undefined}
                    colorClass="text-yellow-600"
                />
            </div>

            {isClosed && existingClose && (
                <div className="mb-6 p-3 rounded-lg bg-green-50 dark:bg-green-900/10 border border-green-200 dark:border-green-800 text-sm">
                    <p className="font-semibold text-text-primary">
                        Closed {new Date(existingClose.closedAt).toLocaleString('en-IN')}
                    </p>
                    <p className="text-text-secondary mt-1">
                        Variance:{' '}
                        <span className={isSettled(existingClose.variance) ? 'text-green-600' : existingClose.variance > 0 ? 'text-blue-600' : 'text-red-600'}>
                            {existingClose.variance >= 0 ? '+' : ''}
                            {currency}{existingClose.variance.toLocaleString('en-IN')}
                        </span>
                        {existingClose.notes ? ` • ${existingClose.notes}` : ''}
                    </p>
                </div>
            )}

            {recentCloses.length > 0 && (
                <div>
                    <h4 className="font-semibold text-text-primary mb-2 text-sm">Recent Daily Closes</h4>
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm text-left">
                            <thead className="bg-bg-tertiary text-text-muted font-semibold">
                                <tr>
                                    <th className="p-2">Date</th>
                                    <th className="p-2 text-right">Expected</th>
                                    <th className="p-2 text-right">Counted</th>
                                    <th className="p-2 text-right">Variance</th>
                                    <th className="p-2">Notes</th>
                                </tr>
                            </thead>
                            <tbody>
                                {recentCloses.map(row => (
                                    <tr key={row.id} className="border-b border-border-color">
                                        <td className="p-2">
                                            {new Date(row.date).toLocaleDateString('en-IN')}
                                            <span className="ml-2 text-xs text-green-600">Closed</span>
                                        </td>
                                        <td className="p-2 text-right">{currency}{row.expectedCash.toLocaleString('en-IN')}</td>
                                        <td className="p-2 text-right">{currency}{row.countedCash.toLocaleString('en-IN')}</td>
                                        <td className={`p-2 text-right font-medium ${Math.abs(row.variance) <= 0.01 ? 'text-green-600' : row.variance > 0 ? 'text-blue-600' : 'text-red-600'}`}>
                                            {row.variance >= 0 ? '+' : ''}{currency}{row.variance.toLocaleString('en-IN')}
                                        </td>
                                        <td className="p-2 text-text-muted truncate max-w-[160px]">{row.notes || '—'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {showConfirm && (
                <Modal
                    onClose={() => setShowConfirm(false)}
                    ariaLabel="Daily close"
                    size="md"
                    isDirty={isDirty}
                    dirtyTitle="Discard Daily Close Entry?"
                    dirtyMessage="You have entered cash or register counts. Closing will discard them."
                >
                    <form onSubmit={handleSubmit(onValidClose)} className="p-6" noValidate>
                        <h3 className="text-lg font-bold text-text-primary mb-1">
                            {isClosed ? 'Update Daily Close' : 'Close Day'}
                        </h3>
                        <p className="text-sm text-text-muted mb-4">
                            {new Date(closeDate).toLocaleDateString('en-IN')} • Expected cash: {currency}{dayBook.expectedCash.toLocaleString('en-IN')}
                        </p>
                        <div className="space-y-3">
                            <FormField label="Counted Cash" required htmlFor="counted-cash" error={errors.countedCash?.message}>
                                <FormInput
                                    type="number"
                                    {...register('countedCash')}
                                    className="form-input"
                                    min={0}
                                    step="0.01"
                                />
                            </FormField>
                            <FormField label="Counted UPI (optional)" htmlFor="counted-upi" error={errors.countedUpi?.message}>
                                <FormInput
                                    type="number"
                                    {...register('countedUpi')}
                                    className="form-input"
                                    min={0}
                                    step="0.01"
                                />
                            </FormField>
                            <FormField label="Counted Card (optional)" htmlFor="counted-card" error={errors.countedCard?.message}>
                                <FormInput
                                    type="number"
                                    {...register('countedCard')}
                                    className="form-input"
                                    min={0}
                                    step="0.01"
                                />
                            </FormField>
                            <FormField label="Notes (optional)" htmlFor="close-notes" error={errors.notes?.message}>
                                <FormTextarea
                                    {...register('notes')}
                                    className="form-input min-h-[72px]"
                                    rows={2}
                                />
                            </FormField>
                        </div>
                        <div className="flex justify-end gap-2 mt-6">
                            <ModalCloseButton onFallbackClose={() => setShowConfirm(false)} className="btn-secondary">
                                Cancel
                            </ModalCloseButton>
                            <button type="submit" className="btn-primary">
                                {isClosed ? 'Update Close' : 'Confirm Close'}
                            </button>
                        </div>
                    </form>
                </Modal>
            )}

            {showReopenConfirm && (
                <ConfirmationModal
                    title="Reopen Closed Day"
                    message={`Are you sure you want to reopen the daily close for ${new Date(closeDate).toLocaleDateString('en-IN')}? The saved close snapshot will be removed.`}
                    confirmText="Reopen Day"
                    onConfirm={async () => {
                        await reopenDailyClose(closeDate, firmFilter === 'all' ? undefined : firmFilter);
                        setShowReopenConfirm(false);
                    }}
                    onCancel={() => setShowReopenConfirm(false)}
                />
            )}
        </div>
    );
};
