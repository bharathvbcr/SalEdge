import { Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { CheckoutError } from '../services/checkout.js';
import { PeriodLockedError, periodLockedBody } from '../services/periodLocks.js';
import { getWorkflow, runWorkflow } from '../services/workflows.js';
import { STAFF_READABLE_KEYS } from '../staffAccess.js';
import { DomainValidationError } from '../../utils/domainCommands.js';
import { announceWrite } from './data.js';

/** Runs one named shop workflow (`POST /api/commands/workflows/:name`). */
export function createWorkflowHandler(db: DbStore = getDefaultDb()) {
    return function workflowHandler(req: Request, res: Response): void {
        const workflow = getWorkflow(req.params.name);
        if (!workflow) {
            res.status(404).json({ error: 'Unknown workflow' });
            return;
        }
        const isAdmin = req.user?.role === 'admin';
        if (workflow.admin && !isAdmin) {
            res.status(403).json({ error: 'Admin access required' });
            return;
        }
        const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};

        try {
            const result = runWorkflow(db, workflow, input, {
                userId: req.user?.userId,
                username: req.user?.username ?? 'unknown',
                role: req.user?.role ?? 'staff',
            });
            announceWrite(result.versions);
            if (!isAdmin) {
                // A staff workflow may write books, such as vouchers, that staff cannot read.
                for (const key of Object.keys(result.collections)) {
                    if (STAFF_READABLE_KEYS.has(key)) continue;
                    delete result.collections[key];
                    delete result.versions[key];
                }
            }
            res.json(result);
        } catch (err) {
            if (err instanceof PeriodLockedError) {
                res.status(423).json(periodLockedBody(err));
                return;
            }
            if (err instanceof CheckoutError) {
                res.status(err.status).json({ error: err.message, code: err.code });
                return;
            }
            if (err instanceof DomainValidationError) {
                res.status(err.code === 'not_found' ? 404 : 400).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
                return;
            }
            console.error(`[workflow:${req.params.name}] failed:`, err instanceof Error ? err.stack || err.message : err);
            res.status(500).json({ error: 'The change could not be saved.' });
        }
    };
}
