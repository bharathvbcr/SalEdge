import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { announceWrite } from './data.js';
import { PeriodLockedError, periodLockedBody } from '../services/periodLocks.js';
import { CheckoutError, executeCheckout, type CheckoutPayload } from '../services/checkout.js';

export function createCheckoutHandler(db: DbStore = getDefaultDb(), onQueueChange: (action: string) => unknown = () => undefined) {
    return function checkoutHandler(req: Request, res: Response): void {
        const body = req.body as Partial<CheckoutPayload>;
        if (!body || typeof body !== 'object' || !body.transaction || typeof body.transaction !== 'object') {
            res.status(400).json({ error: 'Invalid checkout payload: transaction object is required.' });
            return;
        }

        try {
            const { queueChanged, ...result } = executeCheckout(
                db,
                {
                    transaction: body.transaction,
                    transactionId: typeof body.transactionId === 'string' ? body.transactionId : undefined,
                    existingTransactionId: typeof body.existingTransactionId === 'string'
                        ? body.existingTransactionId
                        : undefined,
                    convertFromQuotationId: typeof body.convertFromQuotationId === 'string'
                        ? body.convertFromQuotationId
                        : undefined,
                },
                {
                    userId: req.user?.userId,
                    username: req.user?.username ?? 'unknown',
                    role: req.user?.role ?? 'staff',
                },
            );
            if (!result.replayed) announceWrite(result.versions);
            if (queueChanged) onQueueChange('sold');
            res.status(body.existingTransactionId || result.replayed ? 200 : 201).json(result);
        } catch (err) {
            if (err instanceof CheckoutError) {
                res.status(err.status).json({ error: err.message, code: err.code });
                return;
            }
            if (err instanceof PeriodLockedError) {
                res.status(423).json(periodLockedBody(err));
                return;
            }
            console.error('[checkout] unexpected error:', err instanceof Error ? err.stack || err.message : err);
            res.status(500).json({ error: 'Checkout failed due to an unexpected server error.' });
        }
    };
}
