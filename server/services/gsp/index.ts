import { genericGspAdapter } from './adapters/genericAdapter.js';
import { nicDirectGspAdapter } from './adapters/nicDirectAdapter.js';
import { cleartaxGspAdapter } from './adapters/cleartaxAdapter.js';
import type { GspAdapter, GspProviderId, GspProviderInfo } from './types.js';

const ADAPTERS: Record<GspProviderId, GspAdapter> = {
    generic: genericGspAdapter,
    'nic-direct': nicDirectGspAdapter,
    cleartax: cleartaxGspAdapter,
};

export function isValidGspProvider(id: unknown): id is GspProviderId {
    return typeof id === 'string' && id in ADAPTERS;
}

export function getGspAdapter(providerId?: string): GspAdapter {
    if (providerId && isValidGspProvider(providerId)) {
        return ADAPTERS[providerId];
    }
    return ADAPTERS.generic;
}

export function listGspProviders(): GspProviderInfo[] {
    return Object.values(ADAPTERS).map(a => ({
        id: a.id,
        label: a.label,
        description: a.description,
    }));
}

export * from './types.js';
export * from './ssrf.js';
export * from './errorNormalizer.js';
export * from './transport.js';
