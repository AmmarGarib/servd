'use client'
// The invoice's sales tax is FINANCE's (owner, 2026-12-08: the buyer typed the invoice number into the sales-tax box
// and the pay-back voucher was approved with it). One form, used on the GRN and on the buyer's pay-back voucher:
//   · before the CEO's approval — finance enters the tax (0 if none) at its check;
//   · after approval — finance LOWERS it while the pay-back voucher is unpaid: a tax credit note on the bill, and the
//     voucher follows what the bill then owes.
// Calls procurement's own `PUT /procurement/grns/:id/tax`; the server decides who may and what is allowed.
import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { fmtPkrWhole } from '../../lib/money'
import { Button, Field, Input } from '@/components/finance/ui'
import { Select } from '@/components/ui/Select'
import { MoneyInput } from '../ui/MoneyInput'

export const TAX_BY: Record<string, string> = { fbr: 'FBR (federal)', srb: 'SRB (Sindh)' }
const errOf = (e: unknown) => (e as { message?: string })?.message ?? 'Something went wrong'

export interface GrnTaxResult { afterApproval: boolean; taxFromCents: number | null; taxCents: number; voucher: { number: string; fromCents: number; amountCents: number; cancelled: boolean } | null }

export function GrnTaxForm({ grnId, tenantId, itemsCents, currentCents, authority, afterApproval, payBack, onDone }: {
  grnId: string
  tenantId?: string | null
  /** The goods on the invoice, before tax. */
  itemsCents: number
  /** The tax entered so far (null = none entered yet). */
  currentCents: number | null
  authority?: string | null
  /** The GRN is approved: the bill is live, so this is a correction (down only, with a reason). */
  afterApproval: boolean
  /** A cash PO: the total is what the buyer is paid back. */
  payBack?: boolean
  onDone: (r: GrnTaxResult) => void
}) {
  const [open, setOpen] = useState(!afterApproval && currentCents == null)
  const [tax, setTax] = useState(afterApproval ? 0 : (currentCents ?? 0))
  const [by, setBy] = useState(authority ?? '')
  const [reason, setReason] = useState('')
  const save = useMutation({
    mutationFn: () => api.put<GrnTaxResult>(`/procurement/grns/${grnId}/tax`,
      { taxCents: tax, ...(afterApproval ? { reason: reason.trim() } : { taxAuthority: by || null }) }, tenantId ? { tenantId } : undefined),
    onSuccess: (r) => { setOpen(false); setReason(''); onDone(r) },
  })
  const now = currentCents ?? 0
  const raises = afterApproval && tax > now
  const same = afterApproval && tax === now
  const blocked = save.isPending || (afterApproval && (reason.trim().length < 10 || raises || same))
  if (!open) {
    return (
      <div className="rounded-xl border border-s-border p-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-s-text min-w-0 break-words">
          <span className="font-bold">Sales tax on the invoice:</span> {currentCents == null ? 'not entered yet' : fmtPkrWhole(now)}
          <span className="text-s-muted"> · total {fmtPkrWhole(itemsCents + now)}</span>
        </p>
        <Button size="sm" variant="secondary" onClick={() => { setTax(afterApproval ? 0 : now); setOpen(true) }}>{afterApproval ? 'Correct the sales tax' : 'Change the sales tax'}</Button>
      </div>
    )
  }
  return (
    <form noValidate className="rounded-xl border border-s-border p-3 space-y-3" onSubmit={(e) => { e.preventDefault(); if (!blocked) save.mutate() }}>
      <p className="text-sm font-bold text-s-text">{afterApproval ? 'Correct the sales tax' : 'Sales tax on the invoice'}</p>
      <p className="text-xs text-s-muted">
        {afterApproval
          ? <>The bill carries sales tax of {fmtPkrWhole(now)}. Enter the tax the supplier&rsquo;s invoice really shows. The difference is credited on the bill{payBack ? ', and the unpaid voucher is lowered to match' : ''}.</>
          : <>Read it off the supplier&rsquo;s invoice — the buyer does not enter it. Leave it if the invoice carries none — it is taken as 0.</>}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Sales tax on the invoice (PKR)" hint="0 if the invoice carries none">
          <MoneyInput value={tax} onChange={setTax} ariaLabel="Sales tax on the invoice in rupees" className="s-input w-full" />
        </Field>
        {!afterApproval && (
          <Field label="Charged by">
            <Select value={by} onChange={(e) => setBy(e.target.value)} className="s-input w-full" aria-label="Sales tax charged by">
              <option value="">The supplier&apos;s usual</option>
              {Object.entries(TAX_BY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
        )}
      </div>
      <div className="rounded-xl border border-s-border p-3 text-sm space-y-1" aria-live="polite">
        <div className="flex justify-between gap-3"><span className="text-s-muted">Items</span><span className="font-semibold text-s-text whitespace-nowrap">{fmtPkrWhole(itemsCents)}</span></div>
        <div className="flex justify-between gap-3"><span className="text-s-muted">Sales tax</span><span className="font-semibold text-s-text whitespace-nowrap">{fmtPkrWhole(tax)}</span></div>
        <div className="flex justify-between gap-3 border-t border-s-border pt-1"><span className="font-bold text-s-text">{afterApproval ? 'New bill total' : 'Total to be billed'}{payBack ? ' — paid back to the buyer' : ''}</span><span className="font-black text-s-text whitespace-nowrap">{fmtPkrWhole(itemsCents + tax)}</span></div>
      </div>
      {afterApproval && (
        <Field label="Why is it corrected?" required hint="At least 10 characters">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} className="w-full" maxLength={500} placeholder="e.g. The invoice number was typed in the tax box" />
        </Field>
      )}
      {raises && <p role="alert" className="text-xs text-s-red">This is more than the bill carries. To book more tax, void the bill and book it again on the GRN.</p>}
      {save.error && <p role="alert" className="text-xs text-s-red">{errOf(save.error)}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="submit" disabled={blocked}>{save.isPending ? 'Saving…' : afterApproval ? 'Correct the sales tax' : 'Save the sales tax'}</Button>
        {(afterApproval || currentCents != null) && <Button size="sm" variant="secondary" type="button" onClick={() => setOpen(false)}>Cancel</Button>}
      </div>
    </form>
  )
}
