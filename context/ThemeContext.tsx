import React, { createContext, useContext, useEffect, useState, useCallback, Dispatch, SetStateAction } from 'react';
import useLocalStorage from '../hooks/useLocalStorage.tsx';

export type Theme = 'light' | 'dark' | 'high-contrast';
export type Density = 'compact' | 'comfort';

interface ThemeContextType {
    theme: Theme;
    setTheme: Dispatch<SetStateAction<Theme>>;
    density: Density;
    setDensity: Dispatch<SetStateAction<Density>>;
}

const VALID_THEMES: readonly Theme[] = ['light', 'dark', 'high-contrast'];
const VALID_DENSITIES: readonly Density[] = ['compact', 'comfort'];

const isValidTheme = (value: unknown): value is Theme =>
    typeof value === 'string' && (VALID_THEMES as readonly string[]).includes(value);

const isValidDensity = (value: unknown): value is Density =>
    typeof value === 'string' && (VALID_DENSITIES as readonly string[]).includes(value);

const getSystemDefaultTheme = (): Theme => {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        if (window.matchMedia('(prefers-contrast: more)').matches) {
            return 'high-contrast';
        }
    }
    return 'dark';
};

const getSystemDefaultDensity = (): Density => {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        if (window.matchMedia('(pointer: coarse)').matches) {
            return 'comfort';
        }
    }
    return 'compact';
};

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [savedTheme, setSavedTheme] = useLocalStorage<Theme | null>('theme', null);
    const [savedDensity, setSavedDensity] = useLocalStorage<Density | null>('density', null);

    const [systemTheme, setSystemTheme] = useState<Theme>(getSystemDefaultTheme);
    const [systemDensity, setSystemDensity] = useState<Density>(getSystemDefaultDensity);

    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

        const contrastQuery = window.matchMedia('(prefers-contrast: more)');
        const pointerQuery = window.matchMedia('(pointer: coarse)');

        const handleContrastChange = (event: MediaQueryListEvent) => {
            setSystemTheme(event.matches ? 'high-contrast' : 'dark');
        };
        const handlePointerChange = (event: MediaQueryListEvent) => {
            setSystemDensity(event.matches ? 'comfort' : 'compact');
        };

        contrastQuery.addEventListener?.('change', handleContrastChange);
        pointerQuery.addEventListener?.('change', handlePointerChange);

        return () => {
            contrastQuery.removeEventListener?.('change', handleContrastChange);
            pointerQuery.removeEventListener?.('change', handlePointerChange);
        };
    }, []);

    const theme: Theme = isValidTheme(savedTheme) ? savedTheme : systemTheme;
    const density: Density = isValidDensity(savedDensity) ? savedDensity : systemDensity;

    const setTheme: Dispatch<SetStateAction<Theme>> = useCallback((value) => {
        setSavedTheme(prev => {
            const current: Theme = isValidTheme(prev) ? prev : systemTheme;
            return typeof value === 'function' ? value(current) : value;
        });
    }, [setSavedTheme, systemTheme]);

    const setDensity: Dispatch<SetStateAction<Density>> = useCallback((value) => {
        setSavedDensity(prev => {
            const current: Density = isValidDensity(prev) ? prev : systemDensity;
            return typeof value === 'function' ? value(current) : value;
        });
    }, [setSavedDensity, systemDensity]);

    useEffect(() => {
        const root = window.document.body;
        root.classList.remove('light', 'dark', 'high-contrast');

        if (theme === 'high-contrast') {
            // Keep 'dark' active alongside 'high-contrast' so Tailwind dark: utilities stay compatible
            root.classList.add('dark', 'high-contrast');
        } else {
            root.classList.add(theme);
        }
    }, [theme]);

    useEffect(() => {
        const root = window.document.body;
        root.classList.remove('density-compact', 'density-comfort');
        root.classList.add(`density-${density}`);
    }, [density]);

    return (
        <ThemeContext.Provider value={{ theme, setTheme, density, setDensity }}>
            {children}
        </ThemeContext.Provider>
    );
};

export const useTheme = () => {
    const context = useContext(ThemeContext);
    if (context === undefined) {
        throw new Error('useTheme must be used within a ThemeProvider');
    }
    return context;
};