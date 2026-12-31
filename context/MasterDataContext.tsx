
import React, { createContext, useContext, ReactNode, useCallback, useMemo } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { ProductType, Supplier, CustomerProfile, CustomerMaster } from '../types.ts';
import { INITIAL_PRODUCT_TYPES } from '../constants.ts';
import { useToast } from './ToastContext.tsx';
import { findMatchingCustomer, generateCustomerId, isWalkInName, normalizeCustomerPhone } from '../utils/customerMigration.ts';

export type NewCustomerInput = Omit<CustomerMaster, 'id' | 'createdAt' | 'updatedAt'>;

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
    customers: CustomerMaster[];
    addCustomer: (newCustomer: NewCustomerInput) => CustomerMaster;
    updateCustomer: (updatedCustomer: CustomerMaster) => void;
    deleteCustomer: (customerId: string) => void;
    getCustomerById: (id: string) => CustomerMaster | undefined;
    /** Link a typed buyer to an existing master, creating one when new. Undefined for walk-ins. */
    ensureCustomer: (customer: NewCustomerInput) => string | undefined;
    /** Every master record including deleted tombstones; only the backfill needs this. */
    customerRecords: CustomerMaster[];
    replaceCustomers: (nextCustomers: CustomerMaster[]) => void;
    customerProfiles: CustomerProfile[];
    upsertCustomerProfile: (profile: CustomerProfile) => void;
    getCustomerProfile: (id: string) => CustomerProfile | undefined;
}

const MasterDataContext = createContext<MasterDataContextType | undefined>(undefined);

export const MasterDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const [productTypes, setProductTypes, ptLoading] = useApiStorage<ProductType[]>('productTypes', INITIAL_PRODUCT_TYPES);
    const [suppliers, setSuppliers, supLoading] = useApiStorage<Supplier[]>('suppliers', []);
    const [customerRecords, setCustomers, custLoading] = useApiStorage<CustomerMaster[]>('customers', []);
    const customers = useMemo(() => customerRecords.filter(c => !c.deletedAt), [customerRecords]);
    const [customerProfiles, setCustomerProfiles, cpLoading] = useApiStorage<CustomerProfile[]>('customerProfiles', []);

    const isLoading = ptLoading || supLoading || custLoading || cpLoading;

    const addCustomer = useCallback((newCustomer: NewCustomerInput): CustomerMaster => {
        const now = new Date().toISOString();
        const customer: CustomerMaster = {
            ...newCustomer,
            id: generateCustomerId(),
            name: newCustomer.name.trim(),
            phone: normalizeCustomerPhone(newCustomer.phone),
            gstin: newCustomer.gstin?.trim().toUpperCase() || undefined,
            address: newCustomer.address?.trim() || undefined,
            vehicleNumber: newCustomer.vehicleNumber?.trim() || undefined,
            vehicleModel: newCustomer.vehicleModel?.trim() || undefined,
            saleCategory: newCustomer.saleCategory || undefined,
            notes: newCustomer.notes?.trim() || undefined,
            createdAt: now,
            updatedAt: now,
        };
        setCustomers(prev => [customer, ...prev]);
        addToast(`Customer "${customer.name}" added!`, 'success');
        return customer;
    }, [setCustomers, addToast]);

    const ensureCustomer = useCallback((input: NewCustomerInput): string | undefined => {
        if (isWalkInName(input.name)) return undefined;
        return (findMatchingCustomer(customers, input.name, input.phone) ?? addCustomer(input)).id;
    }, [customers, addCustomer]);

    const updateCustomer = useCallback((updatedCustomer: CustomerMaster) => {
        const normalized: CustomerMaster = {
            ...updatedCustomer,
            name: updatedCustomer.name.trim(),
            phone: normalizeCustomerPhone(updatedCustomer.phone),
            gstin: updatedCustomer.gstin?.trim().toUpperCase() || undefined,
            address: updatedCustomer.address?.trim() || undefined,
            vehicleNumber: updatedCustomer.vehicleNumber?.trim() || undefined,
            vehicleModel: updatedCustomer.vehicleModel?.trim() || undefined,
            saleCategory: updatedCustomer.saleCategory || undefined,
            notes: updatedCustomer.notes?.trim() || undefined,
            updatedAt: new Date().toISOString(),
        };
        setCustomers(prev => prev.map(c => c.id === normalized.id ? normalized : c));
        addToast('Customer details updated!', 'success');
    }, [setCustomers, addToast]);

    const deleteCustomer = useCallback((customerId: string) => {
        // Leave a minimal tombstone: linked history still carries this id, and the
        // startup backfill would otherwise recreate the customer from it.
        const now = new Date().toISOString();
        setCustomers(prev => prev.map(c => c.id === customerId
            ? { id: c.id, name: c.name, phone: c.phone, createdAt: c.createdAt, updatedAt: now, deletedAt: now }
            : c));
        addToast('Customer deleted!', 'warning');
    }, [setCustomers, addToast]);

    const getCustomerById = useCallback(
        (id: string) => customers.find(c => c.id === id),
        [customers]
    );

    const replaceCustomers = useCallback((nextCustomers: CustomerMaster[]) => {
        setCustomers(nextCustomers);
    }, [setCustomers]);

    const upsertCustomerProfile = useCallback((profile: CustomerProfile) => {
        const existingMaster = customers.find(c => c.id === profile.id);
        if (existingMaster) {
            setCustomers(prev => prev.map(c => c.id === profile.id ? {
                ...c,
                creditLimit: profile.creditLimit,
                customPrices: profile.customPrices,
                notes: profile.notes ?? c.notes,
                updatedAt: new Date().toISOString(),
            } : c));
        } else {
            setCustomerProfiles(prev => {
                const idx = prev.findIndex(p => p.id === profile.id);
                if (idx >= 0) {
                    const updated = [...prev];
                    updated[idx] = profile;
                    return updated;
                }
                return [...prev, profile];
            });
        }
        addToast('Customer profile saved!', 'success');
    }, [customers, setCustomers, setCustomerProfiles, addToast]);

    const getCustomerProfile = useCallback((id: string): CustomerProfile | undefined => {
        const master = customers.find(c => c.id === id);
        if (master) {
            return {
                id: master.id,
                name: master.name,
                phone: master.phone,
                creditLimit: master.creditLimit,
                customPrices: master.customPrices,
                notes: master.notes,
            };
        }
        return customerProfiles.find(p => p.id === id);
    }, [customers, customerProfiles]);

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
        customers, addCustomer, ensureCustomer, updateCustomer, deleteCustomer, getCustomerById, customerRecords, replaceCustomers,
        customerProfiles, upsertCustomerProfile, getCustomerProfile,
    }), [
        isLoading,
        productTypes, addProductType, updateProductType, deleteProductType,
        suppliers, addSupplier, updateSupplier, deleteSupplier,
        customers, addCustomer, ensureCustomer, updateCustomer, deleteCustomer, getCustomerById, customerRecords, replaceCustomers,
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
