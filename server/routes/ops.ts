import { Router, Request, Response } from 'express';
import { getDefaultDb, type DbStore } from '../db.js';
import { announceWrite } from './data.js';
import type {
    AppNotification,
    CustomerMaster,
    CustomerProfile,
    HeldBill,
    ScrapItem,
    ServiceJob,
    WarrantyLog,
} from '../../types.js';
import { ServiceJobStatus } from '../../types.js';
import { generateCustomerId, normalizeCustomerPhone } from '../../utils/customerMigration.js';
import { mergeServiceJobUpdate } from '../../utils/serviceDelivery.js';

/**
 * Entity-scoped writes for collections staff work on but may not overwrite as a
 * whole. Bills go through /api/checkout and stock through /api/commands/stock.
 */

class OpsError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

function requireObject(value: unknown, message: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new OpsError(400, message);
    }
    return value as Record<string, unknown>;
}

function optionalId(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function assertNewId(items: { id: string }[], id: string): void {
    if (items.some(item => item.id === id)) {
        throw new OpsError(409, `Record ${id} already exists.`);
    }
}

interface OpsMutation<T> {
    next: T[];
    extra?: Record<string, unknown>;
    audit?: { action: string; entityType: string; entityId: string; details: string };
}

/** An edit sends null for a field the user cleared; it is stored as absent. */
function clearNulls<T extends object>(value: T): T {
    if (Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [
        key,
        field === null ? undefined : typeof field === 'object' ? clearNulls(field as object) : field,
    ])) as T;
}

export function createOpsRouter(db: DbStore = getDefaultDb()): Router {
    const { appendAuditLog, getData, runImmediateTransaction, setData } = db;

    /** Read-modify-write one collection atomically, audit it, and announce the new version. */
    function mutateCollection<T>(
        req: Request,
        res: Response,
        key: string,
        mutate: (items: T[]) => OpsMutation<T>,
        status = 200,
    ): void {
        try {
            const result = runImmediateTransaction(() => {
                const stored = getData<T[]>(key)?.value;
                const { next, extra, audit } = mutate(Array.isArray(stored) ? stored : []);
                const { version } = setData(key, next);
                if (audit) {
                    appendAuditLog({
                        userId: req.user?.userId,
                        username: req.user?.username ?? 'unknown',
                        role: req.user?.role ?? 'staff',
                        ...audit,
                    });
                }
                return { ...extra, collections: { [key]: next }, versions: { [key]: version } };
            });
            announceWrite(result.versions);
            res.status(status).json(result);
        } catch (err) {
            if (err instanceof OpsError) {
                res.status(err.status).json({ error: err.message });
                return;
            }
            console.error('[ops] Unexpected error:', err instanceof Error ? err.message : err);
            res.status(500).json({ error: 'Operational request failed' });
        }
    }

    const opsRouter = Router();

    // ---------------------------------------------------------------------------
    // Service Jobs (including warranty/RMA claims)
    // ---------------------------------------------------------------------------

    opsRouter.post('/service-jobs', (req, res) => {
        mutateCollection<ServiceJob>(req, res, 'serviceJobs', jobs => {
            const body = requireObject(req.body, 'Expected a single service job object.') as Partial<ServiceJob>;
            if (typeof body.customerName !== 'string' || !body.customerName.trim()) {
                throw new OpsError(400, 'customerName is required.');
            }
            if (typeof body.issueDescription !== 'string' || !body.issueDescription.trim()) {
                throw new OpsError(400, 'issueDescription is required.');
            }
            const job: ServiceJob = {
                ...(body as Omit<ServiceJob, 'id' | 'status' | 'receivedDate'>),
                id: optionalId(body.id) ?? `JOB${Date.now()}`,
                customerName: body.customerName.trim(),
                customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : '',
                vehicleDetails: typeof body.vehicleDetails === 'string' ? body.vehicleDetails : '',
                issueDescription: body.issueDescription.trim(),
                priority: body.priority === 'Low' || body.priority === 'High' ? body.priority : 'Medium',
                status: body.status ?? ServiceJobStatus.PENDING,
                receivedDate: body.receivedDate || new Date().toISOString(),
                // Billing and loaner state only come from the service workflows.
                standbyLoaner: undefined,
                transactionId: undefined,
                deliveredDate: undefined,
                paymentMethod: undefined,
                paymentStatus: undefined,
            };
            assertNewId(jobs, job.id);
            return {
                next: [job, ...jobs],
                extra: { serviceJob: job },
                audit: {
                    action: 'OPS_SERVICE_JOB_CREATE', entityType: 'ServiceJob', entityId: job.id,
                    details: `Created service job for ${job.customerName}`,
                },
            };
        }, 201);
    });

    opsRouter.patch('/service-jobs/:id', (req, res) => {
        mutateCollection<ServiceJob>(req, res, 'serviceJobs', jobs => {
            const updates = clearNulls(requireObject(req.body, 'Expected a single service job update object.')) as Partial<ServiceJob>;
            const existing = jobs.find(j => j.id === req.params.id);
            if (!existing) throw new OpsError(404, 'Service job not found.');
            if (updates.status === ServiceJobStatus.DELIVERED && existing.status !== ServiceJobStatus.DELIVERED) {
                throw new OpsError(400, 'Deliver this job from the delivery screen so it is billed.');
            }
            const updated: ServiceJob = mergeServiceJobUpdate(existing, { ...existing, ...updates, id: existing.id });
            return {
                next: jobs.map(j => j.id === existing.id ? updated : j),
                extra: { serviceJob: updated },
                audit: {
                    action: 'OPS_SERVICE_JOB_UPDATE', entityType: 'ServiceJob', entityId: existing.id,
                    details: `Updated service job status=${updated.status}`,
                },
            };
        });
    });

    // ---------------------------------------------------------------------------
    // Warranty Logs
    // ---------------------------------------------------------------------------

    opsRouter.post('/warranty-logs', (req, res) => {
        mutateCollection<WarrantyLog>(req, res, 'warrantyLogs', logs => {
            const body = requireObject(req.body, 'Expected a single warranty log object.') as Partial<WarrantyLog>;
            if (!body.serialNumber || typeof body.serialNumber !== 'string') {
                throw new OpsError(400, 'serialNumber is required.');
            }
            if (!body.customerName || typeof body.customerName !== 'string') {
                throw new OpsError(400, 'customerName is required.');
            }
            const entry: WarrantyLog = {
                ...(body as Omit<WarrantyLog, 'id'>),
                id: optionalId(body.id) ?? `WTY-${Date.now()}`,
            };
            assertNewId(logs, entry.id);
            return {
                next: [...logs, entry],
                extra: { warrantyLog: entry },
                audit: {
                    action: 'OPS_WARRANTY_LOG_CREATE', entityType: 'WarrantyLog', entityId: entry.id,
                    details: `Recorded warranty log for serial ${entry.serialNumber}`,
                },
            };
        }, 201);
    });

    opsRouter.patch('/warranty-logs/:id', (req, res) => {
        mutateCollection<WarrantyLog>(req, res, 'warrantyLogs', logs => {
            const updates = requireObject(req.body, 'Expected a single warranty log update object.') as Partial<WarrantyLog>;
            const existing = logs.find(l => l.id === req.params.id);
            if (!existing) throw new OpsError(404, 'Warranty log not found.');
            const updated: WarrantyLog = { ...existing, ...updates, id: existing.id };
            return {
                next: logs.map(l => l.id === existing.id ? updated : l),
                extra: { warrantyLog: updated },
                audit: {
                    action: 'OPS_WARRANTY_LOG_UPDATE', entityType: 'WarrantyLog', entityId: existing.id,
                    details: `Updated warranty log for serial ${updated.serialNumber}`,
                },
            };
        });
    });

    // ---------------------------------------------------------------------------
    // Scrap Inventory
    // ---------------------------------------------------------------------------

    opsRouter.post('/scrap', (req, res) => {
        mutateCollection<ScrapItem>(req, res, 'scrapInventory', scrap => {
            const body = requireObject(req.body, 'Expected a single scrap item object.') as Partial<ScrapItem>;
            if (!body.productName || typeof body.productName !== 'string') {
                throw new OpsError(400, 'productName is required.');
            }
            const item: ScrapItem = {
                ...(body as Omit<ScrapItem, 'id'>),
                id: optionalId(body.id) ?? `SCRAP${Date.now()}`,
                date: body.date || new Date().toISOString(),
                category: body.category || 'Battery',
                quantity: typeof body.quantity === 'number' && body.quantity > 0 ? body.quantity : 1,
                purchasePrice: typeof body.purchasePrice === 'number' && Number.isFinite(body.purchasePrice) ? body.purchasePrice : 0,
                status: body.status || 'In Stock',
            };
            assertNewId(scrap, item.id);
            return {
                next: [...scrap, item],
                extra: { scrapItem: item },
                audit: {
                    action: 'OPS_SCRAP_CREATE', entityType: 'ScrapItem', entityId: item.id,
                    details: `Added scrap item ${item.productName}`,
                },
            };
        }, 201);
    });

    opsRouter.patch('/scrap/:id', (req, res) => {
        mutateCollection<ScrapItem>(req, res, 'scrapInventory', scrap => {
            const { status, notes } = requireObject(req.body, 'Expected a scrap update object.');
            if (status !== 'In Stock' && status !== 'Sold' && status !== 'Disposed') {
                throw new OpsError(400, 'Valid status ("In Stock", "Sold", or "Disposed") is required.');
            }
            const existing = scrap.find(s => s.id === req.params.id);
            if (!existing) throw new OpsError(404, 'Scrap item not found.');
            const updated: ScrapItem = { ...existing, status, ...(typeof notes === 'string' ? { notes } : {}) };
            return {
                next: scrap.map(s => s.id === existing.id ? updated : s),
                extra: { scrapItem: updated },
                audit: {
                    action: 'OPS_SCRAP_UPDATE', entityType: 'ScrapItem', entityId: existing.id,
                    details: `Marked scrap ${existing.productName} as ${status}`,
                },
            };
        });
    });

    // ---------------------------------------------------------------------------
    // Customer directory
    // ---------------------------------------------------------------------------

    function readCustomer(raw: unknown): Omit<CustomerMaster, 'id' | 'createdAt' | 'updatedAt'> {
        const body = requireObject(raw, 'Expected a single customer object.') as Partial<CustomerMaster>;
        if (typeof body.name !== 'string' || !body.name.trim()) {
            throw new OpsError(400, 'Customer name is required.');
        }
        const clean = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
        return {
            ...body,
            name: body.name.trim(),
            phone: normalizeCustomerPhone(typeof body.phone === 'string' ? body.phone : ''),
            gstin: clean(body.gstin)?.toUpperCase(),
            address: clean(body.address),
            vehicleNumber: clean(body.vehicleNumber),
            vehicleModel: clean(body.vehicleModel),
            saleCategory: clean(body.saleCategory),
            notes: clean(body.notes),
            deletedAt: undefined,
        };
    }

    opsRouter.post('/customers', (req, res) => {
        mutateCollection<CustomerMaster>(req, res, 'customers', customers => {
            const now = new Date().toISOString();
            const customer: CustomerMaster = {
                ...readCustomer(req.body),
                id: optionalId((req.body as { id?: unknown }).id) ?? generateCustomerId(),
                createdAt: now,
                updatedAt: now,
            };
            assertNewId(customers, customer.id);
            return {
                next: [customer, ...customers],
                extra: { customer },
                audit: {
                    action: 'OPS_CUSTOMER_CREATE', entityType: 'Customer', entityId: customer.id,
                    details: `Added customer ${customer.name}`,
                },
            };
        }, 201);
    });

    opsRouter.patch('/customers/:id', (req, res) => {
        mutateCollection<CustomerMaster>(req, res, 'customers', customers => {
            const updates = clearNulls(requireObject(req.body, 'Expected a single customer update object.'));
            const existing = customers.find(c => c.id === req.params.id && !c.deletedAt);
            if (!existing) throw new OpsError(404, 'Customer not found.');
            const customer: CustomerMaster = {
                ...readCustomer({ ...existing, ...updates }),
                id: existing.id,
                createdAt: existing.createdAt,
                updatedAt: new Date().toISOString(),
            };
            return {
                next: customers.map(c => c.id === existing.id ? customer : c),
                extra: { customer },
                audit: {
                    action: 'OPS_CUSTOMER_UPDATE', entityType: 'Customer', entityId: existing.id,
                    details: `Updated customer ${customer.name}`,
                },
            };
        });
    });

    opsRouter.delete('/customers/:id', (req, res) => {
        mutateCollection<CustomerMaster>(req, res, 'customers', customers => {
            const existing = customers.find(c => c.id === req.params.id && !c.deletedAt);
            if (!existing) throw new OpsError(404, 'Customer not found.');
            // Leave a minimal tombstone: linked history still carries this id, and the
            // startup backfill would otherwise recreate the customer from it.
            const now = new Date().toISOString();
            const { id, name, phone, createdAt } = existing;
            return {
                next: customers.map(c => c.id === id ? { id, name, phone, createdAt, updatedAt: now, deletedAt: now } : c),
                audit: {
                    action: 'OPS_CUSTOMER_DELETE', entityType: 'Customer', entityId: id,
                    details: `Deleted customer ${name}`,
                },
            };
        });
    });

    // Legacy pricing profiles of buyers who have no directory entry yet

    opsRouter.put('/customers/:id', (req, res) => {
        mutateCollection<CustomerProfile>(req, res, 'customerProfiles', profiles => {
            const { id } = req.params;
            const body = requireObject(req.body, 'Expected a single customer profile object.') as Partial<CustomerProfile>;
            if (!id.trim()) throw new OpsError(400, 'Customer profile id is required.');
            if (typeof body.name !== 'string' || !body.name.trim()) {
                throw new OpsError(400, 'Customer name is required.');
            }
            const profile: CustomerProfile = {
                ...body,
                id,
                name: body.name.trim(),
                phone: typeof body.phone === 'string' ? body.phone : '',
            };
            return {
                next: profiles.some(p => p.id === id)
                    ? profiles.map(p => p.id === id ? profile : p)
                    : [...profiles, profile],
                extra: { customerProfile: profile },
                audit: {
                    action: 'OPS_CUSTOMER_UPSERT', entityType: 'CustomerProfile', entityId: id,
                    details: `Saved customer profile ${profile.name}`,
                },
            };
        });
    });

    // ---------------------------------------------------------------------------
    // App Notifications. New reminders come from /api/commands/notifications.
    // ---------------------------------------------------------------------------

    opsRouter.patch('/notifications/:id/read', (req, res) => {
        mutateCollection<AppNotification>(req, res, 'appNotifications', items => ({
            next: items.map(n => n.id === req.params.id ? { ...n, read: true } : n),
        }));
    });

    opsRouter.post('/notifications/mark-all-read', (req, res) => {
        mutateCollection<AppNotification>(req, res, 'appNotifications', items => ({
            next: items.map(n => ({ ...n, read: true })),
        }));
    });

    opsRouter.delete('/notifications/:id', (req, res) => {
        mutateCollection<AppNotification>(req, res, 'appNotifications', items => ({
            next: items.filter(n => n.id !== req.params.id),
        }));
    });

    // ---------------------------------------------------------------------------
    // Held Bills: counter-level parked drafts (single-bill upsert/delete/prune)
    // ---------------------------------------------------------------------------

    function isHeldBillExpired(bill: HeldBill, nowMs: number): boolean {
        const expiry = bill.expiresAt ? Date.parse(bill.expiresAt) : NaN;
        return Number.isFinite(expiry) && expiry <= nowMs;
    }

    opsRouter.put('/held-bills/:id', (req, res) => {
        mutateCollection<HeldBill>(req, res, 'heldBills', bills => {
            const { id } = req.params;
            const body = requireObject(req.body, 'Expected a single held bill object.') as unknown as HeldBill;
            if (!body.label || typeof body.label !== 'string') {
                throw new OpsError(400, 'Held bill label is required.');
            }
            if (!body.savedAt || typeof body.savedAt !== 'string') {
                throw new OpsError(400, 'Held bill savedAt is required.');
            }
            const held: HeldBill = { ...body, id };
            const nowMs = Date.now();
            return {
                next: [held, ...bills.filter(b => b.id !== id && !isHeldBillExpired(b, nowMs))],
                extra: { heldBill: held },
            };
        });
    });

    opsRouter.post('/held-bills/prune', (req, res) => {
        mutateCollection<HeldBill>(req, res, 'heldBills', bills => {
            const nowMs = Date.now();
            const next = bills.filter(b => !isHeldBillExpired(b, nowMs));
            return { next, extra: { removedCount: bills.length - next.length } };
        });
    });

    opsRouter.delete('/held-bills/:id', (req, res) => {
        mutateCollection<HeldBill>(req, res, 'heldBills', bills => ({
            next: bills.filter(b => b.id !== req.params.id),
        }));
    });

    opsRouter.delete('/held-bills', (req, res) => {
        mutateCollection<HeldBill>(req, res, 'heldBills', () => ({ next: [] }));
    });

    return opsRouter;
}
