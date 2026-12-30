import React, { useId, useState } from 'react';
import { IconChevronDown } from './icons.tsx';

interface CollapsibleDisclosureProps {
    title: string;
    description?: string;
    badge?: string;
    defaultOpen?: boolean;
    children: React.ReactNode;
    className?: string;
}

export const CollapsibleDisclosure: React.FC<CollapsibleDisclosureProps> = ({
    title,
    description,
    badge,
    defaultOpen = false,
    children,
    className = '',
}) => {
    const [isOpen, setIsOpen] = useState(defaultOpen);
    const panelId = useId();

    return (
        <div className={`rounded-lg border border-border-color bg-bg-primary/40 ${className}`}>
            <button
                type="button"
                onClick={() => setIsOpen(prev => !prev)}
                aria-expanded={isOpen}
                aria-controls={panelId}
                className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left rounded-lg hover:bg-bg-tertiary/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-red transition-colors"
            >
                <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-text-primary">{title}</span>
                        {badge && (
                            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-bg-tertiary text-text-muted">
                                {badge}
                            </span>
                        )}
                    </div>
                    {description && (
                        <p className="text-xs text-text-muted mt-0.5">{description}</p>
                    )}
                </div>
                <IconChevronDown
                    className={`h-4 w-4 text-text-muted flex-shrink-0 transition-transform duration-150 ${isOpen ? 'rotate-180' : ''}`}
                />
            </button>
            {isOpen && (
                <div id={panelId} className="px-4 pb-4 pt-3 border-t border-border-color space-y-4">
                    {children}
                </div>
            )}
        </div>
    );
};
