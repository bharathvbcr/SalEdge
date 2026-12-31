import {
    CustomerMaster,
    InventoryItem,
    InventoryLog,
    ProductType,
    Supplier,
} from '../types.ts';
import { findProduct, findSupplier } from './purchaseMatching.ts';
import { findMatchingCustomer, generateCustomerId, normalizeCustomerPhone } from './customerMigration.ts';
import { sharedInventoryFirmId } from './sharedInventory.ts';
import {
    MigrationEntityType,
    normalizeIsoDate,
    parseNumericAmount,
} from './migrationParsers.ts';
import { TallyXmlParseResult } from './tallyXmlParser.ts';

export interface ExistingMigrationData {
    productTypes: ProductType[];
    inventory: InventoryItem[];
    inventoryLogs: InventoryLog[];
    suppliers: Supplier[];
    /** Includes removed customers: the import writes the whole collection back. */
    customers: CustomerMaster[];
}

export interface MigrationSkippedDuplicate {
    row: number;
    entity: 'Product' | 'Customer' | 'Supplier';
    name: string;
    matchedExisting: string;
}

export interface MigrationValidationError {
    row: number;
    entity: 'Product' | 'Customer' | 'Supplier';
    message: string;
}

export interface MigrationDryRunResult {
    newProducts: ProductType[];
    newInventory: InventoryItem[];
    newInventoryLogs: InventoryLog[];
    newCustomers: CustomerMaster[];
    newSuppliers: Supplier[];
    skippedDuplicates: MigrationSkippedDuplicate[];
    errors: MigrationValidationError[];
    totals: {
        openingStockUnits: number;
        openingStockValue: number;
        openingReceivables: number;
        openingPayables: number;
    };
}

const VALID_TECHNOLOGIES = new Set(['Tubular', 'Flat Plate', 'SMF', 'Gel', 'Lithium']);

function normalizeTechnology(raw?: string): ProductType['specifications']['technology'] {
    if (!raw) return undefined;
    const lower = raw.trim().toLowerCase();
    for (const tech of VALID_TECHNOLOGIES) {
        if (tech.toLowerCase() === lower) {
            return tech as ProductType['specifications']['technology'];
        }
    }
    if (lower.includes('tubular')) return 'Tubular';
    if (lower.includes('flat')) return 'Flat Plate';
    if (lower.includes('smf') || lower.includes('vrla')) return 'SMF';
    if (lower.includes('gel')) return 'Gel';
    if (lower.includes('lithium') || lower.includes('li-ion') || lower.includes('lfp')) return 'Lithium';
    return undefined;
}

function inferSpecsFromName(name: string): { capacity: string; voltage: string } {
    const capMatch = name.match(/\b(\d+(?:\.\d+)?)\s*ah\b/i);
    const voltMatch = name.match(/\b(\d+(?:\.\d+)?)\s*v\b/i);
    return {
        capacity: capMatch ? `${capMatch[1]}Ah` : 'Standard',
        voltage: voltMatch ? `${voltMatch[1]}V` : '12V',
    };
}

/**
 * Party balance where positive means the normal side: a customer owes us, or we
 * owe a supplier. An explicit "Dr"/"Cr" suffix decides the side over the sign.
 */
function parsePartyBalance(raw: string, party: 'customer' | 'supplier'): number {
    const amount = raw ? parseNumericAmount(raw) : 0;
    const side = raw.match(/(dr|cr)\.?\s*$/i)?.[1].toLowerCase();
    if (!side) return amount;
    return Math.abs(amount) * (side === (party === 'customer' ? 'dr' : 'cr') ? 1 : -1);
}

function createEmptyDryRun(): MigrationDryRunResult {
    return {
        newProducts: [],
        newInventory: [],
        newInventoryLogs: [],
        newCustomers: [],
        newSuppliers: [],
        skippedDuplicates: [],
        errors: [],
        totals: {
            openingStockUnits: 0,
            openingStockValue: 0,
            openingReceivables: 0,
            openingPayables: 0,
        },
    };
}

export function buildDryRunFromMappedRows(
    rows: Record<string, string>[],
    entityType: MigrationEntityType,
    columnMapping: Record<string, string>,
    existing: ExistingMigrationData,
    asOfDate = new Date().toISOString().split('T')[0]
): MigrationDryRunResult {
    const result = createEmptyDryRun();
    const nowIso = new Date().toISOString();
    const baseTs = Date.now();
    const getVal = (row: Record<string, string>, field: string): string => {
        const col = columnMapping[field];
        if (!col) return '';
        return (row[col] ?? '').trim();
    };

    if (entityType === 'products') {
        const knownProducts = [...existing.productTypes];

        rows.forEach((row, index) => {
            const rowNum = index + 2; // 1-indexed + header row
            const rawName = getVal(row, 'name');
            const rawBrand = getVal(row, 'brandName');

            if (!rawName) {
                result.errors.push({ row: rowNum, entity: 'Product', message: 'Missing required product name.' });
                return;
            }

            let brandName = rawBrand;
            let name = rawName;
            if (!brandName) {
                const parts = rawName.split(/\s+/);
                if (parts.length >= 2) {
                    brandName = parts[0];
                    name = parts.slice(1).join(' ');
                } else {
                    brandName = 'General';
                }
            }

            const fullName = `${brandName} ${name}`.trim();
            const duplicate = findProduct(knownProducts, fullName);
            if (duplicate) {
                result.skippedDuplicates.push({
                    row: rowNum,
                    entity: 'Product',
                    name: fullName,
                    matchedExisting: `${duplicate.brandName} ${duplicate.name}`,
                });
                return;
            }

            const openingStockRaw = getVal(row, 'openingStock');
            const openingStock = openingStockRaw ? parseNumericAmount(openingStockRaw) : 0;
            if (Number.isNaN(openingStock) || openingStock < 0) {
                result.errors.push({ row: rowNum, entity: 'Product', message: `Invalid opening stock "${openingStockRaw}".` });
                return;
            }

            const purchasePriceRaw = getVal(row, 'purchasePrice');
            const purchasePrice = purchasePriceRaw ? parseNumericAmount(purchasePriceRaw) : 0;
            if (Number.isNaN(purchasePrice) || purchasePrice < 0) {
                result.errors.push({ row: rowNum, entity: 'Product', message: `Invalid purchase price "${purchasePriceRaw}".` });
                return;
            }

            const mrpRaw = getVal(row, 'mrp');
            const parsedMrp = mrpRaw ? parseNumericAmount(mrpRaw) : 0;
            if (Number.isNaN(parsedMrp) || parsedMrp < 0) {
                result.errors.push({ row: rowNum, entity: 'Product', message: `Invalid MRP "${mrpRaw}".` });
                return;
            }
            const mrp = parsedMrp > 0 ? parsedMrp : purchasePrice;

            const inferred = inferSpecsFromName(fullName);
            const lowStockRaw = getVal(row, 'lowStockThreshold');
            const lowStock = lowStockRaw ? parseNumericAmount(lowStockRaw) : undefined;
            const guarRaw = getVal(row, 'defaultGuaranteeMonths');
            const guar = guarRaw ? parseNumericAmount(guarRaw) : undefined;
            const warrRaw = getVal(row, 'defaultWarrantyMonths');
            const warr = warrRaw ? parseNumericAmount(warrRaw) : undefined;

            const productId = `PROD-MIG-${baseTs}-${index + 1}`;
            const product: ProductType = {
                id: productId,
                brandName,
                name,
                category: getVal(row, 'category') || 'Battery',
                hsnCode: getVal(row, 'hsnCode') || undefined,
                specifications: {
                    capacity: getVal(row, 'capacity') || inferred.capacity,
                    voltage: getVal(row, 'voltage') || inferred.voltage,
                    technology: normalizeTechnology(getVal(row, 'technology')),
                },
                barcode: getVal(row, 'barcode') || undefined,
                lowStockThreshold: lowStock && !Number.isNaN(lowStock) && lowStock >= 0 ? Math.round(lowStock) : undefined,
                defaultGuaranteeMonths: guar && !Number.isNaN(guar) && guar >= 0 ? Math.round(guar) : undefined,
                defaultWarrantyMonths: warr && !Number.isNaN(warr) && warr >= 0 ? Math.round(warr) : undefined,
            };

            result.newProducts.push(product);
            knownProducts.push(product);

            if (openingStock > 0) {
                const qty = Math.round(openingStock);
                const invId = `INV-MIG-${baseTs}-${index + 1}`;
                const invItem: InventoryItem = {
                    id: invId,
                    firmId: sharedInventoryFirmId(),
                    productTypeId: productId,
                    type: 'New',
                    serialNumber: '',
                    batchNumber: getVal(row, 'batchNumber') || 'OPENING-STOCK',
                    purchaseDate: asOfDate,
                    purchasePrice,
                    mrp,
                    stock: qty,
                };
                result.newInventory.push(invItem);
                result.newInventoryLogs.push({
                    id: `LOG-MIG-${baseTs}-${index + 1}`,
                    date: nowIso,
                    inventoryItemId: invId,
                    productName: fullName,
                    change: qty,
                    newQuantity: qty,
                    reason: 'Opening Stock (Migration)',
                });
                result.totals.openingStockUnits += qty;
                result.totals.openingStockValue += Math.round(qty * purchasePrice * 100) / 100;
            }
        });
    } else if (entityType === 'customers') {
        const knownCustomers = [...existing.customers];

        rows.forEach((row, index) => {
            const rowNum = index + 2;
            const name = getVal(row, 'name');
            if (!name) {
                result.errors.push({ row: rowNum, entity: 'Customer', message: 'Missing required customer name.' });
                return;
            }

            const phone = normalizeCustomerPhone(getVal(row, 'phone'));
            const duplicate = findMatchingCustomer(knownCustomers, name, phone);
            if (duplicate) {
                result.skippedDuplicates.push({
                    row: rowNum,
                    entity: 'Customer',
                    name,
                    matchedExisting: duplicate.phone ? `${duplicate.name} (${duplicate.phone})` : duplicate.name,
                });
                return;
            }

            const balRaw = getVal(row, 'openingBalance');
            const openingBalance = parsePartyBalance(balRaw, 'customer');
            if (Number.isNaN(openingBalance)) {
                result.errors.push({ row: rowNum, entity: 'Customer', message: `Invalid opening balance "${balRaw}".` });
                return;
            }

            const creditRaw = getVal(row, 'creditLimit');
            const creditLimit = creditRaw ? parseNumericAmount(creditRaw) : undefined;
            if (creditRaw && (Number.isNaN(creditLimit) || (creditLimit ?? 0) < 0)) {
                result.errors.push({ row: rowNum, entity: 'Customer', message: `Invalid credit limit "${creditRaw}".` });
                return;
            }

            const balDate = normalizeIsoDate(getVal(row, 'openingBalanceDate')) || (openingBalance !== 0 ? asOfDate : undefined);
            const profile: CustomerMaster = {
                id: generateCustomerId(),
                name,
                phone,
                gstin: getVal(row, 'gstin').toUpperCase() || undefined,
                address: getVal(row, 'address') || undefined,
                openingBalance: openingBalance !== 0 ? Math.round(openingBalance * 100) / 100 : undefined,
                openingBalanceDate: balDate,
                creditLimit: creditLimit && creditLimit > 0 ? creditLimit : undefined,
                notes: getVal(row, 'notes') || undefined,
                createdAt: nowIso,
                updatedAt: nowIso,
            };

            result.newCustomers.push(profile);
            knownCustomers.push(profile);
            if (openingBalance > 0) {
                result.totals.openingReceivables += Math.round(openingBalance * 100) / 100;
            }
        });
    } else if (entityType === 'suppliers') {
        const knownSuppliers = [...existing.suppliers];

        rows.forEach((row, index) => {
            const rowNum = index + 2;
            const name = getVal(row, 'name');
            if (!name) {
                result.errors.push({ row: rowNum, entity: 'Supplier', message: 'Missing required supplier name.' });
                return;
            }

            const duplicate = findSupplier(knownSuppliers, name);
            if (duplicate) {
                result.skippedDuplicates.push({
                    row: rowNum,
                    entity: 'Supplier',
                    name,
                    matchedExisting: duplicate.name,
                });
                return;
            }

            const balRaw = getVal(row, 'openingBalance');
            const openingBalance = parsePartyBalance(balRaw, 'supplier');
            if (Number.isNaN(openingBalance)) {
                result.errors.push({ row: rowNum, entity: 'Supplier', message: `Invalid opening balance "${balRaw}".` });
                return;
            }

            const balDate = normalizeIsoDate(getVal(row, 'openingBalanceDate')) || (openingBalance !== 0 ? asOfDate : undefined);
            const supplier: Supplier = {
                id: `SUP-MIG-${baseTs}-${index + 1}`,
                name,
                contactPerson: getVal(row, 'contactPerson') || name,
                phone: getVal(row, 'phone'),
                email: getVal(row, 'email') || undefined,
                gstin: getVal(row, 'gstin').toUpperCase() || undefined,
                address: getVal(row, 'address') || undefined,
                openingBalance: openingBalance !== 0 ? Math.round(openingBalance * 100) / 100 : undefined,
                openingBalanceDate: balDate,
            };

            result.newSuppliers.push(supplier);
            knownSuppliers.push(supplier);
            if (openingBalance > 0) {
                result.totals.openingPayables += Math.round(openingBalance * 100) / 100;
            }
        });
    }

    return result;
}

export function buildDryRunFromTallyXml(
    parsed: TallyXmlParseResult,
    existing: ExistingMigrationData,
    asOfDate = new Date().toISOString().split('T')[0]
): MigrationDryRunResult {
    const result = createEmptyDryRun();
    const nowIso = new Date().toISOString();
    const baseTs = Date.now();

    const knownProducts = [...existing.productTypes];
    parsed.stockItems.forEach((item, index) => {
        const fullName = `${item.brandName} ${item.name}`.trim();
        const duplicate = findProduct(knownProducts, fullName);
        if (duplicate) {
            result.skippedDuplicates.push({
                row: index + 1,
                entity: 'Product',
                name: fullName,
                matchedExisting: `${duplicate.brandName} ${duplicate.name}`,
            });
            return;
        }

        const inferred = inferSpecsFromName(fullName);
        const productId = `PROD-TALLY-${baseTs}-${index + 1}`;
        const product: ProductType = {
            id: productId,
            brandName: item.brandName,
            name: item.name,
            category: item.category || 'Battery',
            hsnCode: item.hsnCode,
            specifications: {
                capacity: inferred.capacity,
                voltage: inferred.voltage,
            },
        };

        result.newProducts.push(product);
        knownProducts.push(product);

        if (item.openingQty > 0) {
            const qty = Math.round(item.openingQty);
            const invId = `INV-TALLY-${baseTs}-${index + 1}`;
            const invItem: InventoryItem = {
                id: invId,
                firmId: sharedInventoryFirmId(),
                productTypeId: productId,
                type: 'New',
                serialNumber: '',
                batchNumber: 'TALLY-OPENING',
                purchaseDate: asOfDate,
                purchasePrice: item.openingRate,
                mrp: item.mrp || item.openingRate,
                stock: qty,
            };
            result.newInventory.push(invItem);
            result.newInventoryLogs.push({
                id: `LOG-TALLY-${baseTs}-${index + 1}`,
                date: nowIso,
                inventoryItemId: invId,
                productName: fullName,
                change: qty,
                newQuantity: qty,
                reason: 'Opening Stock (Tally XML Migration)',
            });
            result.totals.openingStockUnits += qty;
            result.totals.openingStockValue += Math.round(qty * item.openingRate * 100) / 100;
        }
    });

    const knownCustomers = [...existing.customers];
    parsed.customers.forEach((cust, index) => {
        const duplicate = findMatchingCustomer(knownCustomers, cust.name, cust.phone);
        if (duplicate) {
            result.skippedDuplicates.push({
                row: index + 1,
                entity: 'Customer',
                name: cust.name,
                matchedExisting: duplicate.phone ? `${duplicate.name} (${duplicate.phone})` : duplicate.name,
            });
            return;
        }

        const profile: CustomerMaster = {
            id: generateCustomerId(),
            name: cust.name,
            phone: normalizeCustomerPhone(cust.phone),
            gstin: cust.gstin,
            address: cust.address,
            openingBalance: cust.openingBalance !== 0 ? Math.round(cust.openingBalance * 100) / 100 : undefined,
            openingBalanceDate: cust.openingBalance !== 0 ? asOfDate : undefined,
            notes: 'Imported from TallyPrime XML (Sundry Debtors)',
            createdAt: nowIso,
            updatedAt: nowIso,
        };

        result.newCustomers.push(profile);
        knownCustomers.push(profile);
        if (cust.openingBalance > 0) {
            result.totals.openingReceivables += Math.round(cust.openingBalance * 100) / 100;
        }
    });

    const knownSuppliers = [...existing.suppliers];
    parsed.suppliers.forEach((sup, index) => {
        const duplicate = findSupplier(knownSuppliers, sup.name);
        if (duplicate) {
            result.skippedDuplicates.push({
                row: index + 1,
                entity: 'Supplier',
                name: sup.name,
                matchedExisting: duplicate.name,
            });
            return;
        }

        const supplier: Supplier = {
            id: `SUP-TALLY-${baseTs}-${index + 1}`,
            name: sup.name,
            contactPerson: sup.name,
            phone: sup.phone,
            email: sup.email,
            gstin: sup.gstin,
            address: sup.address,
            openingBalance: sup.openingBalance !== 0 ? Math.round(sup.openingBalance * 100) / 100 : undefined,
            openingBalanceDate: sup.openingBalance !== 0 ? asOfDate : undefined,
        };

        result.newSuppliers.push(supplier);
        knownSuppliers.push(supplier);
        if (sup.openingBalance > 0) {
            result.totals.openingPayables += Math.round(sup.openingBalance * 100) / 100;
        }
    });

    return result;
}

export function buildAtomicImportPayload(
    existing: ExistingMigrationData,
    dryRun: MigrationDryRunResult
): Record<string, unknown> {
    const payload: Record<string, unknown> = {};

    if (dryRun.newProducts.length > 0) {
        payload.productTypes = [...existing.productTypes, ...dryRun.newProducts];
    }
    if (dryRun.newInventory.length > 0) {
        payload.inventory = [...existing.inventory, ...dryRun.newInventory];
    }
    if (dryRun.newInventoryLogs.length > 0) {
        payload.inventoryLogs = [...existing.inventoryLogs, ...dryRun.newInventoryLogs];
    }
    if (dryRun.newCustomers.length > 0) {
        payload.customers = [...existing.customers, ...dryRun.newCustomers];
    }
    if (dryRun.newSuppliers.length > 0) {
        payload.suppliers = [...existing.suppliers, ...dryRun.newSuppliers];
    }

    return payload;
}
