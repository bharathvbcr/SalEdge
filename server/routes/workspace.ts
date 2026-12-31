import { NextFunction, Request, Response } from 'express';
import { getDefaultDb, type DbStore, type WorkspaceId } from '../db.js';
import { buildDemoSeedData } from '../demoSeed.js';
import { triggerSemanticCacheInvalidation } from './data.js';
import { broadcastDataReset } from './events.js';
import type { AppConfig, Firm, WorkspaceProvisionInput } from '../../types.js';

const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

const DEFAULT_SALE_CATEGORIES = [
    '2-Wheeler',
    '3-Wheeler',
    '4-Wheeler',
    'Truck',
    'Inverter',
    'Generator',
    'Solar',
    'E-Rickshaw',
    'Other',
];

function getDefaultFinancialYearStart(): string {
    const now = new Date();
    const year = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    return `${year}-04-01`;
}

export function createWorkspaceRoutes(db: DbStore = getDefaultDb()) {
    /**
     * Refuses a change made for a workspace that is no longer active, so a stale
     * tab showing the sandbox can never write to (or reset) the live books.
     */
    function workspaceGuard(req: Request, res: Response, next: NextFunction): void {
        const active = db.getActiveWorkspace();
        const requested = req.headers['x-workspace-id'] ?? (req.body as { workspace?: unknown } | undefined)?.workspace;
        if (requested !== undefined && requested !== active) {
            res.status(409).json({
                error: `Workspace changed to "${active}". Reloading latest workspace data.`,
                code: 'workspace_mismatch',
                workspace: active,
            });
            return;
        }
        next();
    }

    /** Statutory filings must never leave the sandbox. */
    function liveOnly(_req: Request, res: Response, next: NextFunction): void {
        if (db.getActiveWorkspace() === 'demo') {
            res.status(403).json({ error: 'Government e-invoice and e-way bill services are disabled in the Demo Sandbox.' });
            return;
        }
        next();
    }

    function getWorkspaceStatusHandler(_req: Request, res: Response): void {
        res.json(db.getWorkspaceMeta());
    }

    function provisionWorkspaceHandler(req: Request, res: Response): void {
        if (db.getWorkspaceMeta().provisioned) {
            res.status(409).json({ error: 'Live Books are already set up.', code: 'already_provisioned' });
            return;
        }
        const body = (req.body ?? {}) as Partial<WorkspaceProvisionInput>;
        const legalName = typeof body.legalName === 'string' ? body.legalName.trim() : '';
        if (!legalName) {
            res.status(400).json({ error: 'Company legal name is required.' });
            return;
        }

        const gstin = typeof body.gstin === 'string' ? body.gstin.trim().toUpperCase() : '';
        if (gstin && !GSTIN_REGEX.test(gstin)) {
            res.status(400).json({ error: 'Invalid GSTIN format. Expected 15-character GSTIN (e.g. 27AABCU9603R1ZM).' });
            return;
        }

        const stateCode = typeof body.stateCode === 'string' ? body.stateCode.trim() : (gstin ? gstin.slice(0, 2) : '');
        if (!stateCode) {
            res.status(400).json({ error: 'State / Place of Supply is required.' });
            return;
        }

        const taxRegime = body.taxRegime === 'Composition' ? 'Composition' : 'Regular';
        const gstRate = typeof body.gstRate === 'number' && Number.isFinite(body.gstRate) && body.gstRate >= 0
            ? body.gstRate
            : (taxRegime === 'Composition' ? 1 : 18);
        const financialYearStart = typeof body.financialYearStart === 'string' && body.financialYearStart.trim()
            ? body.financialYearStart.trim()
            : getDefaultFinancialYearStart();
        const invoicePrefix = typeof body.invoicePrefix === 'string' && body.invoicePrefix.trim()
            ? body.invoicePrefix.trim().toUpperCase().slice(0, 12)
            : 'INV';

        const firm: Firm = {
            id: 'FIRM001',
            shopDetails: {
                name: legalName,
                address: typeof body.address === 'string' ? body.address.trim() : '',
                phone: typeof body.phone === 'string' ? body.phone.trim() : '',
                email: typeof body.email === 'string' ? body.email.trim() : '',
                gstin,
                stateCode,
                invoicePrefix,
                invoiceTerms: typeof body.invoiceTerms === 'string' && body.invoiceTerms.trim()
                    ? body.invoiceTerms.trim()
                    : '1. Goods once sold will not be taken back.\n2. Warranty as per manufacturer policy only.',
            },
            financials: {
                taxRegime,
                gstRate,
                currencySymbol: '₹',
                financialYearStart,
                upiId: typeof body.upiId === 'string' ? body.upiId.trim() : '',
                bankName: typeof body.bankName === 'string' ? body.bankName.trim() : '',
                bankAccountNumber: typeof body.bankAccountNumber === 'string' ? body.bankAccountNumber.trim() : '',
                bankIfsc: typeof body.bankIfsc === 'string' ? body.bankIfsc.trim().toUpperCase() : '',
                bankBranch: typeof body.bankBranch === 'string' ? body.bankBranch.trim() : '',
            },
        };

        const config: AppConfig = {
            firms: [firm],
            preferences: {
                defaultDashboardView: 'last7',
                defaultLowStockAlert: 5,
                defaultFirmId: firm.id,
                loyaltyProgram: {
                    enabled: true,
                    earnRate: 100,
                    redemptionValue: 1,
                    tiers: { silver: 0, gold: 20000, platinum: 50000 },
                    tierDiscounts: { silver: 0, gold: 2, platinum: 5 },
                },
                saleCategories: DEFAULT_SALE_CATEGORIES,
                aiSettings: {
                    enabled: false,
                    provider: 'gemini',
                    geminiModel: 'gemini-2.0-flash',
                    ollamaBaseUrl: 'http://127.0.0.1:11434',
                    ollamaVisionModel: 'auto',
                    ollamaTextModel: 'auto',
                },
            },
        };

        // New books start empty. Collections that already hold data are kept, never cleared.
        const existing = db.getAllWorkspaceData('live');
        const emptyCollections = Object.fromEntries([
            'inventory', 'scrapInventory', 'serviceJobs', 'transactions', 'warrantyLogs', 'expenses',
            'inventoryLogs', 'purchases', 'purchaseInvoiceQueue', 'paymentVouchers', 'heldBills', 'productTypes',
            'suppliers', 'customerProfiles', 'dailyCloses', 'monthlyCloses', 'yearlyCloses', 'appNotifications',
        ].map(key => [key, []]));
        db.replaceWorkspaceData('live', { ...emptyCollections, ...existing, config });

        const now = new Date().toISOString();
        const status = db.setWorkspaceMeta({
            provisioned: true,
            activeMode: 'live',
            provisionedAt: now,
            financialYearStart,
            setupChecklistDismissed: false,
        });

        db.appendAuditLog({
            source: 'server',
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'WORKSPACE_PROVISIONED',
            entityType: 'Workspace',
            entityId: 'live',
            details: `Provisioned live company workspace "${legalName}" (State: ${stateCode}, Prefix: ${invoicePrefix})`,
        });

        broadcastDataReset('live');
        res.status(201).json({ ok: true, status, config });
    }

    function switchWorkspaceModeHandler(req: Request, res: Response): void {
        const body = (req.body ?? {}) as { mode?: unknown; resetDemo?: boolean };
        const mode = body.mode;
        if (mode !== 'live' && mode !== 'demo') {
            res.status(400).json({ error: 'Invalid workspace mode. Expected "live" or "demo".' });
            return;
        }

        const targetMode: WorkspaceId = mode;
        // The mode is shared by every signed-in user, so once the shop is live only
        // an admin may move everyone into the sandbox. Anyone may return to live.
        if (targetMode === 'demo' && req.user?.role !== 'admin' && db.getWorkspaceMeta().provisioned) {
            res.status(403).json({ error: 'Only an administrator can open the Demo Sandbox.' });
            return;
        }
        let demoSeededAt = db.getWorkspaceMeta().demoSeededAt;

        if (targetMode === 'demo') {
            if (!db.getData('demo:config') || body.resetDemo === true) {
                // The seed restarts the sandbox, so its old closes, queue and bill numbers go too.
                db.clearLedgerTables('demo');
                db.replaceWorkspaceData('demo', buildDemoSeedData());
                demoSeededAt = new Date().toISOString();
            }
        }

        const status = db.setWorkspaceMeta({
            activeMode: targetMode,
            demoSeededAt,
        });

        db.appendAuditLog({
            source: 'server',
            userId: req.user?.userId,
            username: req.user?.username ?? 'unknown',
            role: req.user?.role ?? 'system',
            action: 'WORKSPACE_MODE_SWITCH',
            entityType: 'Workspace',
            entityId: targetMode,
            details: targetMode === 'demo' && body.resetDemo === true
                ? `Switched to ${targetMode} workspace (demo sandbox re-seeded)`
                : `Switched active workspace to ${targetMode}`,
        });

        // Cached AI answers were built from the books that were active before.
        triggerSemanticCacheInvalidation('ALL');
        broadcastDataReset(targetMode);
        res.json({ ok: true, status });
    }

    function updateChecklistStateHandler(req: Request, res: Response): void {
        const { dismissed } = (req.body ?? {}) as { dismissed?: unknown };
        if (typeof dismissed !== 'boolean') {
            res.status(400).json({ error: 'dismissed must be a boolean.' });
            return;
        }
        const status = db.setWorkspaceMeta({ setupChecklistDismissed: dismissed });
        res.json({ ok: true, status });
    }

    return {
        workspaceGuard,
        liveOnly,
        getWorkspaceStatusHandler,
        provisionWorkspaceHandler,
        switchWorkspaceModeHandler,
        updateChecklistStateHandler,
    };
}
