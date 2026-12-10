'use client'
// The PO → GRN workflow screens (owner, 2026-11-05; backend procurement/poWorkflow.ts):
//   MyTasksTab — the caller's OWN tasks: to buy (attach the invoice, invoice no. / date, actual rates, "Mark
//     completed"), to confirm (what arrived, per line, in the line's order unit; "Confirm receipt" / "Not received —
//     send back"), to fix (a GRN returned by finance / the CEO: correct the invoice and resubmit).
//   GrnsTab — every GRN of the companies in view, with its PO lines ordered vs received vs invoiced, the invoice files
//     and the bill. Finance verifies and the CEO approves from the approvals inbox (or here, when it is theirs).
// ERP tokens only; dropdowns are the shared Select; every action calls the module's own route.
import { Fragment, useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import Link from 'next/link'
import { api } from '../../lib/api'
import { fmtPkrWhole, todayPktIso } from '../../lib/money'
import { useAuthStore } from '../../store/auth'
import { useFormDraft } from '../../lib/formDraft'
import { DraftNotice } from '@/components/ui/DraftNotice'
import { Button, Field, Input, LinkButton } from '@/components/finance/ui'
import { DateRange } from './DateRange'
import { DateRangeNote } from './DateRange'
import { Select } from '@/components/ui/Select'
import { Modal } from '../ui/Modal'
import { MoneyInput } from '../ui/MoneyInput'
import { RecordFiles } from '@/components/files/RecordFiles'
import { CompactEmptyState } from '@/components/ui/CompactEmptyState'
import { bulkUnitOf } from '@/lib/units'
import { GrnTaxForm, TAX_BY } from './GrnTax'

// ─── Types ───────────────────────────────────────────────────────────────────

export interface WfLine {
  id: string; inventoryItemId: string; quantityOrdered: number; quantityReceived: number; unitCostCents: number
  orderUnit?: string | null; orderUnitFactor?: number | null; orderUnitCostCents?: number | null
  inventoryItem?: { name: string; unit: string; category?: string | null } | null
}
export interface WfPo {
  id: string; reference?: string | null; status: string; totalCents: number; createdAt: string; approvedAt?: string | null
  invoiceNumber?: string | null; invoiceDate?: string | null; receiptReturnNote?: string | null; payByCash?: boolean
  supplier?: { id?: string; name: string; tenantId?: string | null; systemKind?: string | null } | null
  lines: WfLine[]; invoiceFiles: number
  /** To confirm only: who raised it (the CEO's list also holds other people's POs). */
  raisedByName?: string | null; mine?: boolean
}
interface WfGrnRow {
  id: string; grnNumber: string; grnStatus: string; invoiceNumber: string | null; invoiceDate: string | null; tenantId: string | null
  receivedAt: string; returnNote: string | null; returnCount: number; valueCents: number; invoicedCents: number
  invoiceTaxCents?: number | null; invoiceTaxAuthority?: string | null
  supplierBillId: string | null; bill: { id: string; billNumber: string; status: string; totalCents: number } | null
  supplier: { id: string; name: string } | null
  po: { id: string; reference: string | null; payByCash: boolean; status: string } | null
  names: { createdBy: string | null; buyer: string | null; receivedBy: string | null; financeChecked: string | null; approvedBy: string | null }
}
interface WfFix { id: string; grnNumber: string; invoiceNumber: string | null; invoiceDate: string | null; invoiceTaxCents?: number | null; invoiceTaxAuthority?: string | null; returnNote: string | null; lines: Array<{ poLineId: string | null; receivedQty: number }>; po: WfPo }
export interface MyTasks { toBuy: WfPo[]; toConfirm: WfPo[]; toFix: WfFix[] }

export const MY_TASKS_KEY = ['procurement', 'my-tasks'] as const
export function useMyPoTasks(enabled = true) {
  return useQuery({ queryKey: MY_TASKS_KEY, queryFn: () => api.get<MyTasks>('/procurement/my-tasks'), enabled, staleTime: 30_000 })
}
export const taskCount = (t: MyTasks | undefined) => (t ? t.toBuy.length + t.toConfirm.length + t.toFix.length : 0)

/** A line in the unit it was ordered in (backend poUnits.ts lineDisplay). */
const shown = (l: WfLine) => l.orderUnit && l.orderUnitCostCents != null && (l.orderUnitFactor ?? 0) > 0
  ? { factor: l.orderUnitFactor!, unit: l.orderUnit, rate: l.orderUnitCostCents }
  : { factor: 1, unit: l.inventoryItem?.unit ?? '', rate: l.unitCostCents }
const round6 = (n: number) => Math.round(n * 1e6) / 1e6
const errOf = (e: unknown) => (e instanceof Error ? e.message : 'That did not work')
const ref = (po: { reference?: string | null; id: string }) => po.reference ?? `PO ${po.id.slice(-8).toUpperCase()}`
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }) : '—')

const GRN_STATUS: Record<string, { label: string; cls: string }> = {
  finance_review: { label: 'With finance', cls: 'text-s-amber bg-s-amber-dim/60' },
  buyer_fix: { label: 'Back with the buyer', cls: 'text-s-red bg-s-red/10' },
  ceo_review: { label: 'With the CEO', cls: 'text-s-amber bg-s-amber-dim/60' },
  approved: { label: 'Approved — billed', cls: 'text-success bg-accent-dim' },
  undone: { label: 'Receipt undone', cls: 'text-s-muted bg-s-elevated' },
}
function GrnBadge({ status }: { status: string }) {
  const s = GRN_STATUS[status] ?? { label: status.replace(/_/g, ' '), cls: 'text-s-muted bg-s-elevated' }
  return <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold uppercase tracking-wide whitespace-nowrap ${s.cls}`}>{s.label}</span>
}

function invalidateAll(qc: ReturnType<typeof useQueryClient>, poId?: string) {
  void qc.invalidateQueries({ queryKey: MY_TASKS_KEY })
  void qc.invalidateQueries({ queryKey: ['procurement', 'pos'] })
  void qc.invalidateQueries({ queryKey: ['procurement', 'grns'] })
  if (poId) void qc.invalidateQueries({ queryKey: ['procurement', 'po', poId] })
}

// ─── My tasks ────────────────────────────────────────────────────────────────

export function MyTasksTab() {
  const { data, isLoading, isError, error } = useMyPoTasks()
  if (isLoading) return <div className="p-6"><p className="text-s-muted text-sm">Loading…</p></div>
  if (isError) return <div className="p-6"><p role="alert" className="text-sm text-s-red">{errOf(error)}</p></div>
  const t = data ?? { toBuy: [], toConfirm: [], toFix: [] }
  if (taskCount(t) === 0) {
    return <div className="p-6"><CompactEmptyState message="Nothing waiting for you" detail="POs you buy, receipts you confirm and GRNs sent back to you show here." /></div>
  }
  return (
    <div className="p-4 sm:p-6 space-y-6">
      {t.toFix.length > 0 && (
        <section className="space-y-2" aria-labelledby="wf-fix">
          <h2 id="wf-fix" className="text-sm font-black text-s-text">To fix — GRNs sent back to you ({t.toFix.length})</h2>
          {t.toFix.map((g) => <FixCard key={g.id} g={g} />)}
        </section>
      )}
      {t.toBuy.length > 0 && (
        <section className="space-y-2" aria-labelledby="wf-buy">
          <h2 id="wf-buy" className="text-sm font-black text-s-text">To buy ({t.toBuy.length})</h2>
          {t.toBuy.map((po) => <BuyCard key={po.id} po={po} />)}
        </section>
      )}
      {t.toConfirm.length > 0 && (
        <section className="space-y-2" aria-labelledby="wf-confirm">
          <h2 id="wf-confirm" className="text-sm font-black text-s-text">To confirm — did it arrive? ({t.toConfirm.length})</h2>
          {t.toConfirm.map((po) => <ConfirmCard key={po.id} po={po} />)}
        </section>
      )}
    </div>
  )
}

function Card({ title, sub, children }: { title: React.ReactNode; sub?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-s-border bg-s-surface p-4 space-y-3 min-w-0">
      <div className="min-w-0">
        <p className="font-bold text-s-text break-words">{title}</p>
        {sub && <p className="text-xs text-s-muted mt-0.5 break-words">{sub}</p>}
      </div>
      {children}
    </div>
  )
}

/** Actual price paid per line (owner, 2026-11-10: "Buyer should have option to put the actual price of items
 *  purchased because rates of items can fluctuate") — rupees per the line's order unit, prefilled with the estimate
 *  the PO was raised with; only changed ones are sent. */
function RateFields({ lines, rates, setRates, qtys, setQtys, amounts, setAmounts, lockQty }: {
  lines: WfLine[]; rates: Record<string, number>; setRates: (r: Record<string, number>) => void
  /** Completing a PO (owner, 2026-11-11): the quantity bought and the WHOLE amount paid per line — the rate is worked
   *  out from them ("put amount as whole not per gram, it should calculate per gram amount on auto"). */
  qtys?: Record<string, string>; setQtys?: (q: Record<string, string>) => void
  amounts?: Record<string, number>; setAmounts?: (a: Record<string, number>) => void
  /** Correcting a returned GRN (owner, 2026-11-23): the goods are already received, so only the amount is typed. */
  lockQty?: boolean
}) {
  const orderedOf = (l: WfLine) => round6(l.quantityOrdered / shown(l).factor)
  const qtyOf = (l: WfLine) => qtyTyped(l, qtys)
  const editWhole = !!(qtys && setQtys && amounts && setAmounts)
  const estimate = lines.reduce((t, l) => t + Math.round(orderedOf(l) * shown(l).rate), 0)
  const amountOf = (l: WfLine) => amounts?.[l.id] ?? Math.round(qtyOf(l) * (rates[l.id] ?? shown(l).rate))
  const actual = lines.reduce((t, l) => t + (editWhole ? amountOf(l) : Math.round(qtyOf(l) * (rates[l.id] ?? shown(l).rate))), 0)
  return (
    <div className="space-y-2">
      <p className="text-sm font-bold text-s-text">{lockQty ? 'Amount paid per line' : editWhole ? 'What you bought — quantity and amount paid' : 'Actual price paid'}</p>
      <p className="text-[11px] text-s-muted">
        {lockQty
          ? "Type the WHOLE amount paid for each line, as on the supplier's invoice — not the price per gram or per kg. The rate is worked out for you."
          : editWhole
          ? "Each line starts at what the PO was raised with. Change the quantity if you bought more or less, and type the WHOLE amount you paid for the line, as on the supplier's invoice — the rate is worked out for you."
          : "Each line starts at the estimated rate the PO was raised with. Type the price you really paid per unit, as on the supplier's invoice."}
      </p>
      {editWhole && (
        <div className="hidden sm:grid sm:grid-cols-[minmax(10rem,1.6fr)_1fr_8rem_9rem_8rem] gap-x-3 border-b border-s-border pb-1 text-[11px] font-semibold uppercase tracking-wide text-s-muted">
          <span>Item</span><span>{lockQty ? 'Now on the GRN' : 'Ordered · estimate'}</span><span>{lockQty ? 'Quantity' : 'Qty bought'}</span><span>Amount paid (PKR)</span><span className="text-right">Rate</span>
        </div>
      )}
      {lines.map((l) => {
        const s = shown(l)
        const q = qtyOf(l)
        if (editWhole) {
          const amt = amountOf(l)
          const per = perUnitText(amt, q, s.unit)
          const qtyChanged = Math.abs(q - orderedOf(l)) > 1e-9
          const estAmt = Math.round(orderedOf(l) * s.rate)
          return (
            <div key={l.id} className="grid grid-cols-2 sm:grid-cols-[minmax(10rem,1.6fr)_1fr_8rem_9rem_8rem] gap-x-3 gap-y-1 items-center py-2 border-b border-s-border/40 last:border-0">
              <span className="col-span-2 sm:col-span-1 text-sm font-semibold text-s-text break-words">{l.inventoryItem?.name ?? 'Item'}</span>
              <span className="col-span-2 sm:col-span-1 text-[11px] text-s-muted">
                <span className="sm:hidden">{lockQty ? 'Now on the GRN: ' : 'Ordered '}</span>{orderedOf(l)} {s.unit} · {fmtPkrWhole(estAmt)}
              </span>
              {lockQty ? <span className="text-xs text-s-text whitespace-nowrap">{orderedOf(l)} {s.unit}</span> : <label className="flex items-center gap-1.5 text-[11px] text-s-muted">
                <Input type="number" inputMode="decimal" min={0} step="any" value={qtys![l.id] ?? String(orderedOf(l))}
                  onChange={(e) => setQtys!({ ...qtys!, [l.id]: e.target.value })} aria-label={`Quantity bought of ${l.inventoryItem?.name ?? 'item'} in ${s.unit}`}
                  className={`w-full ${qtyChanged ? 'ring-1 ring-s-amber' : ''}`} />
                <span className="whitespace-nowrap">{s.unit}</span>
              </label>}
              <MoneyInput value={amt} onChange={(c) => setAmounts!({ ...amounts!, [l.id]: c })} ariaLabel={`Amount paid for ${l.inventoryItem?.name ?? 'item'} in rupees`} className="s-input w-full" />
              <span className="col-span-2 sm:col-span-1 text-xs text-s-text sm:text-right whitespace-nowrap">{per ?? '—'}</span>
            </div>
          )
        }
        const changed = rates[l.id] != null && rates[l.id] !== s.rate
        return (
          <div key={l.id} className="grid grid-cols-1 sm:grid-cols-[1fr_12rem] gap-1 sm:gap-3 items-center">
            <span className="text-xs text-s-text break-words">
              {l.inventoryItem?.name ?? 'Item'} · {q} {s.unit}
              <span className="block text-[11px] text-s-muted">Estimated {fmtRate(s.rate)} / {s.unit}{changed ? ` → actual ${fmtRate(rates[l.id]!)}` : ''}</span>
            </span>
            <MoneyInput value={rates[l.id] ?? s.rate} onChange={(c) => setRates({ ...rates, [l.id]: c })} ariaLabel={`Actual price per ${s.unit} for ${l.inventoryItem?.name ?? 'item'}`} className="s-input w-full" />
          </div>
        )
      })}
      {editWhole && <p className="text-[11px] text-s-muted">Gram and ml lines are kept per kg / litre, so the line adds up to exactly what you typed.</p>}
      <p className="text-xs text-s-muted">
        {lockQty ? 'Total now on the GRN' : 'Estimated total'} {fmtPkrWhole(estimate)} · <span className="font-bold text-s-text">{lockQty ? 'Corrected total' : 'Actual total'} {fmtPkrWhole(actual)}</span>
        {actual !== estimate && <span className={actual > estimate ? ' text-s-red' : ' text-success'}> ({actual > estimate ? '+' : '−'}{fmtPkrWhole(Math.abs(actual - estimate))})</span>}
      </p>
    </div>
  )
}
/** A rate with paisa when it has them (a per-gram rate is often under a rupee). */
const fmtRate = (cents: number) => `PKR ${(cents / 100).toLocaleString('en-PK', { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`
function qtyTyped(l: WfLine, qtys?: Record<string, string>) {
  const ordered = round6(l.quantityOrdered / shown(l).factor)
  const t = qtys?.[l.id]
  const n = t != null && t.trim() !== '' ? Number(t) : NaN
  return Number.isFinite(n) && n > 0 ? n : ordered
}
/** "PKR 433.33 / kg" for grams / ml, else per the line's unit. */
function perUnitText(amountCents: number, qty: number, unit: string) {
  if (!(qty > 0)) return null
  const big = bulkUnitOf(unit)
  const per = big ? (amountCents / qty) * 1000 : amountCents / qty
  return `${fmtRate(Math.round(per))} / ${big ?? unit}`
}
const changedRates = (lines: WfLine[], rates: Record<string, number>) =>
  lines.filter((l) => rates[l.id] != null && rates[l.id] !== shown(l).rate).map((l) => ({ poLineId: l.id, rateCents: rates[l.id]! }))
/** The lines whose quantity bought or amount paid changed — a typed amount goes as amountCents (the rate is worked out
 *  on the server), a quantity in the line's order unit. */
const changedLines = (lines: WfLine[], qtys: Record<string, string>, amounts: Record<string, number>) =>
  lines.flatMap((l) => {
    const ordered = round6(l.quantityOrdered / shown(l).factor)
    const q = qtyTyped(l, qtys)
    const qtyChanged = Math.abs(q - ordered) > 1e-9
    const amt = amounts[l.id]
    const amtChanged = amt != null && amt !== Math.round(ordered * shown(l).rate)
    if (!qtyChanged && !amtChanged) return []
    return [{ poLineId: l.id, ...(amt != null ? { amountCents: amt } : { rateCents: shown(l).rate }), ...(qtyChanged ? { quantity: q } : {}) }]
  })
const badQty = (qtys: Record<string, string>) => Object.values(qtys).some((t) => t.trim() === '' || !(Number(t) > 0))

/** The sales tax on the supplier's invoice (owner, 2026-11-05) — booked as input tax on the bill at the CEO's GRN approval. */
function TaxFields({ cents, setCents, authority, setAuthority }: { cents: number; setCents: (c: number) => void; authority: string; setAuthority: (a: string) => void }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <Field label="Sales tax on the invoice (PKR)" hint="0 if the invoice carries none">
        <MoneyInput value={cents} onChange={setCents} ariaLabel="Sales tax on the invoice in rupees" className="s-input w-full" />
      </Field>
      <Field label="Charged by">
        <Select value={authority} onChange={(e) => setAuthority(e.target.value)} className="s-input w-full" aria-label="Sales tax charged by">
          <option value="">The supplier's usual</option>
          {Object.entries(TAX_BY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
      </Field>
    </div>
  )
}

function BuyCard({ po }: { po: WfPo }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [invoiceDate, setInvoiceDate] = useState(todayPktIso())
  const [rates, setRates] = useState<Record<string, number>>({})
  const [qtys, setQtys] = useState<Record<string, string>>({})
  const [amounts, setAmounts] = useState<Record<string, number>>({})
  const [tried, setTried] = useState(false)
  // Unsaved typing survives Back / refresh (lib/formDraft.ts); the form reopens with it. Cleared once completed.
  const draft = useFormDraft(
    `po-complete:${po.id}`,
    { invoiceNumber, invoiceDate, rates, qtys, amounts },
    (d) => {
      setInvoiceNumber(d.invoiceNumber ?? ''); setInvoiceDate(d.invoiceDate || todayPktIso())
      setRates(d.rates ?? {}); setQtys(d.qtys ?? {}); setAmounts(d.amounts ?? {})
    },
    { isEmpty: (d) => !d.invoiceNumber.trim() && !Object.keys(d.rates ?? {}).length && !Object.keys(d.qtys ?? {}).length && !Object.keys(d.amounts ?? {}).length },
  )
  useEffect(() => { if (draft.restoredAt) setOpen(true) }, [draft.restoredAt])
  const done = useMutation({
    mutationFn: () => api.post(`/procurement/purchase-orders/${po.id}/complete`, { invoiceNumber: invoiceNumber.trim(), invoiceDate, lines: changedLines(po.lines, qtys, amounts) }),
    onSuccess: () => { draft.clear(); setOpen(false); invalidateAll(qc, po.id) },
  })
  const noSupplier = !!po.supplier?.systemKind
  return (
    <Card title={`${ref(po)} — ${noSupplier ? 'supplier not chosen yet' : po.supplier?.name ?? ''}`}
      sub={<>Raised {day(po.createdAt)}{po.approvedAt ? ` · approved ${day(po.approvedAt)}` : ''} · {fmtPkrWhole(po.totalCents)} · {po.lines.length} line{po.lines.length === 1 ? '' : 's'} · {po.payByCash ? 'Paid in cash from your box' : 'On the supplier\'s credit'}</>}>
      {po.receiptReturnNote && <p className="text-xs text-s-red">Sent back by the requester: {po.receiptReturnNote}</p>}
      {noSupplier && <p className="text-xs text-s-amber">Choose the supplier on the Purchase Orders tab before completing it.</p>}
      {po.invoiceFiles > 0 && (
        <RecordFiles ownerType="purchase_order" ownerId={po.id} canUpload={false} title="Supplier's invoice / bill" tenantId={po.supplier?.tenantId ?? undefined} lazy />
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => { setOpen(true); setTried(false); done.reset() }} disabled={noSupplier}>
          {draft.savedAt ? 'Continue — your entries are saved' : <>Enter quantities &amp; amounts, mark completed</>}
        </Button>
      </div>
      {draft.savedAt && !open && <p className="text-[11px] text-success">Your quantities and amounts are kept as a draft on this device until you mark it completed.</p>}
      <p className="text-[11px] text-s-muted">In the next step: the quantities and the whole amount paid per line (the rate is worked out), then attach the supplier&apos;s invoice and mark it completed.</p>
      {open && (
        <Modal extraWide title={`Mark ${ref(po)} completed`} onClose={() => setOpen(false)}>
          <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); setTried(true); if (!invoiceNumber.trim() || !invoiceDate || badQty(qtys) || done.isPending) return; done.mutate() }}>
            <DraftNotice draft={draft} />
            <p className="text-xs text-s-muted">Enter what you bought, attach the supplier&apos;s invoice at the bottom, then mark it completed. It then goes to whoever raised it to confirm what arrived.</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Invoice / bill number" required error={tried && !invoiceNumber.trim() ? "Enter the supplier's invoice number." : null}>
                <Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} maxLength={100} className="w-full" autoFocus />
              </Field>
              <Field label="Invoice date" required>
                <Input type="date" value={invoiceDate} max={todayPktIso()} onChange={(e) => setInvoiceDate(e.target.value)} className="w-full" />
              </Field>
            </div>
            <RateFields lines={po.lines} rates={rates} setRates={setRates} qtys={qtys} setQtys={setQtys} amounts={amounts} setAmounts={setAmounts} />
            {tried && badQty(qtys) && <p role="alert" className="text-xs text-s-red">Every quantity bought must be more than zero.</p>}
            {/* No sales-tax box for the buyer (owner, 2026-12-08: an invoice number typed here was paid back as tax). */}
            <p className="text-xs text-s-muted">Sales tax is not entered here — finance reads it off the invoice you attach.</p>
            {/* Attach here too (owner, 2026-11-15: "Give attachment option in enter quantities tab next to mark completed"). */}
            <RecordFiles ownerType="purchase_order" ownerId={po.id} canUpload title="Supplier's invoice / bill" tenantId={po.supplier?.tenantId ?? undefined}
              emptyText="Attach the supplier's invoice or bill (photo, PDF or Office file) — needed to mark it completed." />
            {done.error && <p role="alert" className="text-xs text-s-red">{errOf(done.error)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={done.isPending}>Mark completed</Button>
              <Button variant="secondary" onClick={() => setOpen(false)}>Back — keep my entries</Button>
            </div>
          </form>
        </Modal>
      )}
    </Card>
  )
}

/** The expense accounts a line of this PO may be expensed to (GET /purchase-orders/:id/expense-accounts). */
function useExpenseAccounts(poId: string | null | undefined) {
  return useQuery({
    queryKey: ['procurement', 'expense-accounts', poId],
    queryFn: () => api.get<Array<{ code: string; name: string }>>(`/procurement/purchase-orders/${poId}/expense-accounts`),
    enabled: !!poId, staleTime: 5 * 60_000,
  })
}

function ConfirmCard({ po }: { po: WfPo }) {
  const qc = useQueryClient()
  const outstanding = (l: WfLine) => Math.max(0, l.quantityOrdered - l.quantityReceived)
  // Typed in each line's order unit; sent in stock units.
  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(po.lines.map((l) => [l.id, String(round6(outstanding(l) / shown(l).factor))])))
  // Stock or expense per line (owner, 2026-11-18): '' = stock, else the expense account code it is expensed to.
  const [expense, setExpense] = useState<Record<string, string>>({})
  const [sendBack, setSendBack] = useState(false)
  const [note, setNote] = useState('')
  const [tried, setTried] = useState(false)
  const accounts = useExpenseAccounts(po.id)
  // Equipment (owner, 2026-12-10): a line may go on the fixed-asset register — value 'asset:<classId>'.
  const assetClasses = useQuery({
    queryKey: ['procurement', 'asset-classes', po.id],
    queryFn: () => api.get<Array<{ id: string; label: string }>>(`/procurement/purchase-orders/${po.id}/asset-classes`),
    staleTime: 300_000, retry: false, meta: { background: true },
  })
  // Unsaved typing survives Back / refresh (lib/formDraft.ts). Cleared once confirmed or sent back.
  const draft = useFormDraft(
    `po-confirm:${po.id}`,
    { qty, note, expense },
    (d) => { if (d.qty) setQty((q) => ({ ...q, ...d.qty })); setNote(d.note ?? ''); if (d.expense) setExpense(d.expense) },
  )
  useEffect(() => { if (draft.restoredAt && note.trim()) setSendBack(true) }, [draft.restoredAt]) // eslint-disable-line react-hooks/exhaustive-deps
  const confirm = useMutation({
    mutationFn: () => api.post(`/procurement/purchase-orders/${po.id}/confirm-receipt`, {
      lines: po.lines.map((l) => {
        const pick = expense[l.id] || ''
        const asset = pick.startsWith('asset:') ? pick.slice(6) : null
        return { poLineId: l.id, quantityReceived: round6((Number(qty[l.id]) || 0) * shown(l).factor), expenseAccountCode: asset ? null : (pick || null), assetClassId: asset }
      }),
    }),
    onSuccess: () => { draft.clear(); invalidateAll(qc, po.id) },
  })
  const reject = useMutation({
    mutationFn: () => api.post(`/procurement/purchase-orders/${po.id}/reject-receipt`, { note: note.trim() }),
    onSuccess: () => { draft.clear(); setSendBack(false); invalidateAll(qc, po.id) },
  })
  const bad = po.lines.some((l) => !(Number(qty[l.id]) >= 0) || qty[l.id] === '')
  return (
    <Card title={`${ref(po)} — ${po.supplier?.name ?? ''}`}
      sub={<>Raised {day(po.createdAt)} · bought on invoice {po.invoiceNumber ?? '—'} ({day(po.invoiceDate)}) · {fmtPkrWhole(po.totalCents)}</>}>
      <DraftNotice draft={draft} />
      <RecordFiles ownerType="purchase_order" ownerId={po.id} canUpload={false} title="Supplier's invoice / bill" tenantId={po.supplier?.tenantId ?? undefined} lazy />
      <div className="space-y-2">
        {po.lines.map((l) => {
          const s = shown(l)
          const typed = Number(qty[l.id]) || 0
          return (
            <div key={l.id} className="grid grid-cols-1 sm:grid-cols-[1fr_9rem_13rem] gap-1 sm:gap-3 items-center">
              <div className="min-w-0">
                <p className="text-xs text-s-text break-words">{l.inventoryItem?.name ?? 'Item'}</p>
                <p className="text-[11px] text-s-muted">Ordered {round6(l.quantityOrdered / s.factor)} {s.unit}{l.quantityReceived > 0 ? ` · ${round6(l.quantityReceived / s.factor)} already in` : ''}
                  {s.factor !== 1 ? ` · = ${round6(typed * s.factor)} ${l.inventoryItem?.unit ?? ''} in stock` : ''}</p>
              </div>
              <div className="flex items-center gap-1.5">
                <Input inputMode="decimal" value={qty[l.id] ?? ''} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value.replace(/[^0-9.]/g, '') })}
                  aria-label={`Received ${s.unit} of ${l.inventoryItem?.name ?? 'item'}`} className="w-full text-right" />
                <span className="text-xs text-s-muted shrink-0">{s.unit}</span>
              </div>
              <Select value={expense[l.id] ?? ''} onChange={(e) => setExpense({ ...expense, [l.id]: e.target.value })}
                className="s-input w-full" aria-label={`Stock or expense for ${l.inventoryItem?.name ?? 'item'}`}>
                {/* A non-food item is always expensed (6045 unless another account is picked). */}
                <option value="">{l.inventoryItem?.category === 'non_food' ? 'Expense — 6045 Operating Supplies' : 'Stock'}</option>
                {(assetClasses.data ?? []).map((c) => <option key={c.id} value={`asset:${c.id}`}>Equipment (fixed asset) — {c.label}</option>)}
                {(accounts.data ?? []).filter((a) => !(l.inventoryItem?.category === 'non_food' && a.code === '6045')).map((a) => <option key={a.code} value={a.code}>Expense — {a.code} {a.name}</option>)}
              </Select>
            </div>
          )
        })}
      </div>
      <p className="text-[11px] text-s-muted">Stock goes on the shelf and is costed when used. Expense is booked straight to the account you pick — finance can change it when it checks. Equipment (an oven, a fridge) goes on the fixed-asset register when the CEO approves the GRN.</p>
      {confirm.error && <p role="alert" className="text-xs text-s-red">{errOf(confirm.error)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={bad || confirm.isPending} onClick={() => confirm.mutate()}>Confirm receipt</Button>
        <Button size="sm" variant="secondary" onClick={() => { setSendBack(true); setTried(false); reject.reset() }}>Not received — send back</Button>
      </div>
      {sendBack && (
        <Modal title={`Send ${ref(po)} back to the buyer`} onClose={() => setSendBack(false)}>
          <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); setTried(true); if (note.trim().length < 10 || reject.isPending) return; reject.mutate() }}>
            <Field label="What did not arrive, or is wrong" required error={tried && note.trim().length < 10 ? 'At least 10 characters.' : null}>
              <Input value={note} onChange={(e) => setNote(e.target.value)} className="w-full" autoFocus />
            </Field>
            {reject.error && <p role="alert" className="text-xs text-s-red">{errOf(reject.error)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button variant="danger" type="submit" disabled={reject.isPending}>Send back</Button>
              <Button variant="secondary" onClick={() => setSendBack(false)}>Back</Button>
            </div>
          </form>
        </Modal>
      )}
    </Card>
  )
}

function FixCard({ g }: { g: WfFix }) {
  const qc = useQueryClient()
  const [invoiceNumber, setInvoiceNumber] = useState(g.invoiceNumber ?? '')
  const [invoiceDate, setInvoiceDate] = useState(g.invoiceDate ? g.invoiceDate.slice(0, 10) : todayPktIso())
  const [rates, setRates] = useState<Record<string, number>>({})
  // The WHOLE amount per line, like completing a PO (owner, 2026-11-23: a buyer typed the line's amount into the old
  // per-gram rate box — 400 g of butter became PKR 544,000 — twice). The server works the rate out (amountCents).
  const [amounts, setAmounts] = useState<Record<string, number>>({})
  const [noQtys, setNoQtys] = useState<Record<string, string>>({})
  const onGrn = new Set(g.lines.map((l) => l.poLineId))
  const lines = g.po.lines.filter((l) => onGrn.has(l.id))
  // Unsaved typing survives Back / refresh (lib/formDraft.ts). Cleared once resubmitted.
  const draft = useFormDraft(
    `grn-fix:${g.id}`,
    { invoiceNumber, invoiceDate, amounts },
    (d) => {
      setInvoiceNumber(d.invoiceNumber ?? ''); setInvoiceDate(d.invoiceDate || todayPktIso())
      setAmounts(d.amounts ?? {})
    },
  )
  const re = useMutation({
    mutationFn: () => api.post(`/procurement/grns/${g.id}/resubmit`, { invoiceNumber: invoiceNumber.trim(), invoiceDate, lines: changedLines(lines, {}, amounts) }),
    onSuccess: () => { draft.clear(); invalidateAll(qc, g.po.id) },
  })
  return (
    <Card title={`${g.grnNumber} — ${ref(g.po)} — ${g.po.supplier?.name ?? ''}`} sub={`Invoice ${g.invoiceNumber ?? '—'} · ${day(g.invoiceDate)}`}>
      <DraftNotice draft={draft} />
      {g.returnNote && <p className="text-xs text-s-red">Returned: {g.returnNote}</p>}
      <RecordFiles ownerType="purchase_order" ownerId={g.po.id} canUpload title="Supplier's invoice / bill" tenantId={g.po.supplier?.tenantId ?? undefined} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Invoice / bill number" required><Input value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} maxLength={100} className="w-full" /></Field>
        <Field label="Invoice date" required><Input type="date" value={invoiceDate} max={todayPktIso()} onChange={(e) => setInvoiceDate(e.target.value)} className="w-full" /></Field>
      </div>
      <RateFields lines={lines} rates={rates} setRates={setRates} qtys={noQtys} setQtys={setNoQtys} amounts={amounts} setAmounts={setAmounts} lockQty />
      {(() => {
        // What this GRN will be billed for — and, on a cash PO, what the buyer is paid back.
        const items = lines.reduce((t, l) => {
          const ordered = round6(l.quantityOrdered / shown(l).factor)
          const whole = amounts[l.id] ?? Math.round(ordered * shown(l).rate)
          const got = g.lines.find((x) => x.poLineId === l.id)?.receivedQty
          const share = got != null && l.quantityOrdered > 0 ? Math.min(1, got / l.quantityOrdered) : 1
          return t + Math.round(whole * share)
        }, 0)
        return (
          <div className="rounded-xl border border-s-border p-3 text-sm space-y-1" aria-live="polite">
            <div className="flex justify-between gap-3"><span className="text-s-muted">Items received</span><span className="font-semibold text-s-text">{fmtPkrWhole(items)}</span></div>
            <p className="text-[11px] text-s-muted">Check this against the supplier&rsquo;s invoice before you send it. Finance adds the invoice&rsquo;s sales tax at its check.</p>
          </div>
        )
      })()}
      {re.error && <p role="alert" className="text-xs text-s-red">{errOf(re.error)}</p>}
      <Button size="sm" disabled={!invoiceNumber.trim() || re.isPending} onClick={() => re.mutate()}>Resubmit to finance</Button>
    </Card>
  )
}

// ─── GRNs ────────────────────────────────────────────────────────────────────

const GRN_FILTERS: Array<{ id: string; label: string }> = [
  { id: '', label: 'All' }, { id: 'finance_review', label: 'With finance' }, { id: 'buyer_fix', label: 'Back with the buyer' },
  { id: 'ceo_review', label: 'With the CEO' }, { id: 'approved', label: 'Approved' }, { id: 'undone', label: 'Undone' },
]

export function GrnsTab({ initialId }: { initialId?: string | null }) {
  const [status, setStatus] = useState('')
  const [openId, setOpenId] = useState<string | null>(initialId ?? null)
  // Received-date window (owner, 2026-12-10): none = the newest 200; with dates, every GRN received in them (up to 500).
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const grnQs = new URLSearchParams()
  if (status) grnQs.set('status', status)
  if (from) grnQs.set('from', from)
  if (to) grnQs.set('to', to)
  const { data: rows = [], isLoading, isError, error } = useQuery({
    queryKey: ['procurement', 'grns', status, from, to],
    queryFn: () => api.get<WfGrnRow[]>(`/procurement/grns?${grnQs}`),
  })
  return (
    <div className="p-4 sm:p-6 space-y-4">
      <div className="flex gap-1 flex-wrap">
        {GRN_FILTERS.map((f) => (
          <button type="button" key={f.id} onClick={() => setStatus(f.id)} aria-pressed={status === f.id}
            className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors ${status === f.id ? 'bg-accent-dim border border-accent text-s-text' : 'bg-s-surface border border-s-border text-s-muted hover:text-s-text'}`}>
            {f.label}
          </button>
        ))}
      </div>
      <DateRange label="Received" from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t) }} />
      {!isLoading && !isError && <DateRangeNote dated={!!(from || to)} count={rows.length} noun="GRN" cap={500} newest={200} />}
      {isLoading ? <p className="text-s-muted text-sm">Loading…</p>
        : isError ? <p role="alert" className="text-sm text-s-red">{errOf(error)}</p>
          : rows.length === 0 ? <CompactEmptyState message="No GRNs" detail="A GRN is made when the requester confirms a purchase arrived." />
            : (
              <div className="rounded-xl border border-s-border overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-s-border bg-s-surface/40">
                        <th className="text-left px-3 py-2.5 text-xs text-s-muted font-semibold">GRN</th>
                        <th className="text-left px-3 py-2.5 text-xs text-s-muted font-semibold">PO</th>
                        <th className="text-left px-3 py-2.5 text-xs text-s-muted font-semibold">Supplier</th>
                        <th className="text-left px-3 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Invoice</th>
                        <th className="text-right px-3 py-2.5 text-xs text-s-muted font-semibold">Invoice value</th>
                        <th className="text-left px-3 py-2.5 text-xs text-s-muted font-semibold">Status</th>
                        <th className="text-left px-3 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Bill</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((g) => (
                        <tr key={g.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30">
                          <td className="px-3 py-2.5"><LinkButton onClick={() => setOpenId(openId === g.id ? null : g.id)}>{g.grnNumber}</LinkButton><span className="block text-xs text-s-muted whitespace-nowrap">{day(g.receivedAt)}</span></td>
                          <td className="px-3 py-2.5 text-s-text whitespace-nowrap">{g.po?.reference ?? '—'}</td>
                          <td className="px-3 py-2.5 text-s-text">{g.supplier?.name ?? '—'}</td>
                          <td className="px-3 py-2.5 text-s-muted hidden md:table-cell">{g.invoiceNumber ?? '—'}</td>
                          <td className="px-3 py-2.5 text-right font-semibold text-s-text">{fmtPkrWhole(g.invoicedCents + (g.invoiceTaxCents ?? 0))}</td>
                          <td className="px-3 py-2.5"><GrnBadge status={g.grnStatus} /></td>
                          <td className="px-3 py-2.5 text-s-muted hidden md:table-cell">{g.bill?.billNumber ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
      {openId && <GrnDetail id={openId} onClose={() => setOpenId(null)} />}
    </div>
  )
}

interface GrnDetailRow extends WfGrnRow {
  lines: Array<{ poLineId: string; item: string; unit: string; stockUnit: string; rateCents: number; orderedInUnit: number; receivedHereInUnit: number; receivedAllGrns: number; invoicedCents: number
    approved?: { quantity: number | null; unit: string; rateCents: number; valueCents: number | null } | null; boughtValueCents?: number
    receiptLineId?: string | null; expenseAccountCode?: string | null }>
  files: Array<{ id: string }>
  activity: Array<{ id: string; action: string; createdAt: string; user: { name: string | null } | null; details: { note?: string } | null }>
}

/** Finance's stock / expense change on one received line (PUT /grns/:id/lines/:lineId/expense). */
function ExpensePick({ grnId, poId, lineId, value, item }: { grnId: string; poId: string | null; lineId: string; value: string; item: string }) {
  const qc = useQueryClient()
  const accounts = useExpenseAccounts(poId)
  const set = useMutation({
    mutationFn: (accountCode: string) => api.put(`/procurement/grns/${grnId}/lines/${lineId}/expense`, { accountCode: accountCode || null }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['procurement', 'grns', 'one', grnId] }) },
  })
  const list = accounts.data ?? []
  return (
    <div>
      <Select value={value} disabled={set.isPending} onChange={(e) => set.mutate(e.target.value)} className="s-input w-full" aria-label={`Stock or expense for ${item}`}>
        {/* An expensed line never goes back to stock: the server refuses it, so it is not offered. */}
        {!value && <option value="">Stock</option>}
        {value && !list.some((a) => a.code === value) && <option value={value}>Expense — {value}</option>}
        {list.map((a) => <option key={a.code} value={a.code}>Expense — {a.code} {a.name}</option>)}
      </Select>
      {set.error && <p role="alert" className="text-[11px] text-s-red mt-0.5">{errOf(set.error)}</p>}
    </div>
  )
}

function GrnDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient()
  const me = useAuthStore((s) => s.user)
  const { data: g, isError, error } = useQuery({ queryKey: ['procurement', 'grns', 'one', id], queryFn: () => api.get<GrnDetailRow>(`/procurement/grns/${id}`) })
  const [returning, setReturning] = useState(false)
  const [note, setNote] = useState('')
  const [undoing, setUndoing] = useState(false)
  const [undoReason, setUndoReason] = useState('')
  // Book the bill again after it was voided (owner, 2026-11-24): the sales tax is typed afresh.
  const [rebilling, setRebilling] = useState(false)
  const [rebillTax, setRebillTax] = useState(0)
  const [rebillBy, setRebillBy] = useState('')
  const [rebillReason, setRebillReason] = useState('')
  // The return note survives Back / refresh (lib/formDraft.ts); the dialog reopens with it. Cleared once returned.
  const draft = useFormDraft(`grn-return:${id}`, { note }, (d) => setNote(d.note ?? ''), { isEmpty: (d) => !d.note.trim() })
  useEffect(() => { if (draft.restoredAt) setReturning(true) }, [draft.restoredAt])
  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body?: unknown }) => api.post(`/procurement/grns/${id}/${path}`, body ?? {}),
    onSuccess: (_r, vars) => { if (vars.path === 'return') draft.clear(); setReturning(false); setNote(''); setUndoing(false); setUndoReason(''); setRebilling(false); setRebillReason(''); setRebillTax(0); invalidateAll(qc, g?.po?.id); void qc.invalidateQueries({ queryKey: ['procurement', 'grns', 'one', id] }) },
  })
  if (isError) return <p role="alert" className="text-sm text-s-red">{errOf(error)}</p>
  if (!g) return <p className="text-s-muted text-sm">Loading…</p>
  const role = me?.role ?? ''
  const canFinance = g.grnStatus === 'finance_review' && (role === 'finance' || role === 'admin')
  const canCeo = g.grnStatus === 'ceo_review' && role === 'admin'
  const canPullBack = g.grnStatus === 'ceo_review' && role === 'finance'
  // Undo the receipt (owner, 2026-11-23): finance or the CEO, any time before the CEO approves the GRN.
  const canUndo = ['finance_review', 'ceo_review', 'buyer_fix'].includes(g.grnStatus) && (role === 'finance' || role === 'admin')
  // The bill of an approved GRN was voided: finance or the CEO books it again, with the right sales tax.
  const canRebill = g.grnStatus === 'approved' && g.bill?.status === 'void' && (role === 'finance' || role === 'admin')
  // The bill is live: finance or the CEO may lower its sales tax while the pay-back voucher is unpaid (owner, 2026-12-08).
  const canCorrectTax = g.grnStatus === 'approved' && !!g.bill && g.bill.status !== 'void' && g.bill.status !== 'paid' && (role === 'finance' || role === 'admin')
  // Stock or expense (owner, 2026-11-18): finance changes it at its check (the CEO at either step).
  // …and after approval too (owner, 2026-11-23): finance or the CEO, as a correcting entry.
  const canSetExpense = canFinance || canCeo || (g.grnStatus === 'approved' && (role === 'finance' || role === 'admin'))
  return (
    <div className="rounded-xl border border-s-border bg-s-surface p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-bold text-s-text break-words">{g.grnNumber} — {g.po?.reference ?? 'PO'} — {g.supplier?.name ?? ''}</p>
          <p className="text-xs text-s-muted">Invoice {g.invoiceNumber ?? '—'} · {day(g.invoiceDate)} · received {day(g.receivedAt)}{g.names.receivedBy ? ` by ${g.names.receivedBy}` : ''}</p>
        </div>
        <LinkButton tone="muted" onClick={onClose}>Close</LinkButton>
      </div>
      <GrnBadge status={g.grnStatus} />
      {g.returnNote && g.grnStatus === 'buyer_fix' && <p className="text-xs text-s-red">Returned: {g.returnNote}</p>}
      {g.grnStatus === 'undone' && <p className="text-xs text-s-muted break-words">This receipt was undone{g.returnNote ? `: ${g.returnNote}` : ''}. Nothing from it is in stock or in the books; the purchase order went back to the buyer.</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-s-border/50">
              <th className="text-left py-1.5 text-s-muted">Item</th>
              <th className="text-right py-1.5 text-s-muted">Ordered</th>
              <th className="text-right py-1.5 text-s-muted">This GRN</th>
              <th className="text-right py-1.5 text-s-muted">Rate</th>
              <th className="text-right py-1.5 text-s-muted">Invoiced</th>
              <th className="text-left py-1.5 pl-3 text-s-muted">Stock / expense</th>
            </tr>
          </thead>
          <tbody>
            {g.lines.map((l) => (
              <Fragment key={l.poLineId}>
              <tr className={`border-b border-s-border/30 last:border-0 ${Math.abs(l.receivedHereInUnit - l.orderedInUnit) > 1e-9 ? 'bg-s-amber-dim/30' : ''}`}>
                <td className="py-1.5 text-s-text">{l.item}</td>
                <td className="py-1.5 text-right text-s-text whitespace-nowrap">{l.orderedInUnit} {l.unit}</td>
                <td className="py-1.5 text-right text-s-text whitespace-nowrap">{l.receivedHereInUnit} {l.unit}</td>
                <td className="py-1.5 text-right text-s-muted whitespace-nowrap">{fmtRate(l.rateCents)} / {l.unit}</td>
                <td className="py-1.5 text-right font-semibold text-s-text">{fmtPkrWhole(l.invoicedCents)}</td>
                <td className="py-1.5 pl-3 text-s-text min-w-[11rem]">
                  {l.receiptLineId && canSetExpense
                    && l.expenseAccountCode !== '1345'
                    ? <ExpensePick grnId={g.id} poId={g.po?.id ?? null} lineId={l.receiptLineId} value={l.expenseAccountCode ?? ''} item={l.item} />
                    : l.receiptLineId ? (l.expenseAccountCode === '1345' ? 'Equipment — fixed-asset register' : l.expenseAccountCode ? `Expense — ${l.expenseAccountCode}` : 'Stock') : '—'}
                </td>
              </tr>
              {l.approved && (
                <tr className="bg-s-amber-dim/40">
                  <td colSpan={6} className="py-1.5 px-1 text-[11px] text-s-amber break-words">
                    Changed by the buyer — approved {l.approved.quantity != null ? `${l.approved.quantity} ${l.approved.unit} @ ` : ''}{fmtRate(l.approved.rateCents)} / {l.approved.unit}
                    {l.approved.valueCents != null ? ` (${fmtPkrWhole(l.approved.valueCents)})` : ''}
                    {' → bought '}{l.orderedInUnit} {l.unit} @ {fmtRate(l.rateCents)} / {l.unit}{l.boughtValueCents != null ? ` (${fmtPkrWhole(l.boughtValueCents)})` : ''}
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-s-muted">Booked at receipt {fmtPkrWhole(g.valueCents)} · invoice value {fmtPkrWhole(g.invoicedCents)}{g.invoiceTaxCents ? <> + sales tax {fmtPkrWhole(g.invoiceTaxCents)}{g.invoiceTaxAuthority ? ` (${TAX_BY[g.invoiceTaxAuthority] ?? g.invoiceTaxAuthority})` : ''} = {fmtPkrWhole(g.invoicedCents + g.invoiceTaxCents)}</> : ' · no sales tax'} · paid {g.po?.payByCash ? 'in cash by the buyer, paid back to him once the CEO approves' : "on the supplier's credit"}</p>
      {g.po && <RecordFiles ownerType="purchase_order" ownerId={g.po.id} canUpload={false} title="Supplier's invoice / bill" tenantId={g.tenantId ?? undefined} />}
      <ol className="flex flex-wrap gap-2" aria-label="GRN steps">
        {[
          { label: 'Receipt confirmed', who: g.names.createdBy },
          { label: 'Finance check', who: g.names.financeChecked },
          { label: 'CEO approval', who: g.names.approvedBy },
        ].map((st) => (
          <li key={st.label} className="rounded-lg border border-s-border bg-s-bg px-2.5 py-1.5 text-xs">
            <span className="font-semibold text-s-text">{st.label}</span>
            <span className="block text-s-muted">{st.who ?? '—'}</span>
          </li>
        ))}
      </ol>
      {g.bill && (
        <p className="text-xs text-s-text">Bill <Link className="font-semibold text-primary-ink underline" href="/procurement?tab=bills">{g.bill.billNumber}</Link> — {fmtPkrWhole(g.bill.totalCents)} · {g.bill.status.replace(/_/g, ' ')}</p>
      )}
      {g.activity.length > 0 && (
        <ul className="text-[11px] text-s-muted space-y-0.5">
          {g.activity.map((a) => <li key={a.id}>{day(a.createdAt)} · {a.action.replace(/^grn_/, '').replace(/_/g, ' ')}{a.user?.name ? ` · ${a.user.name}` : ''}{a.details?.note ? ` — ${a.details.note}` : ''}</li>)}
        </ul>
      )}
      {act.error && <p role="alert" className="text-xs text-s-red">{errOf(act.error)}</p>}
      {canPullBack && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={act.isPending} onClick={() => act.mutate({ path: 'pull-back' })}>Pull back from the CEO</Button>
        </div>
      )}
      {(canFinance || canCeo || canCorrectTax) && (
        <GrnTaxForm key={`${g.grnStatus}:${g.invoiceTaxCents ?? 'none'}`} grnId={g.id} tenantId={g.tenantId} itemsCents={g.invoicedCents} currentCents={g.invoiceTaxCents ?? null}
          authority={g.invoiceTaxAuthority} afterApproval={canCorrectTax} payBack={!!g.po?.payByCash}
          onDone={() => { invalidateAll(qc, g.po?.id); void qc.invalidateQueries({ queryKey: ['procurement', 'grns', 'one', id] }); void qc.invalidateQueries({ queryKey: ['cash-vouchers'] }) }} />
      )}
      {(canFinance || canCeo) && (
        <div className="flex flex-wrap gap-2">
          {canFinance && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: 'finance-pass' })}>Verified — to the CEO</Button>}
          {canCeo && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: 'approve' })}>Approve &amp; book the bill</Button>}
          <Button size="sm" variant="secondary" onClick={() => setReturning(true)}>Return to the buyer</Button>
        </div>
      )}
      {canUndo && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" disabled={act.isPending} onClick={() => setUndoing(true)}>Undo this receipt</Button>
        </div>
      )}
      {canRebill && (
        <div className="rounded-xl border border-s-border p-3 space-y-2">
          <p className="text-sm font-bold text-s-text">Bill {g.bill?.billNumber} was voided</p>
          <p className="text-xs text-s-muted">Nothing is owed for this receipt until the bill is booked again. The goods and their rates stay as approved — you only give the sales tax again.</p>
          <Button size="sm" disabled={act.isPending} onClick={() => { setRebillBy(g.invoiceTaxAuthority ?? ''); setRebilling(true) }}>Book the bill again</Button>
        </div>
      )}
      {rebilling && (
        <Modal title={`Book the bill of ${g.grnNumber} again`} onClose={() => setRebilling(false)}>
          <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (rebillReason.trim().length < 10 || act.isPending) return; act.mutate({ path: 'rebill', body: { taxCents: rebillTax, taxAuthority: rebillBy || null, reason: rebillReason.trim() } }) }}>
            <p className="text-sm text-s-text">
              A new bill is booked for the goods of this receipt ({fmtPkrWhole(g.invoicedCents)}) plus the sales tax you enter here.
              {g.invoiceTaxCents ? <> The voided bill carried sales tax of {fmtPkrWhole(g.invoiceTaxCents)}.</> : null}
            </p>
            <TaxFields cents={rebillTax} setCents={setRebillTax} authority={rebillBy} setAuthority={setRebillBy} />
            <div className="rounded-xl border border-s-border p-3 text-sm space-y-1" aria-live="polite">
              <div className="flex justify-between gap-3"><span className="text-s-muted">Items received</span><span className="font-semibold text-s-text">{fmtPkrWhole(g.invoicedCents)}</span></div>
              <div className="flex justify-between gap-3"><span className="text-s-muted">Sales tax on the invoice</span><span className="font-semibold text-s-text">{fmtPkrWhole(rebillTax)}</span></div>
              <div className="flex justify-between gap-3 border-t border-s-border pt-1"><span className="font-bold text-s-text">New bill total{g.po?.payByCash ? ' — paid back to the buyer' : ''}</span><span className="font-black text-s-text">{fmtPkrWhole(g.invoicedCents + rebillTax)}</span></div>
            </div>
            <p className="text-xs text-s-muted">
              {g.po?.payByCash ? 'A pay-back voucher still waiting on the voided bill is cancelled and a new one is raised for the new total. ' : ''}
              {role === 'finance' ? 'Only the CEO can book it with more sales tax than before.' : ''}
            </p>
            <Field label="Why the bill is booked again" required error={rebillReason && rebillReason.trim().length < 10 ? 'At least 10 characters.' : null}>
              <Input value={rebillReason} onChange={(e) => setRebillReason(e.target.value)} className="w-full" placeholder="e.g. The invoice carries no sales tax" />
            </Field>
            {act.error && <p role="alert" className="text-xs text-s-red">{errOf(act.error)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={act.isPending || rebillReason.trim().length < 10}>{act.isPending ? 'Booking…' : 'Book the bill'}</Button>
              <Button variant="secondary" onClick={() => setRebilling(false)}>Back</Button>
            </div>
          </form>
        </Modal>
      )}
      {undoing && (
        <Modal title={`Undo receipt ${g.grnNumber}`} onClose={() => setUndoing(false)}>
          <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (undoReason.trim().length < 10 || act.isPending) return; act.mutate({ path: 'undo', body: { reason: undoReason.trim() } }) }}>
            <p className="text-sm text-s-text">
              The goods of this receipt come back out of stock and its entries are reversed, as if the delivery had never been confirmed
              ({fmtPkrWhole(g.valueCents)} booked). The purchase order goes back to the buyer, where it can be completed again or cancelled
              and raised in the right company.
            </p>
            <p className="text-xs text-s-muted">
              It is refused if any of the goods were already used, sold, counted or moved. The cash voucher of the purchase order is not changed.
            </p>
            <Field label="Why it is being undone" required error={undoReason && undoReason.trim().length < 10 ? 'At least 10 characters.' : null}>
              <Input value={undoReason} onChange={(e) => setUndoReason(e.target.value)} className="w-full" autoFocus placeholder="e.g. Raised in the wrong company" />
            </Field>
            {act.error && <p role="alert" className="text-xs text-s-red">{errOf(act.error)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={act.isPending || undoReason.trim().length < 10}>{act.isPending ? 'Undoing…' : 'Undo the receipt'}</Button>
              <Button variant="secondary" onClick={() => setUndoing(false)}>Back</Button>
            </div>
          </form>
        </Modal>
      )}
      {returning && (
        <Modal title={`Return ${g.grnNumber} to the buyer`} onClose={() => setReturning(false)}>
          <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (note.trim().length < 10 || act.isPending) return; act.mutate({ path: 'return', body: { note: note.trim() } }) }}>
            <DraftNotice draft={draft} />
            <Field label="What the buyer must correct" required error={note && note.trim().length < 10 ? 'At least 10 characters.' : null}>
              <Input value={note} onChange={(e) => setNote(e.target.value)} className="w-full" autoFocus />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="secondary" disabled={act.isPending || note.trim().length < 10}>Return</Button>
              <Button variant="secondary" onClick={() => setReturning(false)}>Back</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}

/** The buyer picker of the CEO's approve dialog (active logins of the PO's company, buyers first). */
export function BuyerPicker({ poId, value, onChange, pickedName }: { poId: string; value: string; onChange: (v: string) => void; pickedName?: string | null }) {
  const { data: opts = [], isError } = useQuery({
    queryKey: ['procurement', 'buyer-options', poId],
    queryFn: () => api.get<Array<{ id: string; name: string | null; email: string | null; role: string; listed?: boolean }>>(`/procurement/purchase-orders/${poId}/buyer-options`),
  })
  return (
    <Field label="Buyer" hint={pickedName ? `Whoever raised it picked ${pickedName}` : "Empty = the company's buyer, else whoever raised it"}>
      <Select value={value} onChange={(e) => onChange(e.target.value)} className="s-input w-full">
        <option value="">{pickedName ? `Keep ${pickedName}` : 'The company\'s buyer (else the requester)'}</option>
        {opts.map((u) => <option key={u.id} value={u.id}>{u.name ?? u.email ?? 'Login'} · {u.listed ? 'buyer' : u.role.replace(/_/g, ' ')}</option>)}
      </Select>
      {isError && <p className="text-xs text-s-red">Could not load the logins.</p>}
    </Field>
  )
}
