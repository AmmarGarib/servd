'use client'
// Settlements "through an account" between a split's companies (owner, 2026-12-10: "I updated the split but it's
// not updated in wages payable and due to flipd accounts"). A split moves the COST only; the payable was moved by a
// separate settlement, which keeps its old amount when the split is redone. This block shows each one against the
// share as it stands now and lets the CEO replace it in one step (reverse + raise again for the share).
//   GET  /accounting/intercompany/splits/:id/settlements
//   POST /accounting/intercompany/transfers/:id/replace-amount {amountCents, reason}
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { fmtPkr } from '../../lib/money'
import { Button, ErrorBanner, Field, Input } from './ui'

interface Settlement { id: string; amountCents: number; entryDate: string; memo: string | null; status: string; debtorAccountCode: string | null; creditorAccountCode: string | null; differs: boolean }
interface Share { tenantId: string; companyName: string; shareCents: number; canReplace: boolean; settlements: Settlement[] }
interface Res { splitId: string; splitStatus: string; sourceCompanyName: string; shares: Share[] }

export function useSplitSettlements(splitId: string) {
  return useQuery({ queryKey: ['cost-split-settlements', splitId], queryFn: () => api.get<Res>(`/accounting/intercompany/splits/${splitId}/settlements`) })
}

export function SplitSettlements({ splitId, onChanged }: { splitId: string; onChanged?: () => void }) {
  const qc = useQueryClient()
  const { data } = useSplitSettlements(splitId)
  const [open, setOpen] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [err, setErr] = useState('')
  const [done, setDone] = useState('')
  const replace = useMutation({
    mutationFn: (v: { id: string; amountCents: number }) => api.post(`/accounting/intercompany/transfers/${v.id}/replace-amount`, { amountCents: v.amountCents, reason: reason.trim() }),
    onSuccess: (_r, v) => {
      setOpen(null); setReason(''); setErr(''); setDone(`Settlement raised again for ${fmtPkr(v.amountCents)}.`)
      qc.invalidateQueries({ queryKey: ['cost-split-settlements', splitId] })
      qc.invalidateQueries({ queryKey: ['intercompany'] })
      onChanged?.()
    },
    onError: (x: Error) => setErr(x.message),
  })
  const shares = (data?.shares ?? []).filter((x) => x.settlements.length > 0)
  if (shares.length === 0) return null
  return (
    <div className="rounded-lg border border-s-border p-3 space-y-2">
      <p className="text-sm font-semibold text-s-text">Settlements through an account</p>
      <p className="text-xs text-s-muted">A split moves the cost only. What a company owes (for example Wages Payable) was moved by these settlements — they keep their own amount when the split changes.</p>
      {done && <p role="status" className="text-sm text-success font-semibold">{done}</p>}
      <ul className="space-y-2">
        {shares.flatMap((sh) => sh.settlements.map((t) => {
          const canFix = t.differs && t.status === 'posted' && data?.splitStatus === 'posted' && sh.shareCents > 0
          return (
            <li key={t.id} className="text-sm rounded-md border border-s-border p-2 min-w-0">
              <p className="flex flex-wrap justify-between gap-x-3">
                <span className="text-s-text break-words min-w-0">{sh.companyName} · {t.entryDate}{t.status !== 'posted' ? ' · waiting for the CEO' : ''}</span>
                <span className="font-mono tabular-nums whitespace-nowrap">{fmtPkr(t.amountCents)}</span>
              </p>
              {t.memo && <p className="text-xs text-s-muted break-words">{t.memo}</p>}
              <p className="text-xs text-s-muted break-words">Accounts: {t.debtorAccountCode ?? '—'} / {t.creditorAccountCode ?? '—'}</p>
              {t.differs && (
                <p className="text-xs font-semibold break-words" style={{ color: 'var(--erp-warning)' }}>
                  {data?.splitStatus === 'posted' ? `Does not match the share now: ${fmtPkr(sh.shareCents)}.` : 'The split is reversed, but this settlement is still on the books.'}
                </p>
              )}
              {canFix && open !== t.id && (
                sh.canReplace
                  ? <Button variant="secondary" className="mt-2" onClick={() => { setErr(''); setDone(''); setOpen(t.id) }}>Reverse and raise again for {fmtPkr(sh.shareCents)}</Button>
                  : <p className="text-xs text-s-muted mt-1">The CEO or finance (a member of both companies) can reverse it and raise it again for {fmtPkr(sh.shareCents)} from this screen.</p>
              )}
              {open === t.id && (
                <div className="mt-2 space-y-2">
                  <Field label="Why? (at least 10 characters)">
                    <Input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                  </Field>
                  <p className="text-xs text-s-muted">The {fmtPkr(t.amountCents)} settlement is reversed in both companies and the same one is posted for {fmtPkr(sh.shareCents)}.</p>
                  {err && <ErrorBanner message={err} />}
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={reason.trim().length < 10 || replace.isPending} onClick={() => { setErr(''); replace.mutate({ id: t.id, amountCents: sh.shareCents }) }}>
                      {replace.isPending ? 'Working…' : 'Yes, replace it'}
                    </Button>
                    <Button variant="ghost" onClick={() => setOpen(null)}>Back</Button>
                  </div>
                </div>
              )}
            </li>
          )
        }))}
      </ul>
    </div>
  )
}
