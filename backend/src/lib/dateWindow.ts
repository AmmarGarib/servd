// A "from / to" window of Karachi days for list filters (owner, 2026-12-10: the PO, GRN and bill lists).
// `from` / `to` are YYYY-MM-DD; either may be missing. 422 INVALID_DATE on a bad or upside-down pair.
import { AppError } from './errors.js'

const DAY = /^\d{4}-\d{2}-\d{2}$/

export function pktDateWindow(from?: string, to?: string): { dated: boolean; range: { gte?: Date; lte?: Date } } {
  for (const d of [from, to]) {
    if (d && (!DAY.test(d) || Number.isNaN(new Date(`${d}T00:00:00.000+05:00`).getTime()))) throw new AppError('INVALID_DATE', 'Pick dates as YYYY-MM-DD', 422)
  }
  if (from && to && from > to) throw new AppError('INVALID_DATE', 'The "from" date is after the "to" date', 422)
  return {
    dated: !!(from || to),
    range: {
      ...(from && { gte: new Date(`${from}T00:00:00.000+05:00`) }),
      ...(to && { lte: new Date(`${to}T23:59:59.999+05:00`) }),
    },
  }
}
