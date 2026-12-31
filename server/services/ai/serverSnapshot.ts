import type {
    AiBusinessSnapshot,
    CustomerMaster,
    Expense,
    InventoryItem,
    PaymentVoucher,
    ProductType,
    Purchase,
    Supplier,
    Transaction,
} from '../../../types.js';
import { buildAiBusinessSnapshot } from '../../../utils/aiBusinessSnapshot.js';
import type { ReportPeriod } from '../../../utils/reportPeriods.js';
import { getDefaultDb, type DbStore } from '../../db.js';
import { parseReferenceDateKey } from './periodParser.js';

function readCollection<T>(db: DbStore, key: string): T[] {
    const envelope = db.getData<T[]>(key);
    return Array.isArray(envelope?.value) ? envelope.value : [];
}

/**
 * Builds an AiBusinessSnapshot directly from persisted SQLite `app_data`
 * collections so clients do not need to aggregate or transmit full snapshots.
 */
export function buildServerAiBusinessSnapshot(
    period: ReportPeriod,
    referenceDate?: Date | string,
    db: DbStore = getDefaultDb(),
): AiBusinessSnapshot {
    const transactions = readCollection<Transaction>(db, 'transactions');
    const expenses = readCollection<Expense>(db, 'expenses');
    const purchases = readCollection<Purchase>(db, 'purchases');
    const inventory = readCollection<InventoryItem>(db, 'inventory');
    const productTypes = readCollection<ProductType>(db, 'productTypes');
    const suppliers = readCollection<Supplier>(db, 'suppliers');
    const customers = readCollection<CustomerMaster>(db, 'customers').filter(c => !c.deletedAt);
    const paymentVouchers = readCollection<PaymentVoucher>(db, 'paymentVouchers');

    const refDate = parseReferenceDateKey(referenceDate);
    return buildAiBusinessSnapshot(
        period,
        transactions,
        expenses,
        purchases,
        inventory,
        productTypes,
        suppliers,
        refDate,
        customers,
        paymentVouchers,
    );
}
