/**
 * Report, and with --apply put right, finance records that older versions left
 * wrong. What it looks for and what it changes: domains/finance/repair.ts.
 *
 *   pnpm --filter @ordi/api exec tsx src/repair-finance.ts                       # report, changes nothing
 *   pnpm --filter @ordi/api exec tsx src/repair-finance.ts --apply
 *   pnpm --filter @ordi/api exec tsx src/repair-finance.ts --release-hours=WEB:INV-2026-0004,APP:none [--apply]
 *
 * Docker: `docker compose exec api pnpm --filter @ordi/api exec tsx src/repair-finance.ts`.
 */
import { getDb } from '@ordi/db';
import { repairFinance, type RepairItem, type StuckHours } from './domains/finance/repair';

async function main() {
  const apply = process.argv.includes('--apply');
  const releaseHours = process.argv.find((a) => a.startsWith('--release-hours='))?.split('=')[1]?.split(',').filter(Boolean);
  const unknown = process.argv.slice(2).filter((a) => a !== '--apply' && !a.startsWith('--release-hours='));
  if (unknown.length) { console.error(`Unknown option: ${unknown.join(' ')}`); process.exit(1); }

  const r = await repairFinance({ apply, releaseHours });
  const items = (title: string, list: RepairItem[]) => {
    if (!list.length) return;
    console.log(`\n${title}: ${list.length}`);
    for (const i of list) console.log(`  ${i.invoice}  ${i.amount.toFixed(2)} ${i.currency}`);
  };
  const hours = (title: string, list: StuckHours[]) => {
    if (!list.length) return;
    console.log(`\n${title}:`);
    for (const h of list) console.log(`  ${h.group}  ${h.name}: ${h.hours} h, ${h.amount.toFixed(2)} ${h.currency}, ${h.from} to ${h.to}`);
  };
  items('Issued invoices missing from the ledger, to be added', r.issueEntries);
  items('Payments missing from the ledger, to be added', r.paymentEntries);
  items('Credit notes missing from the ledger, to be added', r.creditNoteEntries);
  items('Deleted invoices the ledger still shows as owed, to be reversed', r.deletedInvoices);
  hours('Hours marked as billed on no invoice, to be released', r.released);

  // Never changed by --apply alone.
  hours('CHECK: hours marked as billed whose invoice line is gone. The invoice named is the likely one (none: not known). See whether the client was billed for them, then release those that were not with --release-hours=<name, as printed>', r.hoursToCheck);
  items('CHECK: deleted invoices that had payments and are still in the ledger. Settle them by hand', r.deletedPaid);
  if (r.otherCurrencyPayments.length) {
    console.log(`\nCHECK: payments in another currency than their invoice, counted one to one by older versions. Delete each and record it again with the rate: ${r.otherCurrencyPayments.length}`);
    for (const p of r.otherCurrencyPayments) console.log(`  ${p.invoice} (in ${p.invoiceCurrency})  ${p.amount.toFixed(2)} ${p.currency}`);
  }

  const found = r.issueEntries.length + r.paymentEntries.length + r.creditNoteEntries.length + r.deletedInvoices.length + r.released.length;
  const toCheck = r.hoursToCheck.length + r.deletedPaid.length + r.otherCurrencyPayments.length;
  if (!found) console.log(toCheck ? '\nNothing else to put right.' : 'Nothing to put right.');
  else console.log(apply ? '\nDone.' : '\nThis was a report: nothing has changed. Run it again with --apply to make these changes.');
  await getDb().sql.end({ timeout: 5 });
}

main().catch((e) => { console.error(e); process.exit(1); });
