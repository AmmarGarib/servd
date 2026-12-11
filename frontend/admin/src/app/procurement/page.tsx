'use client'
import { useServdSupplierPick } from '@/components/procurement/useServdSupplierPick'
import { PurchasesReport } from '@/components/procurement/PurchasesReport'
import { TenantField, useMyTenants } from '../../components/ui/TenantPicker'
import { MasterIngredientPicker, type MasterPrice } from '../../components/kitchen/MasterIngredientPicker'
import { fmtUnitCost, priceSourceLabel } from '../../lib/unitCost'
import { Button, CheckLabel, FieldLabel, Input, LinkButton } from '@/components/finance/ui'
import { useState, useCallback, useEffect, useRef } from 'react'
import { PaymentClassificationFields, ClassificationChip, EMPTY_PAYMENT_CLASSIFICATION, paymentClassificationBody, paymentClassificationError, type PaymentClassificationValue, type PaymentClassification } from '@/components/finance/PaymentClassificationFields'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { api, ApiError } from '../../lib/api'
import { useViewAllTenants } from '../../components/ui/TenantSwitcher'
import { ApAging } from '../../components/finance/ApAging'
import { BankAccountSelect } from '../../components/finance/BankAccountSelect'
import { fmtPkrRate, fmtPkrWhole, todayPktIso } from '../../lib/money'
import { useAuthStore } from '../../store/auth'
import { readLensTenant } from '../../lib/api'
import { useManagerRoles } from '../../lib/roles'
import { canOpenPath } from '../../lib/moduleCatalog'
import { usePermissions } from '../../hooks/useCan'
import { stockErrorText } from '../../lib/stockUi'
import { Select } from '@/components/ui/Select'
import { SupplierCombo } from '../../components/procurement/SupplierCombo'
import { DateRange, DateRangeNote } from '../../components/procurement/DateRange'
import { Modal } from '../../components/ui/Modal'
import { ReturnPo } from '../../components/procurement/ReturnPo'
import { FormField } from '../../components/ui/FormField'
import { NumberField } from '../../components/ui/NumberField'
import { MoneyInput } from '../../components/ui/MoneyInput'
import { useConfirm } from '../../components/ui/ConfirmDialog'
import { toast } from 'sonner'
import { RecordFiles } from '@/components/files/RecordFiles'
import { PendingFilesPicker } from '@/components/files/PendingFilesPicker'
import { uploadRecordFiles, type PickedFile } from '@/components/files/recordFiles'
import { useTrashPrefill } from '../../lib/trash'
import { unwrapPrefill, pStr, pNum, pArr, type Prefill } from '../../lib/trashPrefill'
import { ExportMenu } from '@/components/ui/ExportMenu'
import { FIcon } from '../../components/finance/ui/icons'
import { CompactEmptyState } from '@/components/ui/CompactEmptyState'
import { useFormDraft, hasFormDraft } from '../../lib/formDraft'
import { PaidAsExpense } from '../../components/procurement/PaidAsExpense'
import { BillWithholding } from '../../components/procurement/BillWithholding'
import { MovePoCompany } from '../../components/procurement/MovePoCompany'
import { DraftNotice } from '@/components/ui/DraftNotice'
import { bulkUnitOf, convertUnits, unitFamily, type UnitFamilyName } from '@/lib/units'
import { MyTasksTab, GrnsTab, BuyerPicker, useMyPoTasks, taskCount } from '@/components/procurement/PoWorkflow'
import { isBillExpenseAccount } from '@/lib/accountSection'

// Only the API's MANAGERS take a delivery in (owner decision 27, R2-UI-02) —
// the list comes from the server (lib/roles.ts). The buyer sees the dock read-only.

// A PO of the PO → GRN workflow (owner, 2026-11-05) is received by its REQUESTER confirming the buyer's purchase
// (My tasks); an older PO (approved before it) is still received at the dock by a manager who did not raise it. The
// raiser (or the CEO) EDITS it while it is a draft (owner, 2026-11-03: "yes add editing").
const raisedByMe = (po: { createdBy?: string | null }, me: { id: string; role: string } | null) =>
  !!me && me.role !== 'admin' && !!po.createdBy && po.createdBy === me.id

// ─── Types ────────────────────────────────────────────────────────────────────

interface Supplier {
  id: string; name: string; phone?: string | null; email?: string | null
  address?: string | null; taxId?: string | null; notes?: string | null
  paymentTermsDays: number; leadTimeDays?: number | null; openingBalanceCents: number
  /** YYYY-MM-DD…: the day the opening balance is brought forward at (its ledger date); null = the day the supplier was added. */
  openingBalanceDate?: string | null
  tenantId?: string | null
  tenant?: { id: string; name: string; slug: string } | null
  _count?: { purchaseOrders: number; inventoryItems: number; bills: number; payments: number }
  // Tax profile (H8 / H28): decides the withholding on its bills and which
  // authority its sales tax is claimed from.
  filerStatus?: 'filer' | 'non_filer' | 'exempt' | 'unknown' | null
  whtExemptCertNo?: string | null
  whtExemptUntil?: string | null
  defaultTaxAuthority?: string | null
  defaultWhtSection?: string | null
}

interface PoLine {
  id: string; inventoryItemId: string; quantityOrdered: number; quantityReceived: number
  unitCostCents: number; notes?: string | null
  /** The unit it was ordered in and the rate per that unit (null = the stock unit; backend procurement/poUnits.ts). */
  orderUnit?: string | null; orderUnitFactor?: number | null; orderUnitCostCents?: number | null
  inventoryItem?: { name: string; unit: string; masterIngredient?: { name: string; spec?: string | null } | null } | null
}

interface PurchaseOrder {
  id: string; supplierId: string; status: string; reference?: string | null
  expectedDate?: string | null; notes?: string | null; totalCents: number
  createdAt: string; approvedAt?: string | null; sentAt?: string | null
  createdBy?: string | null
  cancelReason?: string | null; rejectedReason?: string | null
  supplier?: { name: string; email?: string | null; tenantId?: string | null; systemKind?: string | null } | null
  lines?: PoLine[]
  // The PO → GRN workflow (owner, 2026-11-05): the CEO → the buyer → the requester → GRN (finance → the CEO → bill).
  submittedById?: string | null; buyerCheckedById?: string | null; financeCheckedById?: string | null
  returnNote?: string | null; returnCount?: number; returnedAt?: string | null
  payByCash?: boolean
  /** What it is for (owner, 2026-12-11): the event it is on (none = regular operations) and the day it is for. */
  event?: { id: string; name: string } | null; forDate?: string | null
  grnWorkflow?: boolean; buyerUserId?: string | null; buyerName?: string | null; receiptUndone?: boolean; invoiceNumber?: string | null; invoiceDate?: string | null
  completedAt?: string | null; receiptReturnNote?: string | null
  names?: { createdBy: string | null; submittedBy: string | null; buyerCheckedBy: string | null; financeCheckedBy: string | null; approvedBy: string | null; returnedBy: string | null; buyer?: string | null; completedBy?: string | null; receiptReturnedBy?: string | null }
  grns?: Array<{ id: string; grnNumber: string; grnStatus: string; invoiceNumber: string | null; receivedAt: string; receivedBy: string | null; financeCheckedBy: string | null; approvedBy: string | null; supplierBillId: string | null }>
  /** The PO's cash voucher (raised by the CEO's approval, in the buyer's name; finance pays it into the buyer's box). */
  cashVoucher?: { id: string; number: string; status: string; amountCents: number; payeeName: string; disbursedAt: string | null } | null
}

// A supplier credit note is a bill row too (kind 'credit_note', against
// originalBillId): its creditedCents is how much of it has been applied.
interface Bill {
  id: string; supplierId: string; poId?: string | null; billNumber: string
  billDate: string; dueDate: string; status: string
  subtotalCents: number; taxCents: number; totalCents: number; whtCents: number; paidCents: number
  /** Who charged the sales tax (fbr / srb) and the withholding section applied. */
  taxAuthority?: string | null
  whtSection?: string | null
  creditedCents?: number
  kind?: 'bill' | 'credit_note'
  originalBillId?: string | null
  originalBill?: { id: string; billNumber: string } | null
  notes?: string | null; attachmentUrl?: string | null
  supplier?: { name: string; tenantId?: string | null } | null
  po?: { id: string; reference?: string | null } | null
}

// What the supplier is still owed: net of the withholding the ledger moved to
// FBR, payments and credit notes applied (the server's billDueCents rule).
const billDue = (b: Pick<Bill, 'totalCents' | 'whtCents' | 'paidCents' | 'creditedCents'>) =>
  b.totalCents - (b.whtCents ?? 0) - b.paidCents - (b.creditedCents ?? 0)

// What is left of a credit note to apply to bills (what it took off AP, less what is applied).
const creditLeft = (cn: Pick<Bill, 'totalCents' | 'whtCents' | 'creditedCents'>) =>
  cn.totalCents - (cn.whtCents ?? 0) - (cn.creditedCents ?? 0)

interface CreditableLine {
  billLineId: string; description: string; quantity: number; unitCostCents: number; lineTotalCents: number
  stockItemId: string | null; creditedCents: number; returnedQty: number; leftCents: number; returnableQty: number
}

interface BillDetail extends Bill {
  creditable: { lines: CreditableLine[]; subtotalLeftCents: number; taxLeftCents: number } | null
  creditsGiven?: Array<{ billId: string; amountCents: number; bill?: { id: string; billNumber: string } | null }>
}

interface SupplierPayment {
  id: string; supplierId: string; paymentDate: string; method: string
  reference?: string | null; amountCents: number; appliedCents: number
  notes?: string | null
  bankAccountId?: string | null
  bankAccount?: { id: string; name: string; bankName?: string | null; accountCode?: string | null } | null
  voidedAt?: string | null; voidReason?: string | null
  applications?: Array<{ billId: string; amountAppliedCents: number; bill?: { id: string; billNumber: string } | null }>
  supplier?: { name: string; tenantId?: string | null } | null
  /** Internal payment classification of its entry (2026-10-20) — a reporting label. */
  classification?: PaymentClassification | null
}

const PAYMENT_METHODS: Array<{ id: string; label: string }> = [
  { id: 'bank_transfer', label: 'Bank transfer' },
  { id: 'cheque',        label: 'Cheque' },
  { id: 'wallet',        label: 'Wallet (JazzCash / Easypaisa)' },
  { id: 'cash',          label: 'Cash' },
]
const methodLabel = (m: string) => PAYMENT_METHODS.find((x) => x.id === m)?.label ?? m.replace(/_/g, ' ')

const CREDIT_REASONS: Array<{ id: 'return' | 'price' | 'short' | 'damaged' | 'rebate'; label: string; hint: string }> = [
  { id: 'return',  label: 'Goods returned',   hint: 'Goods went back to the supplier — credited at the billed price.' },
  { id: 'damaged', label: 'Damaged goods',    hint: 'Damaged on arrival — sent back, or kept at an allowance.' },
  { id: 'short',   label: 'Short delivery',   hint: 'Billed for more than arrived — no stock moves.' },
  { id: 'price',   label: 'Price correction', hint: 'The supplier charged too much per unit — enter the credit per unit.' },
  { id: 'rebate',  label: 'Rebate',           hint: 'A discount after the bill — enter the credit per unit.' },
]

// GET /procurement/reorder: items below par, grouped by their supplier —
// each group is a purchase order ready to draft.
interface ReorderLine {
  inventoryItemId: string; name: string; unit: string
  currentStock: number; parLevel: number; onOrder: number; suggestedQty: number; unitCostCents: number
}
interface ReorderGroup {
  supplierId: string | null; supplierName: string; estimatedTotalCents: number
  lines: ReorderLine[]
}

interface PoDraft {
  supplierId: string
  /** quantityOrdered / unitCostCents are in `unit` (the unit it is ordered in; empty = the item's stock unit). */
  lines: Array<{ inventoryItemId: string; quantityOrdered: string; unitCostCents: string; notes: string; unit?: string; packSize?: string }>
  /** Editing a draft (owner, 2026-11-03): its other fields, kept as they are unless changed. */
  expectedDate?: string
  notes?: string
  conceptId?: string | null
  buyerUserId?: string | null
  /** The route (owner, 2026-11-18): cash (the buyer buys and is paid back) or supplier (finance pays the bill). */
  payByCash?: boolean
  /** What the purchase is for (owner, 2026-12-11) and the day it is for. */
  eventId?: string | null
  forDate?: string
  /** The company the PO is raised in (owner, 2026-11-17: "add a header for company the same way there is for supplier
   *  and buyer"). Empty = pick on the form. */
  tenantId?: string | null
}

const errText = (e: unknown) => stockErrorText(e)
const rupeesToPaisa = (v: string) => Math.round(Number(v) * 100)
/** A stored instant (the end of a PKT day) as the PKT calendar date YYYY-MM-DD. */
const pktDate = (iso: string) => new Date(new Date(iso).getTime() + 5 * 3_600_000).toISOString().slice(0, 10)

interface InventoryItem { id: string; name: string; unit: string; tenantId?: string | null; supplierId?: string | null; unitCostCents?: number | null; latestCostCents?: number | null; purchaseUnit?: string | null; purchaseUnitFactor?: number | null }

/** The units a PO line may be ordered in — the same rule as backend procurement/poUnits.ts (the server's factor wins).
 *  Families from lib/units.ts (THE unit rule): g ↔ kg, ml ↔ l, pcs ↔ items ↔ dozen — grams never become millilitres. */
const OFFERED: Record<UnitFamilyName, string[]> = { mass: ['g', 'kg'], volume: ['ml', 'l'], count: ['pcs', 'items', 'dozen'] }
function orderUnitsOf(item: InventoryItem): Array<{ unit: string; factor: number }> {
  const out = [{ unit: item.unit, factor: 1 }]
  const fam = unitFamily(item.unit).family
  for (const u of (fam in OFFERED ? OFFERED[fam as UnitFamilyName] : [])) {
    const f = convertUnits(1, u, item.unit)
    if (f != null && f > 0 && !out.some((o) => o.unit.trim().toLowerCase() === u)) out.push({ unit: u, factor: f })
  }
  const pu = item.purchaseUnit?.trim()
  if (pu && (item.purchaseUnitFactor ?? 0) > 0 && !out.some((o) => o.unit.toLowerCase() === pu.toLowerCase())) out.push({ unit: pu, factor: item.purchaseUnitFactor! })
  return out
}
/** Pack units a line may also be ordered in (owner, 2026-11-16: boxes, bottles, "1 ea" — not only g / kg). The size of
 *  one is typed on the line ("1 box = 500 g") and the server keeps it on the line (poUnits.ts packFactor). */
const PACK_UNITS = ['each', 'pcs', 'box', 'bottle', 'pack', 'packet', 'carton', 'bag', 'sack', 'tin', 'can', 'jar', 'roll', 'tray', 'crate', 'bundle', 'dozen']
const isPackUnit = (item: InventoryItem | undefined, unit: string | undefined) =>
  !!item && !!unit && !orderUnitsOf(item).some((o) => o.unit.toLowerCase() === unit.toLowerCase())
const packUnitsFor = (item: InventoryItem) => PACK_UNITS.filter((u) => !orderUnitsOf(item).some((o) => o.unit.toLowerCase() === u) && !(unitFamily(item.unit).family === 'count' && (u === 'each' || u === 'pcs' || u === 'dozen')))
const factorOf = (item: InventoryItem | undefined, unit: string | undefined) =>
  !item || !unit ? 1 : orderUnitsOf(item).find((o) => o.unit.toLowerCase() === unit.toLowerCase())?.factor ?? 1
/** A new line is ordered in kg / litres when the item is kept in g / ml (owner, 2026-11-05). */
const defaultOrderUnit = (item: InventoryItem) => bulkUnitOf(item.unit) ?? item.unit
/** A PO line's value as stored: the typed quantity × rate in its order unit, else stock quantity × unit cost. */
const poLineValue = (l: PoLine) => l.orderUnit && l.orderUnitCostCents != null && (l.orderUnitFactor ?? 0) > 0
  ? Math.round((l.quantityOrdered / l.orderUnitFactor!) * l.orderUnitCostCents) : Math.round(l.quantityOrdered * l.unitCostCents)
const poLineShown = (l: PoLine) => l.orderUnit && l.orderUnitCostCents != null && (l.orderUnitFactor ?? 0) > 0
  ? { qty: Math.round((l.quantityOrdered / l.orderUnitFactor!) * 1e6) / 1e6, unit: l.orderUnit, rate: l.orderUnitCostCents }
  : { qty: l.quantityOrdered, unit: l.inventoryItem?.unit ?? '', rate: l.unitCostCents }
interface PriceHistoryRow {
  id: string; inventoryItemId: string; supplierId?: string | null
  oldCostCents?: number | null; newCostCents: number; source: string
  recordedAt: string
  inventoryItem?: { name: string; unit: string; masterIngredient?: { name: string } | null } | null
  supplier?: { name: string } | null
}

type Tab = 'tasks' | 'pos' | 'grns' | 'bills' | 'payments' | 'suppliers' | 'buyers' | 'aging' | 'reorder' | 'approvals' | 'history' | 'report'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const STATUS_COLORS: Record<string, string> = {
  draft: 'text-s-muted bg-s-elevated',
  pending_approval: 'text-s-amber bg-s-amber-dim/60',
  completed: 'text-s-blue bg-s-blue-dim/60',
  approved: 'text-success bg-accent-dim',
  sent: 'text-s-blue bg-s-blue-dim/60',
  partial: 'text-primary-ink bg-primary/10',
  received: 'text-success bg-accent-dim',
  cancelled: 'text-s-muted bg-s-elevated',
  open: 'text-s-amber bg-s-amber-dim/60',
  partially_paid: 'text-primary-ink bg-primary/10',
  paid: 'text-success bg-accent-dim',
  applied: 'text-success bg-accent-dim',
  void: 'text-s-muted bg-s-elevated',
  overdue: 'text-s-red bg-s-red/10',
}

/** The workflow's stages, as the badge says them (owner, 2026-11-05). */
const CHAIN_STATUS_LABEL: Record<string, string> = { pending_approval: 'With the CEO', approved: 'With the buyer', completed: 'To confirm receipt', partial: 'Part-received' }
const PO_CHAIN = ['pending_approval']

function Badge({ status }: { status: string }) {
  const cls = STATUS_COLORS[status] ?? 'text-s-muted bg-s-elevated'
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold uppercase tracking-wide whitespace-nowrap ${cls}`}>
      {CHAIN_STATUS_LABEL[status] ?? status.replace(/_/g, ' ')}
    </span>
  )
}

function fmt(iso: string) { return new Date(iso).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: '2-digit' }) }

const fi = 's-input w-full'

// Label wired to its control (htmlFor / aria-describedby), with an optional inline error.
function Field({ label, required, error, children }: { label: string; required?: boolean; error?: string | null; children: React.ReactElement }) {
  return <FormField label={label} required={required} error={error ?? undefined}>{children}</FormField>
}

// Forms keep numbers as typed text ('' = empty); the number fields want number | null.
const numOf = (t: string): number | null => (t.trim() === '' || !Number.isFinite(Number(t)) ? null : Number(t))
const textOf = (n: number | null): string => (n == null ? '' : String(n))
// Money is typed in rupees as text; MoneyInput works in cents. What the API gets is unchanged.
const centsOf = (pkr: string): number => Math.round((numOf(pkr) ?? 0) * 100)
const pkrOf = (cents: number): string => (cents > 0 ? String(cents / 100) : '')

// Human labels for the status filter chips ('pending_approval' → 'Pending approval').
const STATUS_LABEL: Record<string, string> = {
  '': 'All', draft: 'Draft', pending_approval: 'With the CEO', 'approved,sent,partial': 'Buying', completed: 'To confirm', approved: 'With the buyer', sent: 'Sent',
  partial: 'Part-received', received: 'Received', cancelled: 'Cancelled',
  open: 'Open', partially_paid: 'Partly paid', paid: 'Paid', applied: 'Applied', void: 'Void', overdue: 'Overdue',
}
const statusLabel = (st: string) => STATUS_LABEL[st] ?? (st ? st.charAt(0).toUpperCase() + st.slice(1).replace(/_/g, ' ') : 'All')

// ─── Main Page ────────────────────────────────────────────────────────────────

/**
 * Finance's payables view (owner, 2026-10-16: finance records supplier bills,
 * credit notes and payments): a login without the 'procurement' module that
 * holds 'accounting' sees only Bills, Payments and Aging here — POs, the
 * supplier master, reorder, approvals and price history stay with procurement
 * (the API refuses them anyway). The CEO always sees everything.
 */
function useApOnly(): boolean {
  const { data: me } = usePermissions()
  if (!me || me.role === 'admin') return false
  const mods = me.modules ?? []
  return !mods.includes('procurement') && mods.includes('accounting')
}

/** May this login record / void bills, credit notes and payments (the API's AP_WRITERS)? */
function useCanWriteAp(): boolean {
  const me = useAuthStore((s) => s.user)
  const { data: perms } = usePermissions()
  const isManager = useManagerRoles().has(me?.role ?? '')
  return isManager || (me?.role === 'finance' && (perms?.modules ?? []).includes('accounting'))
}

// Finance raises its own POs too (owner, 2026-11-10: "Allow finance to create POs").
// …and adds / edits suppliers (owner, 2026-12-08).
const AP_ONLY_TABS: readonly Tab[] = ['tasks', 'pos', 'grns', 'bills', 'payments', 'suppliers', 'aging', 'report']

export default function ProcurementPage() {
  const qc = useQueryClient()
  const apOnly = useApOnly()
  const [tab, setTab] = useState<Tab>('pos')
  // My tasks (owner, 2026-11-05: "users see only pending tasks assigned to them") — the first tab when there is any.
  const { data: myTasks } = useMyPoTasks(true)
  const nTasks = taskCount(myTasks)
  const pickedTab = useRef(false)
  useEffect(() => { if (!pickedTab.current && nTasks > 0) { pickedTab.current = true; setTab('tasks') } }, [nTasks])
  const [grnOpen, setGrnOpen] = useState<string | null>(null)
  // Finance lands on Bills (the PO tab is not theirs).
  // /procurement?po=<id> — the PO's detail opened straight away (the link on a PO's cash voucher). Finance reads a PO
  // (readAnyOf accounting), so for them the Purchase Orders tab opens only through this link.
  const [openPo, setOpenPo] = useState<string | null>(null)
  useEffect(() => { if (apOnly && !AP_ONLY_TABS.includes(tab) && !(tab === 'pos' && openPo)) setTab('bills') }, [apOnly, tab, openPo])
  // /procurement?new=po[&item=<id>&qty=<n>] — opened from Inventory's
  // "Purchase order" button: lands on Purchase Orders with the new-PO form
  // open (and, when an item is given, that item as its first line).
  const [newPo, setNewPo] = useState<{ item: string | null; qty: string | null; fromCash?: boolean; notes?: string | null } | null>(null)
  // "Recover as copy" from the Trash: a voided supplier bill or payment opens
  // its own create form pre-filled (the server sends nothing that posts).
  const billPrefill = unwrapPrefill(useTrashPrefill('supplier_bill'))
  const paymentPrefill = unwrapPrefill(useTrashPrefill('supplier_payment'))
  useEffect(() => {
    if (billPrefill) setTab('bills')
    else if (paymentPrefill) setTab('payments')
  }, [billPrefill, paymentPrefill])
  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search)
      const wanted = sp.get('tab')
      if (wanted && ['tasks', 'pos', 'grns', 'bills', 'payments', 'suppliers', 'aging', 'reorder', 'approvals', 'history', 'report'].includes(wanted)) { pickedTab.current = true; setTab(wanted as Tab) }
      if (sp.get('grn')) setGrnOpen(sp.get('grn'))
      if (sp.get('po')) { pickedTab.current = true; setTab('pos'); setOpenPo(sp.get('po')) }
      if (sp.get('new') === 'po') { pickedTab.current = true; setTab('pos'); setNewPo({ item: sp.get('item'), qty: sp.get('qty'), fromCash: sp.get('from') === 'cash', notes: sp.get('notes') }) }
    } catch { /* no window */ }
  }, [])

  const allTabs: { id: Tab; label: string; icon: string }[] = [
    ...(nTasks > 0 || tab === 'tasks' ? [{ id: 'tasks' as Tab, label: nTasks > 0 ? `My tasks (${nTasks})` : 'My tasks', icon: '' }] : []),
    { id: 'pos',       label: 'Purchase Orders', icon: '' },
    { id: 'grns',      label: 'GRNs',             icon: '' },
    { id: 'bills',     label: 'Bills (AP)',       icon: '' },
    { id: 'payments',  label: 'Payments',         icon: '' },
    { id: 'suppliers', label: 'Suppliers',        icon: '' },
    { id: 'buyers',    label: 'Buyers',           icon: '' },
    { id: 'aging',     label: 'Aging',            icon: '' },
    { id: 'report',    label: 'Purchases report', icon: '' },
    { id: 'reorder',   label: 'Reorder',          icon: '' },
    { id: 'approvals', label: 'Approvals',        icon: '' },
    { id: 'history',   label: 'Price History',    icon: '' },
  ]
  const tabs = apOnly ? allTabs.filter((t) => AP_ONLY_TABS.includes(t.id) || (t.id === 'pos' && openPo)) : allTabs

  return (
    <div className="min-h-screen bg-s-bg flex flex-col">
      <header className="border-b border-s-border px-6 py-4 shrink-0">
        <h1 className="text-2xl font-black text-s-text">{apOnly ? 'Purchase orders, bills & payments' : 'Procurement'}</h1>
        <p className="text-sm text-s-muted mt-0.5">{apOnly ? 'Your purchase orders · Supplier bills, credit notes and payments · AP aging' : 'Purchase orders · Accounts payable · Supplier management'}</p>
      </header>

      {/* Tab strip */}
      <div className="flex gap-0.5 px-6 pt-4 border-b border-s-border overflow-x-auto shrink-0 scrollbar-hide">
        {tabs.map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-t-lg border-b-2 whitespace-nowrap transition-colors
              ${tab === t.id ? 'border-accent text-primary-ink bg-s-surface' : 'border-transparent text-s-muted hover:text-s-text'}`}>
            {t.label}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto">
        {tab === 'tasks'     && <MyTasksTab />}
        {tab === 'pos'       && <PoTab       qc={qc} newPo={newPo} openPo={openPo} />}
        {tab === 'grns'      && <GrnsTab initialId={grnOpen} />}
        {tab === 'bills'     && <BillsTab    qc={qc} prefill={billPrefill} />}
        {tab === 'payments'  && <PaymentsTab qc={qc} prefill={paymentPrefill} />}
        {tab === 'suppliers' && <SuppliersTab qc={qc} />}
        {tab === 'buyers'    && <BuyersTab />}
        {tab === 'aging'     && <AgingTab />}
        {tab === 'report'    && <PurchasesReport />}
        {tab === 'reorder'   && <ReorderTab qc={qc} />}
        {tab === 'approvals' && <ApprovalsTab qc={qc} />}
        {tab === 'history'   && <PriceHistoryTab />}
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// PURCHASE ORDERS TAB
// ══════════════════════════════════════════════════════════════════════════════

function PoTab({ qc, newPo, openPo }: { qc: ReturnType<typeof useQueryClient>; newPo?: { item: string | null; qty: string | null; fromCash?: boolean; notes?: string | null } | null; openPo?: string | null }) {
  const router = useRouter()
  const [statusFilter, setStatusFilter] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  // An unsaved new PO kept in this browser (lib/formDraft.ts) reopens its form after a refresh / Back.
  useEffect(() => { if (hasFormDraft('po:new')) setShowCreate(true) }, [])
  // The deep link from Inventory opens the form once (and pre-fills one item line).
  const { data: stockItems, isError: stockItemsFailed } = useQuery({
    queryKey: ['inventory'],
    queryFn: () => api.get<InventoryItem[]>('/inventory'),
    enabled: !!newPo?.item,
  })
  useEffect(() => { if (newPo) setShowCreate(true) }, [newPo])
  const [fromCash, setFromCash] = useState(false)
  const [sentNote, setSentNote] = useState<string | null>(null)
  useEffect(() => { if (newPo?.fromCash) setFromCash(true) }, [newPo])
  const linkedItem = newPo?.item ? stockItems?.find((i) => i.id === newPo.item) ?? null : null
  const linkedDraft: PoDraft | undefined = linkedItem
    ? {
        supplierId: linkedItem.supplierId ?? '',
        lines: [{
          inventoryItemId: linkedItem.id,
          quantityOrdered: newPo?.qty && Number(newPo.qty) > 0 ? newPo.qty : '',
          unitCostCents: linkedItem.unitCostCents ? String(linkedItem.unitCostCents / 100) : '',
          notes: '',
        }],
      }
    : undefined
  const waitingForItem = !!newPo?.item && stockItems === undefined && !stockItemsFailed
  const [detailId, setDetailId] = useState<string | null>(null)
  // A decision at the PO's current step (owner, 2026-11-03: buyer → finance → the CEO; every step returns / rejects).
  const [decide, setDecide] = useState<{ id: string; kind: 'approve' | 'return' | 'reject'; status: string } | null>(null)
  const [decideNote, setDecideNote] = useState('')
  const [payByCash, setPayByCash] = useState(true)
  const [buyerId, setBuyerId] = useState('')
  // Editing a draft (owner, 2026-11-03: "yes add editing") — the create form, pre-filled from the PO.
  const [editId, setEditId] = useState<string | null>(null)
  const { data: editPo } = useQuery({
    queryKey: ['procurement', 'po', editId],
    queryFn: () => api.get<PurchaseOrder & { conceptId?: string | null }>(`/procurement/purchase-orders/${editId}`),
    enabled: !!editId,
  })
  const [cancelId, setCancelId] = useState<string | null>(null)
  const [cancelReason, setCancelReason] = useState('')
  // A cancelled PO cannot be edited (owner, 2026-12-05): "Raise again" opens the New PO form filled from it.
  const [copyOf, setCopyOf] = useState<(PurchaseOrder & { conceptId?: string | null }) | null>(null)
  // Approved ≠ sent: "Mark sent" records that the buyer sent it themselves.
  const [markSentId, setMarkSentId] = useState<string | null>(null)
  const [markSentChannel, setMarkSentChannel] = useState<'phone' | 'whatsapp' | 'in_person' | 'email'>('phone')
  const [markSentNote, setMarkSentNote] = useState('')
  const [triedReason, setTriedReason] = useState(false)

  // Raised-date window (owner, 2026-12-10): none = the newest 50; with dates, every PO raised in them (up to 500).
  const [poFrom, setPoFrom] = useState('')
  const [poTo, setPoTo] = useState('')
  const qs = new URLSearchParams()
  if (statusFilter) qs.set('status', statusFilter)
  if (poFrom) qs.set('from', poFrom)
  if (poTo) qs.set('to', poTo)
  const poDated = !!(poFrom || poTo)

  const { data: orders = [], isLoading } = useQuery({
    queryKey: ['procurement', 'pos', statusFilter, poFrom, poTo],
    queryFn: () => api.get<PurchaseOrder[]>(`/procurement/purchase-orders?${qs}`),
  })

  useEffect(() => {
    if (!openPo) return
    setDetailId(openPo)
    const t = setTimeout(() => document.getElementById('po-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 600)
    return () => clearTimeout(t)
  }, [openPo])
  const { data: detail } = useQuery({
    queryKey: ['procurement', 'po', detailId],
    queryFn: () => api.get<PurchaseOrder>(`/procurement/purchase-orders/${detailId}`),
    enabled: !!detailId,
  })

  const [sentNotice, setSentNotice] = useState<string | null>(null)
  const sentTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (sentTimer.current) clearTimeout(sentTimer.current) }, [])
  const actionMut = useMutation({
    mutationFn: ({ id, action, body }: { id: string; action: string; body?: unknown }) =>
      api.post(`/procurement/purchase-orders/${id}/${action}`, body ?? {}),
    onSuccess: (res, vars) => {
      // A submit that lands in the approvals inbox says so (also via a head office).
      const r = res as { status?: string; viaHeadOfficeId?: string | null } | null
      if (vars.action === 'submit' && r && ((r.status && [...PO_CHAIN, 'submitted'].includes(r.status)) || r.viaHeadOfficeId)) {
        setSentNotice('Sent to the CEO for approval')
        if (sentTimer.current) clearTimeout(sentTimer.current)
        sentTimer.current = setTimeout(() => setSentNotice(null), 6000)
      }
      void qc.invalidateQueries({ queryKey: ['procurement', 'pos'] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'po', detailId] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'approvals'] })
    },
  })

  // The CEO's step (owner, 2026-11-05): approve (names the buyer, raises the cash voucher) / return / reject.
  const stepMut = useMutation({
    mutationFn: ({ id, kind, body }: { id: string; kind: 'approve' | 'return' | 'reject'; status: string; body?: unknown }) =>
      api.post(`/procurement/purchase-orders/${id}/${kind}`, body ?? {}),
    onSuccess: () => {
      setDecide(null); setDecideNote(''); setPayByCash(true); setBuyerId(''); setTriedReason(false)
      void qc.invalidateQueries({ queryKey: ['procurement', 'my-tasks'] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'pos'] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'po', detailId] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'approvals'] })
    },
  })

  const statuses = ['', 'draft', 'pending_approval', 'approved,sent,partial', 'completed', 'received', 'cancelled']

  return (
    <div className="p-6 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex gap-1 flex-wrap">
          {statuses.map((s) => (
            <button type="button" key={s} onClick={() => setStatusFilter(s)} aria-pressed={statusFilter === s}
              className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors
                ${statusFilter === s ? 'bg-accent-dim border border-accent text-s-text' : 'bg-s-surface border border-s-border text-s-muted hover:text-s-text'}`}>
              {statusLabel(s)}
            </button>
          ))}
        </div>
        <DateRange label="Raised" from={poFrom} to={poTo} onChange={(f, t) => { setPoFrom(f); setPoTo(t) }} />
        <Button type="submit" onClick={() => setShowCreate(true)}
          className="ml-auto">
          + New PO
        </Button>
      </div>

      {!isLoading && <DateRangeNote dated={poDated} count={orders.length} noun="purchase order" cap={500} newest={50} />}
      {sentNote && <p role="status" className="rounded-lg border border-s-border bg-s-surface px-3 py-2 text-sm font-semibold text-success">{sentNote}</p>}
      {showCreate && !waitingForItem && (fromCash ? (
        // From a cash request's "This is a purchase" tick (owner, 2026-11-16): the items are listed here and the PO goes
        // straight to the CEO; the approval raises the cash for the buyer.
        <CreatePoForm key="from-cash" qc={qc} sendToCeo title="Purchase request — list what you need to buy"
          initial={{ supplierId: '', notes: newPo?.notes ?? '', lines: [] }}
          onSent={(ref) => setSentNote(`${ref ?? 'Your purchase request'} was sent to the CEO. Once approved, the cash for it is raised in the buyer's name.`)}
          onClose={() => { setShowCreate(false); setFromCash(false) }} />
      ) : (
        <CreatePoForm key={linkedDraft ? 'linked' : 'blank'} qc={qc} initial={linkedDraft} title={linkedDraft ? `New purchase order for ${linkedItem?.name ?? 'this item'}` : undefined}
          onClose={() => setShowCreate(false)} />
      ))}

      {editId && editPo && editPo.id === editId && (
        <CreatePoForm key={`edit-${editId}`} qc={qc} editId={editId} title={`Edit ${editPo.reference ?? 'purchase order'}`}
          initial={{
            supplierId: noSupplier(editPo) ? '' : editPo.supplierId,
            expectedDate: editPo.expectedDate ? editPo.expectedDate.slice(0, 10) : '',
            notes: editPo.notes ?? '',
            conceptId: editPo.conceptId ?? null,
            buyerUserId: editPo.buyerUserId ?? null,
            payByCash: editPo.payByCash !== false,
            eventId: editPo.event?.id ?? null,
            forDate: editPo.forDate ? editPo.forDate.slice(0, 10) : '',
            lines: (editPo.lines ?? []).map((l) => {
              const v = poLineShown(l)
              return { inventoryItemId: l.inventoryItemId, quantityOrdered: String(v.qty), unitCostCents: String(v.rate / 100), notes: l.notes ?? '', unit: v.unit, ...(l.orderUnit && (l.orderUnitFactor ?? 0) > 0 ? { packSize: String(l.orderUnitFactor) } : {}) }
            }),
          }}
          onClose={() => setEditId(null)} />
      )}

      {copyOf && (
        <CreatePoForm key={`copy-${copyOf.id}`} qc={qc} title={`New purchase order — copied from ${copyOf.reference ?? 'the cancelled one'}`}
          initial={{
            supplierId: noSupplier(copyOf) ? '' : copyOf.supplierId,
            tenantId: copyOf.supplier?.tenantId ?? undefined,
            expectedDate: '',
            notes: copyOf.notes ?? '',
            conceptId: copyOf.conceptId ?? null,
            buyerUserId: copyOf.buyerUserId ?? null,
            payByCash: copyOf.payByCash !== false,
            lines: (copyOf.lines ?? []).map((l) => {
              const v = poLineShown(l)
              return { inventoryItemId: l.inventoryItemId, quantityOrdered: String(v.qty), unitCostCents: String(v.rate / 100), notes: l.notes ?? '', unit: v.unit, ...(l.orderUnit && (l.orderUnitFactor ?? 0) > 0 ? { packSize: String(l.orderUnitFactor) } : {}) }
            }),
          }}
          onClose={() => setCopyOf(null)} />
      )}

      {sentNotice && <p className="text-xs font-bold text-success">{sentNotice}</p>}
      {actionMut.error && (
        <p className="text-xs text-s-red">{actionMut.error instanceof Error ? actionMut.error.message : 'That did not work'}</p>
      )}
      {stepMut.error && !decide && (
        <p role="alert" className="text-xs text-s-red">{stepMut.error instanceof Error ? stepMut.error.message : 'That did not work'}</p>
      )}

      {isLoading ? (
        <p className="text-s-muted text-sm py-8 text-center">Loading…</p>
      ) : orders.length === 0 ? (
        <EmptyState icon="" title="No purchase orders" sub="Create your first PO to get started" />
      ) : (
        <div className="rounded-xl border border-s-border overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-s-border bg-s-surface/40">
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Reference</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Supplier</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Created</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Expected</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Total</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Status</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {orders.map((po) => (
                <tr key={po.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30 transition-colors">
                  <td className="px-4 py-3">
                    <LinkButton type="button" onClick={() => setDetailId(po.id === detailId ? null : po.id)}>
                      {po.reference ?? po.id.slice(-8)}
                    </LinkButton>
                    <span className="block text-xs text-s-muted md:hidden">{fmt(po.createdAt)}</span>
                  </td>
                  <td className="px-4 py-3 text-s-text font-medium">
                    {noSupplier(po)
                      ? (['cancelled', 'received'].includes(po.status) ? <span className="text-s-muted italic">Not chosen</span> : <ChooseSupplier po={po} qc={qc} />)
                      : po.supplier?.name ?? '—'}
                  </td>
                  <td className="px-4 py-3 text-s-muted hidden md:table-cell">{fmt(po.createdAt)}</td>
                  <td className="px-4 py-3 text-s-muted hidden md:table-cell">{po.expectedDate ? fmt(po.expectedDate) : '—'}</td>
                  <td className="px-4 py-3 text-s-text font-semibold text-right">{fmtPkrWhole(po.totalCents)}</td>
                  <td className="px-4 py-3">
                    <Badge status={po.status} />
                    {po.buyerName && ['approved', 'sent', 'partial', 'completed'].includes(po.status) && (
                      <p className="text-xs text-s-muted mt-1">Buyer: <span className="font-bold text-white/80">{po.buyerName}</span></p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <PoActions po={po} onAction={(action, body) => {
                      if (action === 'reject' || action === 'return' || action === 'approve') { setDecide({ id: po.id, kind: action, status: po.status }); setPayByCash(po.payByCash !== false); return }
                      if (action === 'edit') { setShowCreate(false); setEditId(po.id); return }
                      if (action === 'cancel') { setCancelId(po.id); return }
                      if (action === 'mark-sent') { setMarkSentId(po.id); return }
                      if (action === 'receive') { router.push(`/procurement/receiving?poId=${po.id}`); return }
                      actionMut.mutate({ id: po.id, action, body })
                    }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* Detail panel */}
      {detail && (
        <div id="po-detail" className="rounded-xl border border-s-border bg-s-surface p-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="font-bold text-s-text">PO Detail — {detail.reference ?? detail.id.slice(-8)}</p>
            <LinkButton tone="muted" type="button" onClick={() => setDetailId(null)} aria-label="Close PO detail"><FIcon name="x" size={14} /> Close</LinkButton>
          </div>
          {detail.lines && detail.lines.length > 0 && (
            <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-s-border/50">
                  <th className="text-left py-1.5 text-s-muted">Item</th>
                  <th className="text-right py-1.5 text-s-muted">Ordered</th>
                  <th className="text-right py-1.5 text-s-muted">Received</th>
                  <th className="text-right py-1.5 text-s-muted">Rate</th>
                  <th className="text-right py-1.5 text-s-muted">Line Total</th>
                </tr>
              </thead>
              <tbody>
                {detail.lines.map((l) => (
                  <tr key={l.id} className="border-b border-s-border/30 last:border-0">
                    <td className="py-1.5 text-s-text">
                      {l.inventoryItem?.name ?? l.inventoryItemId}
                      {l.inventoryItem?.masterIngredient?.spec?.trim() && (
                        <span className="block text-[11px] font-normal text-s-muted">Spec: {l.inventoryItem.masterIngredient.spec.trim()}</span>
                      )}
                    </td>
                    <td className="py-1.5 text-right text-s-text">{poLineShown(l).qty} {poLineShown(l).unit}</td>
                    <td className="py-1.5 text-right text-s-muted">{l.quantityReceived} {l.inventoryItem?.unit}</td>
                    <td className="py-1.5 text-right text-s-muted">{fmtPkrRate(poLineShown(l).rate)} / {poLineShown(l).unit}</td>
                    <td className="py-1.5 text-right text-s-text font-semibold">{fmtPkrWhole(poLineValue(l))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
          <PoChainPanel po={detail} />
          <MovePoCompany poId={detail.id} status={detail.status} tenantId={detail.supplier?.tenantId} />
          {detail.notes && <p className="text-xs text-s-muted">Notes: {detail.notes}</p>}
          {detail.rejectedReason && <p className="text-xs text-s-red">Rejected: {detail.rejectedReason}</p>}
          {detail.cancelReason && <p className="text-xs text-s-muted">Cancelled: {detail.cancelReason}</p>}
          {detail.status === 'cancelled' && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-s-border bg-s-surface/40 px-3 py-2">
              <p className="text-xs text-s-muted">A cancelled order cannot be changed. Raise it again with the same items, then correct the amounts.</p>
              <Button type="button" onClick={() => { setCopyOf(detail as PurchaseOrder & { conceptId?: string | null }); setDetailId(null) }}>
                Raise again as a new PO
              </Button>
            </div>
          )}
        </div>
      )}

      {/* A decision at the PO's step: approve (the CEO — with or without the cash voucher), return, reject */}
      {decide && (() => {
        const needsNote = decide.kind !== 'approve'
        const min = 10
        const noteOk = decideNote.trim().length >= min
        const title = decide.kind === 'approve' ? 'Approve purchase order' : decide.kind === 'return' ? 'Return for correction' : 'Reject purchase order'
        const close = () => { setDecide(null); setDecideNote(''); setPayByCash(true); setBuyerId(''); setTriedReason(false); stepMut.reset() }
        return (
          <Modal title={title} onClose={close} dirty={decideNote !== ''}>
            <form noValidate className="space-y-4" onSubmit={(e) => {
              e.preventDefault()
              setTriedReason(true)
              if ((needsNote && !noteOk) || stepMut.isPending) return
              const body = decide.kind === 'approve' ? { payByCash, ...(buyerId ? { buyerUserId: buyerId } : {}) }
                : decide.kind === 'return' ? { note: decideNote.trim() } : { reason: decideNote.trim() }
              stepMut.mutate({ id: decide.id, kind: decide.kind, status: decide.status, body })
            }}>
              {decide.kind === 'approve' && <BuyerPicker poId={decide.id} value={buyerId} onChange={setBuyerId} pickedName={orders.find((o) => o.id === decide.id)?.buyerName ?? null} />}
              {decide.kind === 'approve' && (
                <CheckLabel className="flex items-start gap-2 text-sm text-s-text cursor-pointer">
                  <input type="checkbox" className="mt-1 accent-accent" checked={payByCash} onChange={(e) => setPayByCash(e.target.checked)} />
                  <span>
                    Cash — the buyer buys with his own money and is paid back
                    <span className="block text-xs text-s-muted">No cash is handed out now. Once you approve the completed purchase, a voucher for the actual amount is raised in the buyer&apos;s name and finance pays him back. Untick when the supplier gives credit (finance pays the supplier).</span>
                  </span>
                </CheckLabel>
              )}
              {decide.kind === 'return' && <p className="text-xs text-s-muted">It goes back to draft for whoever raised it to fix and submit again.</p>}
              {decide.kind === 'reject' && <p className="text-xs text-s-muted">Rejecting is final: the PO is cancelled.</p>}
              {needsNote && (
                <Field label={decide.kind === 'return' ? 'What needs to change' : 'Reason'} required
                  error={triedReason && !noteOk ? (min > 1 ? `At least ${min} characters.` : 'Say why.') : null}>
                  <Input required value={decideNote} onChange={(e) => setDecideNote(e.target.value)} className={fi} autoFocus />
                </Field>
              )}
              {stepMut.error && <p role="alert" className="text-xs text-s-red">{stepMut.error instanceof Error ? stepMut.error.message : 'That did not work'}</p>}
              <div className="flex flex-wrap gap-2">
                <Button variant={decide.kind === 'reject' ? 'danger' : decide.kind === 'return' ? 'secondary' : 'primary'} type="submit" disabled={stepMut.isPending}>
                  {decide.kind === 'approve' ? 'Approve' : decide.kind === 'return' ? 'Return' : 'Reject'}
                </Button>
                <Button variant="secondary" type="button" onClick={close}>Back</Button>
              </div>
            </form>
          </Modal>
        )
      })()}

      {/* Mark sent modal — the PO went out by phone / own WhatsApp / in person */}
      {markSentId && (
        <Modal title="Mark PO as sent" onClose={() => { setMarkSentId(null); setMarkSentNote('') }} dirty={markSentNote !== ''}>
          <form noValidate className="space-y-4" onSubmit={(e) => {
            e.preventDefault()
            if (actionMut.isPending) return
            actionMut.mutate({ id: markSentId, action: 'mark-sent', body: { channel: markSentChannel, note: markSentNote || null } }); setMarkSentId(null); setMarkSentNote('')
          }}>
            <p className="text-xs text-s-muted">Only if you have already given this order to the supplier yourself.</p>
            <Field label="How was it sent?">
              <Select value={markSentChannel} onChange={(e) => setMarkSentChannel(e.target.value as typeof markSentChannel)} className={fi}>
                <option value="phone">Phone call</option>
                <option value="whatsapp">WhatsApp (my phone)</option>
                <option value="in_person">In person</option>
                <option value="email">Email (my inbox)</option>
              </Select>
            </Field>
            <Field label="Note (optional)">
              <Input value={markSentNote} onChange={(e) => setMarkSentNote(e.target.value)} placeholder="e.g. spoke to Imran, delivery Tuesday" className={fi} />
            </Field>
            <div className="flex gap-2">
              <Button type="submit" disabled={actionMut.isPending}>
                Mark sent
              </Button>
              <Button variant="secondary" type="button" onClick={() => { setMarkSentId(null); setMarkSentNote('') }}>Back</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Cancel modal */}
      {cancelId && (
        <Modal title="Cancel PO" onClose={() => { setCancelId(null); setCancelReason('') }} dirty={cancelReason !== ''}>
          <form noValidate className="space-y-4" onSubmit={(e) => {
            e.preventDefault()
            setTriedReason(true)
            if (!cancelReason.trim() || actionMut.isPending) return
            actionMut.mutate({ id: cancelId, action: 'cancel', body: { reason: cancelReason.trim() } }); setCancelId(null); setCancelReason(''); setTriedReason(false)
          }}>
            <Field label="Reason" required error={triedReason && !cancelReason.trim() ? 'Say why this PO is cancelled.' : null}>
              <Input required value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} className={fi} autoFocus />
            </Field>
            <div className="flex gap-2">
              <Button variant="danger" type="submit" disabled={actionMut.isPending}>
                Cancel PO
              </Button>
              <Button variant="secondary" type="button" onClick={() => { setCancelId(null); setCancelReason(''); setTriedReason(false) }}>Back</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}

function PoActions({ po, onAction }: { po: PurchaseOrder; onAction: (action: string, body?: unknown) => void }) {
  const me = useAuthStore((s) => s.user)
  const isManager = useManagerRoles().has(me?.role ?? '')
  const ownPo = raisedByMe(po, me)
  const role = me?.role ?? ''
  const isCeo = role === 'admin'
  // An older PO (approved before the workflow): a manager receives it at the dock — never one who raised it.
  const canReceive = isManager && !ownPo
  // The CEO also corrects a PO that is waiting for the CEO (owner, 2026-11-16) — it stays waiting.
  const canEdit = !!me && ((po.status === 'draft' && (me.role === 'admin' || po.createdBy === me.id)) || (po.status === 'pending_approval' && me.role === 'admin'))
  const actions: { label: string; action: string; cls: string; title?: string }[] = []
  if (canEdit) actions.push({ label: 'Edit', action: 'edit', cls: 'text-primary-ink hover:opacity-80' })
  if (po.status === 'draft') {
    actions.push({ label: 'Submit', action: 'submit', cls: 'text-s-amber hover:text-s-amber' })
  }
  if (po.status === 'pending_approval' && isCeo) {
    actions.push({ label: 'Approve', action: 'approve', cls: 'text-primary-ink hover:opacity-80' })
    actions.push({ label: 'Return', action: 'return', cls: 'text-s-amber hover:opacity-80' })
    actions.push({ label: 'Reject', action: 'reject', cls: 'text-s-red hover:opacity-80' })
  }
  if (po.status === 'approved' && !noSupplier(po) && role !== 'finance') {
    // Approved is not sent: email/WhatsApp it, or record that it was phoned in. (Procurement's — never finance's.)
    actions.push({ label: 'Send', action: 'send', cls: 'text-s-blue hover:opacity-80' })
    actions.push({ label: 'Mark sent', action: 'mark-sent', cls: 'text-s-blue hover:opacity-80' })
  }
  if (!po.grnWorkflow && (po.status === 'sent' || po.status === 'partial') && !noSupplier(po)) {
    actions.push(canReceive
      ? { label: 'Receive', action: 'receive', cls: 'text-primary-ink hover:opacity-80' }
      : { label: 'View at dock', action: 'receive', cls: 'text-s-muted hover:text-s-text', title: ownPo ? 'You raised this PO, so a colleague receives it' : 'A manager takes the delivery in' })
  }
  // Finance works only its own draft / waiting POs (the API's PO_FINANCE_OWN_ONLY).
  const financeMay = role !== 'finance' || ownPo
  if (po.status === 'draft' && !financeMay) actions.splice(actions.findIndex((a) => a.action === 'submit'), 1)
  // …and a PO whose receipt was undone, whoever raised it (owner, 2026-11-23).
  const financeAfterUndo = role === 'finance' && !!po.receiptUndone && ['approved', 'sent'].includes(po.status)
  if (((role === 'finance' ? ['draft', ...PO_CHAIN] : ['draft', ...PO_CHAIN, 'approved']).includes(po.status) && financeMay) || financeAfterUndo) {
    actions.push({ label: 'Cancel', action: 'cancel', cls: 'text-s-muted hover:text-s-red' })
  }
  if (actions.length === 0) return null
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1">
      {actions.map((a) => (
        <button key={a.action} type="button" onClick={() => onAction(a.action)} title={a.title}
          className={`text-xs font-semibold whitespace-nowrap transition-colors ${a.cls}`}>
          {a.label}
        </button>
      ))}
    </div>
  )
}

/**
 * Where the PO is in the PO → GRN workflow (owner, 2026-11-05): Raised → CEO approval → Buyer (name) → Completed
 * (invoice no.) → Receipt confirmed (GRN no.) → Finance check → CEO approval → Bill / payment; a return note; the
 * cash voucher the CEO's approval raised for the buyer.
 */
function PoChainPanel({ po }: { po: PurchaseOrder }) {
  const n = po.names
  // An undone receipt (owner, 2026-11-23) is history: the steps follow the last receipt that still stands.
  const liveGrns = (po.grns ?? []).filter((g) => g.grnStatus !== 'undone')
  const grn = liveGrns.length > 0 ? liveGrns[liveGrns.length - 1]! : null
  const approved = !!po.approvedAt && !['draft', ...PO_CHAIN].includes(po.status)
  const buying = ['approved', 'sent', 'partial'].includes(po.status)
  const steps: Array<{ label: string; who: string | null; done: boolean; current: boolean }> = [
    { label: 'Raised', who: n?.createdBy ?? null, done: !!po.createdBy, current: po.status === 'draft' },
    { label: 'CEO approval', who: n?.approvedBy ?? null, done: approved, current: po.status === 'pending_approval' },
    ...(po.grnWorkflow || !approved ? [
      { label: 'Buyer', who: n?.buyer ?? null, done: approved && !buying, current: buying },
      { label: 'Completed', who: po.invoiceNumber ? `Invoice ${po.invoiceNumber}` : null, done: !!po.completedAt && po.status !== 'completed' && !buying, current: po.status === 'completed' },
      { label: 'Receipt confirmed', who: grn?.grnNumber ?? null, done: !!grn, current: false },
      { label: 'Finance check', who: grn?.financeCheckedBy ?? null, done: !!grn && ['ceo_review', 'approved'].includes(grn.grnStatus), current: grn?.grnStatus === 'finance_review' || grn?.grnStatus === 'buyer_fix' },
      { label: 'CEO approval (GRN)', who: grn?.approvedBy ?? null, done: grn?.grnStatus === 'approved', current: grn?.grnStatus === 'ceo_review' },
      { label: 'Bill / payment', who: grn?.supplierBillId ? 'Bill booked' : null, done: !!grn?.supplierBillId, current: false },
    ] : []),
  ]
  const v = po.cashVoucher
  return (
    <div className="space-y-2">
      <ol className="flex flex-wrap gap-2" aria-label="Workflow steps">
        {steps.map((st) => (
          <li key={st.label}
            className={`rounded-lg border px-2.5 py-1.5 text-xs ${st.current ? 'border-s-amber bg-s-amber-dim/40' : st.done ? 'border-s-border bg-accent-dim/40' : 'border-s-border bg-s-bg'}`}>
            <span className={`font-semibold ${st.done && !st.current ? 'text-success' : 'text-s-text'}`}>{st.label}</span>
            <span className="block text-s-muted">{st.current && st.label === 'Raised' ? (st.who ? `${st.who} · draft, not sent yet` : 'Draft, not sent yet') : st.current ? (st.who ? `${st.who} · waiting` : 'Waiting') : st.done ? (st.who ?? 'Done') : '—'}</span>
          </li>
        ))}
      </ol>
      {po.status === 'draft' && (
        <p role="status" className="rounded-lg border border-s-amber bg-s-amber-dim/40 px-3 py-2 text-xs font-semibold text-s-text">
          This order is still a draft. Nobody has been asked to approve it. Press Submit on its row to send it to the CEO.
        </p>
      )}
      <p className="text-xs text-s-muted">
        Raised {fmt(po.createdAt)}
        {approved && po.approvedAt ? ` · approved ${fmt(po.approvedAt)}` : ''}
        {po.invoiceDate ? ` · invoice dated ${fmt(po.invoiceDate)}` : ''}
        {po.completedAt ? ` · bought ${fmt(po.completedAt)}` : ''}
        {grn ? ` · received ${fmt(grn.receivedAt)}` : ''}
        {po.expectedDate ? ` · expected ${fmt(po.expectedDate)}` : ''}
      </p>
      {(po.event || po.forDate) && (
        <p className="text-xs text-s-muted break-words">
          For: <span className="font-semibold text-s-text">{po.event ? `Event — ${po.event.name}` : 'Regular business operations'}</span>
          {po.forDate ? ` · ${fmt(po.forDate)}` : ''}
        </p>
      )}
      <ReturnPo po={po} />
      {po.status === 'draft' && po.returnNote && (
        <p className="text-xs text-s-amber">Returned{n?.returnedBy ? ` by ${n.returnedBy}` : ''}: {po.returnNote}</p>
      )}
      {buying && po.receiptReturnNote && (
        <p className="text-xs text-s-red">Sent back{n?.receiptReturnedBy ? ` by ${n.receiptReturnedBy}` : ''}: {po.receiptReturnNote}</p>
      )}
      {po.grns && po.grns.length > 1 && (
        <p className="text-xs text-s-muted">GRNs: {po.grns.map((g) => `${g.grnNumber} (${g.grnStatus.replace(/_/g, ' ')})`).join(' · ')}</p>
      )}
      {(po.grnWorkflow || buying || po.status === 'completed') && (
        <RecordFiles ownerType="purchase_order" ownerId={po.id} canUpload={false} title="Supplier's invoice / bill" tenantId={po.supplier?.tenantId ?? undefined} lazy />
      )}
      {v ? (
        <p className="text-xs text-s-text">
          Cash for this PO: <Link className="font-semibold text-primary-ink underline" href={`/finance/cash-vouchers?id=${encodeURIComponent(v.id)}`}>{v.number}</Link>
          {' '}— {fmtPkrWhole(v.amountCents)} to {v.payeeName} · {v.status === 'approved' ? 'waiting for finance to pay' : v.status.replace(/_/g, ' ')}
        </p>
      ) : approved && po.payByCash === false ? (
        <p className="text-xs text-s-muted">Supplier route — finance pays the supplier against their bill.</p>
      ) : approved && po.payByCash ? (
        <p className="text-xs text-s-muted">Cash route — the buyer pays and is paid back once the CEO approves the completed purchase.</p>
      ) : null}
    </div>
  )
}

/** servd's price is per kg / litre / pcs; a PO line is costed per STOCK unit (g → ÷1000, ml → ÷1000). */
function costPerStockUnit(price: MasterPrice | null, unit: string): number | null {
  const c = price?.latestCents
  if (c == null || !(c > 0)) return null
  // Same family only (lib/units.ts): a per-kg price never costs a line kept in ml.
  const per = price!.displayUnit === 'litre' ? 'l' : price!.displayUnit
  const f = convertUnits(1, unit, per)
  return f != null ? c * f : null
}

/** A PO raised with no supplier (owner, 2026-11-03) is held by the company's system supplier until one is chosen. */
const noSupplier = (po: { supplier?: { systemKind?: string | null } | null }) => !!po.supplier?.systemKind
const poSupplierName = (po: { supplier?: { name: string; systemKind?: string | null } | null }) =>
  noSupplier(po) ? 'Not chosen yet' : po.supplier?.name ?? '—'

// Suppliers are servd's (owner, 2026-11-14): ONE list for every company. A pick is the company's own account with the
// supplier when it has one (its id), else the servd supplier ("master:<id>") — the server opens the account.
interface SupplierMasterRow { id: string; name: string; companySupplierId: string | null }
function useServdSuppliers() {
  return useQuery({ queryKey: ['procurement', 'supplier-masters'], queryFn: () => api.get<SupplierMasterRow[]>('/procurement/supplier-masters') })
}
const servdPickValue = (m: SupplierMasterRow) => m.companySupplierId ?? `master:${m.id}`
const supplierPickBody = (v: string): { supplierId?: string; masterSupplierId?: string } =>
  v.startsWith('master:') ? { masterSupplierId: v.slice(7) } : v ? { supplierId: v } : {}

/** Choose the supplier of a PO raised without one (PUT /purchase-orders/:id/supplier) — any servd supplier. */
function ChooseSupplier({ po, qc }: { po: PurchaseOrder; qc: ReturnType<typeof useQueryClient> }) {
  const { data: suppliers = [] } = useQuery({ queryKey: ['procurement', 'suppliers'], queryFn: () => api.get<Supplier[]>('/procurement/suppliers') })
  const { data: servd = [] } = useServdSuppliers()
  // The PO's own company's accounts by id; every other servd supplier by its servd id (the server opens the account).
  const own = suppliers.filter((s) => !po.supplier?.tenantId || s.tenantId === po.supplier.tenantId)
  const ownNames = new Set(own.map((s) => s.name.trim().toLowerCase()))
  const mine = [...own.map((s) => ({ id: s.id, name: s.name })), ...servd.filter((m) => !ownNames.has(m.name.trim().toLowerCase())).map((m) => ({ id: `master:${m.id}`, name: m.name }))]
    .sort((a, b) => a.name.localeCompare(b.name))
  const set = useMutation({
    mutationFn: (pick: string) => api.put(`/procurement/purchase-orders/${po.id}/supplier`, supplierPickBody(pick)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['procurement', 'pos'] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'po', po.id] })
    },
  })
  return (
    <div className="space-y-1">
      <Select value="" disabled={set.isPending} aria-label={`Choose the supplier for ${po.reference ?? 'this PO'}`}
        onChange={(e) => { if (e.target.value) set.mutate(e.target.value) }} className="s-input w-auto min-w-[10rem] text-sm">
        <option value="">Choose supplier…</option>
        {mine.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </Select>
      {set.isError && <p role="alert" className="text-xs text-s-red">{(set.error as Error)?.message ?? 'Could not set the supplier.'}</p>}
    </div>
  )
}

// ─── Create PO form ───────────────────────────────────────────────────────────

function CreatePoForm({ qc, onClose, initial, title, editId, sendToCeo, onSent }: {
  qc: ReturnType<typeof useQueryClient>; onClose: () => void; initial?: PoDraft; title?: string; editId?: string
  /** Create AND submit in one go (a purchase request that started as a cash request). */
  sendToCeo?: boolean; onSent?: (reference: string | null) => void
}) {
  const { data: suppliers = [] } = useQuery({
    queryKey: ['procurement', 'suppliers'],
    queryFn: () => api.get<Supplier[]>('/procurement/suppliers'),
  })
  const { data: invItems = [] } = useQuery({
    queryKey: ['inventory'],
    queryFn: () => api.get<InventoryItem[]>('/inventory'),
  })

  const { data: servd = [] } = useServdSuppliers()
  // The company the PO is raised in — a field like Supplier and Buyer (owner, 2026-11-17: "can't u guys just add a header
  // for company the same way there is for supplier and buyer"). It drives the supplier, buyer and item lists and pins
  // the save to that company (x-servd-active-tenant), so a PO never lands in another company by its supplier.
  const viewAll = useViewAllTenants()
  const { data: myCompanies = [] } = useMyTenants()
  const editTenant = editId ? (suppliers.find((x) => x.id === initial?.supplierId)?.tenantId ?? null) : null
  const [companyId, setCompanyId] = useState<string>(initial?.tenantId ?? '')
  // Starts on the company picked at the top; "All companies" leaves it to be chosen.
  useEffect(() => {
    if (editId || companyId || viewAll || readLensTenant()) return
    const active = (myCompanies as Array<{ id: string; isActive?: boolean }>).find((t) => t.isActive)
    if (active) setCompanyId(active.id)
  }, [myCompanies, viewAll, editId, companyId])
  const poCompany = editId ? editTenant : (companyId || (myCompanies.length === 1 ? myCompanies[0]!.id : null))
  // A draft from the Reorder tab arrives pre-filled; the buyer can still change anything.
  const [supplierId, setSupplierId] = useState(initial?.supplierId ?? '')
  const [expectedDate, setExpectedDate] = useState(initial?.expectedDate ?? '')
  const [notes, setNotes] = useState(initial?.notes ?? '')
  // The buyer, picked from the company's buyers list (owner, 2026-11-10: "anyone who's raising PO could select buyer").
  const [buyerUserId, setBuyerUserId] = useState(initial?.buyerUserId ?? '')
  // The route (owner, 2026-11-18 purchasing flow): '' = not picked yet (required), 'cash' | 'supplier'.
  const [route, setRoute] = useState<'' | 'cash' | 'supplier'>(initial?.payByCash === undefined ? '' : initial.payByCash ? 'cash' : 'supplier')
  // What it is for (owner, 2026-12-11: "Either PO is added for regular business operations or added for event. in either
  // case date also needs to be mentioned"). '' = not picked yet (required); 'operations' | an event's id.
  const [purpose, setPurpose] = useState<string>(initial?.eventId ? initial.eventId : editId || initial?.forDate ? 'operations' : '')
  const [forDate, setForDate] = useState(initial?.forDate ?? '')
  const { data: openEventsAll = [] } = useQuery({ queryKey: ['events', 'open'], queryFn: () => api.get<Array<{ id: string; name: string; startDate: string; tenantId: string }>>('/business-events?status=open'), retry: false })
  const { data: buyers = [] } = useQuery({ queryKey: ['procurement', 'buyers', 'active'], queryFn: () => api.get<PoBuyerRow[]>('/procurement/buyers?active=1') })
  const supplierTenant = poCompany ?? suppliers.find((x) => x.id === supplierId)?.tenantId ?? null
  const buyerChoices = buyers.filter((b) => !supplierTenant || b.tenantId === supplierTenant)
  // Events of the PO's own company only; the event the PO is already on stays listed even when it is no longer open.
  const eventChoices = [
    ...openEventsAll.filter((e) => !supplierTenant || e.tenantId === supplierTenant),
    ...(initial?.eventId && !openEventsAll.some((e) => e.id === initial.eventId) ? [{ id: initial.eventId, name: 'the event it is on', startDate: initial.forDate ?? '', tenantId: supplierTenant ?? '' }] : []),
  ]
  const [lines, setLines] = useState(initial?.lines.length ? initial.lines : [{ inventoryItemId: '', quantityOrdered: '', unitCostCents: '', notes: '' }])
  // "+ New supplier…" right in the PO (owner, 2026-11-03: create the supplier from here, not another tab).
  const [newSupplier, setNewSupplier] = useState<{ name: string; phone: string } | null>(null)
  // Unsaved typing survives Back / refresh (owner, 2026-11-14; lib/formDraft.ts). Cleared once the PO is saved.
  const draft = useFormDraft(
    editId ? `po:${editId}` : sendToCeo ? 'po:from-cash' : initial ? 'po:reorder' : 'po:new',
    { supplierId, expectedDate, notes, buyerUserId, lines, companyId, route },
    (d) => {
      if (!editId && d.companyId) setCompanyId(d.companyId)
      if (d.route) setRoute(d.route)
      setSupplierId(d.supplierId ?? ''); setExpectedDate(d.expectedDate ?? ''); setNotes(d.notes ?? ''); setBuyerUserId(d.buyerUserId ?? '')
      setLines(Array.isArray(d.lines) && d.lines.length ? d.lines : [{ inventoryItemId: '', quantityOrdered: '', unitCostCents: '', notes: '' }])
    },
    { isEmpty: (d) => !d.supplierId && !d.expectedDate && !d.notes.trim() && !d.buyerUserId && !d.lines.some((l) => l.inventoryItemId || l.quantityOrdered || l.unitCostCents || (l.notes ?? '').trim()) },
  )
  const addSupplier = useMutation({
    mutationFn: () => api.post<Supplier>('/procurement/suppliers', { name: newSupplier!.name.trim(), phone: newSupplier!.phone.trim() || undefined }),
    onSuccess: (sup) => {
      qc.setQueryData<Supplier[]>(['procurement', 'suppliers'], (prev = []) => [...prev.filter((x) => x.id !== sup.id), sup])
      void qc.invalidateQueries({ queryKey: ['procurement', 'suppliers'] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'supplier-masters'] })
      setSupplierId(sup.id); setNewSupplier(null)
    },
  })

  // Editing a draft PATCHes it (its brand is kept); otherwise a new draft is created.
  const createdRef = useRef<{ id: string; reference?: string | null } | null>(null)
  const mut = useMutation({
    mutationFn: () => (editId ? (body: unknown) => api.patch(`/procurement/purchase-orders/${editId}`, body) : async (body: unknown) => {
      const pin = poCompany ? { tenantId: poCompany } : undefined
      // A purchase request is created once; a failed submit is retried on the same PO, never a second one.
      if (!sendToCeo) return api.post<{ id: string; reference?: string | null }>('/procurement/purchase-orders', body, pin)
      // Made already and only the send failed: save what is on the form now onto the same draft, then send it.
      if (createdRef.current) await api.patch(`/procurement/purchase-orders/${createdRef.current.id}`, body, pin)
      const made = createdRef.current ?? await api.post<{ id: string; reference?: string | null }>('/procurement/purchase-orders', body, pin)
      createdRef.current = made
      await api.post(`/procurement/purchase-orders/${made.id}/submit`, {}, pin)
      return made
    })({
      ...(supplierId ? supplierPickBody(supplierId) : { supplierId: null }), expectedDate: expectedDate || null,
      notes: notes || null,
      buyerUserId: buyerUserId && buyerChoices.some((b) => b.userId === buyerUserId) ? buyerUserId : null,
      ...(route ? { payByCash: route === 'cash' } : {}),
      ...(purpose ? { purpose: purpose === 'operations' ? 'operations' : 'event', eventId: purpose === 'operations' ? null : purpose, forDate: forDate || null } : {}),
      ...(editId ? { conceptId: initial?.conceptId ?? null } : {}),
      // Quantity and rate in the unit picked on the line; the server converts to stock units (poUnits.ts).
      lines: lines.map((l) => ({
        inventoryItemId: l.inventoryItemId,
        orderUnit: l.unit || invItems.find((x) => x.id === l.inventoryItemId)?.unit || null,
        orderQuantity: Number(l.quantityOrdered),
        orderUnitCostCents: Math.round(Number(l.unitCostCents) * 100),
        ...(isPackUnit(invItems.find((x) => x.id === l.inventoryItemId), l.unit) && Number(l.packSize) > 0 ? { packSize: Number(l.packSize) } : {}),
        notes: l.notes || null,
      })),
    }),
    onSuccess: (made) => {
      if (sendToCeo) onSent?.((made as { reference?: string | null } | undefined)?.reference ?? null)
      void qc.invalidateQueries({ queryKey: ['procurement', 'pos'] })
      // What is on order changes what the reorder list suggests.
      void qc.invalidateQueries({ queryKey: ['procurement', 'reorder'] })
      if (editId) void qc.invalidateQueries({ queryKey: ['procurement', 'po', editId] })
      draft.clear()
      onClose()
    },
  })

  function addLine() { setLines([...lines, { inventoryItemId: '', quantityOrdered: '', unitCostCents: '', notes: '' }]) }
  function removeLine(i: number) { setLines(lines.filter((_, idx) => idx !== i)) }
  function updateLine(i: number, field: string, val: string) {
    setLines((prev) => prev.map((l, idx) => idx === i ? { ...l, [field]: val } : l))
  }
  /** Another unit on a line: the quantity and the rate are converted, so the line's value stays the same. */
  function changeUnit(i: number, unit: string) {
    setLines((prev) => prev.map((l, idx) => {
      if (idx !== i) return l
      const item = invItems.find((x) => x.id === l.inventoryItemId)
      // To or from a pack unit (box, bottle…): its size is not known yet, so the figures are left as typed.
      if (isPackUnit(item, unit) || isPackUnit(item, l.unit)) return { ...l, unit, ...(isPackUnit(item, unit) ? {} : { packSize: undefined }) }
      const ratio = factorOf(item, unit) / factorOf(item, l.unit || item?.unit)
      const q = numOf(l.quantityOrdered)
      const r = numOf(l.unitCostCents)
      return {
        ...l, unit,
        quantityOrdered: q == null ? l.quantityOrdered : String(Math.round((q / ratio) * 1000) / 1000),
        unitCostCents: r == null ? l.unitCostCents : String(Math.round(r * ratio * 100) / 100),
      }
    }))
  }

  const totalCents = lines.reduce((s, l) => s + (Number(l.quantityOrdered) || 0) * Math.round((Number(l.unitCostCents) || 0) * 100), 0)
  const [tried, setTried] = useState(false)
  const lineBad = (l: typeof lines[number]) => !l.inventoryItemId || !(Number(l.quantityOrdered) > 0) || !l.unitCostCents
  // The supplier may be chosen later (owner, 2026-11-03: "POs should be able to go thru without supplier attached").
  const packBad = (l: typeof lines[number]) => isPackUnit(invItems.find((x) => x.id === l.inventoryItemId), l.unit) && !(Number(l.packSize) > 0)
  const companyMissing = !editId && myCompanies.length > 1 && !companyId
  const valid = !companyMissing && !!route && !!purpose && !!forDate && lines.length > 0 && !lines.some(lineBad) && !lines.some(packBad)
  const msg = tried && !valid
    ? (companyMissing ? 'Pick the company this PO is for.' : !route ? 'Pick how it is bought: cash or supplier.' : !purpose ? 'Say what this purchase is for: regular operations or an event.' : !forDate ? 'Say which date this purchase is for.' : lines.length === 0 ? 'Add at least one line.' : lines.some(lineBad) ? 'Every line needs an item, a quantity above 0 and a unit cost.' : 'Say how much one box / bottle / pack holds on each line ordered that way.')
    : null

  return (
    <form noValidate className="rounded-xl border border-primary bg-s-surface p-5 space-y-4"
      onSubmit={(e) => { e.preventDefault(); setTried(true); if (valid && !mut.isPending) mut.mutate() }}>
      <div className="flex items-center justify-between">
        <p className="font-bold text-s-text">{title ?? (initial ? 'Draft purchase order from reorder suggestions' : 'New Purchase Order')}</p>
        <LinkButton tone="muted" type="button" onClick={onClose} aria-label="Close"><FIcon name="x" size={14} /></LinkButton>
      </div>
      <DraftNotice draft={draft} />
      {sendToCeo && (
        <p className="text-xs text-s-muted">List each item, how much and the price. It goes to the CEO as a purchase order; once approved the cash is raised in the buyer&rsquo;s name — no separate cash request.</p>
      )}
      {initial && !title && (
        <p className="text-xs text-s-muted">Quantities bring each item back to its par level, after what is already on order. Check them and the prices, then create the PO — it is a draft until you submit it.</p>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {!editId && myCompanies.length > 1 && (
          <TenantField className="col-span-2 sm:col-span-4" label="Company" required autoDefault={false} value={companyId}
            onChange={(id) => {
              if (id === companyId) return
              setCompanyId(id)
              // Another company: its own supplier account, buyers and stock items — the picks of the old one go.
              setBuyerUserId('')
              setSupplierId((cur) => {
                const t = suppliers.find((x) => x.id === cur)?.tenantId
                if (!cur || cur.startsWith('master:') || !t || t === id) return cur
                const m = servd.find((r) => r.companySupplierId === cur)
                return m ? `master:${m.id}` : ''
              })
              setLines((prev) => prev.map((l) => {
                const t = invItems.find((x) => x.id === l.inventoryItemId)?.tenantId
                return t && t !== id ? { ...l, inventoryItemId: '', unit: undefined } : l
              }))
            }} />
        )}
        <Field label="Supplier">
          {/* Type to search servd's one supplier list; no match → add it (owner, 2026-12-09). A supplier already picked that
              is not on the list (an older draft) stays listed. */}
          <SupplierCombo className={fi} value={supplierId}
            options={[
              ...servd.map((m) => {
                // The company's own account when the listed one is it; another company's account → the servd supplier.
                const acctTenant = m.companySupplierId ? suppliers.find((x) => x.id === m.companySupplierId)?.tenantId : null
                return { value: poCompany && m.companySupplierId && acctTenant && acctTenant !== poCompany ? `master:${m.id}` : servdPickValue(m), label: m.name }
              }),
              ...suppliers.filter((x) => x.id === supplierId && !servd.some((m) => m.companySupplierId === x.id)).map((x) => ({ value: x.id, label: x.name })),
            ]}
            onPick={(v) => { setNewSupplier(null); setSupplierId(v) }}
            onAddNew={(name) => setNewSupplier({ name, phone: '' })} />
        </Field>
        {newSupplier && (
          <div className="col-span-2 sm:col-span-4 flex flex-wrap items-center gap-2 rounded-lg border border-s-border p-2">
            <Input autoFocus value={newSupplier.name} onChange={(e) => setNewSupplier({ ...newSupplier, name: e.target.value })}
              placeholder="Supplier name" aria-label="New supplier name" className="s-input w-auto flex-1 min-w-[9rem]"
              onKeyDown={(e) => { if (e.key === 'Enter' && newSupplier.name.trim()) { e.preventDefault(); addSupplier.mutate() } if (e.key === 'Escape') setNewSupplier(null) }} />
            <Input value={newSupplier.phone} onChange={(e) => setNewSupplier({ ...newSupplier, phone: e.target.value })}
              placeholder="Phone (optional)" inputMode="tel" aria-label="New supplier phone" className="s-input w-auto min-w-[8rem]" />
            <Button type="button" size="sm" disabled={!newSupplier.name.trim() || addSupplier.isPending} onClick={() => addSupplier.mutate()}>
              {addSupplier.isPending ? 'Adding…' : 'Add supplier'}
            </Button>
            <LinkButton tone="muted" type="button" onClick={() => setNewSupplier(null)}>Cancel</LinkButton>
            {addSupplier.isError && <p role="alert" className="w-full text-xs text-s-red">{(addSupplier.error as Error)?.message ?? 'Could not add the supplier.'}</p>}
          </div>
        )}
        <Field label="Buyer">
          <Select value={buyerChoices.some((b) => b.userId === buyerUserId) ? buyerUserId : ''} onChange={(e) => setBuyerUserId(e.target.value)} className={fi}
            aria-label="Who buys it">
            <option value="">{buyerChoices.length ? 'Pick the buyer…' : 'No buyers listed yet'}</option>
            {buyerChoices.map((b) => <option key={b.id} value={b.userId}>{b.name}</option>)}
          </Select>
        </Field>
        <Field label="How it is bought" required>
          <Select value={route} onChange={(e) => setRoute(e.target.value as '' | 'cash' | 'supplier')} className={fi} aria-label="How it is bought">
            <option value="">Pick cash or supplier…</option>
            <option value="cash">Cash — the buyer buys now and is paid back</option>
            <option value="supplier">Supplier — PO sent, finance pays the bill</option>
          </Select>
        </Field>
        <Field label="What is it for" required>
          <Select value={purpose} onChange={(e) => {
            setPurpose(e.target.value)
            const ev = eventChoices.find((x) => x.id === e.target.value)
            if (ev && !forDate) setForDate(ev.startDate)
          }} className={fi} aria-label="What is this purchase for">
            <option value="">Pick regular operations or an event…</option>
            <option value="operations">Regular business operations</option>
            {eventChoices.map((ev) => <option key={ev.id} value={ev.id}>Event — {ev.name} ({ev.startDate})</option>)}
          </Select>
        </Field>
        <Field label={purpose && purpose !== 'operations' ? 'Event date' : 'For which date'} required>
          <Input type="date" value={forDate} onChange={(e) => setForDate(e.target.value)} className={fi} aria-label="The date this purchase is for" />
        </Field>
        <Field label="Expected delivery">
          <Input type="date" value={expectedDate} onChange={(e) => setExpectedDate(e.target.value)} className={fi} />
        </Field>
        <Field label="Notes">
          <Input enterKeyHint="next" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional…" className={fi} />
        </Field>
      </div>

      {/* Lines */}
      <div className="space-y-2">
        <p className="text-xs font-bold text-s-muted uppercase tracking-widest">Line items</p>
        {lines.map((line, i) => {
          const item = invItems.find((x) => x.id === line.inventoryItemId)
          const unitOf = line.unit || item?.unit || ''
          // Quantity x rate for this line (owner, 2026-11-21) — the same sum the PO total adds up.
          const lineCents = (Number(line.quantityOrdered) || 0) * Math.round((Number(line.unitCostCents) || 0) * 100)
          return (
          <div key={i} className="grid grid-cols-12 gap-2 items-end">
            <div className="col-span-12 sm:col-span-4">
              {/* servd's ingredient list, with "Add new ingredient" (owner, 2026-11-03: "give option to add from
                  here also. same as recipe area"); the stock item is made in the SUPPLIER's company. */}
              <MasterIngredientPicker className="w-full"
                tenantId={poCompany ?? suppliers.find((s) => s.id === supplierId)?.tenantId ?? null}
                label={item ? `${item.name} (${item.unit})` : ''}
                onPicked={(picked, price) => {
                  qc.setQueryData<InventoryItem[]>(['inventory'], (prev = []) => prev.some((x) => x.id === picked.id) ? prev : [...prev, { id: picked.id, name: picked.name, unit: picked.unit }])
                  void qc.invalidateQueries({ queryKey: ['inventory'] })
                  // The last cost comes in by itself (owner, 2026-11-03: "Its supposed to auto take last cost"):
                  // servd's latest price converted to the stock unit, else the company item's own latest cost.
                  const known = invItems.find((x) => x.id === picked.id)
                  const cents = costPerStockUnit(price ?? null, picked.unit) ?? known?.latestCostCents ?? known?.unitCostCents ?? null
                  // Ordered in kg / litres for an item kept in g / ml; the rate follows the unit.
                  const asItem: InventoryItem = known ?? { id: picked.id, name: picked.name, unit: picked.unit }
                  const unit = defaultOrderUnit(asItem)
                  const rate = cents != null && cents > 0 ? Math.round(cents * factorOf(asItem, unit)) : null
                  setLines((prev) => prev.map((l, idx) => idx === i
                    ? { ...l, inventoryItemId: picked.id, unit, unitCostCents: rate != null ? String(rate / 100) : l.unitCostCents }
                    : l))
                }} />
            </div>
            <div className="col-span-3 sm:col-span-1">
              <span className="mb-1 block text-[11px] text-s-muted sm:hidden">Quantity</span>
              <NumberField decimals={3} min={0} enterKeyHint="next" placeholder="Qty" aria-label={`Line ${i + 1} quantity${unitOf ? ` in ${unitOf}` : ''}`}
                value={numOf(line.quantityOrdered)} onValueChange={(v) => updateLine(i, 'quantityOrdered', textOf(v))} className={fi} />
            </div>
            <div className="col-span-4 sm:col-span-1">
              <span className="mb-1 block text-[11px] text-s-muted sm:hidden">Unit</span>
              <Select value={unitOf} disabled={!item} aria-label={`Line ${i + 1} unit`} onChange={(e) => changeUnit(i, e.target.value)} className={fi}>
                {item ? orderUnitsOf(item).map((o) => <option key={o.unit} value={o.unit}>{o.unit}</option>) : <option value="">—</option>}
                {item && (
                  <optgroup label="Packs & pieces">
                    {isPackUnit(item, unitOf) && !PACK_UNITS.includes(unitOf.toLowerCase()) && <option value={unitOf}>{unitOf}</option>}
                    {packUnitsFor(item).map((u) => <option key={u} value={u}>{u}</option>)}
                  </optgroup>
                )}
              </Select>
            </div>
            <div className="col-span-5 sm:col-span-2">
              <span className="mb-1 block text-[11px] text-s-muted sm:hidden">Rate per {unitOf || 'unit'} (PKR)</span>
              <MoneyInput placeholder={unitOf ? `PKR per ${unitOf}` : 'Rate (PKR)'} ariaLabel={`Line ${i + 1} rate in rupees per ${unitOf || 'unit'}`}
                value={centsOf(line.unitCostCents)} onChange={(c) => updateLine(i, 'unitCostCents', pkrOf(c))} className={fi} />
              {item && unitOf && (
                <span className="mt-0.5 block text-[11px] text-s-muted">
                  <span className="hidden sm:inline">PKR per {unitOf}</span>
                  {unitOf.toLowerCase() !== item.unit.toLowerCase() && !isPackUnit(item, unitOf) && <><span className="hidden sm:inline"> · </span>1 {unitOf} = {factorOf(item, unitOf).toLocaleString()} {item.unit}</>}
                </span>
              )}
            </div>
            <div className="col-span-12 sm:col-span-2">
              <span className="mb-1 block text-[11px] text-s-muted sm:hidden">Line total (quantity × rate)</span>
              <output aria-label={`Line ${i + 1} total`}
                className="s-input block w-full truncate bg-s-bg text-right font-semibold text-s-text">
                {lineCents > 0 ? fmtPkrWhole(lineCents) : '—'}
              </output>
              {item && unitOf && <span className="mt-0.5 hidden text-right text-[11px] text-s-muted sm:block">Line total</span>}
            </div>
            <div className="col-span-10 sm:col-span-1">
              <Input placeholder="Notes" aria-label={`Line ${i + 1} notes`} enterKeyHint="next" value={line.notes}
                onChange={(e) => updateLine(i, 'notes', e.target.value)} className={fi} />
            </div>
            <div className="col-span-2 sm:col-span-1">
              <Button variant="danger" type="button" onClick={() => removeLine(i)} aria-label={`Remove line ${i + 1}`} className="w-full"><FIcon name="x" size={14} /></Button>
            </div>
            {item && isPackUnit(item, unitOf) && (
              <label className="col-span-12 flex flex-wrap items-center gap-2 rounded-lg border border-s-border bg-s-bg px-3 py-2 text-xs text-s-text">
                <span className="font-semibold">How much is in one {unitOf}?</span>
                <span className="flex items-center gap-1">
                  <span className="shrink-0 text-s-muted">1 {unitOf} =</span>
                  <NumberField decimals={3} min={0} placeholder="e.g. 500" aria-label={`Line ${i + 1}: how many ${item.unit} in one ${unitOf}`}
                    value={numOf(line.packSize ?? '')} onValueChange={(v) => updateLine(i, 'packSize', textOf(v))}
                    className={`s-input !w-28 !px-2 !py-1 ${tried && !(Number(line.packSize) > 0) ? 'border-s-red' : ''}`} />
                  <span className="shrink-0 text-s-muted">{item.unit}</span>
                </span>
              </label>
            )}
          </div>
          )
        })}
        <LinkButton type="button" onClick={addLine}>+ Add line</LinkButton>
      </div>

      <div className="flex items-center justify-between pt-2 border-t border-s-border">
        <p className="text-sm font-bold text-s-text">Total: {fmtPkrWhole(totalCents)}</p>
        <div className="flex gap-2">
          <Button type="submit" disabled={mut.isPending}>
            {mut.isPending ? (editId ? 'Saving…' : sendToCeo ? 'Sending…' : 'Creating…') : editId ? 'Save changes' : sendToCeo ? 'Send to the CEO' : 'Create PO'}
          </Button>
          <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
        </div>
      </div>
      {msg && <p role="alert" className="text-xs text-s-red">{msg}</p>}
      {mut.isError && <p role="alert" className="text-xs text-s-red">{(mut.error as Error).message}</p>}
    </form>
  )
}

// Receiving happens on ONE screen, /procurement/receiving (the dock page):
// the "Receive" action opens it with the PO preselected. The old modal here
// posted the full ordered quantity again on a part-received PO and couldn't
// skip a line that hadn't arrived.

// ══════════════════════════════════════════════════════════════════════════════
// BILLS TAB
// ══════════════════════════════════════════════════════════════════════════════

function BillsTab({ qc, prefill }: { qc: ReturnType<typeof useQueryClient>; prefill?: Prefill | null }) {
  const [view, setView] = useState<'bills' | 'credit_notes'>('bills')
  const [statusFilter, setStatusFilter] = useState('')
  const [overdue, setOverdue] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const [formPrefill, setFormPrefill] = useState<Prefill | null>(null)
  useEffect(() => {
    if (!prefill) return
    if (pStr(prefill, 'kind') === 'credit_note') {
      // A credit note is raised against its bill, not typed from scratch.
      setView('credit_notes')
      toast.info('Credit notes are raised from the original bill. Open the bill and use Credit note.')
      return
    }
    setView('bills'); setFormPrefill(prefill); setShowCreate(true)
  }, [prefill])
  const [voidId, setVoidId] = useState<string | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidTried, setVoidTried] = useState(false)
  const [matchId, setMatchId] = useState<string | null>(null)
  const [filesId, setFilesId] = useState<string | null>(null)
  // Managers and finance (with accounting) record bills — their files too.
  const canWriteAp = useCanWriteAp()
  const [creditBillId, setCreditBillId] = useState<string | null>(null)
  // "Paid already — booked as an expense" (owner, 2026-11-20): finance and the CEO only.
  const [paidBill, setPaidBill] = useState<Bill | null>(null)
  const [whtBill, setWhtBill] = useState<Bill | null>(null)
  const myRole = useAuthStore((st) => st.user?.role)
  const canMarkPaid = canWriteAp && (myRole === 'admin' || myRole === 'finance')
  const [applyCn, setApplyCn] = useState<Bill | null>(null)
  const [unapplyCnId, setUnapplyCnId] = useState<string | null>(null)

  // Bill-date window (owner, 2026-12-10): none = the newest 200; with dates, every bill dated in them (up to 500).
  const [billFrom, setBillFrom] = useState('')
  const [billTo, setBillTo] = useState('')
  const qs = new URLSearchParams()
  if (statusFilter) qs.set('status', statusFilter)
  if (overdue) qs.set('overdue', 'true')
  if (billFrom) qs.set('from', billFrom)
  if (billTo) qs.set('to', billTo)

  const { data: bills = [], isLoading } = useQuery({
    queryKey: ['procurement', 'bills', statusFilter, overdue, billFrom, billTo],
    queryFn: () => api.get<Bill[]>(`/procurement/bills?${qs}`),
    enabled: view === 'bills',
  })

  const { data: creditNotes = [], isLoading: cnLoading } = useQuery({
    queryKey: ['procurement', 'credit-notes'],
    queryFn: () => api.get<Bill[]>('/procurement/bills?kind=credit_note'),
    enabled: view === 'credit_notes',
  })

  const { data: matchResult } = useQuery({
    queryKey: ['procurement', 'bill-match', matchId],
    queryFn: () => api.get<Record<string, unknown>>(`/procurement/bills/${matchId}/match`),
    enabled: !!matchId,
  })

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['procurement'] })
    void qc.invalidateQueries({ queryKey: ['ap-aging'] })
  }

  // Voids a bill — or a credit note (the server routes it to the credit
  // note's own void: stock goes back, its entry is reversed).
  const voidMut = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.post(`/procurement/bills/${id}/void`, { reason }),
    onSuccess: () => { refresh(); setVoidId(null); setVoidReason(''); setVoidTried(false) },
  })

  const statuses = ['', 'open', 'partially_paid', 'paid', 'void']
  const voiding = voidId ? [...bills, ...creditNotes].find((b) => b.id === voidId) : null

  return (
    <div className="p-6 space-y-4">
      <div className="flex gap-1">
        {([['bills', 'Bills'], ['credit_notes', 'Credit notes & returns']] as const).map(([id, label]) => (
          <button key={id} onClick={() => setView(id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors
              ${view === id ? 'bg-primary text-primary-on' : 'bg-s-surface border border-s-border text-s-muted hover:text-s-text'}`}>
            {label}
          </button>
        ))}
      </div>

      {view === 'bills' && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex gap-1 flex-wrap">
            {statuses.map((s) => (
              <button key={s} onClick={() => setStatusFilter(s)}
                className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors
                  ${statusFilter === s && !overdue ? 'bg-accent-dim border border-accent text-s-text' : 'bg-s-surface border border-s-border text-s-muted hover:text-s-text'}`}>
                {statusLabel(s)}
              </button>
            ))}
            <button onClick={() => { setOverdue(!overdue); setStatusFilter('') }}
              className={`px-3 py-1 rounded-full text-xs font-semibold transition-colors
                ${overdue ? 'bg-s-red text-bone' : 'bg-s-surface border border-s-border text-s-muted hover:text-s-text'}`}>
              Overdue
            </button>
          </div>
          <DateRange label="Bill date" from={billFrom} to={billTo} onChange={(f, t) => { setBillFrom(f); setBillTo(t) }} />
          <Button type="submit" onClick={() => setShowCreate(true)}
            className="ml-auto">
            + New Bill
          </Button>
        </div>
      )}

      {view === 'credit_notes' && (
        <p className="text-xs text-s-muted">
          A credit note is recorded against a bill (Bills → Credit note). It lowers what the supplier is owed, the stock sent back and the input tax claimed.
          Whatever is not yet applied to a bill is a credit with the supplier.
        </p>
      )}

      {view === 'bills' && !isLoading && <DateRangeNote dated={!!(billFrom || billTo)} count={bills.length} noun="bill" cap={500} newest={200} />}

      {showCreate && view === 'bills' && <CreateBillForm qc={qc} prefill={formPrefill} onClose={() => { setShowCreate(false); setFormPrefill(null) }} />}

      {voidMut.error && <p className="text-xs text-s-red">{errText(voidMut.error)}</p>}

      {view === 'bills' && (isLoading ? (
        <p className="text-s-muted text-sm py-8 text-center">Loading…</p>
      ) : bills.length === 0 ? (
        <EmptyState icon="" title="No bills" sub="Record supplier invoices here" />
      ) : (
        <div className="rounded-xl border border-s-border overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-s-border bg-s-surface/40">
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Bill #</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Supplier</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Date</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Due</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Total</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Outstanding</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Status</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {bills.map((b) => {
                const isOverdue = b.status !== 'paid' && b.status !== 'void' && new Date(b.dueDate) < new Date()
                return (
                  <tr key={b.id} className={`border-b border-s-border/50 last:border-0 hover:bg-s-surface/30 transition-colors ${isOverdue ? 'bg-s-red/5' : ''}`}>
                    <td className="px-4 py-3 font-mono text-xs text-primary-ink">
                      {b.billNumber}
                      {b.attachmentUrl && /^https?:\/\//i.test(b.attachmentUrl) && (
                        <a href={b.attachmentUrl} target="_blank" rel="noopener noreferrer" className="block font-sans text-xs text-s-muted hover:underline">Old attachment ↗</a>
                      )}
                    </td>
                    <td className="px-4 py-3 text-s-text font-medium">{b.supplier?.name ?? '—'}</td>
                    <td className="px-4 py-3 text-s-muted hidden md:table-cell">{fmt(b.billDate)}</td>
                    <td className={`px-4 py-3 hidden md:table-cell ${isOverdue ? 'text-s-red font-semibold' : 'text-s-muted'}`}>{fmt(b.dueDate)}</td>
                    <td className="px-4 py-3 text-s-text font-semibold text-right">
                      {fmtPkrWhole(b.totalCents)}
                      {b.taxCents > 0 && <p className="text-xs font-normal text-s-muted">incl. {fmtPkrWhole(b.taxCents)} {authorityShort(b.taxAuthority) || 'sales'} tax</p>}
                      {b.whtCents > 0 && <p className="text-xs font-normal text-s-muted">{fmtPkrWhole(b.whtCents)} withheld{b.whtSection && b.whtSection !== 'none' ? ` (${whtLabel(b.whtSection).split(' — ')[0]})` : ''}</p>}
                    </td>
                    {/* A voided bill owes nothing (owner, 2026-11-19): a dash, never its old amount in red. */}
                    <td className={`px-4 py-3 font-semibold text-right ${b.status === 'void' ? 'text-s-muted' : billDue(b) > 0 ? 'text-s-red' : 'text-success'}`}>
                      {b.status === 'void' ? '—' : fmtPkrWhole(billDue(b))}
                      {b.status !== 'void' && (b.creditedCents ?? 0) > 0 && <p className="text-xs font-normal text-s-muted">{fmtPkrWhole(b.creditedCents ?? 0)} credited</p>}
                    </td>
                    <td className="px-4 py-3"><Badge status={isOverdue ? 'overdue' : b.status} /></td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-2">
                        <LinkButton type="button" onClick={() => setMatchId(matchId === b.id ? null : b.id)}>Match</LinkButton>
                        <LinkButton type="button" onClick={() => setFilesId(filesId === b.id ? null : b.id)}>Files</LinkButton>
                        {b.status !== 'void' && (
                          <LinkButton type="button" onClick={() => setCreditBillId(b.id)}
                            className="whitespace-nowrap">Credit note / return</LinkButton>
                        )}
                        {canMarkPaid && (b.status === 'open' || b.status === 'partially_paid') && billDue(b) > 0 && (
                          <LinkButton type="button" onClick={() => setPaidBill(b)} className="whitespace-nowrap">Paid already</LinkButton>
                        )}
                        {canMarkPaid && b.status !== 'void' && b.status !== 'draft' && (
                          <LinkButton type="button" onClick={() => setWhtBill(b)} className="whitespace-nowrap">Withholding tax</LinkButton>
                        )}
                        {b.status !== 'void' && (
                          <LinkButton tone="danger" type="button" onClick={() => { setVoidId(b.id); setVoidReason('') }}>Void</LinkButton>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      ))}

      {view === 'credit_notes' && (cnLoading ? (
        <p className="text-s-muted text-sm py-8 text-center">Loading…</p>
      ) : creditNotes.length === 0 ? (
        <EmptyState icon="" title="No credit notes" sub="Record a supplier's credit note or a return from the bill it is against" />
      ) : (
        <div className="rounded-xl border border-s-border overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-s-border bg-s-surface/40">
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Credit note #</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Supplier</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Against bill</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Date</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Amount</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Not yet applied</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Status</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {creditNotes.map((cn) => {
                const left = cn.status === 'void' ? 0 : creditLeft(cn)
                return (
                  <tr key={cn.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30 transition-colors">
                    <td className="px-4 py-3">
                      <p className="font-mono text-xs text-primary-ink">{cn.billNumber}</p>
                      {cn.notes && <p className="text-xs text-s-muted">{cn.notes}</p>}
                    </td>
                    <td className="px-4 py-3 text-s-text font-medium">{cn.supplier?.name ?? '—'}</td>
                    <td className="px-4 py-3 text-s-muted font-mono text-xs hidden md:table-cell">{cn.originalBill?.billNumber ?? '—'}</td>
                    <td className="px-4 py-3 text-s-muted hidden md:table-cell">{fmt(cn.billDate)}</td>
                    <td className={`px-4 py-3 font-semibold text-right ${cn.status === 'void' ? 'text-s-muted line-through' : 'text-success'}`}>
                      {fmtPkrWhole(-cn.totalCents)}
                      {cn.whtCents > 0 && <p className="text-xs font-normal text-s-muted">incl. {fmtPkrWhole(cn.whtCents)} withholding</p>}
                    </td>
                    <td className={`px-4 py-3 text-right font-semibold ${left > 0 ? 'text-s-amber' : 'text-s-muted'}`}>{fmtPkrWhole(left)}</td>
                    <td className="px-4 py-3"><Badge status={cn.status} /></td>
                    <td className="px-4 py-3">
                      {cn.status !== 'void' && (
                        <div className="flex flex-wrap gap-2">
                          {left > 0 && (
                            <LinkButton type="button" onClick={() => setApplyCn(cn)}>Apply</LinkButton>
                          )}
                          {(cn.creditedCents ?? 0) > 0 && (
                            <LinkButton type="button" onClick={() => setUnapplyCnId(cn.id)}>Unapply</LinkButton>
                          )}
                          {(cn.creditedCents ?? 0) === 0 && (
                            <LinkButton tone="danger" type="button" onClick={() => { setVoidId(cn.id); setVoidReason('') }}>Void</LinkButton>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      ))}

      {filesId && (
        <div className="rounded-xl border border-s-border bg-s-surface p-4">
          <div className="flex items-center justify-between mb-3">
            <p className="font-bold text-s-text text-sm">Bill files</p>
            <LinkButton tone="muted" type="button" onClick={() => setFilesId(null)} aria-label="Close bill files"><FIcon name="x" size={14} /></LinkButton>
          </div>
          <RecordFiles ownerType="supplier_bill" ownerId={filesId} canUpload={canWriteAp} compact />
        </div>
      )}

      {/* 3-way match result */}
      {matchId && matchResult && (
        <div className="rounded-xl border border-s-border bg-s-surface p-4">
          <div className="flex items-center justify-between mb-3">
            <p className="font-bold text-s-text text-sm">3-Way Match Result</p>
            <LinkButton tone="muted" type="button" onClick={() => setMatchId(null)} aria-label="Close match result"><FIcon name="x" size={14} /></LinkButton>
          </div>
          <pre className="text-xs text-s-muted overflow-auto max-h-48">{JSON.stringify(matchResult, null, 2)}</pre>
        </div>
      )}

      {whtBill && <BillWithholding bill={{ id: whtBill.id, billNumber: whtBill.billNumber, supplierName: whtBill.supplier?.name ?? 'the supplier', subtotalCents: whtBill.subtotalCents, whtCents: whtBill.whtCents ?? 0, whtSection: whtBill.whtSection ?? null, dueCents: billDue(whtBill) }} onDone={refresh} onClose={() => setWhtBill(null)} />}
      {paidBill && <PaidAsExpense bill={{ id: paidBill.id, billNumber: paidBill.billNumber, supplierName: paidBill.supplier?.name ?? 'the supplier', dueCents: billDue(paidBill) }} onDone={refresh} onClose={() => setPaidBill(null)} />}
      {creditBillId && <CreditNoteForm billId={creditBillId} onDone={refresh} onClose={() => setCreditBillId(null)} />}
      {applyCn && <ApplyCreditModal cn={applyCn} onDone={refresh} onClose={() => setApplyCn(null)} />}
      {unapplyCnId && <UnapplyCreditModal creditNoteId={unapplyCnId} onDone={refresh} onClose={() => setUnapplyCnId(null)} />}

      {/* Void modal — a bill, or a credit note */}
      {voidId && (
        <Modal title={voiding?.kind === 'credit_note' ? 'Void credit note' : 'Void Bill'}
          onClose={() => { setVoidId(null); setVoidReason(''); voidMut.reset() }} dirty={voidReason !== ''}>
          <form noValidate className="space-y-4" onSubmit={(e) => {
            e.preventDefault()
            setVoidTried(true)
            if (!voidReason.trim() || voidMut.isPending) return
            voidMut.mutate({ id: voidId, reason: voidReason.trim() })
          }}>
            {voiding?.kind === 'credit_note' && (
              <p className="text-xs text-s-muted">Its entry is reversed, any stock sent back goes back into stock, and the bill owes the credited amount again.</p>
            )}
            <Field label="Reason" required error={voidTried && !voidReason.trim() ? 'Say why this is being voided.' : null}>
              <Input required value={voidReason} onChange={(e) => setVoidReason(e.target.value)} className={fi} autoFocus />
            </Field>
            {voidMut.error && <p role="alert" className="text-xs text-s-red">{errText(voidMut.error)}</p>}
            <div className="flex gap-2">
              <Button variant="danger" type="submit" disabled={voidMut.isPending}>
                Void
              </Button>
              <Button variant="secondary" type="button" onClick={() => { setVoidId(null); setVoidReason(''); voidMut.reset() }}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}

// ─── Credit note / return against a bill ──────────────────────────────────────
//
// POST /procurement/bills/:id/credit-notes. Lines come from the bill; money is
// typed in rupees. The server caps everything at what is left on the bill and
// refuses a return that would take stock below zero.

function CreditNoteForm({ billId, onDone, onClose }: { billId: string; onDone: () => void; onClose: () => void }) {
  const { data: bill, isLoading, error } = useQuery({
    queryKey: ['procurement', 'bill', billId],
    queryFn: () => api.get<BillDetail>(`/procurement/bills/${billId}`),
  })

  const [number, setNumber] = useState('')
  const [date, setDate] = useState(todayPktIso())
  const [reason, setReason] = useState<(typeof CREDIT_REASONS)[number]['id']>('return')
  const [tax, setTax] = useState('')
  const [notes, setNotes] = useState('')
  const [returnStock, setReturnStock] = useState(true)
  const [applyToBill, setApplyToBill] = useState(true)
  const [picked, setPicked] = useState<Record<string, { on: boolean; qty: string; price: string }>>({})
  const [tried, setTried] = useState(false)
  const dirty = !!number.trim() || !!tax || !!notes.trim() || Object.values(picked).some((r) => r.on)
  // Unsaved typing survives Back / refresh (lib/formDraft.ts); kept once the bill has loaded. Cleared on save.
  const draft = useFormDraft(
    bill ? `credit-note:${billId}` : null,
    { number, date, reason, tax, notes, returnStock, applyToBill, picked },
    (d) => {
      setNumber(d.number ?? ''); setDate(d.date || todayPktIso()); setReason(d.reason ?? 'return'); setTax(d.tax ?? ''); setNotes(d.notes ?? '')
      setReturnStock(d.returnStock ?? true); setApplyToBill(d.applyToBill ?? true); setPicked(d.picked && typeof d.picked === 'object' ? d.picked : {})
    },
    { isEmpty: (d) => !d.number.trim() && !d.tax && !d.notes.trim() && !Object.values(d.picked ?? {}).some((r) => r.on) },
  )

  const byQuantity = reason === 'return' || reason === 'short' || reason === 'damaged'
  const lines = bill?.creditable?.lines ?? []
  const row = (l: CreditableLine) => picked[l.billLineId] ?? {
    on: false,
    qty: String(byQuantity && l.stockItemId ? Math.min(l.quantity, l.returnableQty || l.quantity) : l.quantity),
    price: byQuantity ? String(l.unitCostCents / 100) : '',
  }
  const setRow = (l: CreditableLine, patch: Partial<{ on: boolean; qty: string; price: string }>) =>
    setPicked((p) => ({ ...p, [l.billLineId]: { ...row(l), ...patch } }))

  const chosen = lines.filter((l) => row(l).on)
  const canSendBack = (reason === 'return' || reason === 'damaged') && chosen.some((l) => l.stockItemId)
  const subtotal = chosen.reduce((s, l) => s + Math.round((Number(row(l).qty) || 0) * rupeesToPaisa(row(l).price || '0')), 0)
  const taxCents = tax ? rupeesToPaisa(tax) : 0
  const valid = !!number.trim() && !!date && chosen.length > 0 &&
    chosen.every((l) => Number(row(l).qty) > 0 && Number(row(l).price) > 0)

  const mut = useMutation({
    mutationFn: () => api.post(`/procurement/bills/${billId}/credit-notes`, {
      number: number.trim(), date, reason,
      lines: chosen.map((l) => ({ billLineId: l.billLineId, qty: Number(row(l).qty), unitCostCents: rupeesToPaisa(row(l).price) })),
      taxCents, returnStock: canSendBack && returnStock, applyToBill, notes: notes.trim() || null,
    }),
    onSuccess: () => { draft.clear(); onDone(); onClose() },
  })

  return (
    <Modal title={`Credit note / return${bill ? ` — bill ${bill.billNumber}` : ''}`} onClose={onClose} wide dirty={dirty}>
      <form noValidate className="space-y-4" onSubmit={(e) => {
        e.preventDefault()
        setTried(true)
        if (valid && !mut.isPending) mut.mutate()
      }}>
        <DraftNotice draft={draft} />
        {isLoading && <p className="text-sm text-s-muted">Loading…</p>}
        {error && <p className="text-sm text-s-red">{errText(error)}</p>}
        {bill && (
          <>
            <p className="text-xs text-s-muted">
              {bill.supplier?.name} · bill total {fmtPkrWhole(bill.totalCents)} · still owed {fmtPkrWhole(billDue(bill))}
              {bill.creditable && <> · {fmtPkrWhole(bill.creditable.subtotalLeftCents)} of goods left to credit</>}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="Supplier's credit note no." required error={tried && !number.trim() ? 'Enter the supplier\u2019s credit note number.' : null}>
                <Input required enterKeyHint="next" value={number} onChange={(e) => setNumber(e.target.value)} className={fi} placeholder="CN-1043" />
              </Field>
              <Field label="Date" required error={tried && !date ? 'Pick the date.' : null}>
                <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={fi} />
              </Field>
              <Field label="Why" required>
                <Select value={reason} onChange={(e) => { setReason(e.target.value as typeof reason); setPicked({}) }} className={fi}>
                  {CREDIT_REASONS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                </Select>
              </Field>
            </div>
            <p className="text-xs text-s-muted">{CREDIT_REASONS.find((r) => r.id === reason)?.hint}</p>

            <div className="space-y-2">
              <p className="text-xs font-bold text-s-muted uppercase tracking-widest">Lines credited</p>
              {lines.map((l) => {
                const r = row(l)
                return (
                  <div key={l.billLineId} className={`rounded-lg border p-3 space-y-2 ${r.on ? 'border-primary bg-s-bg' : 'border-s-border'}`}>
                    <CheckLabel className="flex items-start gap-2 cursor-pointer">
                      <input type="checkbox" checked={r.on} onChange={(e) => setRow(l, { on: e.target.checked })} className="mt-1 accent-accent" />
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm text-s-text font-medium">{l.description}{l.stockItemId ? '' : ' (not a stock item)'}</span>
                        <span className="block text-xs text-s-muted">
                          Billed {l.quantity} × {fmtPkrRate(l.unitCostCents)} = {fmtPkrWhole(l.lineTotalCents)}
                          {l.creditedCents > 0 && <> · {fmtPkrWhole(l.creditedCents)} already credited</>}
                          {l.stockItemId && l.returnedQty > 0 && <> · {l.returnedQty} already sent back</>}
                        </span>
                      </span>
                    </CheckLabel>
                    {r.on && (
                      <div className="grid grid-cols-2 gap-2 pl-6">
                        <Field label={byQuantity ? 'Quantity' : 'Quantity it applies to'}
                          error={tried && !(Number(r.qty) > 0) ? 'Enter a quantity above 0.' : null}>
                          <NumberField decimals={3} min={0} enterKeyHint="next" value={numOf(r.qty)} onValueChange={(v) => setRow(l, { qty: textOf(v) })} className={fi} />
                        </Field>
                        <Field label={byQuantity ? 'Price per unit (PKR)' : 'Credit per unit (PKR)'}
                          error={tried && !(Number(r.price) > 0) ? 'Enter a price above 0.' : null}>
                          <MoneyInput value={centsOf(r.price)} onChange={(c) => setRow(l, { price: pkrOf(c) })} className={fi} placeholder="0" />
                        </Field>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Sales tax on the credit note (PKR)">
                <MoneyInput value={centsOf(tax)} onChange={(c) => setTax(pkrOf(c))} className={fi} placeholder="0" />
              </Field>
              <Field label="Note">
                <Input enterKeyHint="done" value={notes} onChange={(e) => setNotes(e.target.value)} className={fi} placeholder="Optional" />
              </Field>
            </div>
            {canSendBack && (
              <CheckLabel className="flex items-start gap-2 text-sm text-s-text cursor-pointer">
                <input type="checkbox" checked={returnStock} onChange={(e) => setReturnStock(e.target.checked)} className="mt-1 accent-accent" />
                <span>Goods sent back — take them out of stock <span className="block text-xs text-s-muted">Refused if it would take stock below zero; count the item first.</span></span>
              </CheckLabel>
            )}
            <CheckLabel className="flex items-start gap-2 text-sm text-s-text cursor-pointer">
              <input type="checkbox" checked={applyToBill} onChange={(e) => setApplyToBill(e.target.checked)} className="mt-1 accent-accent" />
              <span>Take it off this bill now <span className="block text-xs text-s-muted">Up to what the bill still owes; the rest stays a credit with the supplier to apply later.</span></span>
            </CheckLabel>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-s-border">
              <p className="text-sm font-bold text-s-text">Credit note total: {fmtPkrWhole(-(subtotal + taxCents))}</p>
              <div className="flex gap-2">
                <Button type="submit" disabled={mut.isPending}>
                  {mut.isPending ? 'Saving…' : 'Record credit note'}
                </Button>
                <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
              </div>
            </div>
            {tried && chosen.length === 0 && <p role="alert" className="text-xs text-s-red">Tick at least one line to credit.</p>}
            {mut.isError && <p role="alert" className="text-xs text-s-red">{errText(mut.error)}</p>}
          </>
        )}
      </form>
    </Modal>
  )
}

// Apply a credit note to open bills of the same supplier (no ledger change).
function ApplyCreditModal({ cn, onDone, onClose }: { cn: Bill; onDone: () => void; onClose: () => void }) {
  const { data: bills = [] } = useQuery({
    queryKey: ['procurement', 'bills', 'supplier', cn.supplierId],
    queryFn: () => api.get<Bill[]>(`/procurement/bills?supplierId=${cn.supplierId}`),
  })
  const open = bills.filter((b) => b.status !== 'void' && billDue(b) > 0)
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const left = creditLeft(cn)
  const adding = Object.values(amounts).reduce((s, v) => s + (Number(v) > 0 ? rupeesToPaisa(v) : 0), 0)

  const mut = useMutation({
    mutationFn: () => api.post(`/procurement/credit-notes/${cn.id}/apply`, {
      applications: Object.entries(amounts).filter(([, v]) => Number(v) > 0).map(([billId, v]) => ({ billId, amountCents: rupeesToPaisa(v) })),
    }),
    onSuccess: () => { onDone(); onClose() },
  })

  return (
    <Modal title={`Apply credit note ${cn.billNumber}`} onClose={onClose} dirty={adding > 0}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!mut.isPending && adding > 0 && adding <= left) mut.mutate() }}>
        <p className="text-xs text-s-muted">{fmtPkrWhole(left)} left to apply to {cn.supplier?.name ?? 'this supplier'}&apos;s bills.</p>
        <div className="space-y-2 max-h-64 overflow-y-auto">
          {open.map((b) => (
            <div key={b.id} className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className="text-sm text-s-text font-medium">{b.billNumber}</p>
                <p className="text-xs text-s-muted">Owed: {fmtPkrWhole(billDue(b))}</p>
              </div>
              <MoneyInput placeholder="Amount (PKR)" ariaLabel={`Amount of the credit note to apply to bill ${b.billNumber}`}
                className="w-32 rounded-lg bg-s-bg border border-s-border px-2 py-1.5 text-sm text-s-text focus:border-primary focus:outline-none"
                value={centsOf(amounts[b.id] ?? '')} onChange={(c) => setAmounts({ ...amounts, [b.id]: pkrOf(c) })} />
            </div>
          ))}
          {open.length === 0 && <p className="text-s-muted text-sm">This supplier has no open bills.</p>}
        </div>
        {adding > left && <p role="alert" className="text-xs text-s-red">That is more than is left on the credit note.</p>}
        {mut.isError && <p role="alert" className="text-xs text-s-red">{errText(mut.error)}</p>}
        <div className="flex gap-2 pt-2">
          <Button type="submit" disabled={mut.isPending || adding <= 0 || adding > left}>
            {mut.isPending ? 'Applying…' : 'Apply'}
          </Button>
          <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
        </div>
        {adding <= 0 && open.length > 0 && <p className="text-xs text-s-muted">Type the amount to take off at least one bill.</p>}
      </form>
    </Modal>
  )
}

// Take a credit note off the bills it settles (no ledger change).
function UnapplyCreditModal({ creditNoteId, onDone, onClose }: { creditNoteId: string; onDone: () => void; onClose: () => void }) {
  const { data: cn, refetch } = useQuery({
    queryKey: ['procurement', 'bill', creditNoteId],
    queryFn: () => api.get<BillDetail>(`/procurement/bills/${creditNoteId}`),
  })
  const mut = useMutation({
    mutationFn: (billId: string) => api.post(`/procurement/credit-notes/${creditNoteId}/unapply`, { billId }),
    onSuccess: () => { onDone(); void refetch() },
  })
  const applied = cn?.creditsGiven ?? []
  return (
    <UnapplyList
      title={`Unapply credit note ${cn?.billNumber ?? ''}`}
      rows={applied.map((a) => ({ billId: a.billId, billNumber: a.bill?.billNumber ?? a.billId.slice(-8), amountCents: a.amountCents }))}
      pending={mut.isPending} error={mut.error} onUnapply={(id) => mut.mutate(id)} onClose={onClose}
    />
  )
}

function UnapplyList({ title, rows, pending, error, onUnapply, onClose }: {
  title: string
  rows: Array<{ billId: string; billNumber: string; amountCents: number }>
  pending: boolean
  error: unknown
  onUnapply: (billId: string) => void
  onClose: () => void
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <p className="text-xs text-s-muted">The bill owes that amount again; the money stays on account with the supplier. The ledger does not change.</p>
      <div className="space-y-2">
        {rows.map((r) => (
          <div key={r.billId} className="flex items-center justify-between gap-3 text-sm">
            <span className="font-mono text-xs text-s-text">{r.billNumber}</span>
            <span className="text-s-text">{fmtPkrWhole(r.amountCents)}</span>
            <LinkButton tone="danger" type="button" disabled={pending} onClick={() => onUnapply(r.billId)}>Unapply</LinkButton>
          </div>
        ))}
        {rows.length === 0 && <p className="text-sm text-s-muted">Not applied to any bill.</p>}
      </div>
      {!!error && <p role="alert" className="text-xs text-s-red">{errText(error)}</p>}
      <Button variant="secondary" type="button" onClick={onClose}>Done</Button>
    </Modal>
  )
}

// ─── New supplier bill ────────────────────────────────────────────────────────
//
// POST /procurement/bills. Every line is one of two kinds:
//   • a STOCK line — an item that came in. It is billed against the delivery
//     that brought it ("Fill from receipt": GET /procurement/grni/unbilled-lines)
//     or its purchase-order line ("Fill from PO": poLineId + inventoryItemId),
//     never typed free-hand (422 STOCK_LINE_NEEDS_RECEIPT). Billing clears the
//     goods-received-not-invoiced balance (2015).
//   • an EXPENSE line — anything that is not stock. It names the 6xxx expense
//     account of the supplier's company (422 EXPENSE_ACCOUNT_REQUIRED). Equipment
//     and fit-out are refused (422 USE_CAPEX): they are bought through CapEx →
//     Quick buy. Finance or the CEO may say "not equipment" with a reason of 10
//     characters or more — the server decides (403 OVERRIDE_NOT_ALLOWED).
// The bill also says which authority charged the sales tax (it decides the input
// tax account) and which withholding section applies; left empty, both default
// to the supplier's usual ones.

interface UnbilledLine {
  receiptLineId: string; receiptId: string; poId: string | null; poLineId: string | null; receivedAt: string
  inventoryItemId: string | null; description: string; unit: string; openQty: number; unitCostCents: number
}
interface ChartAccount { code: string; name: string; type?: string; isActive: boolean; tenantId: string | null }

interface BillLine {
  key: string
  kind: 'stock' | 'expense'
  description: string
  quantity: string
  unitCostPkr: string
  // stock
  inventoryItemId: string
  receiptLineId: string
  poLineId: string
  source: string            // "Delivery of 12 Oct" / "PO line" — shown, not sent
  unit: string
  maxQty: number | null     // what is still open on the receipt (a hint, the server enforces)
  // expense
  expenseAccountCode: string
  notEquipment: boolean
  notEquipmentReason: string
}

const TAX_AUTHORITIES: Array<{ key: string; label: string }> = [
  { key: 'fbr', label: 'FBR — federal sales tax' },
  { key: 'srb', label: 'SRB — Sindh' },
]
const WHT_SECTION_OPTIONS: Array<{ key: string; label: string }> = [
  { key: '153_1_a', label: 's.153(1)(a) — goods' },
  { key: '153_1_b', label: 's.153(1)(b) — services' },
  { key: '153_1_c', label: 's.153(1)(c) — contracts' },
  { key: '155', label: 's.155 — rent' },
  { key: 'none', label: 'None — withhold nothing' },
]
const authorityShort = (k?: string | null) => (k ? k.toUpperCase() : '')
const whtLabel = (k?: string | null) => WHT_SECTION_OPTIONS.find((o) => o.key === k)?.label ?? ''

let billLineSeq = 0
const blankExpenseLine = (): BillLine => ({
  key: `bl${++billLineSeq}`, kind: 'expense', description: '', quantity: '1', unitCostPkr: '',
  inventoryItemId: '', receiptLineId: '', poLineId: '', source: '', unit: '', maxQty: null,
  expenseAccountCode: '', notEquipment: false, notEquipmentReason: '',
})

function CreateBillForm({ qc, onClose, prefill }: { qc: ReturnType<typeof useQueryClient>; onClose: () => void; prefill?: Prefill | null }) {
  const { data: me } = usePermissions()
  const { data: suppliers = [] } = useQuery({ queryKey: ['procurement', 'suppliers'], queryFn: () => api.get<Supplier[]>('/procurement/suppliers') })
  const servdPick = useServdSupplierPick({ ownIds: suppliers.map((x) => x.id), onOpened: (sp) => changeSupplier(sp.id) })
  const { data: pos = [] } = useQuery({ queryKey: ['procurement', 'pos', ''], queryFn: () => api.get<PurchaseOrder[]>('/procurement/purchase-orders') })

  // Recovered bill: supplier, reference, dates, notes and the EXPENSE lines come
  // back. Stock lines must link an open delivery (or PO) line again, so they are
  // left for the user to re-choose; the tax / WHT are re-resolved by the server.
  const [form, setForm] = useState(() => ({
    supplierId: pStr(prefill ?? null, 'supplierId') ?? '', poId: '',
    billNumber: pStr(prefill ?? null, 'billNumber', 'reference') ?? '',
    billDate: '', dueDate: '', taxPkr: '', taxAuthority: '', whtSection: '', whtPkr: '',
    notes: pStr(prefill ?? null, 'notes') ?? '',
  }))
  const [files, setFiles] = useState<PickedFile[]>([])
  const [lines, setLines] = useState<BillLine[]>(() => {
    const raw = pArr<Prefill>(prefill ?? null, 'lines', 'items')
    return raw.filter((l) => !pStr(l, 'inventoryItemId') && !pStr(l, 'receiptLineId') && !pStr(l, 'poLineId')).map<BillLine>((l) => ({
      key: `bl${++billLineSeq}`, kind: 'expense', description: pStr(l, 'description') ?? '',
      quantity: String(pNum(l, 'quantity') ?? 1),
      unitCostPkr: pNum(l, 'unitCostCents') != null ? String((pNum(l, 'unitCostCents') ?? 0) / 100) : '',
      inventoryItemId: '', receiptLineId: '', poLineId: '', source: 'Recovered from Trash', unit: '', maxQty: null,
      expenseAccountCode: pStr(l, 'expenseAccountCode') ?? '', notEquipment: false, notEquipmentReason: '',
    }))
  })
  const droppedStock = pArr<Prefill>(prefill ?? null, 'lines', 'items').filter((l) => pStr(l, 'inventoryItemId') || pStr(l, 'receiptLineId') || pStr(l, 'poLineId'))
  const [picker, setPicker] = useState<'receipt' | 'po' | null>(null)
  const [chosen, setChosen] = useState<Record<string, boolean>>({})
  const [tried, setTried] = useState(false)
  // Unsaved typing survives Back / refresh (lib/formDraft.ts). Attachments cannot be kept. Off for a Trash recovery.
  const draft = useFormDraft(
    prefill ? null : 'bill:new',
    { form, lines },
    (d) => {
      if (d.form) setForm({ ...d.form })
      setLines(Array.isArray(d.lines) ? d.lines.map((l) => ({ ...l, key: `bl${++billLineSeq}` })) : [])
    },
    { isEmpty: (d) => !d.form.supplierId && !d.form.billNumber.trim() && !d.form.billDate && !d.form.dueDate && !d.form.taxPkr && !d.form.notes.trim()
      && !d.lines.some((l) => l.kind === 'stock' || l.description.trim() || l.unitCostPkr || l.expenseAccountCode.trim()) },
  )

  const supplier = suppliers.find((s) => s.id === form.supplierId) ?? null

  // What the supplier delivered and has not billed yet.
  const { data: unbilled = [], isFetching: unbilledLoading } = useQuery({
    queryKey: ['procurement', 'grni', 'unbilled', form.supplierId],
    queryFn: () => api.get<UnbilledLine[]>(`/procurement/grni/unbilled-lines?supplierId=${encodeURIComponent(form.supplierId)}`),
    enabled: !!form.supplierId,
    retry: false,
  })
  // The linked PO's lines.
  const { data: poDetail } = useQuery({
    queryKey: ['procurement', 'po', form.poId],
    queryFn: () => api.get<PurchaseOrder>(`/procurement/purchase-orders/${form.poId}`),
    enabled: !!form.poId,
  })
  // The supplier's company's expense accounts (6xxx, active).
  const { data: chart = [], isError: chartHidden } = useQuery({
    queryKey: ['chart-of-accounts'],
    queryFn: () => api.get<ChartAccount[]>('/setup/chart-of-accounts'),
    enabled: !!form.supplierId,
    retry: false, meta: { background: true }, staleTime: 300_000,
  })
  const expenseAccounts = chart
    .filter((a) => isBillExpenseAccount(a) && a.isActive && (!supplier?.tenantId || a.tenantId === supplier.tenantId))
    .sort((a, b) => a.code.localeCompare(b.code))

  function patchLine(key: string, p: Partial<BillLine>) { setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l))) }
  function changeSupplier(id: string) {
    // A line belongs to one supplier's deliveries and company: switching drops the stock lines.
    setForm({ ...form, supplierId: id, poId: '', taxAuthority: '', whtSection: '' })
    setLines((ls) => ls.filter((l) => l.kind === 'expense').map((l) => ({ ...l, expenseAccountCode: '' })))
    setPicker(null); setChosen({})
  }

  const used = new Set(lines.map((l) => l.receiptLineId).filter(Boolean))
  const usedPo = new Set(lines.map((l) => l.poLineId).filter(Boolean))

  function addReceiptLines() {
    const add = unbilled.filter((u) => chosen[u.receiptLineId] && !used.has(u.receiptLineId) && u.inventoryItemId).map<BillLine>((u) => ({
      key: `bl${++billLineSeq}`, kind: 'stock', description: u.description, quantity: String(Math.round(u.openQty * 1000) / 1000),
      unitCostPkr: String(u.unitCostCents / 100), inventoryItemId: u.inventoryItemId!, receiptLineId: u.receiptLineId, poLineId: '',
      source: `Delivery of ${fmt(u.receivedAt)}`, unit: u.unit, maxQty: u.openQty,
      expenseAccountCode: '', notEquipment: false, notEquipmentReason: '',
    }))
    setLines((ls) => [...ls, ...add]); setChosen({}); setPicker(null)
  }
  function addPoLines() {
    const add = (poDetail?.lines ?? []).filter((pl) => chosen[pl.id] && !usedPo.has(pl.id)).map<BillLine>((pl) => ({
      key: `bl${++billLineSeq}`, kind: 'stock', description: pl.inventoryItem?.name ?? 'Item', quantity: String(pl.quantityOrdered),
      unitCostPkr: String(pl.unitCostCents / 100), inventoryItemId: pl.inventoryItemId, receiptLineId: '', poLineId: pl.id,
      source: `PO line${poDetail?.reference ? ` (${poDetail.reference})` : ''}`, unit: pl.inventoryItem?.unit ?? '', maxQty: null,
      expenseAccountCode: '', notEquipment: false, notEquipmentReason: '',
    }))
    setLines((ls) => [...ls, ...add]); setChosen({}); setPicker(null)
  }

  const toCents = (v: string) => Math.round(Number(v) * 100)
  const mut = useMutation({
    mutationFn: async () => {
      const bill = await api.post<{ id: string }>('/procurement/bills', {
      supplierId: form.supplierId, poId: form.poId || null, billNumber: form.billNumber.trim(),
      billDate: form.billDate, dueDate: form.dueDate || null,
      taxCents: form.taxPkr ? toCents(form.taxPkr) : 0,
      // Left empty, the server uses the supplier's usual authority / section.
      ...(form.taxAuthority ? { taxAuthority: form.taxAuthority } : {}),
      ...(form.whtSection ? { whtSection: form.whtSection } : {}),
      // Typed by hand (owner, 2026-12-10); left empty, the server works it out (0 while withholding is switched off).
      ...(form.whtPkr ? { whtCents: toCents(form.whtPkr) } : {}),
      notes: form.notes || null,
      lines: lines.map((l) => l.kind === 'stock'
        ? {
            description: l.description, inventoryItemId: l.inventoryItemId,
            ...(l.receiptLineId ? { receiptLineId: l.receiptLineId } : { poLineId: l.poLineId }),
            quantity: Number(l.quantity), unitCostCents: toCents(l.unitCostPkr),
          }
        : {
            description: l.description, expenseAccountCode: l.expenseAccountCode.trim(),
            quantity: Number(l.quantity), unitCostCents: toCents(l.unitCostPkr),
            ...(l.notEquipment ? { notEquipment: true, notEquipmentReason: l.notEquipmentReason.trim() } : {}),
          }),
      })
      let uploadError: string | null = null
      if (files.length > 0) {
        try { await uploadRecordFiles('supplier_bill', bill.id, files) }
        catch (e) { uploadError = (e as Error).message || 'upload failed' }
      }
      return { uploadError }
    },
    onSuccess: ({ uploadError }) => {
      if (uploadError) toast.error(`Bill saved, but the files were not attached: ${uploadError}. Open the bill's Files to add them again.`)
      void qc.invalidateQueries({ queryKey: ['procurement'] })
      void qc.invalidateQueries({ queryKey: ['ap-aging'] })
      void qc.invalidateQueries({ queryKey: ['inventory'] })
      draft.clear()
      onClose()
    },
  })

  const lineOk = (l: BillLine) =>
    l.description.trim() !== '' && Number(l.quantity) > 0 && l.unitCostPkr !== '' && Number(l.unitCostPkr) >= 0
    && (l.kind === 'stock'
      ? !!l.inventoryItemId && (!!l.receiptLineId || !!l.poLineId)
      : /^\d{4}$/.test(l.expenseAccountCode.trim()) && (!l.notEquipment || l.notEquipmentReason.trim().length >= 10))
  const valid = !!form.supplierId && form.billNumber.trim() !== '' && form.billDate !== '' && lines.length > 0 && lines.every(lineOk)
  const subtotalCents = lines.reduce((s, l) => s + Math.round((Number(l.quantity) || 0) * (Number(l.unitCostPkr) || 0) * 100), 0)
  const taxCents = form.taxPkr ? toCents(form.taxPkr) : 0

  // The equipment refusal: which lines look like what the server matched.
  const err = mut.error as (Error & { code?: string; details?: { matched?: string; accountCode?: string } }) | null
  const equipmentRefusal = err instanceof ApiError && (err.code === 'USE_CAPEX' || err.code === 'OVERRIDE_REASON_REQUIRED' || err.code === 'OVERRIDE_NOT_ALLOWED')
  const matched = equipmentRefusal ? (err.details as { matched?: string } | undefined)?.matched?.toLowerCase() ?? '' : ''
  const looksEquipment = (l: BillLine) => l.kind === 'expense' && !!matched && l.description.toLowerCase().includes(matched)
  const canOpenCapex = !!me && canOpenPath('/finance/capex', me.role, me.modules ?? [])

  const supplierAuthority = supplier?.defaultTaxAuthority ?? null
  const supplierSection = supplier?.defaultWhtSection ?? null

  // Why Save can't go through yet — shown once it is pressed (the button stays live).
  const problem = !form.supplierId ? 'Choose the supplier.'
    : !form.billNumber.trim() ? 'Enter the supplier’s bill number.'
    : !form.billDate ? 'Pick the bill date.'
    : lines.length === 0 ? 'Add at least one line: fill from a delivery or a PO, or add an expense line.'
    : !lines.every(lineOk) ? 'Every line needs a quantity above 0, a unit cost and, for an expense, its description and account (a note of 10+ characters if it is not equipment).'
    : null

  return (
    <form noValidate className="rounded-xl border border-primary bg-s-surface p-4 sm:p-5 space-y-4"
      onSubmit={(e) => { e.preventDefault(); setTried(true); if (!problem && !mut.isPending) mut.mutate() }}>
      <div className="flex items-center justify-between">
        <p className="font-bold text-s-text">New Supplier Bill</p>
        <LinkButton tone="muted" type="button" onClick={onClose}  aria-label="Close"><FIcon name="x" size={14} /></LinkButton>
      </div>
      <DraftNotice draft={draft} />
      {prefill && (
        <p className="rounded-lg bg-s-elevated px-3 py-2 text-xs text-s-muted">
          Recovered from Trash: check every figure, then save. Pick the bill date again.
          {droppedStock.length > 0 && ` Stock lines (${droppedStock.map((l) => pStr(l, 'description') ?? 'item').join(', ')}) must be linked to a delivery or PO line again: add them with Fill from a delivery.`}
        </p>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div>
        <Field label="Supplier" required error={tried && !form.supplierId ? 'Choose the supplier.' : null}>
          <Select value={form.supplierId} onChange={(e) => { if (!servdPick.pick(e.target.value)) changeSupplier(e.target.value) }} className={fi}>
            <option value="">Select</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            {servdPick.options}
          </Select>
        </Field>
        {servdPick.note}
        </div>
        <Field label="Link to PO">
          <Select value={form.poId} onChange={(e) => setForm({ ...form, poId: e.target.value })} className={fi}>
            <option value="">None</option>
            {pos.filter((p) => !form.supplierId || p.supplierId === form.supplierId).map((p) => (
              <option key={p.id} value={p.id}>{p.reference ?? p.id.slice(-8)}</option>
            ))}
          </Select>
        </Field>
        <Field label="Bill number" required error={tried && !form.billNumber.trim() ? 'Enter the bill number.' : null}>
          <Input required enterKeyHint="next" value={form.billNumber} onChange={(e) => setForm({ ...form, billNumber: e.target.value })} className={fi} />
        </Field>
        <Field label="Bill date" required error={tried && !form.billDate ? 'Pick the bill date.' : null}>
          <Input type="date" value={form.billDate} onChange={(e) => setForm({ ...form, billDate: e.target.value })} className={fi} />
        </Field>
        <Field label="Due date">
          <Input type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} className={fi} />
        </Field>
        <Field label="Sales tax on the bill (PKR)">
          <MoneyInput value={centsOf(form.taxPkr)} onChange={(c) => setForm({ ...form, taxPkr: pkrOf(c) })} placeholder="0" className={fi} />
        </Field>
        <Field label="Tax charged by">
          <Select value={form.taxAuthority} onChange={(e) => setForm({ ...form, taxAuthority: e.target.value })} className={fi}>
            <option value="">{`Supplier's usual (${authorityShort(supplierAuthority) || 'FBR'})`}</option>
            {TAX_AUTHORITIES.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
          </Select>
        </Field>
        <Field label="Withholding section">
          <Select value={form.whtSection} onChange={(e) => setForm({ ...form, whtSection: e.target.value })} className={fi}>
            <option value="">{`Supplier's usual (${whtLabel(supplierSection) || 's.153(1)(a) — goods'})`}</option>
            {WHT_SECTION_OPTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
          </Select>
        </Field>
        <Field label="Withholding tax (PKR) — deducted from the supplier">
          <MoneyInput value={centsOf(form.whtPkr ?? '')} onChange={(c) => setForm({ ...form, whtPkr: pkrOf(c) })} placeholder="0" className={fi} ariaLabel="Withholding tax" />
        </Field>
        <Field label="Notes">
          <Input enterKeyHint="next" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={fi} />
        </Field>
        <PendingFilesPicker ownerType="supplier_bill" label="Bill scan / documents" value={files} onChange={setFiles} />
      </div>
      {supplier && (
        <p className="text-xs text-s-muted">
          {supplier.filerStatus === 'non_filer' && 'This supplier is a non-filer, so income tax is withheld at the higher rate. '}
          {supplier.filerStatus === 'exempt' && `This supplier holds a withholding exemption${supplier.whtExemptCertNo ? ` (certificate ${supplier.whtExemptCertNo})` : ''}${supplier.whtExemptUntil ? ` until ${fmt(supplier.whtExemptUntil)}` : ''}; nothing is withheld while it is valid. `}
          {(!supplier.filerStatus || supplier.filerStatus === 'unknown') && 'This supplier’s filer status is not set, so the higher withholding rate applies. Set it under Suppliers → Edit. '}
          The tax authority decides which input-tax account the sales tax is claimed on; the withholding is worked out by the server from the section and the supplier’s status.
        </p>
      )}

      {/* Lines */}
      <div className="space-y-2">
        <p className="text-xs font-bold text-s-muted uppercase tracking-widest">Lines</p>
        <p className="text-xs text-s-muted">
          Goods that came in are billed against their delivery (or purchase order) — they clear Goods received not invoiced.
          Anything else is an expense line booked to the expense account you pick.
        </p>

        {lines.length === 0 && <p className="text-xs text-s-muted italic py-2">No lines yet. Fill from a delivery or a PO, or add an expense line.</p>}

        {lines.map((l, i) => (
          <div key={l.key} className="rounded-lg border border-s-border p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-bold uppercase tracking-wider text-s-muted">
                Line {i + 1} · {l.kind === 'stock' ? 'Stock item' : 'Expense'}
              </span>
              <LinkButton tone="danger" type="button" onClick={() => setLines(lines.filter((x) => x.key !== l.key))} aria-label={`Remove line ${i + 1}`}>Remove</LinkButton>
            </div>

            {l.kind === 'stock' ? (
              <>
                <p className="text-sm font-semibold text-s-text">{l.description}</p>
                <p className="text-xs text-s-muted">
                  {l.source}{l.maxQty != null ? ` · ${Math.round(l.maxQty * 1000) / 1000} ${l.unit} still to bill` : ''}
                </p>
              </>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Input placeholder="Description *" aria-label={`Line ${i + 1} description`} enterKeyHint="next" value={l.description} onChange={(e) => patchLine(l.key, { description: e.target.value })} className={fi} />
                {chartHidden || expenseAccounts.length === 0 ? (
                  <Input placeholder="Expense account code *" inputMode="numeric" maxLength={4} value={l.expenseAccountCode}
                    onChange={(e) => patchLine(l.key, { expenseAccountCode: e.target.value.replace(/\D/g, '') })} className={fi} aria-label="Expense account code" />
                ) : (
                  <Select value={l.expenseAccountCode} onChange={(e) => patchLine(l.key, { expenseAccountCode: e.target.value })} className={fi} aria-label="Expense account">
                    <option value="">— expense account * —</option>
                    {expenseAccounts.map((a) => <option key={a.code} value={a.code}>{a.code} {a.name}</option>)}
                  </Select>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 sm:max-w-md">
              <FieldLabel>Quantity{l.unit ? ` (${l.unit})` : ''} *
                <NumberField decimals={3} min={0} enterKeyHint="next" value={numOf(l.quantity)} onValueChange={(v) => patchLine(l.key, { quantity: textOf(v) })} className={fi + ' mt-0.5'} />
              </FieldLabel>
              <FieldLabel>Unit cost (PKR) *
                <MoneyInput value={centsOf(l.unitCostPkr)} onChange={(cts) => patchLine(l.key, { unitCostPkr: pkrOf(cts) })} className={fi + ' mt-0.5'} />
              </FieldLabel>
            </div>

            {l.kind === 'expense' && looksEquipment(l) && (
              <div className="rounded-lg p-2.5 space-y-1.5" style={{ background: 'color-mix(in srgb, var(--erp-warning) 8%, transparent)', border: '1px solid color-mix(in srgb, var(--erp-warning) 30%, transparent)' }}>
                <CheckLabel className="flex items-start gap-2 text-xs text-s-text cursor-pointer">
                  <input type="checkbox" className="accent-accent mt-0.5" checked={l.notEquipment} onChange={(e) => patchLine(l.key, { notEquipment: e.target.checked })} />
                  <span>It is not equipment (“{matched}” matched). Finance or the CEO only.</span>
                </CheckLabel>
                {l.notEquipment && (
                  <Input aria-label="Why it is an expense" value={l.notEquipmentReason} onChange={(e) => patchLine(l.key, { notEquipmentReason: e.target.value })} maxLength={500}
                    placeholder="Why it is an expense (10 characters or more)" className={fi} />
                )}
              </div>
            )}
          </div>
        ))}

        <div className="flex flex-wrap gap-2 items-center">
          <Button variant="secondary" size="sm" type="button" disabled={!form.supplierId} onClick={() => { setPicker(picker === 'receipt' ? null : 'receipt'); setChosen({}) }}>
            Fill from receipt
          </Button>
          <Button variant="secondary" size="sm" type="button" disabled={!form.poId} onClick={() => { setPicker(picker === 'po' ? null : 'po'); setChosen({}) }}>
            Fill from PO
          </Button>
          <Button variant="secondary" size="sm" type="button" disabled={!form.supplierId} onClick={() => setLines([...lines, blankExpenseLine()])}>
            + Expense line
          </Button>
          {!form.supplierId && <span className="text-xs text-s-muted">Pick the supplier first.</span>}
        </div>

        {picker === 'receipt' && (
          <div className="rounded-lg border border-s-border p-3 space-y-2">
            <p className="text-xs font-bold text-s-text">Delivered and not billed yet</p>
            {unbilledLoading && <p className="text-xs text-s-muted">Loading…</p>}
            {!unbilledLoading && unbilled.length === 0 && (
              <p className="text-xs text-s-muted">
                Nothing from this supplier is waiting for a bill. Receive the goods first on{' '}
                <Link href="/procurement/receiving" className="text-primary-ink hover:underline">Receiving</Link>, or bill a purchase order line before it arrives with Fill from PO.
              </p>
            )}
            {unbilled.map((u) => {
              const taken = used.has(u.receiptLineId)
              return (
                <CheckLabel key={u.receiptLineId} className={`flex items-start gap-2 text-xs ${taken ? 'opacity-50' : 'cursor-pointer'}`}>
                  <input type="checkbox" className="accent-accent mt-0.5" disabled={taken || !u.inventoryItemId} checked={!!chosen[u.receiptLineId] && !taken}
                    onChange={(e) => setChosen({ ...chosen, [u.receiptLineId]: e.target.checked })} />
                  <span className="text-s-text">
                    <span className="font-semibold">{u.description}</span>
                    <span className="text-s-muted"> · {fmt(u.receivedAt)} · {Math.round(u.openQty * 1000) / 1000} {u.unit} open · PKR {(u.unitCostCents / 100).toLocaleString('en-PK', { maximumFractionDigits: 3 })} each{taken ? ' · already on this bill' : ''}</span>
                  </span>
                </CheckLabel>
              )
            })}
            {unbilled.length > 0 && (
              <Button size="sm" type="button" onClick={addReceiptLines} disabled={!unbilled.some((u) => chosen[u.receiptLineId])}>Add selected</Button>
            )}
          </div>
        )}

        {picker === 'po' && (
          <div className="rounded-lg border border-s-border p-3 space-y-2">
            <p className="text-xs font-bold text-s-text">Lines of {poDetail?.reference ?? 'the purchase order'}</p>
            <p className="text-xs text-s-muted">
              The PO line is billed at the quantity you enter: goods already received are matched to their delivery, the rest waits as billed before arrival.
              Lower the quantity if part was billed already.
            </p>
            {(poDetail?.lines ?? []).length === 0 && <p className="text-xs text-s-muted">Loading the PO…</p>}
            {(poDetail?.lines ?? []).map((pl) => {
              const taken = usedPo.has(pl.id)
              return (
                <CheckLabel key={pl.id} className={`flex items-start gap-2 text-xs ${taken ? 'opacity-50' : 'cursor-pointer'}`}>
                  <input type="checkbox" className="accent-accent mt-0.5" disabled={taken} checked={!!chosen[pl.id] && !taken}
                    onChange={(e) => setChosen({ ...chosen, [pl.id]: e.target.checked })} />
                  <span className="text-s-text">
                    <span className="font-semibold">{pl.inventoryItem?.name ?? 'Item'}</span>
                    <span className="text-s-muted"> · ordered {pl.quantityOrdered} {pl.inventoryItem?.unit ?? ''} · received {pl.quantityReceived} · PKR {(pl.unitCostCents / 100).toLocaleString('en-PK', { maximumFractionDigits: 3 })} each{taken ? ' · already on this bill' : ''}</span>
                  </span>
                </CheckLabel>
              )
            })}
            {(poDetail?.lines ?? []).length > 0 && (
              <Button size="sm" type="button" onClick={addPoLines} disabled={!(poDetail?.lines ?? []).some((pl) => chosen[pl.id])}>Add selected</Button>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-s-border">
        <p className="text-sm text-s-text">
          Subtotal <span className="font-bold">{fmtPkrWhole(subtotalCents)}</span>
          {taxCents > 0 && <> · tax {fmtPkrWhole(taxCents)} · total <span className="font-bold">{fmtPkrWhole(subtotalCents + taxCents)}</span></>}
          {centsOf(form.whtPkr ?? '') > 0 && <> · withheld {fmtPkrWhole(centsOf(form.whtPkr ?? ''))} · payable to the supplier <span className="font-bold">{fmtPkrWhole(subtotalCents + taxCents - centsOf(form.whtPkr ?? ''))}</span></>}
        </p>
        <div className="flex gap-2">
          <Button type="submit" disabled={mut.isPending}>
            {mut.isPending ? 'Saving…' : 'Save Bill'}
          </Button>
          <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
        </div>
      </div>
      {tried && problem && <p role="alert" className="text-xs text-s-red">{problem}</p>}
      {mut.isError && (
        <div role="alert" className="text-xs text-s-red space-y-1">
          <p>{errText(mut.error)}</p>
          {equipmentRefusal && err.code === 'USE_CAPEX' && canOpenCapex && (
            <p><Link href="/finance/capex?quickBuy=1" className="text-primary-ink hover:underline">Buy it through CapEx → Quick buy</Link></p>
          )}
        </div>
      )}
    </form>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// PAYMENTS TAB
// ══════════════════════════════════════════════════════════════════════════════

function PaymentsTab({ qc, prefill }: { qc: ReturnType<typeof useQueryClient>; prefill?: Prefill | null }) {
  const [showCreate, setShowCreate] = useState(false)
  const [formPrefill, setFormPrefill] = useState<Prefill | null>(null)
  useEffect(() => { if (prefill) { setFormPrefill(prefill); setShowCreate(true) } }, [prefill])
  const [allocateId, setAllocateId] = useState<string | null>(null)
  const [unapplyId, setUnapplyId] = useState<string | null>(null)
  const [voidId, setVoidId] = useState<string | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidTried, setVoidTried] = useState(false)

  const { data: payments = [], isLoading } = useQuery({
    queryKey: ['procurement', 'payments'],
    queryFn: () => api.get<SupplierPayment[]>('/procurement/payments'),
  })

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['procurement'] })
    void qc.invalidateQueries({ queryKey: ['ap-aging'] })
  }

  const unapplyMut = useMutation({
    mutationFn: ({ id, billId }: { id: string; billId: string }) => api.post(`/procurement/payments/${id}/unapply`, { billId }),
    onSuccess: refresh,
  })
  const voidMut = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => api.post(`/procurement/payments/${id}/void`, { reason }),
    onSuccess: () => { refresh(); setVoidId(null); setVoidReason(''); setVoidTried(false) },
  })
  const unapplying = unapplyId ? payments.find((p) => p.id === unapplyId) : null

  return (
    <div className="p-6 space-y-4">
      <div className="flex justify-end">
        <Button type="submit" onClick={() => setShowCreate(true)}>
          + Record Payment
        </Button>
      </div>

      {showCreate && <CreatePaymentForm qc={qc} prefill={formPrefill} onClose={() => { setShowCreate(false); setFormPrefill(null) }} />}

      {isLoading ? (
        <p className="text-s-muted text-sm py-8 text-center">Loading…</p>
      ) : payments.length === 0 ? (
        <EmptyState icon="" title="No payments" sub="Record supplier payments here" />
      ) : (
        <div className="rounded-xl border border-s-border overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-s-border bg-s-surface/40">
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Date</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Supplier</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Paid from</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Ref</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Classification</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Amount</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Unallocated</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => {
                const isVoid = !!p.voidedAt
                const unallocated = isVoid ? 0 : p.amountCents - p.appliedCents
                return (
                  <tr key={p.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30">
                    <td className="px-4 py-3 text-s-muted">{fmt(p.paymentDate)}</td>
                    <td className="px-4 py-3 text-s-text font-medium">
                      {p.supplier?.name ?? '—'}
                      {p.applications && p.applications.length > 0 && (
                        <p className="text-xs text-s-muted font-normal">Bills: {p.applications.map((a) => a.bill?.billNumber ?? '—').join(', ')}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-s-muted hidden md:table-cell">
                      {methodLabel(p.method)}
                      {p.bankAccount && <p className="text-xs">{p.bankAccount.name}{p.bankAccount.accountCode ? ` (${p.bankAccount.accountCode})` : ''}</p>}
                    </td>
                    <td className="px-4 py-3 text-s-muted font-mono text-xs hidden md:table-cell">{p.reference ?? '—'}</td>
                    <td className="px-4 py-3 hidden md:table-cell"><ClassificationChip value={p.classification} /></td>
                    <td className={`px-4 py-3 font-semibold text-right ${isVoid ? 'text-s-muted line-through' : 'text-s-text'}`}>{fmtPkrWhole(p.amountCents)}</td>
                    <td className={`px-4 py-3 text-right font-semibold ${unallocated > 0 ? 'text-s-amber' : 'text-s-muted'}`}>
                      {fmtPkrWhole(unallocated)}
                    </td>
                    <td className="px-4 py-3">
                      {isVoid ? (
                        <span title={p.voidReason ?? undefined}><Badge status="void" /></span>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {unallocated > 0 && (
                            <LinkButton type="button" onClick={() => setAllocateId(p.id)}>Allocate</LinkButton>
                          )}
                          {p.appliedCents > 0 && (
                            <LinkButton type="button" onClick={() => setUnapplyId(p.id)}>Unapply</LinkButton>
                          )}
                          {p.appliedCents === 0 && (
                            <LinkButton tone="danger" type="button" onClick={() => { setVoidId(p.id); setVoidReason('') }}>Void</LinkButton>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {allocateId && <AllocateModal paymentId={allocateId} supplierId={payments.find((p) => p.id === allocateId)?.supplierId ?? ''} qc={qc} onClose={() => setAllocateId(null)} />}

      {unapplying && (
        <UnapplyList
          title={`Unapply payment of ${fmtPkrWhole(unapplying.amountCents)}`}
          rows={(unapplying.applications ?? []).map((a) => ({ billId: a.billId, billNumber: a.bill?.billNumber ?? a.billId.slice(-8), amountCents: a.amountAppliedCents }))}
          pending={unapplyMut.isPending} error={unapplyMut.error}
          onUnapply={(billId) => unapplyMut.mutate({ id: unapplying.id, billId })}
          onClose={() => { setUnapplyId(null); unapplyMut.reset() }}
        />
      )}

      {voidId && (
        <Modal title="Void payment" onClose={() => { setVoidId(null); setVoidReason(''); setVoidTried(false); voidMut.reset() }} dirty={voidReason !== ''}>
          <form noValidate className="space-y-4" onSubmit={(e) => {
            e.preventDefault()
            setVoidTried(true)
            if (!voidReason.trim() || voidMut.isPending) return
            voidMut.mutate({ id: voidId, reason: voidReason.trim() })
          }}>
            <p className="text-xs text-s-muted">For a bounced cheque or a payment recorded by mistake. Its ledger entry is reversed today. Cash paid out of petty cash or a till can&apos;t be voided here.</p>
            <Field label="Reason" required error={voidTried && !voidReason.trim() ? 'Say why this payment is being voided.' : null}>
              <Input required value={voidReason} onChange={(e) => setVoidReason(e.target.value)} className={fi} autoFocus placeholder="e.g. cheque bounced" />
            </Field>
            {voidMut.error && <p role="alert" className="text-xs text-s-red">{errText(voidMut.error)}</p>}
            <div className="flex gap-2">
              <Button variant="danger" type="submit" disabled={voidMut.isPending}>
                Void
              </Button>
              <Button variant="secondary" type="button" onClick={() => { setVoidId(null); setVoidReason(''); setVoidTried(false); voidMut.reset() }}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}

function CreatePaymentForm({ qc, onClose, prefill }: { qc: ReturnType<typeof useQueryClient>; onClose: () => void; prefill?: Prefill | null }) {
  const { data: suppliers = [] } = useQuery({ queryKey: ['procurement', 'suppliers'], queryFn: () => api.get<Supplier[]>('/procurement/suppliers') })
  const servdPick = useServdSupplierPick({ ownIds: suppliers.map((x) => x.id), onOpened: (sp) => setForm((f) => ({ ...f, supplierId: sp.id, bankAccountId: '' })) })

  // Recovered payment: supplier, amount, method, bank account and memo. The
  // reference # is typed again and the allocations are made afresh.
  const [form, setForm] = useState(() => {
    const amt = pNum(prefill ?? null, 'amountCents')
    return {
      supplierId: pStr(prefill ?? null, 'supplierId') ?? '', paymentDate: '',
      method: pStr(prefill ?? null, 'method') ?? 'bank_transfer',
      bankAccountId: pStr(prefill ?? null, 'bankAccountId') ?? '', reference: '',
      amountCents: amt != null ? String(amt / 100) : '', notes: pStr(prefill ?? null, 'notes', 'memo') ?? '',
    }
  })
  // The bank list is the SUPPLIER's company's (the server checks the same).
  const supplierTenant = suppliers.find((s) => s.id === form.supplierId)?.tenantId ?? null
  const usesBank = form.method !== 'cash'
  // Internal payment classification (2026-10-20): required, a reporting label only.
  const [cls, setCls] = useState<PaymentClassificationValue>(EMPTY_PAYMENT_CLASSIFICATION)
  // Unsaved typing survives Back / refresh (lib/formDraft.ts). Cleared on save. Off for a Trash recovery.
  const draft = useFormDraft(
    prefill ? null : 'supplier-payment:new',
    { form, cls },
    (d) => { if (d.form) setForm({ ...d.form }); setCls(d.cls ? { ...EMPTY_PAYMENT_CLASSIFICATION, ...d.cls } : EMPTY_PAYMENT_CLASSIFICATION) },
    { isEmpty: (d) => !d.form.supplierId && !d.form.paymentDate && !d.form.reference.trim() && !d.form.amountCents && !d.form.notes.trim() },
  )

  const mut = useMutation({
    mutationFn: () => api.post('/procurement/payments', {
      supplierId: form.supplierId, paymentDate: form.paymentDate,
      method: form.method, reference: form.reference || null,
      bankAccountId: usesBank && form.bankAccountId ? form.bankAccountId : null,
      amountCents: rupeesToPaisa(form.amountCents),
      notes: form.notes || null,
      ...paymentClassificationBody(cls),
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['procurement'] })
      void qc.invalidateQueries({ queryKey: ['ap-aging'] })
      draft.clear()
      onClose()
    },
  })

  const [tried, setTried] = useState(false)
  const walletMissing = form.method === 'wallet' && !form.bankAccountId
  const problem = !form.supplierId ? 'Choose the supplier.'
    : !form.paymentDate ? 'Pick the payment date.'
    : !(Number(form.amountCents) > 0) ? 'Enter the amount paid.'
    : walletMissing ? 'Choose the wallet account the payment came from.'
    : paymentClassificationError(cls)

  return (
    <form noValidate className="rounded-xl border border-primary bg-s-surface p-5 space-y-4"
      onSubmit={(e) => { e.preventDefault(); setTried(true); if (!problem && !mut.isPending) mut.mutate() }}>
      <div className="flex items-center justify-between">
        <p className="font-bold text-s-text">Record Payment</p>
        <LinkButton tone="muted" type="button" onClick={onClose} aria-label="Close"><FIcon name="x" size={14} /></LinkButton>
      </div>
      <DraftNotice draft={draft} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
        <Field label="Supplier" required error={tried && !form.supplierId ? 'Choose the supplier.' : null}>
          <Select value={form.supplierId} onChange={(e) => { if (!servdPick.pick(e.target.value)) setForm({ ...form, supplierId: e.target.value, bankAccountId: '' }) }} className={fi}>
            <option value="">Select</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            {servdPick.options}
          </Select>
        </Field>
        {servdPick.note}
        </div>
        <Field label="Date" required error={tried && !form.paymentDate ? 'Pick the payment date.' : null}>
          <Input type="date" value={form.paymentDate} onChange={(e) => setForm({ ...form, paymentDate: e.target.value })} className={fi} />
        </Field>
        <Field label="Method" required>
          <Select value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value, bankAccountId: '' })} className={fi}>
            {PAYMENT_METHODS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </Select>
        </Field>
        {usesBank && form.supplierId && (
          <div>
            <BankAccountSelect
              id="supplier-payment-bank"
              label={form.method === 'wallet' ? 'Wallet account *' : 'Paid from'}
              tenantId={supplierTenant}
              value={form.bankAccountId}
              onChange={(bankAccountId) => setForm({ ...form, bankAccountId })}
              className={fi}
            />
            {form.method === 'wallet' && (
              <p className="text-xs text-s-muted mt-1">A JazzCash / Easypaisa wallet is its own account — add it under Configuration → Bank accounts.</p>
            )}
          </div>
        )}
        <Field label="Reference">
          <Input enterKeyHint="next" value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} placeholder={form.method === 'cheque' ? 'Cheque no.' : 'Bank reference'} className={fi} />
        </Field>
        <Field label="Amount (PKR)" required error={tried && !(Number(form.amountCents) > 0) ? 'Enter the amount paid.' : null}>
          <MoneyInput value={centsOf(form.amountCents)} onChange={(cts) => setForm({ ...form, amountCents: pkrOf(cts) })} placeholder="50000" className={fi} />
        </Field>
        <Field label="Notes">
          <Input enterKeyHint="done" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={fi} />
        </Field>
      </div>
      <PaymentClassificationFields value={cls} onChange={setCls} compact />
      <div className="flex gap-2 pt-2 border-t border-s-border">
        <Button type="submit" disabled={mut.isPending}>
          {mut.isPending ? 'Saving…' : 'Record Payment'}
        </Button>
        <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
      </div>
      {tried && problem && <p role="alert" className="text-xs text-s-red">{problem}</p>}
      {mut.isError && <p role="alert" className="text-xs text-s-red">{errText(mut.error)}</p>}
    </form>
  )
}

function AllocateModal({ paymentId, supplierId, qc, onClose }: { paymentId: string; supplierId: string; qc: ReturnType<typeof useQueryClient>; onClose: () => void }) {
  // This supplier's bills that still owe something (open or part-paid).
  const { data: bills = [] } = useQuery({
    queryKey: ['procurement', 'bills', 'supplier', supplierId],
    queryFn: () => api.get<Bill[]>(`/procurement/bills?supplierId=${supplierId}`),
    enabled: !!supplierId,
  })
  const owing = bills.filter((b) => b.status !== 'void' && billDue(b) > 0)

  const [allocations, setAllocations] = useState<Record<string, string>>({})

  const mut = useMutation({
    mutationFn: () => {
      const applications = Object.entries(allocations)
        .filter(([, v]) => v && Number(v) > 0)
        .map(([billId, v]) => ({ billId, amountAppliedCents: rupeesToPaisa(v) }))
      return api.post(`/procurement/payments/${paymentId}/allocate`, { applications })
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['procurement'] })
      void qc.invalidateQueries({ queryKey: ['ap-aging'] })
      onClose()
    },
  })

  const entered = Object.values(allocations).some((v) => v && Number(v) > 0)
  return (
    <Modal title="Allocate to Bills" onClose={onClose} dirty={entered}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (entered && !mut.isPending) mut.mutate() }}>
        <div className="space-y-2 max-h-64 overflow-y-auto">
          {owing.map((b) => (
            <div key={b.id} className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className="text-sm text-s-text font-medium">{b.billNumber}</p>
                <p className="text-xs text-s-muted">Outstanding: {fmtPkrWhole(billDue(b))}</p>
              </div>
              <MoneyInput placeholder="Amount (PKR)" ariaLabel={`Amount to allocate to bill ${b.billNumber}`}
                className="w-32 rounded-lg bg-s-bg border border-s-border px-2 py-1.5 text-sm text-s-text focus:border-primary focus:outline-none"
                value={centsOf(allocations[b.id] ?? '')}
                onChange={(cts) => setAllocations({ ...allocations, [b.id]: pkrOf(cts) })} />
            </div>
          ))}
          {owing.length === 0 && (
            <p className="text-s-muted text-sm">No open bills to allocate to.</p>
          )}
        </div>
        {mut.isError && <p role="alert" className="text-xs text-s-red">{errText(mut.error)}</p>}
        <div className="flex gap-2 pt-2">
          <Button type="submit" disabled={mut.isPending || !entered}>
            {mut.isPending ? 'Applying…' : 'Apply allocations'}
          </Button>
          <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
        </div>
        {!entered && owing.length > 0 && <p className="text-xs text-s-muted">Type the amount to put against at least one bill.</p>}
      </form>
    </Modal>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// SUPPLIERS TAB
// ══════════════════════════════════════════════════════════════════════════════

function SuppliersTab({ qc }: { qc: ReturnType<typeof useQueryClient> }) {
  const [showCreate, setShowCreate] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [statementId, setStatementId] = useState<string | null>(null)

  const { data: suppliers = [], isLoading } = useQuery({
    queryKey: ['procurement', 'suppliers'],
    queryFn: () => api.get<Supplier[]>('/procurement/suppliers'),
  })

  const { data: statement } = useQuery({
    queryKey: ['procurement', 'statement', statementId],
    queryFn: () => api.get<{ supplier: Supplier; outstanding: number; openingUnpostedCents?: number; bills: Bill[]; creditNotes?: Bill[]; payments: SupplierPayment[] }>(`/procurement/suppliers/${statementId}/statement`),
    enabled: !!statementId,
  })

  const editing = editId ? suppliers.find((s) => s.id === editId) : null

  return (
    <div className="p-6 space-y-4">
      <div className="flex justify-end">
        <Button type="submit" onClick={() => setShowCreate(true)}>
          + Add Supplier
        </Button>
      </div>

      {(showCreate || editing) && (
        <SupplierForm
          qc={qc} supplier={editing ?? null}
          onClose={() => { setShowCreate(false); setEditId(null) }}
        />
      )}

      {isLoading ? (
        <p className="text-s-muted text-sm py-8 text-center">Loading…</p>
      ) : suppliers.length === 0 ? (
        <EmptyState icon="" title="No suppliers" sub="Add your first supplier to start ordering" />
      ) : (
        <div className="rounded-xl border border-s-border overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-s-border bg-s-surface/40">
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Name</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Contact</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">POs</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Bills</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Terms</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {suppliers.map((s) => (
                <tr key={s.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30">
                  <td className="px-4 py-3">
                    <p className="text-s-text font-semibold">{s.name}</p>
                    {s.taxId && <p className="text-xs text-s-muted">TIN: {s.taxId}</p>}
                  </td>
                  <td className="px-4 py-3 text-s-muted hidden md:table-cell">
                    {s.phone && <p className="text-xs">{s.phone}</p>}
                    {s.email && <p className="text-xs">{s.email}</p>}
                  </td>
                  <td className="px-4 py-3 text-s-muted text-right hidden md:table-cell">{s._count?.purchaseOrders ?? 0}</td>
                  <td className="px-4 py-3 text-s-muted text-right hidden md:table-cell">{s._count?.bills ?? 0}</td>
                  <td className="px-4 py-3 text-s-muted text-right">{s.paymentTermsDays}d</td>
                  <td className="px-4 py-3">
                    <div className="flex gap-2">
                      <LinkButton type="button" onClick={() => setEditId(s.id)}>Edit</LinkButton>
                      <LinkButton type="button" onClick={() => setStatementId(statementId === s.id ? null : s.id)}>Statement</LinkButton>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}

      {/* Statement panel */}
      {statement && statementId && (
        <div className="rounded-xl border border-s-border bg-s-surface p-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="font-bold text-s-text">{statement.supplier.name} — Statement</p>
            <span className="ml-auto mr-2">
              <ExportMenu className="rounded-lg border border-s-border px-3 py-1 text-xs font-semibold text-s-muted hover:text-s-text"
                path={`/procurement/suppliers/${statementId}/statement`} filename={`supplier-statement-${statement.supplier.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`} />
            </span>
            <LinkButton tone="muted" type="button" onClick={() => setStatementId(null)} aria-label="Close statement"><FIcon name="x" size={14} /></LinkButton>
          </div>
          <div className="flex flex-wrap gap-6">
            <div>
              <p className="text-xs text-s-muted">Outstanding balance</p>
              <p className={`text-xl font-black ${statement.outstanding > 0 ? 'text-s-red' : 'text-success'}`}>{fmtPkrWhole(statement.outstanding)}</p>
            </div>
            <div>
              <p className="text-xs text-s-muted">Opening balance (included above)</p>
              <p className="text-sm font-semibold text-s-text">{fmtPkrWhole(statement.supplier.openingBalanceCents)}</p>
              {(statement.openingUnpostedCents ?? 0) !== 0 && (
                <p className="text-xs text-s-amber">{fmtPkrWhole(statement.openingUnpostedCents ?? 0)} not yet posted to the ledger, so not in the balance</p>
              )}
            </div>
          </div>
          <div className="grid md:grid-cols-3 gap-4">
            <div>
              <p className="text-xs font-bold text-s-muted uppercase tracking-widest mb-2">Bills</p>
              <div className="space-y-1">
                {statement.bills.slice(0, 5).map((b) => (
                  <div key={b.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-s-muted font-mono">{b.billNumber}</span>
                    <span className="text-s-text">{fmtPkrWhole(b.totalCents)}</span>
                    <Badge status={b.status} />
                  </div>
                ))}
              </div>
            </div>
            <div>
              <p className="text-xs font-bold text-s-muted uppercase tracking-widest mb-2">Credit notes</p>
              <div className="space-y-1">
                {(statement.creditNotes ?? []).slice(0, 5).map((cn) => (
                  <div key={cn.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-s-muted font-mono" title={cn.originalBill ? `Against bill ${cn.originalBill.billNumber}` : undefined}>{cn.billNumber}</span>
                    <span className={cn.status === 'void' ? 'text-s-muted line-through' : 'text-success'}>{fmtPkrWhole(-cn.totalCents)}</span>
                    <Badge status={cn.status} />
                  </div>
                ))}
                {(statement.creditNotes ?? []).length === 0 && <p className="text-xs text-s-muted">None</p>}
              </div>
            </div>
            <div>
              <p className="text-xs font-bold text-s-muted uppercase tracking-widest mb-2">Payments</p>
              <div className="space-y-1">
                {statement.payments.slice(0, 5).map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-s-muted">{fmt(p.paymentDate)}</span>
                    <span className="text-s-text">{p.bankAccount?.name ?? methodLabel(p.method)}</span>
                    <ClassificationChip value={p.classification} />
                    <span className={p.voidedAt ? 'text-s-muted line-through' : 'text-success font-semibold'}>{fmtPkrWhole(p.amountCents)}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function SupplierForm({ qc, supplier, onClose }: { qc: ReturnType<typeof useQueryClient>; supplier: Supplier | null; onClose: () => void }) {
  // Tenant scoping for the create path. In portfolio view we force the
  // operator to pick a company before the supplier is saved; single-tenant
  // view defaults to the only / current tenant. Same coherent pattern as
  // /workforce Add Staff. `useViewAllTenants` is the global hook that tells
  // us whether portfolio mode is on.
  const viewAll = useViewAllTenants()
  const { data: tenants = [] } = useQuery<Array<{ id: string; name: string; slug: string }>>({
    queryKey: ['my-tenants'],
    queryFn:  () => api.get('/tenants/mine'),
    staleTime: 5 * 60_000,
  })

  const [form, setForm] = useState({
    name: supplier?.name ?? '', phone: supplier?.phone ?? '', email: supplier?.email ?? '',
    address: supplier?.address ?? '', taxId: supplier?.taxId ?? '', notes: supplier?.notes ?? '',
    paymentTermsDays: String(supplier?.paymentTermsDays ?? 30), leadTimeDays: String(supplier?.leadTimeDays ?? ''),
    openingBalanceCents: String(supplier?.openingBalanceCents ? supplier.openingBalanceCents / 100 : ''),
    openingBalanceDate: supplier?.openingBalanceDate ? supplier.openingBalanceDate.slice(0, 10) : '',
    // Tax profile
    filerStatus: supplier?.filerStatus ?? 'unknown',
    whtExemptCertNo: supplier?.whtExemptCertNo ?? '',
    whtExemptUntil: supplier?.whtExemptUntil ? pktDate(supplier.whtExemptUntil) : '',
    defaultTaxAuthority: supplier?.defaultTaxAuthority ?? '',
    defaultWhtSection: supplier?.defaultWhtSection ?? '',
    // Tenant chosen by the operator. Edit path locks to the existing tenantId
    // (transfer happens via the Monitor edit drawer's Company dropdown).
    tenantId: supplier?.tenantId ?? (viewAll ? '' : (tenants[0]?.id ?? '')),
  })
  // Once tenants resolve, default-pick the first one in single-tenant mode so
  // the user doesn't see an empty dropdown on a fresh form.
  useEffect(() => {
    if (!viewAll && !form.tenantId && tenants[0]) {
      setForm((f) => ({ ...f, tenantId: tenants[0]!.id }))
    }
  }, [tenants, viewAll, form.tenantId])

  const [err, setErr] = useState<string | null>(null)

  // Unsaved typing survives Back / refresh (lib/formDraft.ts). Cleared on save.
  const draft = useFormDraft(
    supplier ? `supplier:${supplier.id}` : 'supplier:new',
    { form },
    (d) => { if (d.form) setForm((f) => ({ ...f, ...d.form })) },
    { isEmpty: (d) => !supplier && !d.form.name.trim() && !d.form.phone.trim() && !d.form.email.trim() && !d.form.address.trim()
      && !d.form.taxId.trim() && !d.form.notes.trim() && !d.form.leadTimeDays && !d.form.openingBalanceCents && !d.form.openingBalanceDate },
  )

  const mut = useMutation({
    mutationFn: () => {
      const data = {
        name: form.name, phone: form.phone || undefined, email: form.email || undefined,
        address: form.address || undefined, taxId: form.taxId || undefined, notes: form.notes || undefined,
        paymentTermsDays: form.paymentTermsDays ? Number(form.paymentTermsDays) : undefined,
        leadTimeDays: form.leadTimeDays ? Number(form.leadTimeDays) : undefined,
        openingBalanceCents: form.openingBalanceCents ? Math.round(Number(form.openingBalanceCents) * 100) : 0,
        openingBalanceDate: form.openingBalanceDate || null,
        filerStatus: form.filerStatus,
        // The exemption certificate only exists for an exempt supplier.
        whtExemptCertNo: form.filerStatus === 'exempt' ? form.whtExemptCertNo.trim() || null : null,
        whtExemptUntil: form.filerStatus === 'exempt' ? form.whtExemptUntil || null : null,
        defaultTaxAuthority: form.defaultTaxAuthority || null,
        defaultWhtSection: form.defaultWhtSection || null,
        ...(viewAll && form.tenantId ? { tenantId: form.tenantId } : {}),
      }
      // Suppliers belong to servd (owner, 2026-12-09): added ONCE. Its account opens in the company in view; every
      // other company gets its own account the first time it uses the supplier — never a copy per company.
      if (supplier) return api.patch(`/procurement/suppliers/${supplier.id}`, data)
      return api.post('/procurement/suppliers', data, viewAll && form.tenantId ? { tenantId: form.tenantId } : undefined)
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['procurement', 'suppliers'] }); draft.clear(); onClose() },
    onError:   (e: unknown) => setErr(stockErrorText(e, 'Failed to save supplier')),
  })

  function submit() {
    setErr(null)
    if (!form.name.trim()) return setErr('Supplier name is required.')
    if (!supplier && viewAll && !form.tenantId && tenants.length > 1) return setErr('Pick the company whose account opens first.')
    mut.mutate()
  }

  return (
    <form noValidate className="rounded-xl border border-primary bg-s-surface p-5 space-y-4"
      onSubmit={(e) => { e.preventDefault(); if (!mut.isPending) submit() }}>
      <div className="flex items-center justify-between">
        <p className="font-bold text-s-text">{supplier ? 'Edit Supplier' : 'New Supplier'}</p>
        <LinkButton tone="muted" type="button" onClick={onClose} aria-label="Close"><FIcon name="x" size={14} /></LinkButton>
      </div>
      <DraftNotice draft={draft} />
      <p className="text-xs text-s-muted">Name, phone, email, address, NTN and filer status are shared across servd — add it once and every company can use it. Balances, bills, payments and terms stay with each company; a company&rsquo;s account opens by itself the first time it uses the supplier.</p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Field label="Name" required error={err === 'Supplier name is required.' ? err : null}>
          <Input required enterKeyHint="next" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={fi} autoFocus />
        </Field>
        {/* Only in the all-companies view: whose account opens now (opening balance and terms below are that company's). */}
        {!supplier && viewAll && tenants.length > 1 && (
          <Field label="Opening balance & terms are for" required>
            <Select value={form.tenantId} onChange={(e) => setForm({ ...form, tenantId: e.target.value })} className={fi}>
              <option value="">Pick a company…</option>
              {tenants.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Phone">
          <Input type="tel" inputMode="tel" enterKeyHint="next" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className={fi} />
        </Field>
        <Field label="Email">
          <Input type="email" inputMode="email" enterKeyHint="next" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className={fi} />
        </Field>
        <Field label="Address">
          <Input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className={fi} />
        </Field>
        <Field label="Tax ID / NTN">
          <Input value={form.taxId} onChange={(e) => setForm({ ...form, taxId: e.target.value })} className={fi} />
        </Field>
        <Field label="Payment terms (days)">
          <NumberField min={0} max={365} enterKeyHint="next" value={numOf(form.paymentTermsDays)} onValueChange={(v) => setForm({ ...form, paymentTermsDays: textOf(v) })} className={fi} />
        </Field>
        <Field label="Lead time (days)">
          <NumberField min={0} max={365} enterKeyHint="next" value={numOf(form.leadTimeDays)} onValueChange={(v) => setForm({ ...form, leadTimeDays: textOf(v) })} className={fi} />
        </Field>
        <Field label="Opening balance (PKR)">
          <MoneyInput allowNegative value={centsOf(form.openingBalanceCents)} onChange={(cts) => setForm({ ...form, openingBalanceCents: cts ? String(cts / 100) : '' })} placeholder="0" className={fi} />
        </Field>
        <Field label="Opening balance as at">
          <Input type="date" value={form.openingBalanceDate} onChange={(e) => setForm({ ...form, openingBalanceDate: e.target.value })}
            aria-describedby="opening-date-hint" className={fi} />
        </Field>
        <p id="opening-date-hint" className="col-span-2 sm:col-span-3 text-xs text-s-muted -mt-1">
          The day the opening balance is brought forward at (your go-live with this supplier) — it is booked on that day. Empty = the day the supplier was added.
        </p>
        <Field label="Notes">
          <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={fi} />
        </Field>
      </div>

      {/* Tax block — how this supplier's bills are taxed and withheld on. */}
      <div className="rounded-lg border border-s-border p-3 space-y-3">
        <p className="text-xs font-bold text-s-muted uppercase tracking-widest">Tax</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Filer status">
            <Select value={form.filerStatus} onChange={(e) => setForm({ ...form, filerStatus: e.target.value as typeof form.filerStatus })} className={fi}>
              <option value="filer">Filer (active taxpayer)</option>
              <option value="non_filer">Non-filer (higher withholding)</option>
              <option value="exempt">Exempt (holds a certificate)</option>
              <option value="unknown">Not known yet (higher withholding)</option>
            </Select>
          </Field>
          <Field label="Sales tax usually charged by">
            <Select value={form.defaultTaxAuthority} onChange={(e) => setForm({ ...form, defaultTaxAuthority: e.target.value })} className={fi}>
              <option value="">FBR (default)</option>
              {TAX_AUTHORITIES.map((a) => <option key={a.key} value={a.key}>{a.label}</option>)}
            </Select>
          </Field>
          <Field label="Usual withholding section">
            <Select value={form.defaultWhtSection} onChange={(e) => setForm({ ...form, defaultWhtSection: e.target.value })} className={fi}>
              <option value="">s.153(1)(a) — goods (default)</option>
              {WHT_SECTION_OPTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </Select>
          </Field>
          {form.filerStatus === 'exempt' && (
            <>
              <Field label="Exemption certificate no.">
                <Input value={form.whtExemptCertNo} onChange={(e) => setForm({ ...form, whtExemptCertNo: e.target.value })} maxLength={100} className={fi} />
              </Field>
              <Field label="Certificate valid until">
                <Input type="date" value={form.whtExemptUntil} onChange={(e) => setForm({ ...form, whtExemptUntil: e.target.value })} className={fi} />
              </Field>
            </>
          )}
        </div>
        <p className="text-xs text-s-muted">
          The filer status sets the withholding rate on this supplier&rsquo;s bills. An exempt supplier is not withheld from while the certificate is valid
          {form.filerStatus === 'exempt' && !form.whtExemptUntil ? ' — enter the date it runs to, or it will not count' : ''}.
          The authority and section are the defaults a new bill starts with; each bill can change them.
        </p>
      </div>
      {err && <p role="alert" className="text-xs font-bold text-s-red pt-1">{err}</p>}
      <div className="flex gap-2 pt-2 border-t border-s-border">
        <Button type="submit" disabled={mut.isPending}>
          {mut.isPending ? 'Saving…' : supplier ? 'Update' : 'Add Supplier'}
        </Button>
        <Button variant="secondary" type="button" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// AGING TAB
// ══════════════════════════════════════════════════════════════════════════════

// The one AP aging (GET /procurement/ap-aging) — the same view as the
// Accounting AP aging page. This tab used to read GET /procurement/aging, an
// object it treated as an array, so it crashed.
function AgingTab() {
  return (
    <div className="p-6">
      <ApAging />
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// REORDER TAB
// ══════════════════════════════════════════════════════════════════════════════

// GET /procurement/reorder returns items below par grouped by their supplier
// (service.ts reorderSuggestions — quantities already net of open POs). Each
// group drafts ONE purchase order through the normal PO form, so the
// company checks and the approval limit apply as for any PO. This tab used to
// expect a flat item list the API never sent: blank names, "NaN% below par".
function ReorderTab({ qc }: { qc: ReturnType<typeof useQueryClient> }) {
  const { data = [], isLoading, error } = useQuery({
    queryKey: ['procurement', 'reorder'],
    queryFn: () => api.get<ReorderGroup[]>('/procurement/reorder'),
  })
  const [draft, setDraft] = useState<PoDraft | null>(null)

  if (isLoading) return <div className="p-6"><p className="text-s-muted text-sm">Loading…</p></div>
  if (error) return <div className="p-6"><p className="text-s-red text-sm">{errText(error)}</p></div>
  if (data.length === 0) return <div className="p-6"><EmptyState icon="" title="All stocked up" sub="No items below their par level, counting what is already on order" /></div>

  const itemCount = data.reduce((s, g) => s + g.lines.length, 0)

  return (
    <div className="p-6 space-y-4">
      <div>
        <p className="font-bold text-s-text text-lg">Reorder Suggestions</p>
        <p className="text-sm text-s-muted">
          {itemCount} item{itemCount !== 1 ? 's' : ''} below par level, from {data.length} supplier{data.length !== 1 ? 's' : ''}. Quantities bring each item back to par after what is already on order.
        </p>
      </div>

      {draft && <CreatePoForm key={draft.supplierId} qc={qc} initial={draft} onClose={() => setDraft(null)} />}

      {data.map((g) => (
        <div key={g.supplierId ?? 'unassigned'} className="rounded-xl border border-s-border overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-s-surface/40 border-b border-s-border">
            <div>
              <p className="font-semibold text-s-text">{g.supplierName}</p>
              <p className="text-xs text-s-muted">
                {g.lines.length} item{g.lines.length !== 1 ? 's' : ''} · about {fmtPkrWhole(g.estimatedTotalCents)} at current cost
              </p>
            </div>
            {g.supplierId ? (
              <Button size="sm" type="submit"
                onClick={() => setDraft({
                  supplierId: g.supplierId!,
                  lines: g.lines.map((l) => ({
                    inventoryItemId: l.inventoryItemId,
                    quantityOrdered: String(l.suggestedQty),
                    unitCostCents: l.unitCostCents ? String(l.unitCostCents / 100) : '',
                    notes: '',
                  })),
                })}>
                Draft PO
              </Button>
            ) : (
              <p className="text-xs text-s-amber max-w-xs">These items have no supplier of this company — set one on each item (Inventory) to order them here.</p>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-s-border">
                  <th className="text-left px-4 py-2 text-xs text-s-muted font-semibold">Item</th>
                  <th className="text-right px-4 py-2 text-xs text-s-muted font-semibold">In stock</th>
                  <th className="text-right px-4 py-2 text-xs text-s-muted font-semibold hidden sm:table-cell">On order</th>
                  <th className="text-right px-4 py-2 text-xs text-s-muted font-semibold hidden sm:table-cell">Par level</th>
                  <th className="text-right px-4 py-2 text-xs text-s-muted font-semibold">Order</th>
                  <th className="text-right px-4 py-2 text-xs text-s-muted font-semibold hidden md:table-cell">Est. cost</th>
                </tr>
              </thead>
              <tbody>
                {g.lines.map((l) => (
                  <tr key={l.inventoryItemId} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30">
                    <td className="px-4 py-2.5 text-s-text font-medium">{l.name}</td>
                    <td className="px-4 py-2.5 text-right text-s-red font-semibold">{l.currentStock} {l.unit}</td>
                    <td className="px-4 py-2.5 text-right text-s-muted hidden sm:table-cell">{l.onOrder > 0 ? `${l.onOrder} ${l.unit}` : '—'}</td>
                    <td className="px-4 py-2.5 text-right text-s-muted hidden sm:table-cell">{l.parLevel} {l.unit}</td>
                    <td className="px-4 py-2.5 text-right text-s-amber font-semibold">{l.suggestedQty} {l.unit}</td>
                    <td className="px-4 py-2.5 text-right text-s-muted hidden md:table-cell">{l.unitCostCents ? fmtPkrWhole(l.suggestedQty * l.unitCostCents) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// APPROVALS TAB
// ══════════════════════════════════════════════════════════════════════════════

function ApprovalsTab({ qc }: { qc: ReturnType<typeof useQueryClient> }) {
  const { data: orders = [], isLoading } = useQuery({
    queryKey: ['procurement', 'approvals'],
    queryFn: () => api.get<PurchaseOrder[]>('/procurement/approvals'),
  })

  // The CEO's step (owner, 2026-11-03): approve (raises the PO's cash voucher for the buyer), return to draft, reject.
  const approveRejectMut = useMutation({
    mutationFn: ({ id, action, body }: { id: string; action: 'approve' | 'reject' | 'return'; body?: Record<string, unknown> }) =>
      api.post(`/procurement/purchase-orders/${id}/${action}`, body ?? {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['procurement', 'approvals'] })
      void qc.invalidateQueries({ queryKey: ['procurement', 'pos'] })
    },
  })
  const [returnId, setReturnId] = useState<string | null>(null)
  const [returnNote, setReturnNote] = useState('')

  const [rejectId, setRejectId] = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [rejectTried, setRejectTried] = useState(false)

  if (isLoading) return <div className="p-6"><p className="text-s-muted text-sm">Loading…</p></div>

  return (
    <div className="p-6 space-y-4">
      <p className="text-xs text-s-muted">
        Every purchase order comes here first. Approving sends it to the company&apos;s buyer (else whoever raised it) and
        raises a cash voucher for the PO total in the buyer&apos;s name (finance pays it); open the PO to pick the buyer or
        approve one bought on credit.
      </p>
      {approveRejectMut.error && (
        <p role="alert" className="text-xs text-s-red">{approveRejectMut.error instanceof Error ? approveRejectMut.error.message : 'That did not work'}</p>
      )}

      {orders.length === 0 ? (
        <EmptyState icon="" title="No pending approvals" sub="All purchase orders have been reviewed" />
      ) : (
        <>
          <p className="text-sm font-bold text-s-amber">{orders.length} PO{orders.length !== 1 ? 's' : ''} awaiting approval</p>
          <div className="rounded-xl border border-s-amber/40 overflow-hidden">
            <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-s-amber/30 bg-s-amber/10">
                  <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Reference</th>
                  <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Supplier</th>
                  <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Created</th>
                  <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">Total</th>
                  <th className="px-4 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {orders.map((po) => (
                  <tr key={po.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30">
                    <td className="px-4 py-3 font-mono text-xs text-primary-ink">{po.reference ?? po.id.slice(-8)}<span className="block font-sans text-s-muted md:hidden">{fmt(po.createdAt)}</span></td>
                    <td className="px-4 py-3 text-s-text font-medium">{poSupplierName(po)}</td>
                    <td className="px-4 py-3 text-s-muted hidden md:table-cell">{fmt(po.createdAt)}</td>
                    <td className="px-4 py-3 text-s-text font-bold text-right">{fmtPkrWhole(po.totalCents)}</td>
                    <td className="px-4 py-3">
                      <div className="flex gap-2">
                        <LinkButton type="button" onClick={() => approveRejectMut.mutate({ id: po.id, action: 'approve' })}
                          disabled={approveRejectMut.isPending}>Approve</LinkButton>
                        <LinkButton type="button" onClick={() => { setReturnId(po.id); setReturnNote('') }}>Return</LinkButton>
                        <LinkButton tone="danger" type="button" onClick={() => { setRejectId(po.id); setRejectReason('') }}>Reject</LinkButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </div>
        </>
      )}

      {returnId && (
        <Modal title="Return PO for correction" onClose={() => { setReturnId(null); setRejectTried(false) }} dirty={returnNote !== ''}>
          <form noValidate className="space-y-4" onSubmit={(e) => {
            e.preventDefault()
            setRejectTried(true)
            if (returnNote.trim().length < 10 || approveRejectMut.isPending) return
            approveRejectMut.mutate({ id: returnId, action: 'return', body: { note: returnNote.trim() } }); setReturnId(null); setRejectTried(false)
          }}>
            <Field label="What needs to change" required error={rejectTried && returnNote.trim().length < 10 ? 'At least 10 characters.' : null}>
              <Input required value={returnNote} onChange={(e) => setReturnNote(e.target.value)} className={fi} autoFocus />
            </Field>
            <div className="flex gap-2">
              <Button variant="secondary" type="submit" disabled={approveRejectMut.isPending}>Return</Button>
              <Button variant="secondary" type="button" onClick={() => { setReturnId(null); setRejectTried(false) }}>Back</Button>
            </div>
          </form>
        </Modal>
      )}

      {rejectId && (
        <Modal title="Reject PO" onClose={() => { setRejectId(null); setRejectTried(false) }} dirty={rejectReason !== ''}>
          <form noValidate className="space-y-4" onSubmit={(e) => {
            e.preventDefault()
            setRejectTried(true)
            if (rejectReason.trim().length < 10 || approveRejectMut.isPending) return
            approveRejectMut.mutate({ id: rejectId, action: 'reject', body: { reason: rejectReason.trim() } }); setRejectId(null); setRejectTried(false)
          }}>
            <Field label="Reason" required error={rejectTried && rejectReason.trim().length < 10 ? 'At least 10 characters.' : null}>
              <Input required value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} className={fi} autoFocus />
            </Field>
            <div className="flex gap-2">
              <Button variant="danger" type="submit" disabled={approveRejectMut.isPending}>
                Reject
              </Button>
              <Button variant="secondary" type="button" onClick={() => { setRejectId(null); setRejectTried(false) }}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// PRICE HISTORY TAB
// ══════════════════════════════════════════════════════════════════════════════

interface PoBuyerRow { id: string; tenantId: string; userId: string; active: boolean; name: string; email: string | null; role: string; loginActive: boolean }

/** The buyers list per company (owner, 2026-11-10): managers add any login of the company; whoever raises a PO picks one. */
function BuyersTab() {
  const qc = useQueryClient()
  const me = useAuthStore((s) => s.user)
  const isManager = useManagerRoles().has(me?.role ?? '')
  const [pick, setPick] = useState('')
  const { data: rows = [], isLoading } = useQuery({ queryKey: ['procurement', 'buyers', 'all'], queryFn: () => api.get<PoBuyerRow[]>('/procurement/buyers') })
  const { data: candidates = [] } = useQuery({
    queryKey: ['procurement', 'buyers', 'candidates'], enabled: isManager,
    queryFn: () => api.get<Array<{ id: string; name: string | null; email: string | null; role: string }>>('/procurement/buyers/candidates'),
  })
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['procurement', 'buyers'] }) }
  const add = useMutation({
    mutationFn: () => api.post('/procurement/buyers', { userId: pick }),
    meta: { inlineErrors: true },
    onSuccess: () => { toast.success('Buyer added'); setPick(''); refresh() },
  })
  const toggle = useMutation({
    mutationFn: (r: PoBuyerRow) => api.patch(`/procurement/buyers/${r.id}`, { active: !r.active }, { tenantId: r.tenantId }),
    onSuccess: () => refresh(),
  })
  return (
    <div className="space-y-4">
      <div className="s-card p-4 space-y-3">
        <p className="text-sm font-black text-white/90">Buyers</p>
        <p className="text-xs text-s-muted">The people who go out and buy. Whoever raises a PO picks the buyer from this list; the CEO can change it when approving.</p>
        {isManager && (
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[14rem] flex-1">
              <FieldLabel htmlFor="buyer-pick">Add a buyer (a login of this company)</FieldLabel>
              <Select id="buyer-pick" value={pick} onChange={(e) => setPick(e.target.value)} className="s-input mt-1">
                <option value="">— pick a login —</option>
                {candidates.map((u) => <option key={u.id} value={u.id}>{u.name ?? u.email} · {u.role.replace(/_/g, ' ')}</option>)}
              </Select>
            </div>
            <Button type="button" disabled={!pick || add.isPending} onClick={() => { add.reset(); add.mutate() }}>{add.isPending ? 'Adding…' : 'Add buyer'}</Button>
          </div>
        )}
        {add.error && <p role="alert" className="text-xs font-bold text-s-red">{(add.error as Error).message}</p>}
      </div>
      <div className="s-card overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-s-muted"><th className="px-4 py-2">Buyer</th><th className="px-4 py-2 hidden sm:table-cell">Role</th><th className="px-4 py-2">Status</th><th className="px-4 py-2" /></tr></thead>
          <tbody>
            {isLoading && <tr><td className="px-4 py-4 text-s-muted" colSpan={4}>Loading…</td></tr>}
            {!isLoading && rows.length === 0 && <tr><td className="px-4 py-4 text-s-muted" colSpan={4}>No buyers yet{isManager ? ' — add one above.' : '.'}</td></tr>}
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-s-border">
                <td className="px-4 py-2 break-words"><span className="font-bold text-white/90">{r.name}</span>{r.email && <span className="block text-xs text-s-muted break-all">{r.email}</span>}<span className="block text-xs text-s-muted sm:hidden">{r.role.replace(/_/g, ' ')}</span></td>
                <td className="px-4 py-2 text-white/70 hidden sm:table-cell">{r.role.replace(/_/g, ' ')}</td>
                <td className="px-4 py-2">{r.active && r.loginActive ? <span className="text-xs font-bold text-success">Active</span> : <span className="text-xs text-s-muted">{r.loginActive ? 'Switched off' : 'Login off'}</span>}</td>
                <td className="px-4 py-2 text-right whitespace-nowrap">{isManager && (
                  <LinkButton type="button" tone={r.active ? 'muted' : undefined} disabled={toggle.isPending} onClick={() => toggle.mutate(r)}>{r.active ? 'Switch off' : 'Switch on'}</LinkButton>
                )}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function PriceHistoryTab() {
  const [itemFilter, setItemFilter] = useState('')
  const [supplierFilter, setSupplierFilter] = useState('')

  const { data: suppliers = [] } = useQuery({ queryKey: ['procurement', 'suppliers'], queryFn: () => api.get<Supplier[]>('/procurement/suppliers') })
  const { data: invItems = [] } = useQuery({ queryKey: ['inventory'], queryFn: () => api.get<InventoryItem[]>('/inventory') })

  const qs = new URLSearchParams()
  if (itemFilter) qs.set('itemId', itemFilter)
  if (supplierFilter) qs.set('supplierId', supplierFilter)

  const { data = [], isLoading } = useQuery({
    queryKey: ['procurement', 'price-history', itemFilter, supplierFilter],
    queryFn: () => api.get<PriceHistoryRow[]>(`/procurement/price-history?${qs}`),
  })

  return (
    <div className="p-6 space-y-4">
      <div className="flex flex-wrap gap-3">
        <div className="flex items-center gap-2">
          <FieldLabel htmlFor="ph-item">Item:</FieldLabel>
          <Select id="ph-item" value={itemFilter} onChange={(e) => setItemFilter(e.target.value)}
            className="rounded-lg bg-s-surface border border-s-border px-3 py-1.5 text-xs text-s-text focus:border-primary focus:outline-none">
            <option value="">All items</option>
            {invItems.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
          </Select>
        </div>
        <div className="flex items-center gap-2">
          <FieldLabel htmlFor="ph-supplier">Supplier:</FieldLabel>
          <Select id="ph-supplier" value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)}
            className="rounded-lg bg-s-surface border border-s-border px-3 py-1.5 text-xs text-s-text focus:border-primary focus:outline-none">
            <option value="">All suppliers</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </div>
      </div>

      {isLoading ? (
        <p className="text-s-muted text-sm py-8 text-center">Loading…</p>
      ) : data.length === 0 ? (
        <EmptyState icon="" title="No price history" sub="Receive purchase orders to build price history" />
      ) : (
        <div className="rounded-xl border border-s-border overflow-hidden">
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-s-border bg-s-surface/40">
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Item</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Supplier</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Old cost</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold">New cost</th>
                <th className="text-right px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Change</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold hidden md:table-cell">Source</th>
                <th className="text-left px-4 py-2.5 text-xs text-s-muted font-semibold">Date</th>
              </tr>
            </thead>
            <tbody>
              {data.map((row) => {
                const pct = row.oldCostCents && row.oldCostCents > 0
                  ? ((row.newCostCents - row.oldCostCents) / row.oldCostCents * 100).toFixed(1)
                  : null
                const up = pct && Number(pct) > 0
                return (
                  <tr key={row.id} className="border-b border-s-border/50 last:border-0 hover:bg-s-surface/30">
                    <td className="px-4 py-3 text-s-text font-medium">
                      {row.inventoryItem?.name ?? '—'}
                      {row.inventoryItem?.masterIngredient && row.inventoryItem.masterIngredient.name.trim().toLowerCase() !== row.inventoryItem.name.trim().toLowerCase() && (
                        <span className="block text-[11px] font-normal text-s-muted">servd ingredient: {row.inventoryItem.masterIngredient.name}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-s-muted hidden md:table-cell">{row.supplier?.name ?? (row.supplierId ? '—' : 'Manual cost edit')}</td>
                    <td className="px-4 py-3 text-right text-s-muted hidden md:table-cell whitespace-nowrap">{fmtUnitCost(row.oldCostCents, row.inventoryItem?.unit)}</td>
                    <td className="px-4 py-3 text-right text-s-text font-semibold whitespace-nowrap">{fmtUnitCost(row.newCostCents, row.inventoryItem?.unit)}</td>
                    <td className="px-4 py-3 text-right hidden md:table-cell">
                      {pct ? (
                        <span className={`text-xs font-bold ${up ? 'text-s-red' : 'text-success'}`}>
                          {up ? '▲' : '▼'} {Math.abs(Number(pct))}%
                        </span>
                      ) : <span className="text-s-muted text-xs">—</span>}
                    </td>
                    <td className="px-4 py-3 text-s-muted text-xs hidden md:table-cell">{priceSourceLabel(row.source, !!row.supplierId)}</td>
                    <td className="px-4 py-3 text-s-muted text-xs">{fmt(row.recordedAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Shared helpers ───────────────────────────────────────────────────────────

function EmptyState({ icon, title, sub }: { icon: string; title: string; sub: string }) {
  return (
    <CompactEmptyState message={`${title}. ${sub}`} />
  )
}
