import React, { createContext, useContext, useRef, useState, useEffect, useCallback, useMemo, ReactNode } from 'react';
import { api, ApiError, setActiveWorkspaceId, setWorkspaceChangedHandler } from '../utils/api.ts';
import type { WorkspaceId, WorkspaceProvisionInput, WorkspaceStatus } from '../types.ts';

interface WorkspaceContextType {
    status: WorkspaceStatus | null;
    isLoading: boolean;
    isSwitching: boolean;
    isProvisioned: boolean;
    isDemoMode: boolean;
    activeMode: WorkspaceId;
    workspaceRevision: number;
    refreshStatus: () => Promise<WorkspaceStatus | null>;
    provisionWorkspace: (input: WorkspaceProvisionInput) => Promise<WorkspaceStatus>;
    switchMode: (mode: WorkspaceId, options?: { resetDemo?: boolean }) => Promise<WorkspaceStatus>;
    dismissSetupChecklist: (dismissed: boolean) => Promise<void>;
}

const WorkspaceContext = createContext<WorkspaceContextType | undefined>(undefined);

const WORKSPACE_CHANNEL_NAME = 'bsms-workspace-mode';

export const WorkspaceProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [status, setStatus] = useState<WorkspaceStatus | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [isSwitching, setIsSwitching] = useState(false);
    const [workspaceRevision, setWorkspaceRevision] = useState(0);

    const refreshStatus = useCallback(async (): Promise<WorkspaceStatus | null> => {
        try {
            const next = await api.getWorkspaceStatus();
            setActiveWorkspaceId(next.activeMode);
            setStatus(next);
            return next;
        } catch (err) {
            console.error('Failed to load workspace status:', err);
            return null;
        } finally {
            setIsLoading(false);
        }
    }, []);

    useEffect(() => {
        void refreshStatus();
    }, [refreshStatus]);

    // The mode is shared by all users: reload everything when the server reports another one.
    const reloadingRef = useRef(false);
    const reloadWorkspace = useCallback(async () => {
        if (reloadingRef.current) return;
        reloadingRef.current = true;
        try {
            api.invalidateHydration();
            await refreshStatus();
            setWorkspaceRevision(r => r + 1);
        } finally {
            reloadingRef.current = false;
        }
    }, [refreshStatus]);

    useEffect(() => {
        setWorkspaceChangedHandler(() => void reloadWorkspace());
        return () => setWorkspaceChangedHandler(null);
    }, [reloadWorkspace]);

    // Keep sibling tabs in sync if another tab switches workspace mode or provisions.
    useEffect(() => {
        if (typeof BroadcastChannel === 'undefined') return;
        let channel: BroadcastChannel | null = null;
        try {
            channel = new BroadcastChannel(WORKSPACE_CHANNEL_NAME);
            const onMessage = () => void reloadWorkspace();
            channel.addEventListener('message', onMessage);
            return () => {
                channel?.removeEventListener('message', onMessage);
                channel?.close();
            };
        } catch {
            return undefined;
        }
    }, [reloadWorkspace]);

    const broadcastWorkspaceChange = useCallback(() => {
        if (typeof BroadcastChannel === 'undefined') return;
        try {
            const ch = new BroadcastChannel(WORKSPACE_CHANNEL_NAME);
            ch.postMessage({ at: Date.now() });
            ch.close();
        } catch { /* ignore */ }
    }, []);

    const provisionWorkspace = useCallback(async (input: WorkspaceProvisionInput): Promise<WorkspaceStatus> => {
        setIsSwitching(true);
        try {
            const res = await api.provisionWorkspace(input);
            setActiveWorkspaceId(res.status.activeMode);
            api.invalidateHydration();
            setStatus(res.status);
            setWorkspaceRevision(r => r + 1);
            broadcastWorkspaceChange();
            return res.status;
        } catch (err) {
            // Another admin finished the setup first.
            if (err instanceof ApiError && err.code === 'already_provisioned') await reloadWorkspace();
            throw err;
        } finally {
            setIsSwitching(false);
        }
    }, [broadcastWorkspaceChange, reloadWorkspace]);

    const switchMode = useCallback(async (mode: WorkspaceId, options?: { resetDemo?: boolean }): Promise<WorkspaceStatus> => {
        setIsSwitching(true);
        try {
            const res = await api.switchWorkspaceMode(mode, options?.resetDemo ?? false);
            setActiveWorkspaceId(res.status.activeMode);
            api.invalidateHydration();
            setStatus(res.status);
            setWorkspaceRevision(r => r + 1);
            broadcastWorkspaceChange();
            return res.status;
        } finally {
            setIsSwitching(false);
        }
    }, [broadcastWorkspaceChange]);

    const dismissSetupChecklist = useCallback(async (dismissed: boolean): Promise<void> => {
        const res = await api.setSetupChecklistDismissed(dismissed);
        setStatus(res.status);
    }, []);

    const activeMode: WorkspaceId = status?.activeMode ?? 'live';
    const isProvisioned = Boolean(status?.provisioned);
    const isDemoMode = activeMode === 'demo';

    const value = useMemo<WorkspaceContextType>(() => ({
        status,
        isLoading,
        isSwitching,
        isProvisioned,
        isDemoMode,
        activeMode,
        workspaceRevision,
        refreshStatus,
        provisionWorkspace,
        switchMode,
        dismissSetupChecklist,
    }), [
        status,
        isLoading,
        isSwitching,
        isProvisioned,
        isDemoMode,
        activeMode,
        workspaceRevision,
        refreshStatus,
        provisionWorkspace,
        switchMode,
        dismissSetupChecklist,
    ]);

    return (
        <WorkspaceContext.Provider value={value}>
            {children}
        </WorkspaceContext.Provider>
    );
};

export const useWorkspace = (): WorkspaceContextType => {
    const ctx = useContext(WorkspaceContext);
    if (!ctx) {
        throw new Error('useWorkspace must be used within a WorkspaceProvider');
    }
    return ctx;
};
