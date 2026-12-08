'use client'
// One cash voucher (2026-10-15 flow): where it is (Requested → Finance → CEO →
// Paid → Documents → Verified & booked), the actions this login may take (the
// server's capability flags), paying it, the supporting documents, what was
// spent, finance's verification, the printed voucher (+ PDF / Excel after
// approval) and the audit history.

import { useState } from 'react'
import { PaymentClassificationFields, EMPTY_PAYMENT_CLASSIFICATION, CLASSIFICATION_LABEL, TAX_STATUS_LABEL, paymentClassificationBody, paymentClassificationError, type PaymentClassificationValue } from '@/components/finance/PaymentClassificationFields'
import Link from 'next/link'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api, ApiError } from '../../../lib/api'
import { MoneyInput } from '../../../components/ui/MoneyInput'
import { useMyTenants } from '../../../components/ui/TenantPicker'
import { amountInWords, formatPkr } from './amountInWords'
import {
  CV_BASE, CV_ROOT, accountWords, errorWords, fmtDate, fmtDateTime, stageOf, useCategories, useHistory,
  usePaySources, usePettyBoxes, useStaffNames, useVoucher, type CashVoucher, type HistoryRow,
} from './data'
import { PrintPortal, VoucherSheet } from './VoucherPrint'
import { VoucherForm } from './VoucherForm'
import { SettlePanel, Thumbs } from './SettlePanel'
import { DocumentsPanel, ResolveByJournalPanel, VerifyPanel } from './DocsPanel'
import { Button, CheckLabel, dangerOutlineBtn, ErrorBanner, fieldCls, FieldLabel, primaryBtn, secondaryBtn, StatusBadge, Textarea } from './ui'
import { Select } from '@/components/ui/Select'
import { ExpenseAccountOptions, useExpenseAccounts } from './expenseAccounts'
import { useConfirm } from '../../../components/ui/ConfirmDialog'
import { useAuthStore } from '../../../store/auth'
import { FileViewModal } from '../../../components/files/FileViewModal'
import { GrnTaxForm } from '../../../components/procurement/GrnTax'

const card = { background: 'var(--surface)', border: '1px solid var(--border)' }

type Act = 'confirm-received' | 'confirm-received-on-behalf' | 'send-back' | 'finance-approve' | 'approve' | 'return' | 'resubmit' | 'reject' | 'cancel' | 'pull-back'
const ACT_DONE: Record<Act, string> = {
  'confirm-received': 'Cash received confirmed — finance can now verify the documents.',
  'confirm-received-on-behalf': 'Cash received recorded on the holder\'s behalf — the documents can now be checked.',
  'send-back': 'Sent back — the requester attaches the missing documents.',
  'finance-approve': 'Approved by finance — now waiting for the CEO.',
  approve: 'Approved — the cashier can pay it.',
  return: 'Returned for correction.',
  resubmit: 'Resubmitted.',
  reject: 'Voucher rejected.',
  cancel: 'Voucher cancelled.',
  'pull-back': 'Pulled back from the CEO — edit it, then send it again.',
}
const NOTE_ACTS = { 'send-back': 'What is wrong with the documents? (the requester sees this and attaches what is missing)', return: 'Why is it returned? (the requester sees this and corrects it)', reject: 'Why is it rejected? (the requester sees this)', cancel: 'Why is it cancelled?' } as const
type NoteAct = keyof typeof NOTE_ACTS
const NOTE_BTN: Record<NoteAct, string> = { 'send-back': 'Send back to the requester', return: 'Return for correction', reject: 'Reject voucher', cancel: 'Cancel voucher' }
const APPROVED_ON = ['approved', 'disbursed', 'settled', 'posted', 'converted', 'voided']

export function VoucherDetail({ id }: { id: string }) {
  const confirm = useConfirm()
  const qc = useQueryClient()
  const { data: v, isLoading, error } = useVoucher(id)
  const myRole = useAuthStore((st) => st.user?.role ?? '')
  const { data: tenants = [] } = useMyTenants()
  const { data: cats } = useCategories()
  const categories = cats?.categories ?? []
  // A cash keeper reads every box; anyone else gets 403 there (silently).
  const { isSuccess: isKeeper } = usePettyBoxes()
  const [editing, setEditing] = useState(false)
  // The full voucher (the same PDF as Download PDF) shown in the browser, nothing saved.
  const [viewing, setViewing] = useState(false)
  const [noteFor, setNoteFor] = useState<NoteAct | null>(null)
  const [note, setNote] = useState('')
  const [onBehalfReason, setOnBehalfReason] = useState('')
  const [exportErr, setExportErr] = useState<string | null>(null)

  function refresh() {
    void qc.invalidateQueries({ queryKey: [CV_ROOT] })
    void qc.invalidateQueries({ queryKey: ['approvals'] })     // the inbox and its badge
    void qc.invalidateQueries({ queryKey: ['petty-cash-boxes'] })
  }

  const act = useMutation({
    mutationFn: ({ kind, body }: { kind: Act; body: Record<string, unknown> }) =>
      // Pinned to the voucher's company, so the "All companies" view never asks.
      api.post<CashVoucher>(`${CV_BASE}/${id}/${kind}`, body, v?.tenantId ? { tenantId: v.tenantId } : undefined),
    meta: { inlineErrors: true },
    onSuccess: (_r, { kind }) => { toast.success(ACT_DONE[kind]); setNoteFor(null); setNote(''); setOnBehalfReason(''); refresh() },
  })

  if (isLoading) return <p className="px-7 py-10 text-sm text-white/40">Loading…</p>
  if (error || !v) {
    return (
      <div className="px-7 py-10">
        <ErrorBanner message={error ? errorWords(error) : 'This voucher was not found.'} />
        <Link href="/finance/cash-vouchers" className="inline-block mt-4 text-sm font-bold text-primary-ink hover:underline">← All cash vouchers</Link>
      </div>
    )
  }

  const companyName = v.companyName ?? tenants.find((t) => t.id === v.tenantId)?.name ?? ''
  const categoryLabel = accountWords(v, categories)
  const expense = v.kind === 'expense'
  const holder = expense ? v.payeeName : (v.holderName ?? v.payeeName)
  const run = (kind: Act, body: Record<string, unknown> = {}) => { act.reset(); act.mutate({ kind, body }) }
  const stage = stageOf(v)
  const paid = v.status === 'disbursed' || v.status === 'settled' || v.status === 'converted' || v.status === 'posted'
  const newFlow = !!v.expenseOnVerify
  const approved = APPROVED_ON.includes(v.status)
  const waitingFinance = v.status === 'submitted' || v.status === 'draft'
  const waitingCeo = v.status === 'finance_approved' || v.status === 'hod_signed'
  const discount = v.discountCents ?? 0

  async function exportAs(ext: 'pdf' | 'xlsx') {
    setExportErr(null)
    try { await api.download(`${CV_BASE}/${v!.id}/export.${ext}`, `${v!.number}.${ext}`) } catch (e) { setExportErr(errorWords(e)) }
  }

  return (
    <div className="min-h-screen" style={{ background: 'var(--bg)' }}>
      <PrintPortal v={v} companyName={companyName} categoryLabel={categoryLabel} />
      {viewing && <FileViewModal path={`${CV_BASE}/${v.id}/export.pdf`} mime="application/pdf" name={v.number} onClose={() => setViewing(false)} />}

      <header className="px-4 sm:px-7 py-6 border-b border-white/[0.05]">
        <Link href="/finance/cash-vouchers" className="text-xs text-s-muted hover:text-white/70">← Cash vouchers</Link>
        <div className="flex items-start justify-between gap-4 mt-2 flex-wrap">
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-wider text-success">{expense ? 'Payee voucher' : 'Cash request'}</p>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-2xl font-black text-white/90 mono">{v.number}</h1>
              <StatusBadge stage={stage} />
              {v.overdue && <span className="s-badge-red">Documents overdue</span>}
            </div>
            <p className="text-sm text-white/55 mt-1">
              {expense ? 'Pay' : 'For'} <span className="font-bold text-white/80">{holder}</span> · {v.purpose}
            </p>
          </div>
          <div className="text-right">
            <p className="metric-label">{discount > 0 ? 'Total payable' : 'Amount'}</p>
            <p className="metric-value-xl text-white/90">PKR {formatPkr(v.amountCents)}</p>
          </div>
        </div>
      </header>

      <div className="px-4 sm:px-7 py-6 max-w-5xl mx-auto space-y-4">
        <Steps v={v} />

        {v.status === 'returned' && (
          <div className="rounded-2xl p-4 border" style={{ background: 'color-mix(in srgb, var(--erp-warning) 12%, transparent)', borderColor: 'var(--erp-warning)' }}>
            <p className="text-sm font-black text-white/90">
              Returned for correction{v.returnedByName ? ` by ${v.returnedByName}` : ''}{v.returnedAt ? ` · ${fmtDateTime(v.returnedAt)}` : ''}
              {(v.returnCount ?? 0) > 1 ? ` (${v.returnCount} times)` : ''}
            </p>
            {v.returnNote && <p className="text-sm text-white/80 mt-1 whitespace-pre-wrap">{v.returnNote}</p>}
            <p className="text-xs text-s-muted mt-1">Edit the voucher to fix it, then resubmit.</p>
          </div>
        )}

        {v.sentBack && (
          <div className="rounded-2xl p-4 border" style={{ background: 'color-mix(in srgb, var(--erp-warning) 12%, transparent)', borderColor: 'var(--erp-warning)' }}>
            <p className="text-sm font-black text-white/90">
              Finance sent it back{v.returnedByName ? ` (${v.returnedByName})` : ''}{v.returnedAt ? ` · ${fmtDateTime(v.returnedAt)}` : ''}
            </p>
            {v.sentBackNote && <p className="text-sm text-white/80 mt-1 whitespace-pre-wrap">{v.sentBackNote}</p>}
            <p className="text-xs text-s-muted mt-1">Attach the missing or corrected documents below — the voucher closes again once they are in.</p>
          </div>
        )}
        {v.closed && (
          <div className="rounded-2xl p-4 border" style={{ background: 'color-mix(in srgb, var(--erp-success) 10%, transparent)', borderColor: 'var(--erp-success)' }}>
            <p className="text-sm font-black text-success">
              Closed — books {v.booksState === 'booked' ? 'booked' : 'pending'}
            </p>
            <p className="text-xs text-white/60 mt-1">
              {v.bookedAtPay
                ? (v.status === 'posted'
                  ? 'The supporting documents are attached under this voucher and finance has checked them. The expense was booked in one entry when finance paid it.'
                  : 'The supporting documents are attached under this voucher — nothing more is needed from the requester. The expense was booked in one entry when finance paid it; finance checks the documents, which books nothing more. If something is missing it is sent back.')
                : v.booksState === 'booked'
                  ? 'The supporting documents are attached and finance has checked them; the expense is booked.'
                  : 'The supporting documents are attached — nothing more is needed from the requester. Finance checks them and books the expense; if something is missing it is sent back.'}
            </p>
          </div>
        )}

        {/* Actions */}
        <div className="rounded-2xl p-4 space-y-3" style={card}>
          <div className="flex flex-wrap items-center gap-2">
            {v.canFinanceApprove && <span className="text-xs font-bold text-white/60">Finance approval is below.</span>}
            {v.canApprove && (
              <Button type="submit" disabled={act.isPending} 
                onClick={async () => { if (await confirm({ title: `Approve ${v.number}?`, body: `PKR ${formatPkr(v.amountCents)} for ${holder}. The cashier may then pay it.`, confirmLabel: 'Approve' })) run('approve', { amountCents: v.amountCents }) }}>
                Approve (CEO)
              </Button>
            )}
            {v.status === 'returned' && (v.canResubmit ?? v.canEdit) && (
              <Button type="submit" disabled={act.isPending}  onClick={() => run('resubmit')}>Resubmit</Button>
            )}
            {v.canSendBack && (
              <Button variant="secondary" type="submit" onClick={() => { act.reset(); setNoteFor(noteFor === 'send-back' ? null : 'send-back') }} disabled={act.isPending}>
                Send back for documents
              </Button>
            )}
            {v.canPullBack && (
              <Button variant="secondary" type="submit" disabled={act.isPending}
                onClick={async () => { if (await confirm({ title: `Pull ${v.number} back from the CEO?`, body: 'It leaves the CEO\'s approvals so you can edit it. Send it again when it is ready.', confirmLabel: 'Pull back' })) run('pull-back') }}>
                Pull back to edit
              </Button>
            )}
            {v.canReturn && (
              <Button variant="secondary" type="submit" onClick={() => { act.reset(); setNoteFor(noteFor === 'return' ? null : 'return') }} disabled={act.isPending}>Return for correction</Button>
            )}
            {v.canReject && (
              <Button variant="danger" type="submit" onClick={() => { act.reset(); setNoteFor(noteFor === 'reject' ? null : 'reject') }} disabled={act.isPending}>Reject</Button>
            )}
            {(v.canEdit || v.canEditCategory) && (
              <Button variant="secondary" type="submit" onClick={() => setEditing(true)}>{v.canEdit ? 'Edit' : 'Change category'}</Button>
            )}
            {(v.canExport ?? true) && (
              <>
                <Button variant="secondary" type="submit" onClick={() => window.print()}>Print</Button>
                <Button variant="secondary" type="submit" onClick={() => setViewing(true)}>View voucher</Button>
                <Button variant="secondary" type="submit" onClick={() => void exportAs('pdf')}>Download PDF</Button>
                <Button variant="secondary" type="submit" onClick={() => void exportAs('xlsx')}>Download Excel</Button>
              </>
            )}
            {v.canCancel && (
              <Button variant="danger" type="submit" onClick={() => { act.reset(); setNoteFor(noteFor === 'cancel' ? null : 'cancel') }} disabled={act.isPending}
                className="sm:ml-auto">
                Cancel voucher
              </Button>
            )}
          </div>

          {waitingFinance && !v.canFinanceApprove && <p className="text-xs text-s-muted">Waiting for finance to approve it.</p>}
          {waitingCeo && !v.canApprove && <p className="text-xs text-s-muted">Approved by finance{v.financeApprovedByName ? ` (${v.financeApprovedByName})` : ''} — waiting for the CEO. Do not pay until it is approved.</p>}
          {v.status === 'approved' && !v.canPay && <p className="text-xs text-s-muted">Approved — the cashier who holds the cash box pays it.</p>}
          {!approved && <p className="text-xs text-s-muted">Printed or downloaded before the CEO approves, the voucher is stamped NOT APPROVED — for reference only.</p>}

          {noteFor && (
            <div className="rounded-xl p-3" style={{ background: 'var(--elevated)' }}>
              <FieldLabel>{NOTE_ACTS[noteFor]}</FieldLabel>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} autoFocus
                className="mt-1 w-full rounded-lg px-2 py-1.5 text-sm"
                style={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)' }} />
              <div className="mt-2 flex gap-2">
                <Button variant="danger" size="sm" type="submit" disabled={act.isPending || note.trim().length < 3} onClick={() => run(noteFor, { note: note.trim() })}>
                  {act.isPending ? 'Saving…' : NOTE_BTN[noteFor]}
                </Button>
                <button onClick={() => { setNoteFor(null); setNote('') }} className="text-xs font-bold text-white/50 px-2">Keep it</button>
              </div>
            </div>
          )}

          {act.error && <ErrorBanner message={errorWords(act.error)} />}
          {exportErr && <ErrorBanner message={exportErr} />}
        </div>

        {/* Void a paid voucher (owner, 2026-11-18) — right under the actions so it is seen. */}
        <VoidPanel v={v} isKeeper={isKeeper} onDone={refresh} />
        {v.canFinanceApprove && <FinanceApprovePanel v={v} onDone={refresh} />}
        {v.canConfirmReceived && (
          <div className="rounded-2xl p-5 space-y-2" style={{ background: 'var(--surface)', border: '1px solid rgb(var(--erp-primary-rgb) / 0.35)' }}>
            <p className="text-sm font-black text-white/90">Did you receive the cash?</p>
            <p className="text-xs text-s-muted">Confirming puts your name in the Received by box. Finance can verify the documents after that.</p>
            <Button type="submit" disabled={act.isPending} 
              onClick={async () => { if (await confirm({ title: `Cash received for ${v.number}?`, body: `Confirm you received PKR ${formatPkr(v.amountCents)} in cash.`, confirmLabel: 'Cash received' })) run('confirm-received') }}>
              {act.isPending ? 'Saving…' : 'Cash received'}
            </Button>
          </div>
        )}
        {v.status === 'disbursed' && newFlow && v.kind !== 'expense' && !v.cashReceivedAt && !v.canConfirmReceived && (
          <p className="rounded-2xl p-4 text-xs font-bold text-white/70" style={card}>
            Waiting for {v.receiverName ?? holder} to confirm cash received — finance verifies the documents after that.
          </p>
        )}
        {v.canConfirmReceivedOnBehalf && (
          <div className="rounded-2xl p-5 space-y-2" style={card}>
            <p className="text-sm font-black text-white/90">Record cash received for {v.receiverName ?? holder}</p>
            <p className="text-xs text-s-muted">Use this only when the holder cannot confirm (for example they have left). Your name goes in the Received by box and the reason is kept in the history.</p>
            <Textarea value={onBehalfReason} onChange={(e) => setOnBehalfReason(e.target.value)} rows={2} maxLength={500}
              placeholder="Why the holder cannot confirm (at least 10 characters)" className={fieldCls} />
            <Button variant="secondary" type="submit" disabled={act.isPending || onBehalfReason.trim().length < 10} 
              onClick={async () => {
                if (await confirm({ title: `Record cash received for ${v.number}?`, body: `This records that PKR ${formatPkr(v.amountCents)} reached the holder, on their behalf.`, confirmLabel: 'Record it' })) {
                  run('confirm-received-on-behalf', { reason: onBehalfReason.trim() })
                }
              }}>
              {act.isPending ? 'Saving…' : 'Record cash received on their behalf'}
            </Button>
          </div>
        )}
        {v.canNameHolder && <NameHolder v={v} onDone={refresh} />}
        {/* A pay-back not paid yet: finance corrects the bill's sales tax here (owner, 2026-12-08) — the voucher follows. */}
        {(myRole === 'finance' || myRole === 'admin') && ['submitted', 'finance_approved', 'approved', 'returned'].includes(v.status) && v.reimbursesBillId && v.reimbursedBill?.status !== 'void' && v.reimbursedBill?.taxEdit && (
          <GrnTaxForm key={`${v.amountCents}`} grnId={v.reimbursedBill.taxEdit.grnId} tenantId={v.tenantId} itemsCents={v.reimbursedBill.itemsCents ?? 0}
            currentCents={v.reimbursedBill.taxCents ?? 0} afterApproval payBack
            onDone={(r) => { toast.success(r.voucher ? `Sales tax corrected — this voucher is now ${formatPkr(r.voucher.amountCents)}.` : 'Sales tax corrected.'); refresh() }} />
        )}
        {v.canPay && (v.reimbursesBillId && v.reimbursedBill?.status === 'void' ? <BillVoidPanel v={v} onDone={refresh} /> : <PayPanel v={v} onDone={refresh} />)}

        {/* After payment */}
        {/* Supporting documents travel with the voucher: listed and downloadable for everyone who can open it. */}
        {(paid || v.status === 'voided' || (v.status === 'approved' && v.canUpload)) && (newFlow || (v.documents?.length ?? 0) > 0 || v.canUpload) && <DocumentsPanel v={v} isKeeper={isKeeper} />}
        {v.status === 'disbursed' && newFlow && v.canVerify && <VerifyPanel v={v} isKeeper={isKeeper} />}
        {v.status === 'disbursed' && newFlow && !v.canVerify && v.verifyWaitsOnOther && (
          <div role="status" className="rounded-2xl border border-s-border bg-s-surface p-4">
            <p className="text-sm font-bold text-s-text">Documents waiting to be checked — by someone else</p>
            <p className="mt-1 text-xs text-s-muted">You raised or hold this voucher, so you cannot check its documents yourself. Another finance person or the CEO opens this voucher and presses &ldquo;Documents checked&rdquo;. Nothing more is booked either way.</p>
          </div>
        )}
        {v.status === 'disbursed' && newFlow && v.canResolveByJournal && <ResolveByJournalPanel v={v} />}
        {paid && !newFlow && <SettlePanel v={v} isKeeper={isKeeper} />}
        {v.status === 'posted' && (
          <div className="rounded-2xl p-4 border" style={{ background: 'color-mix(in srgb, var(--erp-success) 10%, transparent)', borderColor: 'var(--erp-success)' }}>
            <p className="text-sm font-black text-success">
              {v.bookedAtPay ? 'Documents checked' : 'Documents verified & expense booked'}{v.docsVerifiedByName ?? v.postedByName ? ` by ${v.docsVerifiedByName ?? v.postedByName}` : ''}
              {v.postedAt ?? v.docsVerifiedAt ? ` · ${fmtDateTime(v.postedAt ?? v.docsVerifiedAt)}` : ''}
            </p>
            {v.bookedAtPay && <p className="text-xs text-white/60 mt-1">The expense was booked in one entry when finance paid it; the check booked nothing more.</p>}
          </div>
        )}

        {v.status === 'rejected' && (
          <div className="rounded-2xl p-4 bg-s-red-dim border border-s-red/30">
            <p className="text-sm font-black text-s-red">Rejected{v.rejectedByName ? ` by ${v.rejectedByName}` : ''}{v.rejectedAt ? ` · ${fmtDateTime(v.rejectedAt)}` : ''}</p>
            {v.rejectNote && <p className="text-sm text-white/75 mt-1">{v.rejectNote}</p>}
          </div>
        )}
        {v.status === 'cancelled' && (
          <div className="rounded-2xl p-4" style={card}>
            <p className="text-sm font-black text-white/75">Cancelled{v.cancelledByName ? ` by ${v.cancelledByName}` : ''}{v.cancelledAt ? ` · ${fmtDateTime(v.cancelledAt)}` : ''}</p>
            {v.cancelNote && <p className="text-sm text-white/60 mt-1">{v.cancelNote}</p>}
          </div>
        )}

        {/* Facts */}
        <div className="rounded-2xl p-5" style={card}>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-3 text-sm">
            <Fact label={expense ? 'Payee' : 'Who takes the cash'} value={holder} />
            <Fact label="Date" value={fmtDate(v.voucherDate)} />
            {expense || discount > 0 ? (
              <>
                <Fact label="Amount" value={`PKR ${formatPkr(v.grossCents ?? v.amountCents + discount, { decimals: true })}`} />
                <Fact label="Discount" value={`PKR ${formatPkr(discount, { decimals: true })}`} />
                <Fact label="Total payable" value={`PKR ${formatPkr(v.amountCents, { decimals: true })}`} />
              </>
            ) : (
              <Fact label="Amount" value={`PKR ${formatPkr(v.amountCents, { decimals: true })}`} />
            )}
            <Fact label="In words" value={v.amountInWords || amountInWords(v.amountCents)} wide />
            <Fact label="Particulars" value={v.purpose} wide />
            {v.reimbursedBill
              ? (
                <div className="sm:col-span-2">
                  <dt className="text-xs uppercase tracking-wider text-white/40">Pays back for</dt>
                  <dd className="text-white/85 font-semibold break-words">{`${v.reimbursedBill.po?.reference ?? 'PO'} — bill ${v.reimbursedBill.billNumber} of ${v.reimbursedBill.supplier.name}`}</dd>
                  {(v.reimbursedBill.lines?.length ?? 0) > 0 && (
                    <ItemsTable lines={v.reimbursedBill.lines!} totalLabel="Items total" totalCents={v.reimbursedBill.lines!.reduce((x, l) => x + l.totalCents, 0)}
                      extra={[
                        ...(v.reimbursedBill.taxCents ? [{ label: 'Sales tax on the invoice', cents: v.reimbursedBill.taxCents }] : []),
                        ...(v.reimbursedBill.whtCents ? [{ label: 'Less: tax withheld', cents: -v.reimbursedBill.whtCents }] : []),
                        ...((v.reimbursedBill.taxCents || v.reimbursedBill.whtCents) ? [{ label: 'Bill total paid back', cents: (v.reimbursedBill.totalCents ?? 0) - (v.reimbursedBill.whtCents ?? 0), strong: true }] : []),
                      ]} />
                  )}
                </div>
              )
              : v.purchaseOrderId
              ? <PoFact v={v} />
              : <Fact label={v.assetClassId ? 'Booked to' : 'Expense account'} value={categoryLabel} />}
            {v.assetClassId && <Fact label="Outlet" value={v.assetLocationName ?? (v.conceptName ? `— (brand ${v.conceptName})` : '—')} />}
            {v.capitalisation && (
              <Fact label="Capitalisation" value={v.capitalisation.status === 'posted' ? 'Approved by the CEO — on the fixed-asset register'
                : v.capitalisation.status === 'rejected' ? `Rejected by the CEO — the cost stays on CapEx advances (1340)${v.capitalisation.decisionNote ? `: ${v.capitalisation.decisionNote}` : ''}`
                : 'Waiting for the CEO'} />
            )}
            {expense && v.payFrom && (
              <Fact label="To pay from" value={v.payFrom === 'credit' ? `Credit — ${v.supplierName ?? 'supplier'}` : v.payFrom === 'bank' ? `Bank${v.payFromBankName ? ` — ${v.payFromBankName}` : ''}` : 'Cash'} />
            )}
            {v.classification && (
              <Fact label="Classification" value={`${CLASSIFICATION_LABEL[v.classification]}${v.taxStatus ? ` · tax ${TAX_STATUS_LABEL[v.taxStatus].toLowerCase()}` : ''}`} />
            )}
            {v.supplierBill && (
              <Fact label="Supplier bill" value={`${v.supplierBill.billNumber} · ${v.supplierBill.status} · due ${fmtDate(v.supplierBill.dueDate)} — pay it in Supplier bills & payments`} />
            )}
            <Fact label="Paid from" value={v.paidFrom ?? v.boxName ?? '—'} />
            <Fact label="Paid by" value={v.paidByName ?? '—'} />
            <Fact label="Received by" value={v.cashReceivedAt ? `${v.receiverName ?? holder} · confirmed ${fmtDateTime(v.cashReceivedAt)}` : `${v.receiverName ?? holder} · not confirmed yet`} />
            {v.dueBy && <Fact label="Documents due by" value={fmtDate(v.dueBy)} />}
            <Fact label="Raised by" value={`${v.preparedByName ?? '—'} · ${fmtDateTime(v.createdAt)}`} />
            {companyName && <Fact label="Company" value={companyName} />}
          </dl>
        </div>

        {v.signedPhotos.length > 0 && (
          <div className="rounded-2xl p-4 space-y-2" style={card}>
            <p className="text-sm font-black text-white/80">The signed paper (old voucher flow)</p>
            <Thumbs requestId={v.id} files={v.signedPhotos} />
          </div>
        )}

        {/* The paper */}
        <div className="rounded-2xl p-4" style={card}>
          <div className="flex items-center justify-between gap-3 mb-3">
            <p className="text-sm font-black text-white/80">The voucher as it prints</p>
            <p className="text-xs text-s-muted">A4</p>
          </div>
          <div className="overflow-x-auto pb-1">
            <VoucherSheet v={v} companyName={companyName} categoryLabel={categoryLabel} />
          </div>
        </div>

        <History id={v.id} />
      </div>

      {editing && (
        <VoucherForm voucher={v} isKeeper={isKeeper} onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); toast.success('Saved.'); refresh() }} />
      )}
    </div>
  )
}

/** The items a PO voucher or a pay-back voucher is for. */
function ItemsTable({ lines, totalLabel, totalCents, extra }: { lines: Array<{ id: string; item: string; quantity: number; unit: string; rateCents: number; totalCents: number }>; totalLabel: string; totalCents: number; extra?: Array<{ label: string; cents: number; strong?: boolean }> }) {
  return (
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-white/10 text-white/45">
                <th className="text-left py-1.5 font-semibold">Item</th>
                <th className="text-right py-1.5 font-semibold">Qty</th>
                <th className="text-right py-1.5 font-semibold">Rate</th>
                <th className="text-right py-1.5 font-semibold">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id} className="border-b border-white/5 last:border-0">
                  <td className="py-1.5 text-white/85">{l.item}</td>
                  <td className="py-1.5 text-right text-white/75 whitespace-nowrap">{l.quantity.toLocaleString('en-PK', { maximumFractionDigits: 3 })} {l.unit}</td>
                  <td className="py-1.5 text-right text-white/75 whitespace-nowrap">PKR {formatPkr(l.rateCents, { decimals: true })} / {l.unit}</td>
                  <td className="py-1.5 text-right text-white/85 font-semibold whitespace-nowrap">PKR {formatPkr(l.totalCents, { decimals: true })}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-white/10">
                <td colSpan={3} className="py-1.5 text-right text-white/55 font-semibold">{totalLabel}</td>
                <td className="py-1.5 text-right text-white/90 font-black whitespace-nowrap">PKR {formatPkr(totalCents, { decimals: true })}</td>
              </tr>
              {(extra ?? []).map((x) => (
                <tr key={x.label}>
                  <td colSpan={3} className={`py-1.5 text-right ${x.strong ? 'text-white/85 font-bold' : 'text-white/55 font-semibold'}`}>{x.label}</td>
                  <td className={`py-1.5 text-right whitespace-nowrap ${x.strong ? 'text-white/90 font-black' : 'text-white/85 font-semibold'}`}>{x.cents < 0 ? '(' : ''}PKR {formatPkr(Math.abs(x.cents), { decimals: true })}{x.cents < 0 ? ')' : ''}</td>
                </tr>
              ))}
            </tfoot>
          </table>
        </div>
  )
}

/** A PO's cash: a link straight to the PO and the items it buys (owner, 2026-11-06). */
function PoFact({ v }: { v: CashVoucher }) {
  const po = v.purchaseOrder
  const lines = po?.lines ?? []
  return (
    <div className="sm:col-span-2">
      <dt className="text-xs uppercase tracking-wider text-white/40">For purchase order</dt>
      <dd className="text-white/85 font-semibold break-words">
        <Link href={`/procurement?po=${v.purchaseOrderId}`} className="underline underline-offset-2" style={{ color: 'var(--erp-primary)' }}>
          {po?.reference ?? 'Open the purchase order'}
        </Link>
        {po ? ` — ${po.supplier.name}` : ''}
        <span className="block text-xs font-normal text-white/55 mt-0.5">
          Paid into the buyer&rsquo;s petty-cash box{v.toBoxName ? ` (${v.toBoxName})` : ''}, not an expense — the goods are booked when the PO is received.
        </span>
      </dd>
      {lines.length > 0 && <ItemsTable lines={lines} totalLabel="PO total" totalCents={po?.totalCents ?? lines.reduce((x, l) => x + l.totalCents, 0)} />}
      <PoCashCheck v={v} />
    </div>
  )
}

function Fact({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? 'sm:col-span-2' : undefined}>
      <dt className="text-xs uppercase tracking-wider text-white/40">{label}</dt>
      <dd className="text-white/85 font-semibold break-words">{value}</dd>
    </div>
  )
}

/** Requested → Finance → CEO → Paid → Cash received → Documents → Verified & booked; done steps are green. */
function Steps({ v }: { v: CashVoucher }) {
  const paid = !!v.disbursedAt
  const docs = v.supportingCount ?? v.receiptCount ?? 0
  const legacy = !v.expenseOnVerify && paid
  const verifiedAt = v.postedAt ?? v.docsVerifiedAt ?? null
  type S = { title: string; who: string | null; when: string | null; state: 'done' | 'bad' | 'todo' }
  const financeAt = v.financeApprovedAt ?? v.hodSignedAt ?? null
  const financeBy = v.financeApprovedByName ?? v.hodSignedByName ?? null
  const rejectedBeforeCeo = v.status === 'rejected' && !v.directorSignedAt
  const steps: S[] = [
    { title: 'Requested', who: v.submittedByName ?? v.preparedByName ?? null, when: v.submittedAt ?? v.createdAt, state: 'done' },
    { title: 'Finance', who: financeBy, when: financeAt, state: financeAt ? 'done' : rejectedBeforeCeo && !financeAt ? 'bad' : v.status === 'returned' ? 'bad' : 'todo' },
    rejectedBeforeCeo && financeAt
      ? { title: 'CEO', who: v.rejectedByName ?? null, when: v.rejectedAt ?? null, state: 'bad' }
      : { title: 'CEO', who: v.directorSignedByName ?? null, when: v.directorSignedAt, state: v.directorSignedAt ? 'done' : 'todo' },
    { title: v.bookedAtPay ? 'Paid & booked' : 'Paid', who: v.paidByName ?? null, when: v.disbursedAt ?? null, state: paid ? 'done' : 'todo' },
    { title: 'Cash received', who: v.cashReceivedAt ? (v.cashReceivedByName ?? v.receiverName ?? null) : null, when: v.cashReceivedAt ?? null, state: v.cashReceivedAt ? 'done' : 'todo' },
    {
      title: v.closed ? 'Documents — closed' : 'Documents',
      who: v.sentBack ? 'Sent back by finance' : docs ? `${docs} file${docs === 1 ? '' : 's'}` : null,
      when: null,
      state: v.sentBack || v.overdue ? 'bad' : docs > 0 ? 'done' : 'todo',
    },
    {
      title: legacy ? (v.status === 'converted' ? 'Converted' : 'Settled') : v.bookedAtPay ? 'Documents checked' : 'Checked & booked',
      who: v.docsVerifiedByName ?? v.postedByName ?? null,
      when: verifiedAt ?? v.settledAt ?? null,
      state: v.status === 'posted' || v.status === 'settled' || v.status === 'converted' ? 'done' : 'todo',
    },
  ]
  return (
    <ol className="grid grid-cols-2 sm:grid-cols-7 gap-2">
      {steps.map((s) => (
        <li key={s.title} className="rounded-xl p-3" style={card}>
          <div className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 rounded-full shrink-0 ${s.state === 'done' ? 'bg-accent' : s.state === 'bad' ? 'bg-s-red' : 'border border-white/25'}`} />
            <span className={`text-xs font-black ${s.state === 'done' ? 'text-success' : s.state === 'bad' ? 'text-s-red' : 'text-white/45'}`}>{s.title}</span>
          </div>
          <p className="text-xs text-white/60 mt-1 truncate">{s.state === 'todo' ? 'Waiting' : (s.who ?? '—')}</p>
          {s.state !== 'todo' && s.when && <p className="text-xs text-s-muted">{fmtDateTime(s.when)}</p>}
        </li>
      ))}
    </ol>
  )
}

/** Finance approves: may still fix the account and discount in the same call. */
function FinanceApprovePanel({ v, onDone }: { v: CashVoucher; onDone: () => void }) {
  if (v.purchaseOrderId) return <PoFinanceApprovePanel v={v} onDone={onDone} />
  return <ExpenseFinanceApprovePanel v={v} onDone={onDone} />
}

/** A PO's cash voucher (owner, 2026-11-10): the CEO already approved the PO, so finance's approval makes it ready to pay. */
function PoFinanceApprovePanel({ v, onDone }: { v: CashVoucher; onDone: () => void }) {
  const approve = useMutation({
    mutationFn: () => api.post(`${CV_BASE}/${v.id}/finance-approve`, {}, { tenantId: v.tenantId }),
    meta: { inlineErrors: true },
    onSuccess: () => { toast.success('Approved by finance — ready to pay.'); onDone() },
  })
  return (
    <div className="rounded-2xl p-5 space-y-3" style={{ background: 'var(--surface)', border: '1px solid rgb(var(--erp-primary-rgb) / 0.35)' }}>
      <p className="text-sm font-black text-white/90">Finance approval</p>
      <p className="text-xs text-s-muted">
        The CEO approved {v.purchaseOrder?.reference ?? 'the purchase order'}. Check the amount and who takes the cash, then approve it — it is then ready to pay.
        To change anything, change the PO (or reject this voucher).
      </p>
      {approve.error && <ErrorBanner message={errorWords(approve.error)} />}
      <Button type="submit" disabled={approve.isPending} onClick={() => { approve.reset(); approve.mutate() }}>
        {approve.isPending ? 'Approving…' : 'Approve — ready to pay'}
      </Button>
    </div>
  )
}

function ExpenseFinanceApprovePanel({ v, onDone }: { v: CashVoucher; onDone: () => void }) {
  const { data: cats } = useCategories()
  const categories = (cats?.categories ?? []).filter((c) => c.kind === 'expense')
  const accounts = useExpenseAccounts(v.tenantId)
  const [category, setCategory] = useState(v.category ?? '')
  const [discountCents, setDiscountCents] = useState(v.discountCents ?? 0)
  const gross = v.grossOrAmountCents ?? v.grossCents ?? v.amountCents + (v.discountCents ?? 0)
  const isCode = /^\d{4}$/.test(category)
  const changed = category !== (v.category ?? '') || discountCents !== (v.discountCents ?? 0)
  const asset = !!v.assetClassId
  const ok = (asset || !!category) && discountCents >= 0 && discountCents < gross
  const approve = useMutation({
    mutationFn: () => api.post(`${CV_BASE}/${v.id}/finance-approve`, {
      ...(!asset && category !== (v.category ?? '') ? (isCode ? { accountCode: category } : { categoryKey: category }) : {}),
      ...(discountCents !== (v.discountCents ?? 0) && v.canEditDiscount !== false ? { discountCents } : {}),
    }, { tenantId: v.tenantId }),
    meta: { inlineErrors: true },
    onSuccess: () => { toast.success('Approved by finance — now waiting for the CEO.'); onDone() },
  })
  return (
    <div className="rounded-2xl p-5 space-y-3" style={{ background: 'var(--surface)', border: '1px solid rgb(var(--erp-primary-rgb) / 0.35)' }}>
      <p className="text-sm font-black text-white/90">Finance approval</p>
      <p className="text-xs text-s-muted">Check the expense account and set a discount if there is one, then send it to the CEO.</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <FieldLabel htmlFor="fa-category">{asset ? 'Booked to' : 'Expense account'}</FieldLabel>
          <div className="mt-1">
            {asset ? (
              <p id="fa-category" className="text-sm text-white/80">{accountWords(v, categories)} — change it with Edit.</p>
            ) : <Select id="fa-category" value={category} onChange={(e) => setCategory(e.target.value)} className={fieldCls}>
              {!categories.some((c) => c.key === category) && !accounts.some((a) => a.code === category) && category && <option value={category}>{category}</option>}
              <option value="">— pick —</option>
              {categories.map((c) => <option key={c.key} value={c.key}>{c.label} ({c.code})</option>)}
              <ExpenseAccountOptions accounts={accounts} exclude={new Set(categories.map((c) => c.code))} />
            </Select>}
          </div>
        </div>
        <div>
          <FieldLabel htmlFor="fa-discount">Discount (PKR)</FieldLabel>
          <div className="mt-1"><MoneyInput id="fa-discount" value={discountCents} onChange={setDiscountCents} className={fieldCls} ariaLabel="Discount in rupees" /></div>
          <p className="text-xs text-s-muted mt-1">Total to pay PKR {formatPkr(Math.max(0, gross - discountCents))}</p>
        </div>
      </div>
      {approve.error && <ErrorBanner message={errorWords(approve.error)} />}
      <Button type="submit" disabled={!ok || approve.isPending} 
        onClick={() => { approve.reset(); approve.mutate() }}>
        {approve.isPending ? 'Approving…' : changed ? 'Save changes & approve' : 'Approve and send to the CEO'}
      </Button>
    </div>
  )
}

const ACTION_WORDS: Record<string, string> = {
  create: 'Raised', submitted: 'Submitted to finance', update: 'Edited', finance_approve: 'Approved by finance', finance_approved: 'Approved by finance',
  approve: 'Approved by the CEO', approved: 'Approved by the CEO', return: 'Returned for correction', returned: 'Returned for correction',
  confirm_received: 'Cash received confirmed', resubmit: 'Resubmitted', reject: 'Rejected', rejected: 'Rejected', cancel: 'Cancelled', cancelled: 'Cancelled', pay: 'Cash paid',
  document_add: 'Document added', document_remove: 'Document removed', receipt_add: 'Receipt added', receipt_remove: 'Receipt removed',
  spend: 'Spend recorded', verify_docs: 'Documents verified & expense booked', export: 'Exported', settle: 'Receipts submitted',
  return_change: 'Change returned', send_back: 'Sent back by finance for documents', settlement_line_reclass: 'Line moved to another account', name_holder: 'Holder named',
}

function noteOf(r: HistoryRow): string | null {
  const a = (r.after ?? null) as Record<string, unknown> | null
  const n = a && typeof a === 'object' ? (a['note'] ?? a['returnNote'] ?? a['rejectNote'] ?? a['cancelNote']) : null
  return typeof n === 'string' && n ? n : null
}

/** The voucher's audit trail, oldest first. */
function History({ id }: { id: string }) {
  const { data, isLoading } = useHistory(id)
  const rows: HistoryRow[] = Array.isArray(data) ? data : (data?.items ?? [])
  return (
    <div className="rounded-2xl p-5" style={card}>
      <p className="text-sm font-black text-white/80 mb-2">History</p>
      {isLoading && <p className="text-xs text-s-muted">Loading…</p>}
      {!isLoading && rows.length === 0 && <p className="text-xs text-s-muted">Nothing recorded yet.</p>}
      <ol className="space-y-1.5">
        {rows.map((r, i) => (
          <li key={r.id ?? i} className="text-xs flex flex-wrap gap-x-3">
            <span className="text-white/40 tabular-nums shrink-0">{fmtDateTime(r.at)}</span>
            <span className="font-bold text-white/80">{r.userName ?? '—'}</span>
            <span className="text-white/65">{ACTION_WORDS[r.action] ?? r.action.replace(/_/g, ' ')}{noteOf(r) ? ` — ${noteOf(r)}` : ''}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}

/**
 * Approved: whoever pays picks where the cash comes from and confirms it was handed over. One grouped picker
 * (owner, 2026-10-16): petty-cash boxes (the custodian's own; finance and managers every open box of the
 * company), cash on hand (the safe) and the company's bank accounts — those two for finance and the CEO only.
 * The server's GET /:id/pay-sources decides what is listed; POST /:id/pay re-checks it.
 */
function PayPanel({ v, onDone }: { v: CashVoucher; onDone: () => void }) {
  const confirm = useConfirm()
  const { data: src, isLoading } = usePaySources(v)
  const boxes = src?.boxes ?? []
  const banks = src?.banks ?? []
  // A payee voucher may also be booked on credit (2026-10-19): a supplier bill, no cash handed over.
  const creditOk = v.kind === 'expense' && !!v.supplierId
  const options: string[] = [
    ...boxes.map((b) => `box:${b.id}`),
    ...(src?.cashOnHand ? ['cash'] : []),
    ...banks.map((b) => `bank:${b.id}`),
    ...(creditOk ? ['credit'] : []),
  ]
  // "To pay from" chosen at raise prefills the pick (finance may change it).
  const planned = v.payFrom === 'credit' && creditOk ? 'credit'
    : v.payFrom === 'bank' && v.payFromBankAccountId && banks.some((b) => b.id === v.payFromBankAccountId) ? `bank:${v.payFromBankAccountId}`
    : v.payFrom === 'bank' && banks.length === 1 ? `bank:${banks[0]!.id}`
    : v.payFrom === 'cash' && src?.cashOnHand ? 'cash' : ''
  const preferred = planned || (v.boxId && boxes.some((b) => b.id === v.boxId) ? `box:${v.boxId}` : options.length === 1 ? options[0]! : '')
  const [pick, setPick] = useState('')
  const chosen = pick || preferred
  const box = chosen.startsWith('box:') ? boxes.find((b) => `box:${b.id}` === chosen) ?? null : null
  const bank = chosen.startsWith('bank:') ? banks.find((b) => `bank:${b.id}` === chosen) ?? null : null
  const credit = chosen === 'credit'
  const fromWords = box ? box.name : bank ? bank.name : chosen === 'cash' ? 'cash on hand' : credit ? `credit from ${v.supplierName ?? 'the supplier'}` : ''
  const holder = v.holderName ?? v.payeeName
  // The pay books the expense, so the server's equipment check runs here: a purpose that looks like equipment is
  // refused (USE_CAPEX) until finance says it is not equipment, with a reason (flagged for the CEO).
  const [notEquipment, setNotEquipment] = useState(false)
  const [notEquipmentReason, setNotEquipmentReason] = useState('')
  // Internal payment classification (2026-10-20): required on a payment; on credit no cash leaves (no payment).
  // Chosen at raise (finance / the CEO) → prefilled here; finance may still change it.
  const [cls, setCls] = useState<PaymentClassificationValue>(v.classification
    ? { classification: v.classification, taxStatus: v.taxStatus ?? '', nonDeductionReason: v.nonDeductionReason ?? '' }
    : EMPTY_PAYMENT_CLASSIFICATION)
  // A PO's cash (owner, 2026-11-03) is not a payment: it moves into the buyer's box (Dr 1011) — no classification.
  const forPo = !!v.purchaseOrderId
  // The buyer's pay-back (owner, 2026-11-18): the pay IS the supplier payment of the bill — classified like one.
  const payBack = !!v.reimbursesBillId
  const clsError = credit || forPo ? null : paymentClassificationError(cls)
  const pay = useMutation({
    mutationFn: () => api.post(`${CV_BASE}/${v.id}/pay`,
      {
        ...(box ? { source: 'box', boxId: box.id } : bank ? { source: 'bank', bankAccountId: bank.id } : credit ? { source: 'credit' } : { source: 'cash_on_hand' }),
        ...(notEquipment && { notEquipment: true, notEquipmentReason: notEquipmentReason.trim() }),
        ...(credit || forPo ? {} : paymentClassificationBody(cls)),
      },
      { tenantId: v.tenantId }),
    meta: { inlineErrors: true },
    onSuccess: () => {
      toast.success(payBack ? `${holder} is paid back — ${v.reimbursedBill?.billNumber ? `bill ${v.reimbursedBill.billNumber}` : 'the bill'} is paid.` : forPo ? `${v.number} is paid into ${holder}'s cash box — receive the PO when the goods arrive.` : `${v.number} is paid and booked — now waiting for the supporting documents.`)
      onDone()
    },
  })
  const short = !!box && box.floatCents < v.amountCents
  const nothing = !isLoading && options.length === 0
  const looksLikeEquipment = notEquipment || (pay.error instanceof ApiError && pay.error.code === 'USE_CAPEX')
  const overrideIncomplete = notEquipment && notEquipmentReason.trim().length < 10
  return (
    <div className="rounded-2xl p-5 space-y-3" style={{ background: 'var(--surface)', border: '1px solid rgb(var(--erp-primary-rgb) / 0.35)' }}>
      <p className="text-sm font-black text-white/90">Pay {holder}</p>
      <p className="text-xs text-s-muted">
        Hand PKR {formatPkr(v.amountCents)} to {holder} and confirm here. {payBack
          ? <>{holder} already paid {v.reimbursedBill?.supplier.name ?? 'the supplier'} with his own money for {v.reimbursedBill?.po?.reference ?? 'a purchase order'}.
            Paying him back is the payment of bill {v.reimbursedBill?.billNumber ?? ''} — booked once, nothing else to attach.</>
          : forPo
          ? <>This is the cash for {v.purchaseOrder?.reference ?? 'a purchase order'}: it goes into {holder}&rsquo;s petty-cash box (one is
            opened if they have none) — nothing is expensed. The goods are booked when the PO is received, and the supplier&rsquo;s
            bill is paid from that box.</>
          : v.assetClassId
          ? <>Paying books it to CapEx advances (1340) now, in one entry against where the money comes from (a cash box,
            the cash on hand or a bank), and asks the CEO to approve the equipment onto the fixed-asset register.</>
          : <>Paying books the expense now, in one entry (the voucher&rsquo;s expense account against where the cash comes from).</>}
        {!payBack && <>{' '}The supporting documents are attached under this voucher afterwards and book nothing; any change or overspend is
        corrected with a manual journal.</>}
      </p>
      <Select value={chosen} onChange={(e) => setPick(e.target.value)} className={fieldCls} aria-label="Pay from" disabled={isLoading || nothing}>
        {options.length !== 1 && <option value="">{isLoading ? 'Loading…' : '— pay from —'}</option>}
        {boxes.length > 0 && (
          <optgroup label="Petty cash boxes">
            {boxes.map((b) => (
              <option key={b.id} value={`box:${b.id}`}>
                {b.name} · PKR {formatPkr(b.floatCents)}{!b.mine && b.custodianName ? ` · held by ${b.custodianName}` : ''}
              </option>
            ))}
          </optgroup>
        )}
        {src?.cashOnHand && (
          <optgroup label="Cash on hand">
            <option value="cash">Cash on hand (safe)</option>
          </optgroup>
        )}
        {creditOk && (
          <optgroup label="On credit">
            <option value="credit">Credit — {v.supplierName ?? 'supplier'} (supplier bill)</option>
          </optgroup>
        )}
        {banks.length > 0 && (
          <optgroup label="Bank accounts">
            {banks.map((b) => (
              <option key={b.id} value={`bank:${b.id}`}>{b.name}{b.bankName && !b.name.includes(b.bankName) ? ` · ${b.bankName}` : ''}{b.accountCode ? ` · ${b.accountCode}` : ''}</option>
            ))}
          </optgroup>
        )}
      </Select>
      {nothing && (
        <p className="text-xs" style={{ color: 'var(--erp-warning)' }}>
          Nothing to pay this from: you hold no open cash box of this company. Finance or the CEO can pay it from a box, cash on hand or a bank account.
        </p>
      )}
      {short && <p className="text-xs text-s-red font-bold">{box!.name} holds PKR {formatPkr(box!.floatCents)} — less than this voucher. Top it up first, or pay from another source.</p>}
      {pay.error && <ErrorBanner message={errorWords(pay.error)} />}
      {looksLikeEquipment && (
        <div className="space-y-2">
          <p className="text-xs text-white/60">
            Equipment goes on the register through CapEx (Finance → Project tracker → Quick buy), not a cash voucher. If this
            is not equipment, say why — it is booked to the voucher&rsquo;s expense account and flagged for the CEO.
          </p>
          <CheckLabel className="flex items-center gap-2 text-xs font-bold text-white/80">
            <input type="checkbox" checked={notEquipment} onChange={(e) => setNotEquipment(e.target.checked)} />
            This is not equipment
          </CheckLabel>
          {notEquipment && (
            <Textarea value={notEquipmentReason} onChange={(e) => setNotEquipmentReason(e.target.value)} rows={2} maxLength={500}
              className={fieldCls} placeholder="Why this is not equipment (at least 10 characters)" aria-label="Why this is not equipment" />
          )}
        </div>
      )}
      {!credit && !forPo && <PaymentClassificationFields value={cls} onChange={setCls} compact />}
      <Button type="submit" disabled={pay.isPending || !chosen || overrideIncomplete || !!clsError} title={clsError ?? undefined} 
        onClick={async () => {
          const what = payBack ? `the payment of bill ${v.reimbursedBill?.billNumber ?? ''}` : forPo ? `put into ${holder}'s petty-cash box (no expense)` : v.assetClassId ? 'booked to CapEx advances (the CEO then approves the capitalisation)' : 'booked as expense now'
          const ok = await confirm(credit
            ? { title: `Book ${v.number} on credit?`, body: `PKR ${formatPkr(v.amountCents)} is owed to ${v.supplierName ?? 'the supplier'} — ${v.assetClassId ? 'the CapEx line and its capitalisation request are raised' : 'a supplier bill is raised'}; no cash is handed over.`, confirmLabel: 'Book on credit' }
            : { title: `Cash handed to ${holder}?`, body: `PKR ${formatPkr(v.amountCents)} for ${v.number} is paid from ${fromWords} and ${what}.`, confirmLabel: 'Cash handed over' })
          if (ok) { pay.reset(); pay.mutate() }
        }}>
        {pay.isPending ? 'Paying…' : credit ? 'Book on credit' : `Cash handed to ${holder}`}
      </Button>
    </div>
  )
}

/** A legacy paid voucher with nobody named: finance names who holds the cash. */
/**
 * A pay-back voucher whose bill was voided can never be paid (owner, 2026-12-01: "Bill … is void" was a dead end).
 * The way on is procurement's own "book the bill again" on the GRN: it cancels this voucher and raises a new one for
 * the new total. Offered here so finance does not have to go and find the GRN.
 */
function BillVoidPanel({ v, onDone }: { v: CashVoucher; onDone: () => void }) {
  const qc = useQueryClient()
  const role = useAuthStore((s) => s.user?.role)
  const bill = v.reimbursedBill!
  const holder = v.holderName ?? v.payeeName ?? 'the buyer'
  const items = bill.itemsCents ?? 0
  const oldTax = bill.taxCents ?? 0
  const [tax, setTax] = useState(0)
  const [reason, setReason] = useState('')
  const [fresh, setFresh] = useState<{ id: string; number: string } | null>(null)
  const book = useMutation({
    mutationFn: () => api.post<{ billNumber: string; payBackVoucher: { id: string; number: string } | null }>(
      `/procurement/grns/${bill.rebill!.grnId}/rebill`, { taxCents: tax, reason: reason.trim() }, { tenantId: v.tenantId }),
    onSuccess: (r) => {
      toast.success(`Bill booked again as ${r.billNumber}${r.payBackVoucher ? ` — new voucher ${r.payBackVoucher.number} is ready to pay` : ''}.`)
      setFresh(r.payBackVoucher)
      void qc.invalidateQueries({ queryKey: [CV_ROOT] })
      onDone()
    },
  })
  const tooMuch = role !== 'admin' && tax > oldTax
  return (
    <div className="rounded-2xl p-5 space-y-3" style={{ background: 'var(--surface)', border: '1px solid rgb(var(--erp-primary-rgb) / 0.35)' }}>
      <p className="text-sm font-black text-white/90">Bill {bill.billNumber} was voided — this voucher cannot be paid</p>
      <p className="text-xs text-s-muted">
        {holder} is paid back against the supplier&rsquo;s bill, and that bill is void. Book the bill again with the correct sales tax:
        this voucher is cancelled and a new one is raised for the new total, ready to pay.
      </p>
      {fresh ? (
        <Link href={`/finance/cash-vouchers/${fresh.id}`} className={primaryBtn}>Open the new voucher {fresh.number}</Link>
      ) : !bill.rebill ? (
        <p className="text-xs text-s-muted">This bill has no approved receipt (GRN) to book it from. Open the purchase order {bill.po?.reference ?? ''} in Procurement, or cancel this voucher.</p>
      ) : (
        <form noValidate className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length < 10 || tooMuch || book.isPending) return; book.mutate() }}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <FieldLabel htmlFor="rb-tax">Sales tax on the invoice (PKR)</FieldLabel>
              <div className="mt-1"><MoneyInput id="rb-tax" value={tax} onChange={setTax} className={fieldCls} ariaLabel="Sales tax on the invoice in rupees" /></div>
              <p className="mt-1 text-xs text-s-muted">0 if the invoice carries none. The voided bill had PKR {formatPkr(oldTax)}.</p>
            </div>
            <div>
              <FieldLabel htmlFor="rb-reason">Why the bill is booked again</FieldLabel>
              <div className="mt-1"><input id="rb-reason" value={reason} onChange={(e) => setReason(e.target.value)} className={fieldCls} placeholder="e.g. The invoice carries no sales tax" /></div>
              {reason && reason.trim().length < 10 && <p className="mt-1 text-xs text-s-red">At least 10 characters.</p>}
            </div>
          </div>
          <div className="rounded-xl border border-s-border p-3 text-sm space-y-1" aria-live="polite">
            <div className="flex justify-between gap-3"><span className="text-s-muted">Items ({bill.rebill.grnNumber})</span><span className="font-semibold text-white/85">PKR {formatPkr(items)}</span></div>
            <div className="flex justify-between gap-3"><span className="text-s-muted">Sales tax</span><span className="font-semibold text-white/85">PKR {formatPkr(tax)}</span></div>
            <div className="flex justify-between gap-3 border-t border-s-border pt-1"><span className="font-bold text-white/90">New amount to pay {holder}</span><span className="font-black text-white/90">PKR {formatPkr(items + tax)}</span></div>
          </div>
          {tooMuch && <p className="text-xs text-s-red">Only the CEO can book it with more sales tax than before.</p>}
          {book.error && <ErrorBanner message={errorWords(book.error)} />}
          <Button type="submit" disabled={book.isPending || reason.trim().length < 10 || tooMuch}>{book.isPending ? 'Booking…' : 'Book the bill again'}</Button>
        </form>
      )}
    </div>
  )
}

function NameHolder({ v, onDone }: { v: CashVoucher; onDone: () => void }) {
  const { data: staff = [] } = useStaffNames()
  const [who, setWho] = useState('')
  const save = useMutation({
    mutationFn: () => api.patch(`${CV_BASE}/${v.id}`, { holderUserId: who }, { tenantId: v.tenantId }),
    meta: { inlineErrors: true },
    onSuccess: () => { toast.success('Holder named.'); onDone() },
  })
  return (
    <div className="rounded-2xl p-5 space-y-3 bg-s-red-dim border border-s-red/30">
      <p className="text-sm font-black text-s-red">Needs review — nobody is named as holding this cash</p>
      <p className="text-xs text-white/65">Paid under the old voucher flow. Name the person who took the cash; they then bring the receipts.</p>
      <Select value={who} onChange={(e) => setWho(e.target.value)} className={fieldCls} aria-label="Who took the cash">
        <option value="">— who took the cash —</option>
        {staff.filter((u) => !u.tenantId || u.tenantId === v.tenantId).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
      </Select>
      {save.error && <ErrorBanner message={errorWords(save.error)} />}
      <Button type="submit" disabled={!who || save.isPending} onClick={() => save.mutate()}>Name the holder</Button>
    </div>
  )
}

/**
 * A PO's cash vs what the buyer really bought (owner, 2026-11-18: "make sure no extra amount is lost"). Unpaid: the
 * amount already follows the PO. Paid: the extra still in the buyer's box, with "Return the extra" for finance / the
 * CEO (POST /:id/return-po-excess — the box hands it back to the safe or a bank).
 */
function PoCashCheck({ v }: { v: CashVoucher }) {
  const qc = useQueryClient()
  const role = useAuthStore((s) => s.user?.role ?? '')
  const f = v.poCash
  const [dest, setDest] = useState<'safe' | 'bank'>('safe')
  const ret = useMutation({
    mutationFn: () => api.post(`${CV_BASE}/${v.id}/return-po-excess`, { destination: dest }, { tenantId: v.tenantId }),
    meta: { inlineErrors: true },
    onSuccess: () => {
      toast.success(`PKR ${formatPkr(f?.excessCents ?? 0)} returned from the buyer's box`)
      void qc.invalidateQueries({ queryKey: [CV_ROOT] })
      void qc.invalidateQueries({ queryKey: ['petty-cash-boxes'] })
    },
  })
  if (!f || !f.paid || f.boughtCents == null) return null
  const canReturn = (role === 'finance' || role === 'admin') && f.excessCents > 0 && !!f.boxId
  return (
    <div className="mt-3 rounded-xl p-3 space-y-2 text-xs" style={{ background: f.excessCents > 0 || f.shortCents > 0 ? 'color-mix(in srgb, var(--erp-warning) 12%, transparent)' : 'rgb(var(--erp-success-rgb) / 0.08)' }}>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div><p className="text-white/45 uppercase tracking-wider">Cash given</p><p className="font-bold text-white/90">PKR {formatPkr(f.givenCents, { decimals: true })}</p></div>
        <div><p className="text-white/45 uppercase tracking-wider">Actually bought</p><p className="font-bold text-white/90">PKR {formatPkr(f.boughtCents, { decimals: true })}</p></div>
        <div><p className="text-white/45 uppercase tracking-wider">Returned</p><p className="font-bold text-white/90">PKR {formatPkr(f.returnedCents, { decimals: true })}</p></div>
        <div>
          <p className="text-white/45 uppercase tracking-wider">{f.shortCents > 0 ? 'Buyer short' : 'Extra with buyer'}</p>
          <p className="font-black" style={{ color: f.excessCents > 0 || f.shortCents > 0 ? 'var(--erp-warning)' : 'var(--erp-success)' }}>
            PKR {formatPkr(f.shortCents > 0 ? f.shortCents : f.excessCents, { decimals: true })}
          </p>
        </div>
      </div>
      {f.excessCents > 0 && <p className="text-white/70">The buyer bought less than he was given. The extra is still in his petty-cash box{v.toBoxName ? ` (${v.toBoxName})` : ''} until it is returned.</p>}
      {f.shortCents > 0 && <p className="text-white/70">The buyer spent more than he was given — top his box up from Petty cash.</p>}
      {canReturn && (
        <div className="flex flex-wrap items-center gap-2">
          <Select value={dest} onChange={(e) => setDest(e.target.value as 'safe' | 'bank')} className={`${fieldCls} w-auto`} aria-label="Return the extra to">
            <option value="safe">To cash on hand (safe)</option>
            <option value="bank">To the bank</option>
          </Select>
          <Button type="submit" disabled={ret.isPending} onClick={() => { ret.reset(); ret.mutate() }}>
            {ret.isPending ? 'Returning…' : `Return the extra PKR ${formatPkr(f.excessCents)}`}
          </Button>
        </div>
      )}
      {ret.error && <ErrorBanner message={errorWords(ret.error)} />}
    </div>
  )
}

/**
 * Void a PAID voucher (owner, 2026-11-18): finance asks with a reason, the CEO approves (the CEO's own void is at
 * once). The cash goes back where it came from (a box: the same box; cash on hand / a bank: the pay is reversed) and
 * the expense is undone. Shows the voided state, a pending request (withdraw / approve / reject) or the ask.
 */
function VoidPanel({ v, isKeeper, onDone }: { v: CashVoucher; isKeeper: boolean; onDone: () => void }) {
  const confirm = useConfirm()
  const isCeo = useAuthStore((st) => st.user?.role) === 'admin'
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [rejectNote, setRejectNote] = useState('')
  const [rejecting, setRejecting] = useState(false)
  // A pay-back paid with a wrong sales tax (owner, 2026-11-24): the void carries the CORRECT tax, the extra is credited
  // on the bill and the new pay-back voucher is raised for the right amount.
  const billTax = v.reimbursesBillId ? (v.reimbursedBill?.taxCents ?? 0) : 0
  const [fixTax, setFixTax] = useState(false)
  const [rightTax, setRightTax] = useState(0)
  const pin = v.tenantId ? { tenantId: v.tenantId } : undefined
  const m = useMutation({
    mutationFn: ({ path, body }: { path: string; body: Record<string, unknown> }) => api.post<unknown>(`${CV_BASE}/${path}`, body, pin),
    meta: { inlineErrors: true },
    onSuccess: (_r, { path }) => {
      toast.success(path.endsWith('/void')
        ? (isCeo ? 'Voucher voided — the cash is back and the expense undone.' : 'Void request sent to the CEO.')
        : path.endsWith('/approve') ? 'Voucher voided — the cash is back and the expense undone.'
          : path.endsWith('/reject') ? 'Void request rejected — the voucher stays as it is.' : 'Void request withdrawn.')
      setOpen(false); setReason(''); setRejecting(false); setRejectNote(''); setFixTax(false); setRightTax(0); onDone()
    },
  })
  const where = v.paySource === 'box' ? `back into ${v.paidFrom ?? 'the petty-cash box'}` : v.paySource === 'bank' ? `back to ${v.paidFrom ?? 'the bank'}` : 'back to cash on hand'
  // What the void does, in words (the server's voidEffect covers PO cash and pay-backs).
  const effect = v.voidEffect ?? `the money goes ${where} and the expense is undone`

  if (v.status === 'voided') {
    return (
      <div className="rounded-2xl p-4 bg-s-red-dim border border-s-red/30">
        <p className="text-sm font-black text-s-red">Voided{v.voidedByName ? ` by ${v.voidedByName}` : ''}{v.voidedAt ? ` · ${fmtDateTime(v.voidedAt)}` : ''}</p>
        {v.voidReason && <p className="text-sm text-white/75 mt-1 whitespace-pre-wrap">{v.voidReason}</p>}
        <p className="text-xs text-s-muted mt-1">{v.purchaseOrderId
          ? `The PO cash still with the buyer came back out of his box (${where.replace(/^back /, '')}); the buyer is paid back at the PO's bill instead.`
          : v.voidedBillId
            ? 'The supplier payment was undone — the bill owes again and a new pay-back voucher was raised.'
            : `The PKR ${formatPkr(v.amountCents)} went ${where} and the expense was undone.`} The documents stay below.</p>
      </div>
    )
  }
  const r = v.voidRequest
  if (r) {
    return (
      <div className="rounded-2xl p-4 border space-y-2" style={{ background: 'color-mix(in srgb, var(--erp-warning) 12%, transparent)', borderColor: 'var(--erp-warning)' }}>
        <p className="text-sm font-black text-white/90">Void waiting for the CEO{r.requestedByName ? ` — asked by ${r.requestedByName}` : ''} · {fmtDateTime(r.createdAt)}</p>
        <p className="text-sm text-white/80 whitespace-pre-wrap">{r.reason}</p>
        {r.correctTaxCents != null && (
          <p className="text-sm font-semibold text-white/85">Sales tax corrected to PKR {formatPkr(r.correctTaxCents, { decimals: true })} — the extra is credited on the bill and the new pay-back voucher is raised for the right amount.</p>
        )}
        <p className="text-xs text-s-muted">Nothing has changed yet. Once approved, {effect}.</p>
        <div className="flex flex-wrap gap-2">
          {r.canDecide && (
            <Button size="sm" type="submit" disabled={m.isPending}
              onClick={async () => { if (await confirm({ title: `Void ${v.number}?`, body: `${effect[0]!.toUpperCase()}${effect.slice(1)}.`, confirmLabel: 'Approve void' })) m.mutate({ path: `void-requests/${r.id}/approve`, body: {} }) }}>
              Approve void
            </Button>
          )}
          {r.canDecide && <Button size="sm" variant="danger" type="submit" disabled={m.isPending} onClick={() => setRejecting((x) => !x)}>Reject</Button>}
          {r.canWithdraw && !r.canDecide && (
            <Button size="sm" variant="secondary" type="submit" disabled={m.isPending} onClick={() => m.mutate({ path: `void-requests/${r.id}/withdraw`, body: {} })}>Withdraw request</Button>
          )}
        </div>
        {rejecting && (
          <div className="space-y-2">
            <Textarea value={rejectNote} onChange={(e) => setRejectNote(e.target.value)} rows={2} maxLength={500} placeholder="Why not? (at least 10 characters)" className={fieldCls} />
            <Button size="sm" variant="danger" type="submit" disabled={m.isPending || rejectNote.trim().length < 10}
              onClick={() => m.mutate({ path: `void-requests/${r.id}/reject`, body: { note: rejectNote.trim() } })}>
              {m.isPending ? 'Saving…' : 'Reject void'}
            </Button>
          </div>
        )}
        {m.error && <ErrorBanner message={errorWords(m.error)} />}
      </div>
    )
  }
  if (!v.canRequestVoid) {
    if ((v.canSeeVoid || isKeeper) && v.voidBlockedReason) {
      return (
        <div className="rounded-2xl p-4 space-y-1" style={card}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-black text-white/85">Void this voucher</p>
            <Button variant="danger" size="sm" type="button" disabled>{isCeo ? 'Void voucher' : 'Request void'}</Button>
          </div>
          <p className="text-xs text-s-muted">Cannot be voided here: {v.voidBlockedReason}</p>
        </div>
      )
    }
    return null
  }
  return (
    <div className="rounded-2xl p-4 space-y-2" style={card}>
      {!open ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-s-muted">Paid by mistake, or the cash came back? Void it: {effect}{isCeo ? '' : ' — once the CEO approves'}.</p>
          <Button variant="danger" size="sm" type="submit" onClick={() => setOpen(true)}>{isCeo ? 'Void voucher' : 'Request void'}</Button>
        </div>
      ) : (
        <>
          <FieldLabel>Why is this voucher voided? (at least 10 characters — kept in the history)</FieldLabel>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} autoFocus className={fieldCls} />
          {billTax > 0 && (
            <div className="rounded-xl p-3 space-y-2" style={{ border: '1px solid var(--border)' }}>
              <label className="flex items-start gap-2 text-sm text-white/85 cursor-pointer">
                <input type="checkbox" className="mt-1" checked={fixTax} onChange={(e) => setFixTax(e.target.checked)} />
                <span>The sales tax on this bill is wrong (it carries PKR {formatPkr(billTax, { decimals: true })})</span>
              </label>
              {fixTax && (
                <>
                  <FieldLabel>Correct sales tax on the invoice (PKR — 0 if it carries none)</FieldLabel>
                  <MoneyInput value={rightTax} onChange={setRightTax} className={fieldCls} ariaLabel="Correct sales tax in rupees" />
                  {rightTax >= billTax
                    ? <p className="text-xs text-s-red">Enter less than PKR {formatPkr(billTax, { decimals: true })} — the bill already carries that.</p>
                    : <p className="text-xs text-s-muted">PKR {formatPkr(billTax - rightTax, { decimals: true })} is taken off the bill, and the new pay-back voucher is raised for PKR {formatPkr(v.amountCents - (billTax - rightTax), { decimals: true })}. Pay that one; the buyer hands back the difference.</p>}
                </>
              )}
            </div>
          )}
          <p className="text-xs text-s-muted">Make sure the PKR {formatPkr(v.amountCents)} has really come back before {isCeo ? 'voiding' : 'asking'}.</p>
          <div className="flex gap-2">
            <Button variant="danger" size="sm" type="submit" disabled={m.isPending || reason.trim().length < 10 || (fixTax && rightTax >= billTax)}
              onClick={async () => {
                if (!isCeo || await confirm({ title: `Void ${v.number} now?`, body: `${effect[0]!.toUpperCase()}${effect.slice(1)}.`, confirmLabel: 'Void it' })) {
                  m.mutate({ path: `${v.id}/void`, body: { reason: reason.trim(), ...(fixTax && billTax > 0 ? { correctTaxCents: rightTax } : {}) } })
                }
              }}>
              {m.isPending ? 'Saving…' : isCeo ? 'Void now' : 'Send to the CEO'}
            </Button>
            <button onClick={() => { setOpen(false); setReason(''); setFixTax(false) }} className="text-xs font-bold text-white/50 px-2">Keep it</button>
          </div>
        </>
      )}
      {m.error && <ErrorBanner message={errorWords(m.error)} />}
    </div>
  )
}
