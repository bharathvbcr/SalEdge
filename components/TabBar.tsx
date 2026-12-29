import React, { useRef } from 'react';

export interface TabItem<T extends string> {
    id: T;
    label: React.ReactNode;
}

export function getNextTabIndex(currentIndex: number, key: string, count: number): number | null {
    if (count <= 0) return null;
    switch (key) {
        case 'ArrowRight':
            return (currentIndex + 1) % count;
        case 'ArrowLeft':
            return (currentIndex - 1 + count) % count;
        case 'Home':
            return 0;
        case 'End':
            return count - 1;
        default:
            return null;
    }
}

interface TabBarProps<T extends string> {
    tabs: readonly TabItem<T>[];
    activeTab: T;
    onChange: (tab: NoInfer<T>) => void;
    ariaLabel: string;
    className?: string;
}

export function TabBar<T extends string>({
    tabs,
    activeTab,
    onChange,
    ariaLabel,
    className = '',
}: TabBarProps<T>) {
    const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
        const nextIndex = getNextTabIndex(index, e.key, tabs.length);
        if (nextIndex === null) return;
        e.preventDefault();
        const nextTab = tabs[nextIndex];
        if (nextTab) {
            onChange(nextTab.id);
            tabRefs.current[nextIndex]?.focus();
        }
    };

    return (
        <div role="tablist" aria-label={ariaLabel} className={`tab-bar ${className}`.trim()}>
            {tabs.map((tab, index) => {
                const isSelected = activeTab === tab.id;
                return (
                    <button
                        key={tab.id}
                        ref={(el) => {
                            tabRefs.current[index] = el;
                        }}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        tabIndex={isSelected ? 0 : -1}
                        onClick={() => onChange(tab.id)}
                        onKeyDown={(e) => handleKeyDown(e, index)}
                        className={`tab-btn ${isSelected ? 'active' : ''}`}
                    >
                        {tab.label}
                    </button>
                );
            })}
        </div>
    );
}
