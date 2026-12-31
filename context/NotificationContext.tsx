import React, { createContext, useContext, ReactNode, useEffect, useMemo, useCallback, useRef } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { api, ApiError } from '../utils/api.ts';
import { AppNotification } from '../types.ts';
import { useAppData } from './AppDataContext.tsx';
import { useConfig } from './ConfigContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { computeReminderSyncKey } from '../utils/domainCommands.ts';

interface NotificationContextType {
    notifications: AppNotification[];
    unreadCount: number;
    markAsRead: (id: string) => void;
    markAllRead: () => void;
    dismissNotification: (id: string) => void;
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

export const NotificationProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { transactions, purchases, serviceJobs, isLoading: appDataLoading } = useAppData();
    const { config } = useConfig();
    const { userRole } = useAuth();
    const isAdmin = userRole === 'admin';
    const [notifications, setNotifications, notifLoading, notifHandle] = useApiStorage<AppNotification[]>('appNotifications', [], { disableAutoPut: !isAdmin });
    const [lastSyncKey, , syncKeyLoading, syncKeyHandle] = useApiStorage<string>('notificationSyncKey', '', { disableAutoPut: !isAdmin });
    const syncInFlightRef = useRef(false);

    const adoptSyncResult = useCallback((
        collections: Record<string, unknown> | undefined,
        versions: Record<string, number> | undefined,
        broadcast: boolean,
    ) => {
        if (!collections || !versions) return;
        if ('notificationSyncKey' in collections && typeof versions.notificationSyncKey === 'number') {
            syncKeyHandle.adoptServerValue(collections.notificationSyncKey as string, versions.notificationSyncKey, { broadcast });
        }
        if ('appNotifications' in collections && typeof versions.appNotifications === 'number') {
            notifHandle.adoptServerValue(collections.appNotifications as AppNotification[], versions.appNotifications, { broadcast });
        }
    }, [syncKeyHandle, notifHandle]);

    const syncDueReminders = useCallback(() => {
        if (appDataLoading || notifLoading || syncKeyLoading || syncInFlightRef.current) return;

        const { syncKey } = computeReminderSyncKey(transactions, purchases, serviceJobs);
        if (syncKey === lastSyncKey) return;

        syncInFlightRef.current = true;
        void api.commands.syncDueReminders({
            versions: {
                notificationSyncKey: syncKeyHandle.getVersion(),
                appNotifications: notifHandle.getVersion(),
            },
        })
            .then(result => {
                if (result.changed) {
                    adoptSyncResult(result.collections, result.versions, true);
                }
            })
            .catch(err => {
                if (err instanceof ApiError && err.status === 409) {
                    adoptSyncResult(err.conflictCollections, err.conflictVersions, false);
                }
            })
            .finally(() => {
                syncInFlightRef.current = false;
            });
    }, [appDataLoading, notifLoading, syncKeyLoading, transactions, purchases, serviceJobs, lastSyncKey, syncKeyHandle, notifHandle, adoptSyncResult]);

    useEffect(() => {
        syncDueReminders();
        const interval = setInterval(syncDueReminders, 5 * 60 * 1000);
        return () => clearInterval(interval);
    }, [syncDueReminders]);

    useEffect(() => {
        if (!config.preferences.browserNotificationsEnabled) return;
        if (!('Notification' in window) || Notification.permission !== 'granted') return;

        const unread = notifications.filter(n => !n.read && (n.type === 'due_reminder' || n.type === 'overdue'));
        if (unread.length > 0) {
            const latest = unread[0];
            try {
                new Notification(latest.title, { body: latest.message, tag: latest.id });
            } catch { /* ignore */ }
        }
    }, [notifications, config.preferences.browserNotificationsEnabled]);

    const unreadCount = useMemo(() => notifications.filter(n => !n.read).length, [notifications]);

    /** Admin edits are saved by useApiStorage; staff send the single change instead. */
    const sendStaffChange = useCallback((send: () => ReturnType<typeof api.opsMarkAllNotificationsRead>) => {
        if (isAdmin) return;
        send()
            .then(res => adoptSyncResult(res.collections, res.versions, true))
            .catch(() => { void notifHandle.reload(); });
    }, [isAdmin, adoptSyncResult, notifHandle]);

    const markAsRead = useCallback((id: string) => {
        setNotifications(prev => prev.map(n => n.id === id ? { ...n, read: true } : n));
        sendStaffChange(() => api.opsMarkNotificationRead(id));
    }, [setNotifications, sendStaffChange]);

    const markAllRead = useCallback(() => {
        setNotifications(prev => prev.map(n => ({ ...n, read: true })));
        sendStaffChange(() => api.opsMarkAllNotificationsRead());
    }, [setNotifications, sendStaffChange]);

    const dismissNotification = useCallback((id: string) => {
        setNotifications(prev => prev.filter(n => n.id !== id));
        sendStaffChange(() => api.opsDismissNotification(id));
    }, [setNotifications, sendStaffChange]);

    // Memoized so provider re-renders (e.g. reminder syncs) do not recreate
    // the value identity for every consumer.
    const contextValue = useMemo(() => ({
        notifications,
        unreadCount,
        markAsRead,
        markAllRead,
        dismissNotification,
    }), [notifications, unreadCount, markAsRead, markAllRead, dismissNotification]);

    return (
        <NotificationContext.Provider value={contextValue}>
            {children}
        </NotificationContext.Provider>
    );
};

export const useNotifications = () => {
    const ctx = useContext(NotificationContext);
    if (!ctx) throw new Error('useNotifications must be used within NotificationProvider');
    return ctx;
};
