'use client'
// "Return this PO" on the PO detail (owner, 2026-12-10: "Wheres my return PO button. Everyone needs button to return
// PO in case of mistakes"). ONE button that sends the PO one step back from wherever it stands, through the routes
// that already exist — never a second path:
//   waiting for the CEO     → POST /purchase-orders/:id/return {note}          (the CEO)            → back to a draft
//   bought, not received    → POST /purchase-orders/:id/reject-receipt {note}  (the raiser, the CEO) → back to the buyer
//   received, GRN not approved → POST /grns/:id/undo {reason}                  (finance, the CEO; the raiser and the
//                              buyer until finance has checked it)             → stock out again, back to the buyer
// The server decides every right; this only hides a button that would be refused and says who can press it instead.
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { useAuthStore } from '../../store/auth'
import { Modal } from '../ui/Modal'
import { Button } from '@/components/finance/ui'

interface Po {
  id: string; status: string; createdBy?: string | null; buyerUserId?: string | null; grnWorkflow?: boolean
  grns?: Array<{ id: string; grnNumber: string; grnStatus: string }>
}

type Step = { path: string; field: 'note' | 'reason'; label: string; title: string; effect: string } | { blocked: string } | null

export function ReturnPo({ po }: { po: Po }) {
  const me = useAuthStore((s) => s.user)
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const role = me?.role ?? ''
  const isCeo = role === 'admin'
  const mine = !!me?.id && (po.createdBy === me.id)
  const buyer = !!me?.id && po.buyerUserId === me.id
  const live = (po.grns ?? []).filter((g) => g.grnStatus !== 'undone')
  const grn = live.length ? live[live.length - 1]! : null

  let step: Step = null
  if (po.status === 'pending_approval') {
    step = isCeo
      ? { path: `/procurement/purchase-orders/${po.id}/return`, field: 'note', label: 'Return this PO', title: 'Return this PO for correction', effect: 'It goes back to whoever raised it as a draft. They correct it and send it to you again.' }
      : { blocked: 'Waiting for the CEO — the CEO can return it; whoever raised it can cancel it from the list.' }
  } else if (po.status === 'completed') {
    step = isCeo || mine
      ? { path: `/procurement/purchase-orders/${po.id}/reject-receipt`, field: 'note', label: 'Return this PO to the buyer', title: 'Send this PO back to the buyer', effect: 'The buyer gets it back to correct the invoice, quantities or amounts, then marks it completed again.' }
      : { blocked: 'To return it: whoever raised this PO, or the CEO, sends it back to the buyer.' }
  } else if (grn && ['finance_review', 'buyer_fix', 'ceo_review'].includes(grn.grnStatus)) {
    const early = grn.grnStatus !== 'ceo_review'
    step = isCeo || role === 'finance' || (early && (mine || buyer))
      ? { path: `/procurement/grns/${grn.id}/undo`, field: 'reason', label: 'Return this PO (undo the receipt)', title: `Undo receipt ${grn.grnNumber}`, effect: 'The stock this receipt added is taken out again and its entries are reversed. The PO goes back to the buyer, who can correct it and complete it again — or it can be cancelled.' }
      : { blocked: early ? 'To return it: whoever raised or bought this PO, finance, or the CEO can undo the receipt.' : 'Finance has checked this receipt — finance or the CEO can undo it.' }
  } else if (grn?.grnStatus === 'approved') {
    step = { blocked: 'This receipt is approved and its bill is booked. A mistake now is fixed by voiding the bill (Bills tab) — finance or the CEO.' }
  }

  const act = useMutation({
    mutationFn: () => step && 'path' in step ? api.post(step.path, { [step.field]: text.trim() }) : Promise.resolve(null),
    onSuccess: () => { setOpen(false); setText(''); void qc.invalidateQueries({ queryKey: ['procurement'] }); void qc.invalidateQueries({ queryKey: ['approvals'] }) },
  })
  if (!step) return null
  if ('blocked' in step) return <p className="text-xs text-s-muted">{step.blocked}</p>
  const ok = text.trim().length >= 10
  return (
    <div>
      <Button size="sm" variant="secondary" onClick={() => { act.reset(); setOpen(true) }}>{step.label}</Button>
      {open && (
        <Modal title={step.title} onClose={() => setOpen(false)}>
          <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ok && !act.isPending) act.mutate() }}>
            <p className="text-sm text-s-text">{step.effect}</p>
            <label className="block text-sm font-semibold text-s-text">
              What is wrong?
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={500} autoFocus
                className="mt-1 w-full rounded-lg bg-s-bg border border-s-border px-3 py-2 text-sm text-s-text font-normal focus:border-primary focus:outline-none" />
              <span className="block text-xs font-normal text-s-muted mt-1">At least 10 characters — it is shown to the next person and kept on the PO.</span>
            </label>
            {act.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(act.error as Error).message}</p>}
            <div className="flex flex-wrap gap-2 justify-end">
              <Button type="button" variant="secondary" onClick={() => setOpen(false)}>Keep it as it is</Button>
              <Button type="submit" disabled={!ok || act.isPending}>{act.isPending ? 'Returning…' : 'Return it'}</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}
