import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, ReactNode } from 'react';
import { useAuth } from './AuthContext.tsx';
import {
    TerminologyMode,
    TerminologyKey,
    DEFAULT_TERMINOLOGY_MODE,
    getTermLabel,
    getTermSubtitle,
    formatBatteryTechnology,
    readTerminologyMode,
    writeTerminologyMode,
} from '../utils/terminology.ts';

interface TerminologyContextType {
    mode: TerminologyMode;
    isSimpleMode: boolean;
    setMode: (mode: TerminologyMode) => void;
    toggleMode: () => void;
    t: (key: TerminologyKey) => string;
    subtitle: (key: TerminologyKey) => string | undefined;
    formatTechnology: (technology: string) => string;
}

const TerminologyContext = createContext<TerminologyContextType | undefined>(undefined);

function getBrowserStorage(): Storage | null {
    try {
        return typeof window !== 'undefined' ? window.localStorage : null;
    } catch {
        return null;
    }
}

export const TerminologyProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { user } = useAuth();
    const userId = user?.id ?? null;

    const [mode, setModeState] = useState<TerminologyMode>(() =>
        readTerminologyMode(getBrowserStorage(), userId),
    );

    useEffect(() => {
        setModeState(readTerminologyMode(getBrowserStorage(), userId));
    }, [userId]);

    const setMode = useCallback((nextMode: TerminologyMode) => {
        setModeState(nextMode);
        writeTerminologyMode(getBrowserStorage(), userId, nextMode);
    }, [userId]);

    const toggleMode = useCallback(() => {
        setModeState(prev => {
            const next: TerminologyMode = prev === 'simple' ? 'accounting' : 'simple';
            writeTerminologyMode(getBrowserStorage(), userId, next);
            return next;
        });
    }, [userId]);

    const t = useCallback((key: TerminologyKey) => getTermLabel(key, mode), [mode]);
    const subtitle = useCallback((key: TerminologyKey) => getTermSubtitle(key), []);
    const formatTechnology = useCallback(
        (technology: string) => formatBatteryTechnology(technology, mode),
        [mode],
    );

    const value = useMemo<TerminologyContextType>(() => ({
        mode,
        isSimpleMode: mode === 'simple',
        setMode,
        toggleMode,
        t,
        subtitle,
        formatTechnology,
    }), [mode, setMode, toggleMode, t, subtitle, formatTechnology]);

    return (
        <TerminologyContext.Provider value={value}>
            {children}
        </TerminologyContext.Provider>
    );
};

export const useTerminology = (): TerminologyContextType => {
    const context = useContext(TerminologyContext);
    if (context === undefined) {
        return {
            mode: DEFAULT_TERMINOLOGY_MODE,
            isSimpleMode: true,
            setMode: () => {},
            toggleMode: () => {},
            t: (key: TerminologyKey) => getTermLabel(key, DEFAULT_TERMINOLOGY_MODE),
            subtitle: (key: TerminologyKey) => getTermSubtitle(key),
            formatTechnology: (tech: string) => formatBatteryTechnology(tech, DEFAULT_TERMINOLOGY_MODE),
        };
    }
    return context;
};
