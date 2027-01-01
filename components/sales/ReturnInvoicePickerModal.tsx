import React, { useMemo, useState } from 'react';
import { Transaction } from '../../types.ts';
import { Modal, ModalHeader, ModalFooter } from '../Modal.tsx';
import { IconSearch, IconX } from '../icons.tsx';
import { isFinalizedSaleStatus } from '../../utils/transactionStatus.ts';
import { parseTransactionSerials } from '../../utils/serialNumbers.ts';
import { getReturnableQuantityForSale } from '../../utils/posGstMetadata.ts';

interface ReturnInvoicePickerModalProps {
    transactions: Transaction[];
    currencySymbol: string;
    onSelectSale: (sale: Transaction) => void;
    onClose: () => void;
}

export const ReturnInvoicePickerModal: React.FC<ReturnInvoicePickerModalProps> = ({
    transactions,
    currencySymbol,
    onSelectSale,
    onClose,
}) => {
    const [query, setQuery] = useState('');

    const matchingSales = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return transactions
            .filter(t => t.type === 'Sale' && isFinalizedSaleStatus(t.status))
            .map(sale => {
                const serials = sale.items
                    .filter(i => !i.isCustom && !i.isBuyback)
                    .flatMap(i => parseTransactionSerials(i.serialNumbers));
                const remainingQty = getReturnableQuantityForSale(sale, transactions);
                return { sale, serials, remainingQty };
            })
            .filter(({ sale, serials }) => {
                if (!needle) return true;
                return (
                    (sale.invoiceNumber && sale.invoiceNumber.toLowerCase().includes(needle)) ||
                    sale.id.toLowerCase().includes(needle) ||
                    sale.customerName.toLowerCase().includes(needle) ||
                    (sale.customerPhone && sale.customerPhone.toLowerCase().includes(needle)) ||
                    serials.some(sn => sn.toLowerCase().includes(needle))
                );
            })
            .sort((a, b) => new Date(b.sale.date).getTime() - new Date(a.sale.date).getTime())
            .slice(0, 50);
    }, [transactions, query]);

    return (
        <Modal onClose={onClose} size="lg" ariaLabel="Select Invoice for Return">
            <ModalHeader title="New Credit Note — Select Original Invoice" onClose={onClose} />
            <div className="p-5 space-y-4">
                <div className="relative">
                    <IconSearch
                        className="h-4 w-4 text-text-muted pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
                        aria-hidden="true"
                    />
                    <input
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Search by invoice #, customer name, phone, or serial number..."
                        aria-label="Search original invoices for return"
                        autoFocus
                        className="form-input w-full"
                        style={{ paddingLeft: '2.25rem', paddingRight: '2.25rem' }}
                    />
                    {query && (
                        <button
                            type="button"
                            onClick={() => setQuery('')}
                            className="btn-icon absolute right-2 top-1/2 -translate-y-1/2"
                            aria-label="Clear search"
                        >
                            <IconX className="h-4 w-4" />
                        </button>
                    )}
                </div>

                <div className="max-h-96 overflow-y-auto divide-y divide-border-color border border-border-color rounded-lg">
                    {matchingSales.length > 0 ? (
                        matchingSales.map(({ sale, serials, remainingQty }) => {
                            const disabled = remainingQty <= 0;
                            const label = sale.invoiceNumber || sale.id;
                            return (
                                <button
                                    key={sale.id}
                                    type="button"
                                    disabled={disabled}
                                    onClick={() => onSelectSale(sale)}
                                    className={`w-full text-left px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-colors ${
                                        disabled
                                            ? 'opacity-50 cursor-not-allowed bg-bg-tertiary/40'
                                            : 'hover:bg-bg-tertiary cursor-pointer'
                                    }`}
                                >
                                    <div className="min-w-0 space-y-0.5">
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <span className="font-mono font-bold text-sm text-text-primary">{label}</span>
                                            <span className="text-xs text-text-muted">
                                                {new Date(sale.date).toLocaleDateString('en-IN')}
                                            </span>
                                            {disabled ? (
                                                <span className="badge bg-bg-tertiary text-text-muted text-[11px]">Fully Returned</span>
                                            ) : (
                                                <span className="badge badge-blue text-[11px]">
                                                    {remainingQty} unit{remainingQty !== 1 ? 's' : ''} returnable
                                                </span>
                                            )}
                                        </div>
                                        <p className="text-sm font-medium text-text-primary truncate">
                                            {sale.customerName}
                                            {sale.customerPhone ? ` · ${sale.customerPhone}` : ''}
                                        </p>
                                        {serials.length > 0 && (
                                            <p className="text-xs text-text-muted font-mono truncate">
                                                SN: {serials.join(', ')}
                                            </p>
                                        )}
                                    </div>
                                    <div className="text-right flex-shrink-0">
                                        <p className="font-bold text-sm text-text-primary">
                                            {currencySymbol}{sale.total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                        </p>
                                        <span className="text-xs text-brand-red font-semibold">
                                            {disabled ? 'Returned' : 'Select →'}
                                        </span>
                                    </div>
                                </button>
                            );
                        })
                    ) : (
                        <div className="p-8 text-center text-sm text-text-muted">
                            {query.trim()
                                ? 'No matching finalized invoices found.'
                                : 'No finalized sales available for return.'}
                        </div>
                    )}
                </div>
            </div>
            <ModalFooter>
                <button type="button" onClick={onClose} className="btn-secondary">
                    Cancel
                </button>
            </ModalFooter>
        </Modal>
    );
};
