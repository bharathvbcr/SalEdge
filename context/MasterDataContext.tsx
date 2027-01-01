
import React, { createContext, useContext, ReactNode, useCallback, useMemo } from 'react';
import useApiStorage from '../hooks/useApiStorage.tsx';
import { ProductType, Supplier, CustomerProfile, CustomerMaster, ExpenseCategoryMaster } from '../types.ts';
import { useToast } from './ToastContext.tsx';
import { useAuth } from './AuthContext.tsx';
import { api } from '../utils/api.ts';
import { findMatchingCustomer, generateCustomerId, isWalkInName, normalizeCustomerPhone } from '../utils/customerMigration.ts';
import { DEFAULT_EXPENSE_CATEGORIES } from '../utils/expenses.ts';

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
    getCustomerProfile: (id: string) => CustomerProfile | undefined;
    expenseCategories: ExpenseCategoryMaster[];
    addExpenseCategory: (category: Omit<ExpenseCategoryMaster, 'id'>) => ExpenseCategoryMaster;
    updateExpenseCategory: (category: ExpenseCategoryMaster) => void;
    toggleArchiveExpenseCategory: (categoryId: string) => void;
}

const MasterDataContext = createContext<MasterDataContextType | undefined>(undefined);

export const MasterDataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { addToast } = useToast();
    const { userRole } = useAuth();
    const isAdmin = userRole === 'admin';
    const autoSaveForAdmin = useMemo(() => ({ disableAutoPut: !isAdmin }), [isAdmin]);
    const [productTypes, setProductTypes, ptLoading] = useApiStorage<ProductType[]>('productTypes', [], autoSaveForAdmin);
    const [suppliers, setSuppliers, supLoading] = useApiStorage<Supplier[]>(
        'suppliers',
        [],
        { disableAutoPut: !isAdmin, skipRemote: !isAdmin },
    );
    const [customerRecords, setCustomers, custLoading, customersHandle] = useApiStorage<CustomerMaster[]>('customers', [], autoSaveForAdmin);
    const customers = useMemo(() => customerRecords.filter(c => !c.deletedAt), [customerRecords]);
    // Pricing profiles of buyers who have no directory entry yet; new terms are saved on the entry itself.
    const [customerProfiles, , cpLoading] = useApiStorage<CustomerProfile[]>('customerProfiles', [], autoSaveForAdmin);
    const [expenseCategories, setExpenseCategories, expCatLoading] = useApiStorage<ExpenseCategoryMaster[]>(
        'expenseCategories',
        DEFAULT_EXPENSE_CATEGORIES,
        { disableAutoPut: !isAdmin, skipRemote: !isAdmin },
    );

    const isLoading = ptLoading || supLoading || custLoading || cpLoading || expCatLoading;

    /** Staff may not overwrite whole collections, so their change is sent as a single operation. */
    const sendStaffCustomerChange = useCallback((send: () => ReturnType<typeof api.opsCreateCustomer>) => {
        if (isAdmin) return;
        send()
            .then(({ collections, versions }) => {
                if (collections.customers && versions.customers !== undefined) {
                    customersHandle.adoptServerValue(collections.customers, versions.customers, { broadcast: true });
                }
            })
            .catch(err => {
                addToast(err instanceof Error ? err.message : 'Failed to save customer.', 'error');
                void customersHandle.reload();
            });
    }, [isAdmin, customersHandle, addToast]);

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
        sendStaffCustomerChange(() => api.opsCreateCustomer(customer));
        addToast(`Customer "${customer.name}" added!`, 'success');
        return customer;
    }, [setCustomers, sendStaffCustomerChange, addToast]);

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
        sendStaffCustomerChange(() => api.opsUpdateCustomer(normalized));
        addToast('Customer details updated!', 'success');
    }, [setCustomers, sendStaffCustomerChange, addToast]);

    const deleteCustomer = useCallback((customerId: string) => {
        // Leave a minimal tombstone: linked history still carries this id, and the
        // startup backfill would otherwise recreate the customer from it.
        const now = new Date().toISOString();
        setCustomers(prev => prev.map(c => c.id === customerId
            ? { id: c.id, name: c.name, phone: c.phone, createdAt: c.createdAt, updatedAt: now, deletedAt: now }
            : c));
        sendStaffCustomerChange(() => api.opsDeleteCustomer(customerId));
        addToast('Customer deleted!', 'warning');
    }, [setCustomers, sendStaffCustomerChange, addToast]);

    const getCustomerById = useCallback(
        (id: string) => customers.find(c => c.id === id),
        [customers]
    );

    const replaceCustomers = useCallback((nextCustomers: CustomerMaster[]) => {
        setCustomers(nextCustomers);
    }, [setCustomers]);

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

    const addExpenseCategory = useCallback((input: Omit<ExpenseCategoryMaster, 'id'>): ExpenseCategoryMaster => {
        const now = new Date().toISOString();
        const created: ExpenseCategoryMaster = {
            ...input,
            id: `EXPCAT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: input.name.trim(),
            defaultGstRate: input.defaultGstRate ?? 0,
            defaultHsnSac: input.defaultHsnSac?.trim() || undefined,
            defaultItcEligible: input.defaultItcEligible ?? ((input.defaultGstRate ?? 0) > 0),
            isArchived: false,
            isSystem: false,
            createdAt: now,
            updatedAt: now,
        };
        setExpenseCategories(prev => [...prev, created]);
        addToast(`Category "${created.name}" created!`, 'success');
        return created;
    }, [setExpenseCategories, addToast]);

    const updateExpenseCategory = useCallback((updated: ExpenseCategoryMaster) => {
        const now = new Date().toISOString();
        const normalized: ExpenseCategoryMaster = {
            ...updated,
            name: updated.name.trim(),
            defaultGstRate: updated.defaultGstRate ?? 0,
            defaultHsnSac: updated.defaultHsnSac?.trim() || undefined,
            defaultItcEligible: updated.defaultItcEligible ?? ((updated.defaultGstRate ?? 0) > 0),
            updatedAt: now,
        };
        setExpenseCategories(prev => prev.map(c => c.id === normalized.id ? normalized : c));
        addToast(`Category "${normalized.name}" updated!`, 'info');
    }, [setExpenseCategories, addToast]);

    const toggleArchiveExpenseCategory = useCallback((categoryId: string) => {
        const now = new Date().toISOString();
        setExpenseCategories(prev => prev.map(c => {
            if (c.id !== categoryId) return c;
            const nextArchived = !c.isArchived;
            addToast(`Category "${c.name}" ${nextArchived ? 'archived' : 'restored'}.`, nextArchived ? 'warning' : 'success');
            return { ...c, isArchived: nextArchived, updatedAt: now };
        }));
    }, [setExpenseCategories, addToast]);

    // Memoized context value: consumers only re-render when the underlying
    // collections actually change.
    const contextValue = useMemo(() => ({
        isLoading,
        productTypes, addProductType, updateProductType, deleteProductType,
        suppliers, addSupplier, updateSupplier, deleteSupplier,
        customers, addCustomer, ensureCustomer, updateCustomer, deleteCustomer, getCustomerById, customerRecords, replaceCustomers,
        customerProfiles, getCustomerProfile,
        expenseCategories, addExpenseCategory, updateExpenseCategory, toggleArchiveExpenseCategory,
    }), [
        isLoading,
        productTypes, addProductType, updateProductType, deleteProductType,
        suppliers, addSupplier, updateSupplier, deleteSupplier,
        customers, addCustomer, ensureCustomer, updateCustomer, deleteCustomer, getCustomerById, customerRecords, replaceCustomers,
        customerProfiles, getCustomerProfile,
        expenseCategories, addExpenseCategory, updateExpenseCategory, toggleArchiveExpenseCategory,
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
