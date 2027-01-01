import type { PartyType } from './partyLedger.ts';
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
    AppConfig,
    EInvoiceComplianceRecord,
    EInvoiceErrorDetail,
    GspProviderId,
    PurchaseExtractionResult,
    ReportPeriodPreference,
    WorkspaceId,
    WorkspaceProvisionInput,
    WorkspaceStatus,
    AppNotification,
    AuditLogEntry,
    CustomerMaster,
    DailyClose,
    ExpenseReceiptAttachment,
    HeldBill,
    InventoryItem,
    MonthlyBreakdownRow,
    MonthlyClose,
    PeriodSummarySnapshot,
    Purchase,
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
    errorCode?: string;
    gspError?: EInvoiceErrorDetail;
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
            errorCode?: string;
            gspError?: EInvoiceErrorDetail;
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
        this.errorCode = extras?.errorCode;
        this.gspError = extras?.gspError;
        this.conflicts = extras?.conflicts;
        this.conflictCollections = extras?.conflictCollections;
        this.conflictVersions = extras?.conflictVersions;
    }
}

export type CommandVersions = Record<string, number | undefined>;

interface CustomerChangeResult {
    collections: { customers?: CustomerMaster[] };
    versions: Record<string, number>;
}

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
// Exceeds Ollama's 180s VISION_TIMEOUT_MS so the client never aborts early.
export const EXTRACTION_TIMEOUT_MS = 195_000;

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
        // The server refuses changes meant for a workspace that is no longer active.
        'X-Workspace-Id': activeWorkspaceId,
        ...(options.headers as Record<string, string> | undefined),
    };
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(path, {
        ...options,
        credentials: 'include',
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
        let errorCode: string | undefined;
        let gspError: EInvoiceErrorDetail | undefined;
        let conflicts: ConflictItem[] | undefined;
        let conflictCollections: Record<string, unknown> | undefined;
        let conflictVersions: Record<string, number> | undefined;
        try {
            const body = await res.json();
            if (body.error) message = body.error;
            if (typeof body.code === 'string') code = body.code;
            if (body.data !== undefined) conflictData = body.data;
            if (typeof body.version === 'number') conflictVersion = body.version;
            if (typeof body.errorCode === 'string') errorCode = body.errorCode;
            if (body.gspError && typeof body.gspError === 'object') gspError = body.gspError as EInvoiceErrorDetail;
            if (Array.isArray(body.conflicts)) {
                conflicts = (body.conflicts as unknown[]).filter((c): c is ConflictItem => !!c && typeof c === 'object');
            }
            if (body.collections && typeof body.collections === 'object') conflictCollections = body.collections;
            if (body.versions && typeof body.versions === 'object') conflictVersions = body.versions;
        } catch { /* ignore */ }
        // An expired or invalidated session is not a "connection problem" —
        // surface it by ending the session so the lock screen re-authenticates
        // instead of letting users retry into the same 401.
        // Login/register/logout failures are excluded.
        const isAuthEndpoint =
            path.startsWith('/api/auth/login')
            || path.startsWith('/api/auth/register')
            || path.startsWith('/api/auth/logout');
        if (res.status === 401 && !isAuthEndpoint) {
            notifyUnauthorized();
        }
        if (code === 'workspace_mismatch') notifyWorkspaceChanged();
        throw new ApiError(message, res.status, {
            code, conflictData, conflictVersion, errorCode, gspError, conflicts, conflictCollections, conflictVersions,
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
    workspace: WorkspaceId;
}

let activeWorkspaceId: WorkspaceId = 'live';

export function getActiveWorkspaceId(): WorkspaceId {
    return activeWorkspaceId;
}

export function setActiveWorkspaceId(workspace: WorkspaceId): void {
    activeWorkspaceId = workspace;
}

let workspaceChangedHandler: (() => void) | null = null;

export function setWorkspaceChangedHandler(handler: (() => void) | null): void {
    workspaceChangedHandler = handler;
}

/** Another user or tab switched between Live Books and the Demo Sandbox. */
export function notifyWorkspaceChanged(): void {
    workspaceChangedHandler?.();
}

let hydrationPromise: Promise<HydratedData> | null = null;

export function hydrateAllData(force = false): Promise<HydratedData> {
    if (!hydrationPromise || force) {
        hydrationPromise = request<Record<string, unknown>>('/api/data')
            .then(payload => {
                const { __versions: versions, __workspace: workspace, ...data } = payload;
                const resolvedWorkspace: WorkspaceId = workspace === 'demo' ? 'demo' : 'live';
                if (resolvedWorkspace !== activeWorkspaceId) {
                    activeWorkspaceId = resolvedWorkspace;
                    notifyWorkspaceChanged();
                }
                return {
                    data,
                    versions: (versions as Record<string, number>) ?? {},
                    workspace: resolvedWorkspace,
                };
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

export interface HealthInfo {
    status: string;
    storage: string;
    port: number;
}

export interface NetworkInfo {
    lanHosts: string[];
    apiPort: number;
    frontendPort: number;
    protocol: 'http' | 'https';
    httpsAvailable: boolean;
}

/** Sends a cleared field as null: plain JSON drops it, and the server would keep the old value. */
function stringifyEdit(edit: object): string {
    return JSON.stringify(edit, (_key, value: unknown) => value === undefined ? null : value);
}

export const api = {
    getHealth() {
        return request<HealthInfo>('/api/health', { timeoutMs: 5_000 });
    },

    getNetworkInfo() {
        return request<NetworkInfo>('/api/network-info', { timeoutMs: 5_000 });
    },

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
        return request<{ ok: boolean; token?: string; user: ApiUser }>('/api/auth/change-password', {
            method: 'POST',
            body: JSON.stringify({ currentPassword, newPassword }),
        });
    },

    logout() {
        return request<{ ok: boolean }>('/api/auth/logout', {
            method: 'POST',
        });
    },

    logoutAll() {
        return request<{ ok: boolean; revokedCount?: number }>('/api/auth/logout-all', {
            method: 'POST',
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

    getWorkspaceStatus() {
        return request<WorkspaceStatus>('/api/workspace/status');
    },

    provisionWorkspace(input: WorkspaceProvisionInput) {
        return request<{ ok: boolean; status: WorkspaceStatus; config: AppConfig }>('/api/workspace/provision', {
            method: 'POST',
            body: JSON.stringify(input),
        });
    },

    switchWorkspaceMode(mode: WorkspaceId, resetDemo = false) {
        return request<{ ok: boolean; status: WorkspaceStatus }>('/api/workspace/mode', {
            method: 'POST',
            body: JSON.stringify({ mode, resetDemo }),
        });
    },

    setSetupChecklistDismissed(dismissed: boolean) {
        return request<{ ok: boolean; status: WorkspaceStatus }>('/api/workspace/checklist', {
            method: 'POST',
            body: JSON.stringify({ dismissed }),
        });
    },

    getData<T>(key: string): Promise<{ data: T; version: number; workspace: WorkspaceId } | null> {
        return hydrateAllData()
            .then(({ data, versions, workspace }) => {
                if (!(key in data)) return null;
                return { data: data[key] as T, version: versions[key] ?? 1, workspace };
            })
            .catch(err => {
                if (err instanceof ApiError && err.status === 404) return null;
                throw err;
            });
    },

    /** Fresh per-key read bypassing the boot cache (used after conflicts). */
    refetchData<T>(key: string): Promise<{ data: T; version: number; workspace?: WorkspaceId } | null> {
        return request<{ data: T; version: number; workspace?: WorkspaceId }>(`/api/data/${key}`).catch(err => {
            if (err instanceof ApiError && err.status === 404) return null;
            throw err;
        });
    },

    getAllData(): Promise<Record<string, unknown>> {
        return hydrateAllData().then(({ data, workspace }) => ({ ...data, __workspace: workspace }));
    },

    invalidateHydration(): void {
        hydrationPromise = null;
    },

    putData<T>(key: string, value: T, version?: number, workspace?: WorkspaceId): Promise<{ version: number; workspace?: WorkspaceId }> {
        const targetWorkspace = workspace ?? activeWorkspaceId;
        return request(`/api/data/${key}`, {
            method: 'PUT',
            headers: { 'X-Workspace-Id': targetWorkspace },
            body: JSON.stringify({ value, version, workspace: targetWorkspace }),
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

    getAllDataVersions(): Promise<Record<string, number>> {
        return hydrateAllData(true).then(({ versions }) => versions);
    },

    /** `expectedVersions` lets the server refuse to replace collections that changed since they were read. */
    importData(
        data: Record<string, unknown>,
        expectedVersions: Record<string, number>,
    ): Promise<{ ok?: boolean; imported?: string[]; snapshotKey?: string }> {
        return request('/api/data/import', {
            method: 'POST',
            body: JSON.stringify({ ...data, expectedVersions }),
        });
    },

    resetData(confirmText = 'RESET'): Promise<void> {
        return request('/api/data/reset', {
            method: 'POST',
            body: JSON.stringify({ confirmText }),
        });
    },

    getAuditLogs(
        params: number | {
            limit?: number;
            offset?: number;
            action?: string;
            source?: 'server' | 'client';
            username?: string;
            search?: string;
        } = 50
    ): Promise<{ entries: AuditLogEntry[]; total: number; limit: number; offset: number }> {
        const query = new URLSearchParams();
        if (typeof params === 'number') {
            query.set('limit', String(params));
        } else {
            if (params.limit !== undefined) query.set('limit', String(params.limit));
            if (params.offset !== undefined) query.set('offset', String(params.offset));
            if (params.action) query.set('action', params.action);
            if (params.source) query.set('source', params.source);
            if (params.username) query.set('username', params.username);
            if (params.search) query.set('search', params.search);
        }
        return request(`/api/audit?${query.toString()}`);
    },

    verifyAuditLogs(): Promise<AuditVerifyResult> {
        return request('/api/audit/verify');
    },

    async exportAuditLogs(
        format: 'csv' | 'jsonl',
        filters?: { action?: string; source?: 'server' | 'client'; username?: string; search?: string }
    ): Promise<{ blob: Blob; filename: string }> {
        const query = new URLSearchParams({ format });
        if (filters?.action) query.set('action', filters.action);
        if (filters?.source) query.set('source', filters.source);
        if (filters?.username) query.set('username', filters.username);
        if (filters?.search) query.set('search', filters.search);

        const token = getToken();
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetch(`/api/audit/export?${query.toString()}`, {
            method: 'GET',
            credentials: 'include',
            headers,
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });

        if (!res.ok) {
            let message = `Export failed (${res.status})`;
            try {
                const body = await res.json();
                if (body.error) message = body.error;
            } catch { /* ignore */ }
            if (res.status === 401) notifyUnauthorized();
            throw new ApiError(message, res.status);
        }

        const disposition = res.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="([^"]+)"/);
        const filename = match?.[1] || `saledge-audit-log.${format}`;
        const blob = await res.blob();
        return { blob, filename };
    },

    getAuditLogSnapshot(id: string): Promise<AuditLogEntry & { snapshot: string | null }> {
        return request(`/api/audit/${encodeURIComponent(id)}`);
    },

    postAuditLog(entry: Omit<AuditLogEntry, 'id' | 'date' | 'userRole' | 'username' | 'hasSnapshot'> & { userRole: string }): Promise<{ ok: boolean; id: number } | null> {
        // Non-blocking mirror; returns server ID when available so the UI can fetch snapshots lazily.
        return request<{ ok: boolean; id: number }>('/api/audit', {
            method: 'POST',
            body: JSON.stringify(entry),
        }).catch(() => null);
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

    /** Creates a server-side SQLite backup and returns its filename (no filesystem path). */
    createBackup() {
        return request<{
            ok: boolean;
            file: string;
            backup?: BackupItem | null;
            exportStatus?: BackupExportStatus;
        }>('/api/backup', { method: 'POST' });
    },

    listBackups() {
        return request<BackupStatusResponse>('/api/backup');
    },

    async downloadBackup(name: string): Promise<Blob> {
        const token = getToken();
        const headers: Record<string, string> = {};
        if (token) {
            headers.Authorization = `Bearer ${token}`;
        }
        const res = await fetch(`/api/backup/${encodeURIComponent(name)}`, {
            method: 'GET',
            headers,
            credentials: 'include',
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
        if (!res.ok) {
            let message = `Download failed (${res.status})`;
            try {
                const body = await res.json();
                if (body.error) message = body.error;
            } catch { /* ignore */ }
            if (res.status === 401) {
                notifyUnauthorized();
            }
            throw new ApiError(message, res.status);
        }
        return res.blob();
    },

    stageRestore(name: string) {
        return request<{ ok: boolean; pendingRestore: PendingRestoreInfo; message: string }>(
            `/api/backup/${encodeURIComponent(name)}/stage-restore`,
            { method: 'POST' }
        );
    },

    listSnapshots() {
        return request<{ snapshots: DataSnapshotItem[] }>('/api/data/snapshots');
    },

    restoreSnapshot(key: string) {
        return request<{
            ok: boolean;
            restoredKey: string;
            restoredCollections: string[];
            safetySnapshotKey: string;
        }>(`/api/data/snapshots/${encodeURIComponent(key)}/restore`, { method: 'POST' });
    },

    /** Server-side GSP proxy — credentials never reach the browser. */
    generateEInvoiceProxy(
        transaction: unknown,
        provider?: GspProviderId
    ): Promise<{ irn: string; ackNo: string; ackDate: string; provider?: GspProviderId; record?: EInvoiceComplianceRecord }> {
        return request('/api/einvoice/generate', {
            method: 'POST',
            body: JSON.stringify({ transaction, ...(provider ? { provider } : {}) }),
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
    },

    generateEWayBillProxy(
        transaction: unknown,
        provider?: GspProviderId
    ): Promise<{ eWayBillNo: string; eWayBillDate: string; provider?: GspProviderId; record?: EInvoiceComplianceRecord }> {
        return request('/api/einvoice/ewaybill', {
            method: 'POST',
            body: JSON.stringify({ transaction, ...(provider ? { provider } : {}) }),
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
    },

    cancelEInvoiceProxy(payload: {
        transactionId: string;
        irn?: string;
        ackDate?: string;
        reasonCode: string;
        remarks: string;
        provider?: GspProviderId;
    }): Promise<{ irn: string; cancelDate: string; status: 'Cancelled'; provider?: GspProviderId; record?: EInvoiceComplianceRecord }> {
        return request('/api/einvoice/cancel', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
    },

    cancelEWayBillProxy(payload: {
        transactionId: string;
        eWayBillNo?: string;
        eWayBillDate?: string;
        reasonCode: string;
        remarks: string;
        provider?: GspProviderId;
    }): Promise<{ eWayBillNo: string; cancelDate: string; status: 'Cancelled'; provider?: GspProviderId; record?: EInvoiceComplianceRecord }> {
        return request('/api/einvoice/ewaybill/cancel', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: UPLOAD_TIMEOUT_MS,
        });
    },

    getEInvoiceStatus(transactionId: string): Promise<{ found: boolean; record: EInvoiceComplianceRecord | null }> {
        return request(`/api/einvoice/status/${encodeURIComponent(transactionId)}`);
    },

    downloadPartyStatement(params: {
        partyType: PartyType;
        partyId: string;
        format: 'csv' | 'pdf';
        from?: string;
        to?: string;
        firmId?: string;
    }): Promise<void> {
        const qs = new URLSearchParams({
            partyType: params.partyType,
            partyId: params.partyId,
            format: params.format,
        });
        if (params.from) qs.set('from', params.from);
        if (params.to) qs.set('to', params.to);
        if (params.firmId) qs.set('firmId', params.firmId);
        return downloadAuthenticatedFile(
            `/api/exports/party-statement?${qs.toString()}`,
            `${params.partyType.toLowerCase()}-statement.${params.format}`
        );
    },

    downloadStockValuationCsv(): Promise<void> {
        return downloadAuthenticatedFile('/api/exports/stock-valuation?format=csv', 'stock-valuation.csv');
    },

    downloadAgingCsv(type: 'receivables' | 'payables', firmId = 'all'): Promise<void> {
        const qs = new URLSearchParams({ type, firmId, format: 'csv' });
        return downloadAuthenticatedFile(`/api/exports/aging?${qs.toString()}`, `${type}-aging.csv`);
    },

    downloadCaPack(params: {
        format: 'xlsx' | 'tally-xml';
        period?: string;
        from?: string;
        to?: string;
        firmId?: string;
    }): Promise<void> {
        const qs = new URLSearchParams({ format: params.format });
        if (params.period) qs.set('period', params.period);
        if (params.from) qs.set('from', params.from);
        if (params.to) qs.set('to', params.to);
        if (params.firmId) qs.set('firmId', params.firmId);
        const ext = params.format === 'xlsx' ? 'xlsx' : 'xml';
        return downloadAuthenticatedFile(
            `/api/exports/ca-pack?${qs.toString()}`,
            `saledge-ca-pack.${ext}`,
            UPLOAD_TIMEOUT_MS
        );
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
            body: stringifyEdit(job),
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

    opsCreateCustomer(customer: CustomerMaster): Promise<CustomerChangeResult> {
        return request('/api/ops/customers', { method: 'POST', body: JSON.stringify(customer) });
    },

    opsUpdateCustomer(customer: CustomerMaster): Promise<CustomerChangeResult> {
        return request(`/api/ops/customers/${encodeURIComponent(customer.id)}`, {
            method: 'PATCH',
            body: stringifyEdit(customer),
        });
    },

    opsDeleteCustomer(id: string): Promise<CustomerChangeResult> {
        return request(`/api/ops/customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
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

        /** Run one named shop workflow; see server/services/workflows.ts. */
        workflow<T extends object>(name: string, input: object): Promise<CommandResult & { auditId?: number } & T> {
            return request(`/api/commands/workflows/${name}`, {
                method: 'POST',
                body: JSON.stringify(input),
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

async function downloadAuthenticatedFile(
    path: string,
    fallbackFilename: string,
    timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<void> {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(path, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
        let message = `Export failed (${res.status})`;
        try {
            const body = await res.json();
            if (body.error) message = body.error;
        } catch { /* ignore */ }
        if (res.status === 401) {
            notifyUnauthorized();
        }
        throw new ApiError(message, res.status);
    }

    const disposition = res.headers.get('Content-Disposition') || '';
    const match = /filename="?([^";\n]+)"?/i.exec(disposition);
    const filename = match?.[1] || fallbackFilename;

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.visibility = 'hidden';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type BackupTier = 'manual' | 'scheduled' | 'shutdown' | 'pre-restore';

export interface BackupExportRecord {
    ok: boolean;
    destination?: string;
    exportedAt: string;
    error?: string;
}

export interface BackupItem {
    name: string;
    sizeBytes: number;
    createdAt: string;
    label: BackupTier;
    sha256: string | null;
    integrityCheck: 'ok' | 'unverified';
    verified: boolean;
    verifiedAt: string | null;
    exported?: BackupExportRecord;
}

export interface BackupExportStatus {
    enabled: boolean;
    exportDir: string | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    lastStatus: 'disabled' | 'idle' | 'ok' | 'error';
    lastError: string | null;
    lastExportedFile: string | null;
}

export interface PendingRestoreInfo {
    backupName: string;
    sha256: string;
    stagedAt: string;
    stagedBy: string;
    status: 'pending' | 'failed';
    failedAt?: string;
    error?: string;
}

export interface BackupStatusResponse {
    backups: BackupItem[];
    exportStatus: BackupExportStatus;
    pendingRestore: PendingRestoreInfo | null;
    retention?: Record<BackupTier, number>;
}

export interface DataSnapshotItem {
    key: string;
    reason: string;
    at: string;
    collectionCount: number;
    collections: string[];
}

export interface CheckoutResponse extends CommandResult {
    transaction: Transaction;
}

export type { AuditLogEntry };

export interface AuditVerifyResult {
    valid: boolean;
    checkedCount: number;
    legacyCount: number;
    firstBrokenId: number | null;
    headHash: string | null;
}

// ---------------------------------------------------------------------------
// AI + e-invoice helpers
// ---------------------------------------------------------------------------

function aiRequest<T>(path: string, body: unknown, timeoutMs = UPLOAD_TIMEOUT_MS): Promise<T> {
    return request<T>(path, {
        method: 'POST',
        body: JSON.stringify(body),
        timeoutMs,
    });
}

export async function aiExtractPurchaseInvoice(body: {
    image: string;
    aiSettings: AiSettings;
    catalog?: { suppliers?: { id?: string; name: string; gstin?: string }[]; productTypes?: { id?: string; brandName: string; name: string; hsnCode?: string }[] };
    bypassCache?: boolean;
}): Promise<PurchaseExtractionResult> {
    return aiRequest('/api/ai/extract-purchase-invoice', body, EXTRACTION_TIMEOUT_MS);
}

export async function aiGetInsights(body: {
    aiSettings: AiSettings;
    period: ReportPeriodPreference | string;
    referenceDate?: string;
    businessSnapshot?: AiBusinessSnapshot;
}): Promise<AiInsightsResult & {
    generatedAt?: string;
    period?: string;
    periodKey?: ReportPeriodPreference;
    periodStartDate?: string;
    periodEndDate?: string;
}> {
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
    period?: ReportPeriodPreference;
    referenceDate?: string;
    businessSnapshot?: AiBusinessSnapshot;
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

// ---------------------------------------------------------------------------
// Server-side expense receipt storage helpers
// ---------------------------------------------------------------------------

export async function uploadExpenseReceipt(payload: {
    filename: string;
    mimeType: string;
    dataBase64: string;
}): Promise<{ receipt: ExpenseReceiptAttachment }> {
    return request<{ receipt: ExpenseReceiptAttachment }>('/api/expenses/receipts', {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: UPLOAD_TIMEOUT_MS,
    });
}

export async function fetchExpenseReceiptBlob(receiptId: string, filename?: string, download = false): Promise<Blob> {
    const token = getToken();
    const params = new URLSearchParams();
    if (filename) params.set('filename', filename);
    if (download) params.set('download', '1');
    const qs = params.toString();
    const headers: Record<string, string> = {
        'X-Workspace-Id': activeWorkspaceId,
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`/api/expenses/receipts/${encodeURIComponent(receiptId)}${qs ? `?${qs}` : ''}`, {
        method: 'GET',
        credentials: 'include',
        headers,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
        let message = `Failed to load receipt (${res.status})`;
        try {
            const body = await res.json();
            if (body.error) message = body.error;
        } catch { /* ignore */ }
        throw new ApiError(message, res.status);
    }
    return res.blob();
}

export async function deleteExpenseReceipt(receiptId: string): Promise<{ ok: boolean; deleted: boolean }> {
    return request<{ ok: boolean; deleted: boolean }>(`/api/expenses/receipts/${encodeURIComponent(receiptId)}`, {
        method: 'DELETE',
    });
}
