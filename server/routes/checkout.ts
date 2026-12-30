import { Request, Response } from 'express';
import { CheckoutError, executeCheckout, type CheckoutPayload } from '../services/checkout.js';

export function checkoutHandler(req: Request, res: Response): void {
    const body = req.body as Partial<CheckoutPayload>;
    if (!body || typeof body !== 'object' || !body.transaction || typeof body.transaction !== 'object') {
        res.status(400).json({ error: 'Invalid checkout payload: transaction object is required.' });
        return;
    }

    try {
        const result = executeCheckout(
            {
                transaction: body.transaction,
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
        res.status(body.existingTransactionId ? 200 : 201).json(result);
    } catch (err) {
        if (err instanceof CheckoutError) {
            res.status(err.status).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[checkout] unexpected error:', err instanceof Error ? err.stack || err.message : err);
        res.status(500).json({ error: 'Checkout failed due to an unexpected server error.' });
    }
}
