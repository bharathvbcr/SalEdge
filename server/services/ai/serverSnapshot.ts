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
import { getData } from '../../db.js';
import { parseReferenceDateKey } from './periodParser.js';

function readCollection<T>(key: string): T[] {
    const envelope = getData<T[]>(key);
    return Array.isArray(envelope?.value) ? envelope.value : [];
}

/**
 * Builds an AiBusinessSnapshot directly from persisted SQLite `app_data`
 * collections so clients do not need to aggregate or transmit full snapshots.
 */
export function buildServerAiBusinessSnapshot(
    period: ReportPeriod,
    referenceDate?: Date | string,
): AiBusinessSnapshot {
    const transactions = readCollection<Transaction>('transactions');
    const expenses = readCollection<Expense>('expenses');
    const purchases = readCollection<Purchase>('purchases');
    const inventory = readCollection<InventoryItem>('inventory');
    const productTypes = readCollection<ProductType>('productTypes');
    const suppliers = readCollection<Supplier>('suppliers');
    const customers = readCollection<CustomerMaster>('customers').filter(c => !c.deletedAt);
    const paymentVouchers = readCollection<PaymentVoucher>('paymentVouchers');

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
