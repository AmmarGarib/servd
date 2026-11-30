// The time clock — the one place a punch is taken (decision 32).
//
// A punch is checked against the company's clock-in policy (policy.ts),
// written to the ClockLog punch log (for a login), and turned into that day's
// HR attendance record (hr/attendance.ts) for the employee record linked in
// the ACTIVE company — one login may be an employee in each company, and the
// company is the one they are punching for. A login with no employee record
// (the CEO, an agency user) still punches; it just has no attendance.
//
// Every staff member punches with their OWN login (owner, 2026-10-27: the
// shared kiosk with an employee code + PIN is removed; floor staff sign in with
// a WhatsApp code). Old kiosk punches (`_source` 'kiosk') stay on their
// attendance days and keep counting; the punch report still lists them.
//
// Where (owner, 2026-10-15): every punch is measured against the employee's
// own work locations (policy.ts) and is NEVER refused for where it was taken —
// out of area is recorded on the ClockLog (tenantId, locationId, outOfArea) and
// on the day's attendance, and flagged for HR when the geofence is on.

import type { Prisma } from '@prisma/client'
import { serviceClient as prisma } from '../../lib/prisma.js'
import { AppError } from '../../lib/errors.js'
import { requireTenantId } from '../../lib/tenantScope.js'
import { recordPunch, attendanceKeys, closeMissedDays, isMissedClockOut, type PunchEntry, type PunchResult } from '../hr/attendance.js'
import { getFormat, STANDING_ATTENDANCE } from '../hr/service.js'
import { pktToday } from '../hr/logic.js'
import { recordInternPunch, internOfLogin } from '../hr/internPunch.js'
import { enforceClockInPolicy, flagOutOfArea, type ClockInVerdict } from './policy.js'
import { approvalWaiting } from '../approvals/notify.js'

export interface Actor { id: string; role: string; tenantId: string | null; name?: string | null }
export interface PunchBody { lat?: number; lng?: number; selfieUrl?: string; accuracyM?: number; reason?: string }

const activeCompany = (actor: Actor): string => requireTenantId(actor.tenantId, 'a punch belongs to one company')

/** What the punch screen shows about where the punch was taken. */
const whereOut = (v: ClockInVerdict | null) => v && (v.geofenceMatched != null || v.outOfArea != null)
  ? { locationId: v.locationId, workPinId: v.workPinId ?? null, location: v.locationName, distanceM: v.geofenceDistanceM, radiusM: v.radiusM, matched: v.geofenceMatched, outOfArea: !!v.outOfArea, reason: v.outOfArea ? v.outOfAreaReason : null, flagged: !!(v.enforced && v.outOfArea) }
  : null

/** The verdict's columns on the punch log and the attendance punch. */
const verdictCols = (v: ClockInVerdict | null) => ({
  geofenceMatched: v?.geofenceMatched ?? null, geofenceDistanceM: v?.geofenceDistanceM ?? null,
  locationId: v?.locationId ?? null, outOfArea: v?.outOfArea ?? null,
  // A custom work pin (owner, 2026-10-27): named by its label on the punch.
  workPinId: v?.workPinId ?? null, pinLabel: v?.workPinId ? v.locationName : null,
})

/** What the attendance day needs to hold an out-of-area punch for the HOD (hr/attendance.ts holdDay). */
const holdCols = (v: ClockInVerdict | null, body: PunchBody) => v?.outOfArea
  ? { outOfAreaWhere: { distanceM: v.geofenceDistanceM, location: v.locationName, radiusM: v.radiusM }, holdReason: body.reason?.trim() || null }
  : {}

/** The bell for the HOD when a punch has just held a day (queued, after the commit). */
function heldNotice(r: PunchResult | null, actorId: string | null) {
  if (r?.held && r.recordId) approvalWaiting('hr_request', r.recordId, { round: `ooa:${r.recordId}:${Date.now()}`, actorId })
}

const HOLD_NOTE = 'You are outside your work location, so this punch waits for your manager to approve it. It does not count for pay until then.'

const attendanceOut = (r: PunchResult | null) => r && r.recordId ? { recordId: r.recordId, status: r.status, lateMinutes: r.lateMinutes, ...(r.skipped && { note: r.skipped }), ...(r.held && { held: true, holdNote: HOLD_NOTE }) } : null

/**
 * This login's open clock-in — the last punch-log row when it is an in — and
 * whether it is a forgotten clock-out by now (hr/attendance isMissedClockOut).
 * clockIn, clockOut and GET /time-clock/status all read it, so the status
 * the tablet shows and what a punch does always agree.
 */
export async function openClockIn(userId: string, now = new Date()): Promise<{ since: Date; missed: boolean; tenantId: string | null } | null> {
  const last = await prisma.clockLog.findFirst({ where: { userId }, orderBy: { recordedAt: 'desc' }, select: { type: true, recordedAt: true, tenantId: true } })
  if (last?.type !== 'in') return null
  return { since: last.recordedAt, missed: isMissedClockOut(last.recordedAt, now), tenantId: last.tenantId }
}

/** Close the day a forgotten clock-out left open, in every company this
 *  login is an employee of: clocked out by servd at 12:00 AM, flagged for HR. */
async function closeMissedOutFor(userId: string, at: Date) {
  const emps = await prisma.hrEmployee.findMany({ where: { userId, status: { in: ['active', 'on_leave'] } }, select: { id: true, tenantId: true } })
  for (const e of emps) await closeMissedDays(e.tenantId, e.id, at)
}

const MISSED_OUT_NOTE = 'Your last clock-in was never clocked out, so servd clocked you out at 12:00 AM that night and told HR. Ask HR to correct the time if you left earlier or later.'

export async function clockIn(actor: Actor, body: PunchBody, ip?: string) {
  const activeTenantId = activeCompany(actor)
  // Already clocked in? Return the open punch rather than stacking a second
  // 'in', which would leave an unpaired record and skew the hours pairing —
  // unless that in is a forgotten clock-out (yesterday's, say): then it is
  // closed as a missed punch and today's in goes ahead.
  const now = new Date()
  const open = await openClockIn(actor.id, now)
  if (open && !open.missed) return { alreadyClockedIn: true, since: open.since }

  const emp = await prisma.hrEmployee.findFirst({ where: { userId: actor.id, tenantId: activeTenantId } })
  // A login that is an INTERN (and no employee of the company it has open) punches in the INTERN's company: measured
  // against that company's work locations and office networks, and kept as the intern's attendance there.
  const internRow = emp ? null : await internOfLogin(actor.id)
  const tenantId = internRow?.tenantId ?? activeTenantId
  const verdict = await enforceClockInPolicy(tenantId, actor.role, body, { employeeId: emp?.id ?? null, internId: internRow?.id ?? null, kind: 'in', ip })
  if (open?.missed) await closeMissedOutFor(actor.id, now)
  // One check-in at a time per login: two tabs (or the sign-in and the shell's
  // daily check) racing must not both write an 'in'. Re-read the last punch
  // under a per-login lock before writing.
  const log = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'clock-in:' + actor.id}))`
    const last = await tx.clockLog.findFirst({ where: { userId: actor.id }, orderBy: { recordedAt: 'desc' }, select: { type: true, recordedAt: true } })
    if (last?.type === 'in' && !isMissedClockOut(last.recordedAt, now)) return { already: last.recordedAt }
    return tx.clockLog.create({
      data: {
        userId: actor.id, type: 'in', lat: body.lat ?? null, lng: body.lng ?? null, selfieUrl: body.selfieUrl ?? null,
        ipAddress: ip ?? null, tenantId, ...verdictCols(verdict),
      },
    })
  })
  if ('already' in log) return { alreadyClockedIn: true, since: log.already }
  const att = emp
    ? await recordPunch({
        tenantId, employeeId: emp.id, kind: 'in', at: log.recordedAt, source: 'clock', actorUserId: actor.id, clockLogId: log.id,
        ...verdictCols(verdict), outOfAreaReason: verdict.outOfAreaReason, selfieUrl: body.selfieUrl ?? null, ...holdCols(verdict, body),
      })
    : null
  heldNotice(att, actor.id)
  // A login that is an INTERN of this company: the punch is their attendance (owner, 2026-11-27; hr/internPunch.ts).
  const intern = internRow ? await recordInternPunch({ userId: actor.id, kind: 'in', at: log.recordedAt }).catch(() => null) : null
  await flagOutOfArea({ tenantId, employeeId: emp?.id ?? null, userId: actor.id, name: emp?.fullName ?? actor.name ?? null, kind: 'in', at: log.recordedAt, verdict })
  return {
    clockedInAt: log.recordedAt, geofenceMatched: verdict.geofenceMatched, geofenceDistanceM: verdict.geofenceDistanceM,
    location: verdict.locationName, where: whereOut(verdict), hrLinked: !!emp || !!intern?.recorded, attendance: attendanceOut(att),
    ...(intern?.recorded && { internAttendance: { status: intern.status } }),
    ...(open?.missed && { missedClockOut: { since: open.since, note: MISSED_OUT_NOTE } }),
  }
}

export async function clockOut(actor: Actor, body: PunchBody = {}, ip?: string) {
  const now = new Date()
  const open = await openClockIn(actor.id, now)
  if (!open) return { notClockedIn: true }
  if (open.missed) {
    // Pairing this out with an in from yesterday would book a 25-hour shift.
    // No out is written; the open day is closed as a missed punch for HR.
    await closeMissedOutFor(actor.id, now)
    return { notClockedIn: true, missedClockOut: { since: open.since, note: MISSED_OUT_NOTE } }
  }
  // The out belongs to the company of the in it closes (a legacy in with no
  // company: the active one). It is measured there when the device sent a fix.
  const tenantId = open.tenantId ?? actor.tenantId
  const emps = await prisma.hrEmployee.findMany({ where: { userId: actor.id, status: { in: ['active', 'on_leave'] } } })
  const empThere = tenantId ? emps.find((e) => e.tenantId === tenantId) ?? null : null
  const internThere = tenantId && !empThere ? await internOfLogin(actor.id).then((i) => (i && i.tenantId === tenantId ? i : null)) : null
  const verdict = tenantId ? await enforceClockInPolicy(tenantId, actor.role, body, { employeeId: empThere?.id ?? null, internId: internThere?.id ?? null, kind: 'out', ip }) : null
  const log = await prisma.clockLog.create({
    data: {
      userId: actor.id, type: 'out', lat: body.lat ?? null, lng: body.lng ?? null, selfieUrl: body.selfieUrl ?? null, ipAddress: ip ?? null,
      tenantId: tenantId ?? null, ...verdictCols(verdict),
    },
  })
  // Close the open day wherever it is: the in's company first, then any other
  // company this login is an employee in (they clocked in there).
  emps.sort((a, b) => Number(b.tenantId === tenantId) - Number(a.tenantId === tenantId))
  let att: PunchResult | null = null
  for (const e of emps) {
    const measured = e.tenantId === tenantId ? verdict : null
    const r = await recordPunch({
      tenantId: e.tenantId, employeeId: e.id, kind: 'out', at: log.recordedAt, source: 'clock', actorUserId: actor.id, clockLogId: log.id,
      ...verdictCols(measured), outOfAreaReason: measured?.outOfAreaReason ?? null, ...holdCols(measured, body),
    })
    if (r.recordId) { att = r; break }
  }
  heldNotice(att, actor.id)
  const intern = !att && tenantId ? await recordInternPunch({ userId: actor.id, kind: 'out', at: log.recordedAt, inAt: open.since }).catch(() => null) : null
  if (tenantId && verdict) await flagOutOfArea({ tenantId, employeeId: empThere?.id ?? null, userId: actor.id, name: empThere?.fullName ?? actor.name ?? null, kind: 'out', at: log.recordedAt, verdict })
  return { clockedOutAt: log.recordedAt, where: whereOut(verdict), attendance: attendanceOut(att), ...(intern?.recorded && { internAttendance: { status: intern.status } }) }
}

/** The person's reason for their own out-of-area day waiting for the HOD (POST /time-clock/hold-reason). */
export async function setHoldReason(actor: Actor, recordId: string, reason: string) {
  const tenantId = activeCompany(actor)
  const emp = await prisma.hrEmployee.findFirst({ where: { userId: actor.id, tenantId }, select: { id: true } })
  const rec = emp ? await prisma.hrRecord.findFirst({ where: { id: recordId, tenantId, section: 'attendance', employeeId: emp.id, status: 'submitted' } }) : null
  const d = (rec?.data ?? {}) as Record<string, unknown>
  const hold = d['_outOfAreaHold'] as { punches?: Array<{ reason: string | null }> } | undefined
  if (!rec || !hold?.punches?.length || d['_manual']) throw new AppError('NOT_FOUND', 'No day of yours is waiting for your manager', 404)
  const punches = hold.punches.map((p) => ({ ...p }))
  const target = [...punches].reverse().find((p) => !p.reason) ?? punches[punches.length - 1]!
  target.reason = reason
  const n = await prisma.hrRecord.updateMany({
    where: { id: rec.id, status: 'submitted', updatedAt: rec.updatedAt },
    data: { data: { ...d, _outOfAreaHold: { ...hold, punches } } as Prisma.InputJsonValue },
  })
  if (n.count === 0) throw new AppError('CHANGED', 'That day just changed — try again', 409)
  return { recordId: rec.id, saved: true }
}

// ─── The punch report ────────────────────────────────────────────────────────

export interface PunchRow {
  key: string
  name: string
  employeeId: string | null
  employeeCode: string | null
  userId: string | null
  role: string | null
  punches: Array<PunchEntry & { lat?: number | null; lng?: number | null }>
  attendance: { id: string; status: string | null; lateMinutes: number | null; checkIn: unknown; checkOut: unknown; source: unknown } | null
}

/**
 * Every punch on a Karachi calendar day in these companies, one row per
 * person, with the attendance record it produced beside it. Login punches
 * come from ClockLog (selfie and geofence verdict included); old kiosk punches
 * (before 2026-10-27) from the attendance record. A login's punch belongs to the company stamped
 * on it (ClockLog.tenantId); a legacy row with no company falls back to the
 * people who belong to the company.
 */
export async function punchReport(tenantIds: string[], day: string): Promise<PunchRow[]> {
  const date = new Date(`${day}T00:00:00.000Z`)
  const from = new Date(date.getTime() - 5 * 3_600_000)
  const to = new Date(from.getTime() + 86_400_000 - 1)
  const [logs, records] = await Promise.all([
    prisma.clockLog.findMany({
      where: {
        recordedAt: { gte: from, lte: to },
        OR: [
          { tenantId: { in: tenantIds } },
          // Legacy punches from before ClockLog had a company — only when the column is empty.
          { tenantId: null, user: { OR: [{ tenantId: { in: tenantIds } }, { tenantMemberships: { some: { tenantId: { in: tenantIds } } } }] } },
        ],
      },
      include: { user: { select: { id: true, name: true, role: true } } },
      orderBy: { recordedAt: 'asc' },
    }),
    prisma.hrRecord.findMany({
      where: { tenantId: { in: tenantIds }, section: 'attendance', status: STANDING_ATTENDANCE, startDate: date },
      include: { employee: { select: { id: true, fullName: true, employeeCode: true, userId: true } } },
      orderBy: { createdAt: 'asc' },
    }),
  ])
  const keysByTenant = new Map<string, ReturnType<typeof attendanceKeys>>()
  for (const t of new Set(records.map((r) => r.tenantId))) keysByTenant.set(t, attendanceKeys((await getFormat(t, 'attendance')).fields))
  const rows = new Map<string, PunchRow>()
  const userToKey = new Map<string, string>()
  for (const r of records) {
    if (!r.employee) continue
    const k = keysByTenant.get(r.tenantId)!
    const d = r.data as Record<string, unknown>
    const key = `e:${r.employee.id}`
    if (r.employee.userId) userToKey.set(r.employee.userId, key)
    rows.set(key, {
      key, name: r.employee.fullName, employeeId: r.employee.id, employeeCode: r.employee.employeeCode, userId: r.employee.userId, role: null,
      // Old kiosk punches (removed 2026-10-27) live only here; login punches are listed from ClockLog.
      punches: ((d['_punches'] as PunchEntry[] | undefined) ?? []).filter((p) => p.source === 'kiosk'),
      attendance: { id: r.id, status: r.category, lateMinutes: r.quantity, checkIn: d[k.checkIn] ?? null, checkOut: d[k.checkOut] ?? null, source: d['_source'] ?? 'hr' },
    })
  }
  for (const l of logs) {
    const key = userToKey.get(l.userId) ?? `u:${l.userId}`
    const row = rows.get(key) ?? { key, name: l.user.name, employeeId: null, employeeCode: null, userId: l.userId, role: l.user.role, punches: [], attendance: null }
    row.role = l.user.role
    row.punches.push({
      type: l.type === 'out' ? 'out' : 'in', at: l.recordedAt.toISOString(), source: 'clock', clockLogId: l.id,
      geofenceMatched: l.geofenceMatched, geofenceDistanceM: l.geofenceDistanceM, selfieUrl: l.selfieUrl, lat: l.lat, lng: l.lng,
      locationId: l.locationId, outOfArea: l.outOfArea, workPinId: l.workPinId, pinLabel: l.pinLabel,
    })
    rows.set(key, row)
  }
  for (const r of rows.values()) r.punches.sort((a, b) => a.at.localeCompare(b.at))
  return Array.from(rows.values()).sort((a, b) => a.name.localeCompare(b.name))
}

/** Pair a row's punches into in → out spans. */
export function spans(punches: Array<{ type: 'in' | 'out'; at: string; geofenceMatched?: boolean | null; selfieUrl?: string | null }>) {
  const out: Array<{ inAt: string; outAt: string | null; geofenceOk: boolean; selfieUrl: string | null }> = []
  for (const p of punches) {
    if (p.type === 'in') out.push({ inAt: p.at, outAt: null, geofenceOk: p.geofenceMatched !== false, selfieUrl: p.selfieUrl ?? null })
    else {
      const open = [...out].reverse().find((s) => !s.outAt)
      if (open) open.outAt = p.at
    }
  }
  return out
}
