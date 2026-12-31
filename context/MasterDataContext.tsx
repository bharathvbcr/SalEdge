
import React, { createContext, useContext, ReactNode, useCallback, useMemo } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { ProductType, Supplier, CustomerProfile } from '../types.ts';
import { INITIAL_PRODUCT_TYPES } from '../constants.ts';
import { useToast } from './ToastContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { api } from '../utils/api.ts';

interface MasterDataContextType {
    isLoading: boolean;
    productTypes: ProductType[];
    addProductType: (newProductType: Omit<ProductType, 'id'>) => ProductType;
    updateProductType: (updatedProductType: ProductType) => void;
    deleteProductType: (productTypeId: string) => void;
    suppliers: Supplier[];
    addSupplier: (newSupplier: Omit<Supplier, 'id'>) => Supplier;
    updateSupplier: (updatedSupplier: Supplier) => void;
    deleteSupplier: (supplierId: string) => void;
    customerProfiles: CustomerProfile[];
    upsertCustomerProfile: (profile: CustomerProfile) => void;
    getCustomerProfile: (id: string) => CustomerProfile | undefined;
}

const MasterDataContext = createContext<MasterDataContextType | undefined>(undefined);

export const MasterDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const { userRole } = useAuth();
    const isAdmin = userRole === 'admin';
    const [productTypes, setProductTypes, ptLoading] = useApiStorage<ProductType[]>(
        'productTypes',
        INITIAL_PRODUCT_TYPES,
        { disableAutoPut: !isAdmin },
    );
    const [suppliers, setSuppliers, supLoading] = useApiStorage<Supplier[]>(
        'suppliers',
        [],
        { disableAutoPut: !isAdmin, skipRemote: !isAdmin },
    );
    const [customerProfiles, setCustomerProfiles, cpLoading, cpHandle] = useApiStorage<CustomerProfile[]>(
        'customerProfiles',
        [],
        { disableAutoPut: !isAdmin },
    );

    const isLoading = ptLoading || supLoading || cpLoading;

    const upsertCustomerProfile = useCallback((profile: CustomerProfile) => {
        setCustomerProfiles(prev => {
            const idx = prev.findIndex(p => p.id === profile.id);
            if (idx >= 0) {
                const updated = [...prev];
                updated[idx] = profile;
                return updated;
            }
            return [...prev, profile];
        });

        if (!isAdmin) {
            void api.opsUpsertCustomerProfile(profile)
                .then(res => {
                    if (res.collections.customerProfiles && res.versions.customerProfiles !== undefined) {
                        cpHandle.adoptServerValue(res.collections.customerProfiles, res.versions.customerProfiles, { broadcast: true });
                    }
                    addToast('Customer profile saved!', 'success');
                })
                .catch(err => {
                    addToast(err instanceof Error ? err.message : 'Failed to save customer profile.', 'error');
                    void cpHandle.reload();
                });
            return;
        }

        addToast('Customer profile saved!', 'success');
    }, [isAdmin, setCustomerProfiles, cpHandle, addToast]);

    const getCustomerProfile = useCallback((id: string) => customerProfiles.find(p => p.id === id), [customerProfiles]);

    const addProductType = useCallback((newProductType: Omit<ProductType, 'id'>) => {
        const product: ProductType = {
            ...newProductType,
            id: `PROD${Date.now()}`,
        };
        setProductTypes(prev => [...prev, product]);
        addToast('New product type added!', 'success');
        return product;
    }, [setProductTypes, addToast]);

    const updateProductType = useCallback((updatedProductType: ProductType) => {
        setProductTypes(prev => prev.map(pt => pt.id === updatedProductType.id ? updatedProductType : pt));
        addToast('Product type updated!', 'info');
    }, [setProductTypes, addToast]);

    const deleteProductType = useCallback((productTypeId: string) => {
        setProductTypes(prev => prev.filter(pt => pt.id !== productTypeId));
        addToast('Product type deleted!', 'warning');
    }, [setProductTypes, addToast]);

    const addSupplier = useCallback((newSupplier: Omit<Supplier, 'id'>) => {
        const supplier: Supplier = {
            ...newSupplier,
            id: `SUP${Date.now()}`,
        };
        setSuppliers(prev => [...prev, supplier]);
        addToast('Supplier added successfully!', 'success');
        return supplier;
    }, [setSuppliers, addToast]);

    const updateSupplier = useCallback((updatedSupplier: Supplier) => {
        setSuppliers(prev => prev.map(s => s.id === updatedSupplier.id ? updatedSupplier : s));
        addToast('Supplier details updated!', 'info');
    }, [setSuppliers, addToast]);

    const deleteSupplier = useCallback((supplierId: string) => {
        setSuppliers(prev => prev.filter(s => s.id !== supplierId));
        addToast('Supplier deleted!', 'warning');
    }, [setSuppliers, addToast]);

    // Memoized context value: consumers only re-render when the underlying
    // collections actually change.
    const contextValue = useMemo(() => ({
        isLoading,
        productTypes, addProductType, updateProductType, deleteProductType,
        suppliers, addSupplier, updateSupplier, deleteSupplier,
        customerProfiles, upsertCustomerProfile, getCustomerProfile,
    }), [
        isLoading,
        productTypes, addProductType, updateProductType, deleteProductType,
        suppliers, addSupplier, updateSupplier, deleteSupplier,
        customerProfiles, upsertCustomerProfile, getCustomerProfile,
    ]);

    return (
        <MasterDataContext.Provider value={contextValue}>
            {children}
        </MasterDataContext.Provider>
    );
};

export const useMasterData = () => {
    const context = useContext(MasterDataContext);
    if (context === undefined) {
        throw new Error('useMasterData must be used within a MasterDataProvider');
    }
    return context;
};
