'use client'
// Withholding tax typed by hand on a supplier bill already booked (owner, 2026-12-10: "do this for old supplier bills
// also"). PUT /procurement/bills/:id/withholding — finance and the CEO; the server decides and posts the difference.
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '../../lib/api'
import { fmtPkrWhole } from '../../lib/money'
import { Field, Input, ErrorBanner, DialogFooter, Button } from '../finance/ui'
import { Select } from '../ui/Select'
import { Modal } from '../ui/Modal'
import { MoneyInput } from '../ui/MoneyInput'

const SECTIONS = [
  { key: '153_1_a', label: 's.153(1)(a) — goods' },
  { key: '153_1_b', label: 's.153(1)(b) — services' },
  { key: '153_1_c', label: 's.153(1)(c) — contracts' },
  { key: '155', label: 's.155 — rent' },
]

export function BillWithholding({ bill, onDone, onClose }: {
  bill: { id: string; billNumber: string; supplierName: string; subtotalCents: number; whtCents: number; whtSection: string | null; dueCents: number }
  onDone: () => void; onClose: () => void
}) {
  const [cents, setCents] = useState<number>(bill.whtCents)
  const [section, setSection] = useState(bill.whtSection && bill.whtSection !== 'none' ? bill.whtSection : '153_1_a')
  const [reason, setReason] = useState('')
  const [tried, setTried] = useState(false)
  const room = bill.dueCents + bill.whtCents
  const max = Math.min(room, bill.subtotalCents)
  const amountErr = cents > bill.subtotalCents ? 'More than the bill before sales tax.'
    : cents > room ? `At most ${fmtPkrWhole(room)} — the rest of this bill was already paid to the supplier.` : null
  const reasonErr = reason.trim().length < 10 ? 'Say why (at least 10 characters).' : null
  const same = cents === bill.whtCents && (cents === 0 || section === bill.whtSection)
  const valid = !amountErr && !reasonErr && !same
  const mut = useMutation({
    mutationFn: () => api.put<{ whtCents: number; dueCents: number; voucher: { number: string; amountCents: number; cancelled: boolean } | null }>(
      `/procurement/bills/${bill.id}/withholding`, { whtCents: cents, whtSection: cents > 0 ? section : 'none', reason: reason.trim() }),
    onSuccess: (r) => {
      toast.success(`Bill ${bill.billNumber}: ${fmtPkrWhole(r.whtCents)} withheld — ${fmtPkrWhole(r.dueCents)} still owed to the supplier.${r.voucher ? ` Voucher ${r.voucher.number} ${r.voucher.cancelled ? 'cancelled' : `is now ${fmtPkrWhole(r.voucher.amountCents)}`}.` : ''}`)
      onDone(); onClose()
    },
  })
  const dueAfter = bill.dueCents + bill.whtCents - cents
  return (
    <Modal title={`Withholding tax — bill ${bill.billNumber}`} onClose={onClose} dirty={cents !== bill.whtCents || !!reason.trim()}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); setTried(true); if (valid && !mut.isPending) mut.mutate() }}>
        <p className="text-sm text-s-muted break-words">
          The tax you deduct from {bill.supplierName} and pay to FBR for them. It comes off what the supplier is owed and goes to Withholding tax payable.
        </p>
        <Field label="Withholding tax (PKR)" required hint={`Now ${fmtPkrWhole(bill.whtCents)}. At most ${fmtPkrWhole(max)}.`} error={tried || cents !== bill.whtCents ? amountErr ?? undefined : undefined}>
          <MoneyInput value={cents} onChange={setCents} ariaLabel="Withholding tax" className="s-input" autoFocus />
        </Field>
        {cents > 0 && (
          <Field label="Deducted under">
            <Select value={section} onChange={(e) => setSection(e.target.value)} className="s-input">
              {SECTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Why" required error={tried ? reasonErr ?? undefined : undefined}>
          <Input value={reason} maxLength={400} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Tax deducted at source as per challan" />
        </Field>
        <div className="rounded-xl border border-s-border p-3 text-sm space-y-1" aria-live="polite">
          <div className="flex justify-between gap-3"><span className="text-s-muted">Withheld</span><span className="font-semibold text-s-text">{fmtPkrWhole(cents)}</span></div>
          <div className="flex justify-between gap-3 border-t border-s-border pt-1"><span className="font-bold text-s-text">Still owed to the supplier</span><span className="font-bold text-s-text">{fmtPkrWhole(Math.max(0, dueAfter))}</span></div>
        </div>
        {tried && same && <p className="text-sm text-s-muted">Nothing has changed yet.</p>}
        {mut.isError && <ErrorBanner message={(mut.error as Error).message} />}
        <DialogFooter onCancel={onClose}><Button type="submit" disabled={mut.isPending}>{mut.isPending ? 'Saving…' : 'Save withholding tax'}</Button></DialogFooter>
      </form>
    </Modal>
  )
}
