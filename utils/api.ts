import type {
    ConflictItem,
    EntityPatchOp,
    PatchDataOptions,
    PatchDataResponse,
} from './dataPatchTypes.ts';
import type {
    AiActionContext,
    AiBusinessSnapshot,
    AiChatMessage,
    AiChatResult,
    AiInsightsResult,
    AiSettings,
    AppNotification,
    CustomerProfile,
    DailyClose,
    HeldBill,
    InventoryItem,
    MonthlyBreakdownRow,
    MonthlyClose,
    PeriodSummarySnapshot,
    Purchase,
    PurchaseExtractionResult,
    ScrapItem,
    ServiceJob,
    StockTakeAdjustment,
    Transaction,
    YearlyClose,
} from '../types.ts';

const TOKEN_KEY = 'bsms_auth_token';

export interface ApiUser {
    id: number;
    username: string;
    displayName: string;
    role: 'admin' | 'staff';
    isActive?: boolean;
    createdAt?: string;
    mustChangePassword?: boolean;
}

export interface SaleQueueItem {
    id: number;
    inventoryItemId: string;
    firmId: string;
    scannedCode: string;
    label: string;
    serialNumber?: string;
    scannedByUserId: number;
    scannedByUsername: string;
    scannedByDisplayName: string;
    status: 'pending' | 'claimed';
    claimedByUserId: number | null;
    claimedByUsername: string | null;
    claimedAt: string | null;
    createdAt: string;
}

export interface SaleQueueSnapshot {
    items: SaleQueueItem[];
    pendingCount: number;
    claimedCount: number;
    serverTime: string;
}
export class ApiError extends Error {
    status: number;
    code?: string;
    conflictData?: unknown;
    conflictVersion?: number;
    conflicts?: ConflictItem[];
    conflictCollections?: Record<string, unknown>;
    conflictVersions?: Record<string, number>;
    constructor(
        message: string,
        status: number,
        extras?: {
            code?: string;
            conflictData?: unknown;
            conflictVersion?: number;
            conflicts?: ConflictItem[];
            conflictCollections?: Record<string, unknown>;
            conflictVersions?: Record<string, number>;
        },
    ) {
        super(message);
        this.status = status;
        this.code = extras?.code;
        this.conflictData = extras?.conflictData;
        this.conflictVersion = extras?.conflictVersion;
        this.conflicts = extras?.conflicts;
        this.conflictCollections = extras?.conflictCollections;
        this.conflictVersions = extras?.conflictVersions;
    }
}

export type CommandVersions = Record<string, number | undefined>;

export interface CommandResult {
    collections: Record<string, unknown>;
    versions: Record<string, number>;
    auditEntry?: AuditLogEntry;
}

export function getToken(): string | null {
    return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string): void {
    localStorage.setItem(TOKEN_KEY, token);
}

export function clearToken(): void {
    localStorage.removeItem(TOKEN_KEY);
}

const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;

/** Fired when the server rejects our token; AuthContext locks the app. */
export const UNAUTHORIZED_EVENT = 'bsms:unauthorized';

/** Fired when a stale client write is rejected with HTTP 423 Locked. */
export const PERIOD_LOCKED_EVENT = 'bsms:period-locked';

function notifyUnauthorized(): void {
    clearToken();
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
    }
}

async function request<T>(path: string, options: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    const token = getToken();
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(path, {
        ...options,
        headers,
        // Bound every request so a hung connection can never stall saves forever.
        // Omit AbortSignal when keepalive is set (pagehide release).
        signal: options.keepalive ? options.signal : (options.signal ?? AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
    });

    if (!res.ok) {
        let message = `Request failed (${res.status})`;
        let code: string | undefined;
        let conflictData: unknown;
        let conflictVersion: number | undefined;
        let conflicts: ConflictItem[] | undefined;
        let conflictCollections: Record<string, unknown> | undefined;
        let conflictVersions: Record<string, number> | undefined;
        try {
            const body = await res.json();
            if (body.error) message = body.error;
            if (typeof body.code === 'string') code = body.code;
            if (body.data !== undefined) conflictData = body.data;
            if (typeof body.version === 'number') conflictVersion = body.version;
            if (Array.isArray(body.conflicts)) {
                conflicts = (body.conflicts as unknown[]).filter((c): c is ConflictItem => !!c && typeof c === 'object');
            }
            if (body.collections && typeof body.collections === 'object') conflictCollections = body.collections;
            if (body.versions && typeof body.versions === 'object') conflictVersions = body.versions;
        } catch { /* ignore */ }
        // An expired or invalidated session is not a "connection problem" —
        // surface it by ending the session so the lock screen re-authenticates
        // instead of letting users retry into the same 401.
        // Login/register failures are excluded: there they are just bad credentials.
        const isAuthEndpoint = path.startsWith('/api/auth/login') || path.startsWith('/api/auth/register');
        if (res.status === 401 && !isAuthEndpoint) {
            notifyUnauthorized();
        }
        throw new ApiError(message, res.status, {
            code, conflictData, conflictVersion, conflicts, conflictCollections, conflictVersions,
        });
    }

    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
}

/**
 * Single bulk hydration of every collection at boot: one round-trip instead
 * of ~17 individual key fetches. The promise is memoized so all useApiStorage
 * consumers await the same request.
 */
export interface HydratedData {
    data: Record<string, unknown>;
    versions: Record<string, number>;
}

let hydrationPromise: Promise<HydratedData> | null = null;

export function hydrateAllData(force = false): Promise<HydratedData> {
    if (!hydrationPromise || force) {
        hydrationPromise = request<Record<string, unknown>>('/api/data')
            .then(payload => {
                const { __versions: versions, ...data } = payload;
                return { data, versions: (versions as Record<string, number>) ?? {} };
            })
            .catch(err => {
                // Allow a later retry after auth settles or the network recovers.
                hydrationPromise = null;
                throw err;
            });
    }
    return hydrationPromise;
}

function isUploadPath(path: string): boolean {
    return path.startsWith('/api/ai/') || path.startsWith('/api/einvoice/');
}

export const api = {
    login(username: string, password: string) {
        return request<{ token: string; mustChangePassword?: boolean; user: ApiUser }>('/api/auth/login', {
            method: 'POST',
            body: JSON.stringify({ username, password }),
        });
    },

    register(username: string, password: string, displayName?: string) {
        return request<{ token: string; user: ApiUser }>('/api/auth/register', {
            method: 'POST',
            body: JSON.stringify({ username, password, displayName }),
        });
    },

    me() {
        return request<{ user: ApiUser; allowRegistration: boolean }>('/api/auth/me');
    },

    changePassword(currentPassword: string, newPassword: string) {
        return request<{ ok: boolean; user: ApiUser }>('/api/auth/change-password', {
            method: 'POST',
            body: JSON.stringify({ currentPassword, newPassword }),
        });
    },

    listUsers() {
        return request<{ users: ApiUser[] }>('/api/users');
    },

    createUser(username: string, password: string, displayName: string, role: 'admin' | 'staff') {
        return request<{ user: ApiUser }>('/api/users', {
            method: 'POST',
            body: JSON.stringify({ username, password, displayName, role }),
        });
    },

    updateUser(id: number, updates: { displayName?: string; role?: 'admin' | 'staff'; isActive?: boolean; password?: string }) {
        return request<{ user: ApiUser }>(`/api/users/${id}`, {
            method: 'PATCH',
            body: JSON.stringify(updates),
        });
    },

    getData<T>(key: string): Promise<{ data: T; version: number } | null> {
        return hydrateAllData()
            .then(({ data, versions }) => {
                if (!(key in data)) return null;
                return { data: data[key] as T, version: versions[key] ?? 1 };
            })
            .catch(err => {
                if (err instanceof ApiError && err.status === 404) return null;
                throw err;
            });
    },

    /** Fresh per-key read bypassing the boot cache (used after conflicts). */
    refetchData<T>(key: string): Promise<{ data: T; version: number } | null> {
        return request<{ data: T; version: number }>(`/api/data/${key}`).catch(err => {
            if (err instanceof ApiError && err.status === 404) return null;
            throw err;
        });
    },

    getAllData(): Promise<Record<string, unknown>> {
        return hydrateAllData().then(({ data }) => data);
    },

    invalidateHydration(): void {
        hydrationPromise = null;
    },

    putData<T>(key: string, value: T, version?: number): Promise<{ version: number }> {
        return request(`/api/data/${key}`, {
            method: 'PUT',
            body: JSON.stringify({ value, version }),
        });
    },

    patchData<T = unknown[]>(
        key: string,
        operations: EntityPatchOp[],
        options?: PatchDataOptions
    ): Promise<PatchDataResponse<T>> {
        return request<PatchDataResponse<T>>(`/api/data/${key}`, {
            method: 'PATCH',
            body: JSON.stringify({ operations, options }),
        });
    },

    /** Record or edit a bill: the only way sales, returns and quotations are saved. */
    checkout(payload: {
        transactionId?: string;
        transaction: Omit<Transaction, 'id'>;
        existingTransactionId?: string;
        convertFromQuotationId?: string;
    }): Promise<CheckoutResponse> {
        return request<CheckoutResponse>('/api/checkout', {
            method: 'POST',
            body: JSON.stringify(payload),
        });
    },

    importData(data: Record<string, unknown>): Promise<void> {
        return request('/api/data/import', {
            method: 'POST',
            body: JSON.stringify(data),
        });
    },

    resetData(confirmText = 'RESET'): Promise<void> {
        return request('/api/data/reset', {
            method: 'POST',
            body: JSON.stringify({ confirmText }),
        });
    },

    getAuditLogs(limit = 200): Promise<{ entries: AuditLogEntry[] }> {
        return request(`/api/audit?limit=${limit}`);
    },

    postAuditLog(entry: Omit<AuditLogEntry, 'id' | 'date' | 'userRole' | 'username'> & { userRole: string }): void {
        // Fire-and-forget mirror; failures are non-blocking by design.
        void request('/api/audit', {
            method: 'POST',
            body: JSON.stringify(entry),
        }).catch(() => { /* server trail is authoritative */ });
    },

    listCloses(params?: { periodType?: 'daily' | 'monthly' | 'yearly'; firmId?: string }): Promise<{
        dailyCloses: DailyClose[];
        monthlyCloses: MonthlyClose[];
        yearlyCloses: YearlyClose[];
    }> {
        const search = new URLSearchParams();
        if (params?.periodType) search.set('periodType', params.periodType);
        if (params?.firmId) search.set('firmId', params.firmId);
        const qs = search.toString();
        return request(`/api/closes${qs ? `?${qs}` : ''}`);
    },

    saveClose<T extends DailyClose | MonthlyClose | YearlyClose>(payload: {
        periodType: 'daily' | 'monthly' | 'yearly';
        date?: string;
        year?: number;
        month?: number;
        firmId?: string;
        expectedCash?: number;
        countedCash?: number;
        countedUpi?: number;
        countedCard?: number;
        variance?: number;
        snapshot: PeriodSummarySnapshot;
        monthlyBreakdown?: MonthlyBreakdownRow[];
        notes?: string;
    }): Promise<{ ok: boolean; created: boolean; close: T; auditId: number }> {
        return request('/api/closes', {
            method: 'POST',
            body: JSON.stringify(payload),
        });
    },

    deleteClose(id: string, reason?: string): Promise<{ ok: boolean; auditId?: number }> {
        return request(`/api/closes/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            body: reason ? JSON.stringify({ reason }) : undefined,
        });
    },

    listSecrets() {
        return request<{ configured: Record<string, { set: boolean; preview: string | null }> }>('/api/secrets');
    },

    putSecret(name: string, value: string) {
        return request<{ ok: boolean; configured: Record<string, boolean> }>(`/api/secrets/${name}`, {
            method: 'PUT',
            body: JSON.stringify({ value }),
        });
    },

    createBackup() {
        return request<{ ok: boolean; file: string }>('/api/backup', { method: 'POST' });
    },

    listBackups() {
        return request<{ backups: { name: string; sizeBytes: number; createdAt: string }[] }>('/api/backup');
    },

    /** Server-side GSP proxy — credentials never reach the browser. */
    generateEInvoiceProxy(transaction: unknown): Promise<{ irn: string; ackNo: string; ackDate: string }> {
        return request('/api/einvoice/generate', {
            method: 'POST',
            body: JSON.stringify({ transaction }),
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
    },

    generateEWayBillProxy(transaction: unknown): Promise<{ eWayBillNo: string; eWayBillDate: string }> {
        return request('/api/einvoice/ewaybill', {
            method: 'POST',
            body: JSON.stringify({ transaction }),
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
    },

    // Entity-scoped writes for collections staff may not overwrite as a whole
    opsCreateServiceJob(job: Omit<ServiceJob, 'id' | 'status' | 'receivedDate'> & { id?: string }): Promise<{
        serviceJob: ServiceJob;
        collections: { serviceJobs?: ServiceJob[] };
        versions: Record<string, number>;
    }> {
        return request('/api/ops/service-jobs', {
            method: 'POST',
            body: JSON.stringify(job),
        });
    },

    opsUpdateServiceJob(job: ServiceJob): Promise<{
        serviceJob: ServiceJob;
        collections: { serviceJobs?: ServiceJob[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/service-jobs/${encodeURIComponent(job.id)}`, {
            method: 'PATCH',
            body: JSON.stringify(job),
        });
    },

    opsCreateScrap(item: Omit<ScrapItem, 'id'> & { id?: string }): Promise<{
        scrapItem: ScrapItem;
        collections: { scrapInventory?: ScrapItem[] };
        versions: Record<string, number>;
    }> {
        return request('/api/ops/scrap', {
            method: 'POST',
            body: JSON.stringify(item),
        });
    },

    opsUpdateScrap(id: string, status: ScrapItem['status']): Promise<{
        scrapItem: ScrapItem;
        collections: { scrapInventory?: ScrapItem[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/scrap/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ status }),
        });
    },

    opsUpsertCustomerProfile(profile: CustomerProfile): Promise<{
        customerProfile: CustomerProfile;
        collections: { customerProfiles?: CustomerProfile[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/customers/${encodeURIComponent(profile.id)}`, {
            method: 'PUT',
            body: JSON.stringify(profile),
        });
    },

    opsMarkNotificationRead(id: string): Promise<{
        collections: { appNotifications?: AppNotification[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/notifications/${encodeURIComponent(id)}/read`, {
            method: 'PATCH',
        });
    },

    opsMarkAllNotificationsRead(): Promise<{
        collections: { appNotifications?: AppNotification[] };
        versions: Record<string, number>;
    }> {
        return request('/api/ops/notifications/mark-all-read', {
            method: 'POST',
        });
    },

    opsDismissNotification(id: string): Promise<{
        collections: { appNotifications?: AppNotification[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/notifications/${encodeURIComponent(id)}`, {
            method: 'DELETE',
        });
    },

    opsUpsertHeldBill(bill: HeldBill): Promise<{
        heldBill: HeldBill;
        collections: { heldBills?: HeldBill[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/held-bills/${encodeURIComponent(bill.id)}`, {
            method: 'PUT',
            body: JSON.stringify(bill),
        });
    },

    opsDeleteHeldBill(id: string): Promise<{
        collections: { heldBills?: HeldBill[] };
        versions: Record<string, number>;
    }> {
        return request(`/api/ops/held-bills/${encodeURIComponent(id)}`, {
            method: 'DELETE',
        });
    },

    opsPruneHeldBills(): Promise<{
        removedCount: number;
        collections: { heldBills?: HeldBill[] };
        versions: Record<string, number>;
    }> {
        return request('/api/ops/held-bills/prune', {
            method: 'POST',
        });
    },

    opsClearHeldBills(): Promise<{
        collections: { heldBills?: HeldBill[] };
        versions: Record<string, number>;
    }> {
        return request('/api/ops/held-bills', {
            method: 'DELETE',
        });
    },

    commands: {
        addStock(payload: {
            item: Omit<InventoryItem, 'id'>;
            options?: { referenceId?: string; reason?: string };
            versions?: CommandVersions;
        }): Promise<CommandResult & { item: InventoryItem }> {
            return request('/api/commands/stock/add', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        updateStockQuantity(payload: {
            inventoryItemId: string;
            quantityToAdd: number;
            versions?: CommandVersions;
        }): Promise<CommandResult & { changed: boolean }> {
            return request('/api/commands/stock/update-quantity', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        adjustStock(payload: {
            inventoryItemId: string;
            newQuantity: number;
            reason: string;
            versions?: CommandVersions;
        }): Promise<CommandResult> {
            return request('/api/commands/stock/adjust', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        performStockTake(payload: {
            adjustments: StockTakeAdjustment[];
            versions?: CommandVersions;
        }): Promise<CommandResult & { changed: boolean; adjustedCount: number; sessionId: string }> {
            return request('/api/commands/stock/stock-take', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        deleteTransaction(payload: {
            transactionId: string;
            confirmed?: boolean;
            versions?: CommandVersions;
        }): Promise<CommandResult & { deletedId?: string; dryRun?: boolean; warnings?: string[] }> {
            return request('/api/commands/transactions/delete', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        addPurchase(payload: {
            purchase: Omit<Purchase, 'id'>;
            id?: string;
            versions?: CommandVersions;
        }): Promise<CommandResult & { purchase: Purchase }> {
            return request('/api/commands/purchases/add', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        importPurchases(payload: {
            drafts: Omit<Purchase, 'id'>[];
            versions?: CommandVersions;
        }): Promise<CommandResult & { importedCount: number; imported: Purchase[] }> {
            return request('/api/commands/purchases/import', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        updatePurchase(payload: {
            purchase: Purchase;
            versions?: CommandVersions;
        }): Promise<CommandResult & { purchase: Purchase }> {
            return request('/api/commands/purchases/update', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        deletePurchase(payload: {
            purchaseId: string;
            confirmed?: boolean;
            versions?: CommandVersions;
        }): Promise<CommandResult & { deletedId?: string; dryRun?: boolean; canDelete?: boolean; error?: string }> {
            return request('/api/commands/purchases/delete', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },

        syncDueReminders(payload: {
            versions?: CommandVersions;
            now?: string;
        }): Promise<CommandResult & { changed: boolean }> {
            return request('/api/commands/notifications/sync-due-reminders', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        },
    },

    getSaleQueue(): Promise<SaleQueueSnapshot> {
        return request('/api/sale-queue');
    },

    addSaleQueueItem(item: {
        inventoryItemId: string;
        firmId: string;
        scannedCode: string;
        label: string;
        serialNumber?: string;
    }): Promise<{ item: SaleQueueItem } & SaleQueueSnapshot> {
        return request('/api/sale-queue', {
            method: 'POST',
            body: JSON.stringify(item),
        });
    },

    removeSaleQueueItem(inventoryItemId: string): Promise<{ ok: boolean; removed: boolean } & SaleQueueSnapshot> {
        return request(`/api/sale-queue/${encodeURIComponent(inventoryItemId)}`, {
            method: 'DELETE',
        });
    },

    clearSaleQueue(): Promise<{ ok: boolean; removedCount: number } & SaleQueueSnapshot> {
        return request('/api/sale-queue', {
            method: 'DELETE',
        });
    },

    claimSaleQueue(inventoryItemIds?: string[]): Promise<{
        claimToken: string;
        items: SaleQueueItem[];
        pendingCount: number;
        claimedCount: number;
        serverTime: string;
    }> {
        return request('/api/sale-queue/claim', {
            method: 'POST',
            body: JSON.stringify(inventoryItemIds ? { inventoryItemIds } : {}),
        });
    },

    releaseSaleQueue(
        claimToken: string,
        options?: { keepalive?: boolean }
    ): Promise<{ ok: boolean; releasedCount: number } & SaleQueueSnapshot> {
        return request('/api/sale-queue/release', {
            method: 'POST',
            body: JSON.stringify({ claimToken }),
            keepalive: options?.keepalive,
        });
    },

    completeSaleQueue(claimToken: string): Promise<{ ok: boolean; removedCount: number } & SaleQueueSnapshot> {
        return request('/api/sale-queue/complete', {
            method: 'POST',
            body: JSON.stringify({ claimToken }),
        });
    },
};

export interface CheckoutResponse extends CommandResult {
    transaction: Transaction;
}

export interface AuditLogEntry {
    id: string;
    date: string;
    action: string;
    entityType?: string;
    entityId?: string;
    userRole: string;
    username?: string;
    details?: string;
    snapshot?: string;
}

// ---------------------------------------------------------------------------
// AI + e-invoice helpers
// ---------------------------------------------------------------------------

function aiRequest<T>(path: string, body: unknown): Promise<T> {
    return request<T>(path, {
        method: 'POST',
        body: JSON.stringify(body),
        timeoutMs: UPLOAD_TIMEOUT_MS,
    });
}

export async function aiExtractPurchaseInvoice(body: {
    image: string;
    aiSettings: AiSettings;
    catalog?: { suppliers: { name: string }[]; productTypes: { brandName: string; name: string }[] };
}): Promise<PurchaseExtractionResult> {
    return aiRequest('/api/ai/extract-purchase-invoice', body);
}

export async function aiGetInsights(body: {
    aiSettings: AiSettings;
    period: string;
    businessSnapshot: AiBusinessSnapshot;
}): Promise<AiInsightsResult & { generatedAt?: string }> {
    return aiRequest('/api/ai/insights', body);
}

export async function aiTestConnection(body: {
    aiSettings: AiSettings;
}): Promise<{ ok: boolean; message: string }> {
    return aiRequest('/api/ai/test-connection', body);
}

export async function aiChat(body: {
    aiSettings: AiSettings;
    messages: AiChatMessage[];
    businessSnapshot: AiBusinessSnapshot;
    actionContext: AiActionContext;
}): Promise<AiChatResult> {
    return aiRequest('/api/ai/chat', body);
}

export async function aiOllamaModels(body: {
    aiSettings: AiSettings;
}): Promise<{
    available: string[];
    selected: {
        visionModel: string;
        textModel: string;
        tierSmall: string;
        tierMedium: string;
        tierLarge: string;
    };
    error?: string;
}> {
    return aiRequest('/api/ai/ollama-models', body);
}

export async function aiSemanticStatus(body: {
    aiSettings: AiSettings;
}): Promise<{ enabled: boolean; available: boolean; url: string; message: string; latencyMs?: number }> {
    return aiRequest('/api/ai/semantic-status', body);
}
