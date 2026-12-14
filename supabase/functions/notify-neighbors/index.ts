// Edge function: fans a new ride request out to every other neighbor, writes an
// in-app notification for each, and emails them (unless they've opted out of
// email notifications). Invoked by the client right after a ride request is
// inserted — see src/lib/api.ts `createRideRequest`.
//
// Deploy: supabase functions deploy notify-neighbors
// Secrets needed (supabase secrets set ...):
//   RESEND_API_KEY   - from resend.com dashboard
//   FROM_EMAIL       - a sender address on a domain verified in Resend
//   APP_URL          - the deployed app URL (GitHub Pages), used in email links
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided automatically by Supabase

import { createClient } from 'jsr:@supabase/supabase-js@2'

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? ''
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') ?? 'rides@example.com'
const APP_URL = Deno.env.get('APP_URL') ?? 'http://localhost:5173'

// The app doesn't collect a per-user or per-neighborhood timezone anywhere -
// every shuttle date/time is entered and displayed as plain local wall-clock
// time, on the assumption that everyone in the community is in the same
// timezone. Calendar feed events come back in UTC (or a floating local
// time), so this is the single fixed zone used to convert between the two.
const ICS_TIMEZONE = 'America/New_York'

const supabaseAdmin = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
)

// Browsers send a CORS preflight (OPTIONS) before the actual POST whenever the
// call crosses origins - which it always does here, since the app is served
// from GitHub Pages and calls *.supabase.co. Without an explicit OPTIONS
// handler + CORS headers on every response, the preflight fails and the
// browser never sends the real request at all - it silently drops, so
// nothing gets created and no error surfaces to the user.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
}

interface EmailResult {
  to: string
  sent: boolean
  error?: string
}

// Returns a result object instead of swallowing failures - a failed Resend
// call used to only show up in console.error, which meant a silently
// undelivered email looked identical to a delivered one from the caller's
// perspective (and from the app's perspective, since the client never sees
// this function's internals). Surfacing it in the response makes it
// possible to actually diagnose "the email never arrived" reports.
async function sendEmail(to: string, subject: string, html: string): Promise<EmailResult> {
  if (!RESEND_API_KEY) {
    return { to, sent: false, error: 'RESEND_API_KEY is not set' }
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ from: FROM_EMAIL, to, subject, html })
    })
    if (!res.ok) {
      const errText = await res.text()
      console.error('Resend error', res.status, errText)
      return { to, sent: false, error: `${res.status} ${errText}` }
    }
    return { to, sent: true }
  } catch (err) {
    console.error('Resend fetch failed', err)
    return { to, sent: false, error: String(err) }
  }
}

// ---------------------------------------------------------------------------
// Calendar availability checking (private iCal/ICS feed URL).
//
// This is a deliberately pragmatic ICS reader, not a full RFC 5545
// implementation:
//   - Recurring events are expanded for DAILY / WEEKLY / MONTHLY / YEARLY
//     rules, including INTERVAL, BYDAY (with ordinals like 3FR), BYMONTHDAY,
//     BYMONTH, COUNT, UNTIL and EXDATE, and moved/edited single instances
//     (RECURRENCE-ID). Occurrences keep the same local wall-clock time all
//     year, so DST changes don't shift a recurring 10am meeting.
//   - All-day (VALUE=DATE) events block their whole local day(s), including
//     multi-day events such as a trip.
//   - CANCELLED events are ignored. TRANSPARENT ("free") is not honored.
//   - Timestamps ending in "Z" are read as literal UTC instants; a TZID that is
//     a real IANA zone is honored; anything else (floating time, or a
//     Windows-style zone name) is read as wall-clock time in ICS_TIMEZONE.
//   - Any fetch or parse failure "fails open" (treated as available) so a
//     broken or unreachable calendar link never silently hides someone from
//     being asked - the worst case is they get asked when they're actually
//     busy, which they can just decline. Those failures are logged (see the
//     "availability" log line in the handler) so they're diagnosable.
// ---------------------------------------------------------------------------

interface IcsEvent {
  start: Date
  end: Date
}

// Converts a wall-clock date/time in `timeZone` to the UTC instant it
// represents, correctly accounting for DST (the target zone's offset varies
// by date, so this can't be a fixed offset - it works by asking Intl what a
// guessed UTC instant *reads as* in that zone, then correcting the guess by
// the difference).
function zonedTimeToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string): Date {
  const guess = new Date(Date.UTC(y, mo - 1, d, h, mi, s))
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const parts = fmt.formatToParts(guess)
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0')
  const hour = get('hour') === 24 ? 0 : get('hour')
  const asIfLocal = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'))
  const diff = asIfLocal - guess.getTime()
  return new Date(guess.getTime() - diff)
}

function dateOnlyInZone(date: Date, timeZone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  return fmt.format(date)
}

// A VEVENT's TZID parameter, if it names a real IANA zone; otherwise the
// default. (Outlook's Windows-style names like "Eastern Standard Time" aren't
// IANA ids, so they fall back to the community's zone - fine for a
// single-region community.)
function resolveZone(params: string, fallback: string): string {
  const m = /TZID=([^;:]+)/.exec(params)
  if (!m) return fallback
  const id = m[1].replace(/^"|"$/g, '')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: id })
    return id
  } catch {
    return fallback
  }
}

function isAllDayValue(value: string, params: string): boolean {
  return params.includes('VALUE=DATE') || /^\d{8}$/.test(value)
}

function parseIcsDate(value: string, params: string, timeZone: string): Date {
  if (isAllDayValue(value, params)) {
    const y = Number(value.slice(0, 4))
    const mo = Number(value.slice(4, 6))
    const d = Number(value.slice(6, 8))
    return zonedTimeToUtc(y, mo, d, 0, 0, 0, timeZone)
  }
  const utc = value.endsWith('Z')
  const y = Number(value.slice(0, 4))
  const mo = Number(value.slice(4, 6))
  const d = Number(value.slice(6, 8))
  const h = Number(value.slice(9, 11))
  const mi = Number(value.slice(11, 13))
  const s = Number(value.slice(13, 15)) || 0
  return utc
    ? new Date(Date.UTC(y, mo - 1, d, h, mi, s))
    : zonedTimeToUtc(y, mo, d, h, mi, s, resolveZone(params, timeZone))
}

// ISO-8601 duration as used by the ICS DURATION property (PT1H30M, P1D, P1W).
function parseIcsDuration(value: string): number | null {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim())
  if (!m) return null
  const [, w, d, h, mi, s] = m.map((x) => (x ? Number(x) : 0))
  return (((w * 7 + d) * 24 + h) * 60 + mi) * 60_000 + s * 1000
}

// ICS lines can be "folded" (continued onto the next line with a leading
// space/tab) per RFC 5545 - un-fold before parsing key:value pairs.
function unfoldIcs(text: string): string[] {
  const rawLines = text.split(/\r\n|\n|\r/)
  const lines: string[] = []
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1)
    } else {
      lines.push(line)
    }
  }
  return lines
}

interface RawEvent {
  uid: string | null
  dtstart: string
  dtstartParams: string
  dtend: string | null
  dtendParams: string
  duration: string | null
  rrule: string | null
  exdates: Array<{ value: string; params: string }>
  recurrenceId: { value: string; params: string } | null
  cancelled: boolean
}

function parseRawEvents(icsText: string): RawEvent[] {
  const out: RawEvent[] = []
  let cur: RawEvent | null = null
  for (const rawLine of unfoldIcs(icsText)) {
    const line = rawLine.trim()
    if (line === 'BEGIN:VEVENT') {
      cur = {
        uid: null,
        dtstart: '',
        dtstartParams: '',
        dtend: null,
        dtendParams: '',
        duration: null,
        rrule: null,
        exdates: [],
        recurrenceId: null,
        cancelled: false
      }
      continue
    }
    if (line === 'END:VEVENT') {
      if (cur && cur.dtstart) out.push(cur)
      cur = null
      continue
    }
    if (!cur) continue
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const key = line.slice(0, colonIdx)
    const value = line.slice(colonIdx + 1)
    const [name, ...paramParts] = key.split(';')
    const params = paramParts.join(';')
    switch (name) {
      case 'UID':
        cur.uid = value
        break
      case 'DTSTART':
        cur.dtstart = value
        cur.dtstartParams = params
        break
      case 'DTEND':
        cur.dtend = value
        cur.dtendParams = params
        break
      case 'DURATION':
        cur.duration = value
        break
      case 'RRULE':
        cur.rrule = value
        break
      case 'EXDATE':
        for (const v of value.split(',')) if (v) cur.exdates.push({ value: v, params })
        break
      case 'RECURRENCE-ID':
        cur.recurrenceId = { value, params }
        break
      case 'STATUS':
        if (value.trim().toUpperCase() === 'CANCELLED') cur.cancelled = true
        break
    }
  }
  return out
}

// --- calendar-day arithmetic -------------------------------------------------
// A "day number" is whole days since 1970-01-01 for a calendar date, with no
// time zone or DST involved - the right unit for recurrence rules, which are
// defined in terms of local calendar days.
const WEEKDAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

function dayNum(y: number, mo: number, d: number): number {
  return Math.round(Date.UTC(y, mo - 1, d) / 86_400_000)
}
function fromDayNum(n: number): { y: number; mo: number; d: number } {
  const dt = new Date(n * 86_400_000)
  return { y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate() }
}
function weekdayOfDayNum(n: number): number {
  return (((n + 4) % 7) + 7) % 7 // 1970-01-01 was a Thursday
}
function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate()
}
function dayString(n: number): string {
  const { y, mo, d } = fromDayNum(n)
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}
function localParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(date)
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0')
  return {
    y: get('year'),
    mo: get('month'),
    d: get('day'),
    h: get('hour') === 24 ? 0 : get('hour'),
    mi: get('minute'),
    s: get('second')
  }
}

interface ByDay {
  n: number | null
  wd: number
}
function parseByDay(v: string | undefined): ByDay[] {
  if (!v) return []
  const out: ByDay[] = []
  for (const part of v.split(',')) {
    const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(part.trim())
    if (!m) continue
    const wd = WEEKDAY_CODES.indexOf(m[2])
    if (wd >= 0) out.push({ n: m[1] ? Number(m[1]) : null, wd })
  }
  return out
}

function parseRrule(rrule: string): Record<string, string> {
  const rule: Record<string, string> = {}
  for (const part of rrule.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) rule[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1)
  }
  return rule
}

// Does the nth-weekday-of-month selector (e.g. 2TU, -1FR) match this date?
function nthWeekdayMatches(n: number, y: number, mo: number, d: number): boolean {
  if (n > 0) return Math.ceil(d / 7) === n
  const dim = daysInMonth(y, mo)
  return Math.ceil((dim - d + 1) / 7) === -n
}

// Does the recurrence rule (ignoring COUNT/UNTIL/EXDATE) put an occurrence on
// calendar day `curN`, for a series that began on calendar day `startN`?
function ruleMatchesDay(rule: Record<string, string>, startN: number, curN: number): boolean {
  if (curN < startN) return false
  const interval = Math.max(1, parseInt(rule.INTERVAL ?? '1', 10) || 1)
  const start = fromDayNum(startN)
  const cur = fromDayNum(curN)
  const wd = weekdayOfDayNum(curN)
  const byday = parseByDay(rule.BYDAY)
  const bymonthday = rule.BYMONTHDAY ? rule.BYMONTHDAY.split(',').map(Number) : null
  const bymonth = rule.BYMONTH ? rule.BYMONTH.split(',').map(Number) : null

  const monthDayMatches = () => {
    const dim = daysInMonth(cur.y, cur.mo)
    if (bymonthday) return bymonthday.some((x) => (x > 0 ? x === cur.d : dim + x + 1 === cur.d))
    if (byday.length) {
      return byday.some((b) => b.wd === wd && (b.n === null || nthWeekdayMatches(b.n, cur.y, cur.mo, cur.d)))
    }
    return cur.d === start.d
  }

  switch (rule.FREQ) {
    case 'DAILY':
      if ((curN - startN) % interval !== 0) return false
      if (bymonth && !bymonth.includes(cur.mo)) return false
      if (byday.length && !byday.some((b) => b.wd === wd)) return false
      return true
    case 'WEEKLY': {
      const wkst = Math.max(0, WEEKDAY_CODES.indexOf(rule.WKST ?? 'MO'))
      const startWd = weekdayOfDayNum(startN)
      const startWeek = startN - ((startWd - wkst + 7) % 7)
      const curWeek = curN - ((wd - wkst + 7) % 7)
      if (((curWeek - startWeek) / 7) % interval !== 0) return false
      const days = byday.length ? byday.map((b) => b.wd) : [startWd]
      return days.includes(wd)
    }
    case 'MONTHLY':
      if (((cur.y - start.y) * 12 + (cur.mo - start.mo)) % interval !== 0) return false
      return monthDayMatches()
    case 'YEARLY':
      if ((cur.y - start.y) % interval !== 0) return false
      if (!(bymonth ?? [start.mo]).includes(cur.mo)) return false
      return monthDayMatches()
    default:
      return false
  }
}

// All of this feed's events that overlap the given time range,
// expanding recurring series (DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL,
// BYDAY, BYMONTHDAY, BYMONTH, COUNT, UNTIL, EXDATE, and edited/cancelled
// single instances via RECURRENCE-ID).
function eventsInRange(icsText: string, rangeStart: Date, rangeEnd: Date, timeZone: string): IcsEvent[] {
  const raws = parseRawEvents(icsText)
  const results: IcsEvent[] = []

  const rs = localParts(rangeStart, timeZone)
  const re = localParts(rangeEnd, timeZone)
  const firstN = dayNum(rs.y, rs.mo, rs.d)
  const lastN = dayNum(re.y, re.mo, re.d)
  const overlapsRange = (s: Date, e: Date) => s < rangeEnd && e > rangeStart

  // A moved/edited single instance of a series is its own VEVENT carrying a
  // RECURRENCE-ID; the series itself must then skip that original date, and
  // the standalone VEVENT stands in for it.
  const replacedDates = new Map<string, Set<string>>()
  for (const ev of raws) {
    if (!ev.recurrenceId || !ev.uid) continue
    try {
      const orig = parseIcsDate(ev.recurrenceId.value, ev.recurrenceId.params, timeZone)
      const set = replacedDates.get(ev.uid) ?? new Set<string>()
      set.add(dateOnlyInZone(orig, timeZone))
      replacedDates.set(ev.uid, set)
    } catch {
      // ignore an unparseable RECURRENCE-ID
    }
  }

  for (const ev of raws) {
    try {
      if (ev.cancelled) continue
      const allDay = isAllDayValue(ev.dtstart, ev.dtstartParams)
      const start = parseIcsDate(ev.dtstart, ev.dtstartParams, timeZone)
      let end: Date
      if (ev.dtend) {
        end = parseIcsDate(ev.dtend, ev.dtendParams, timeZone)
      } else {
        const dur = ev.duration ? parseIcsDuration(ev.duration) : null
        end = new Date(start.getTime() + (dur ?? (allDay ? 86_400_000 : 60 * 60 * 1000)))
      }
      const durationMs = Math.max(0, end.getTime() - start.getTime())

      if (!ev.rrule || ev.recurrenceId) {
        if (overlapsRange(start, end)) results.push({ start, end })
        continue
      }

      const rule = parseRrule(ev.rrule)
      // Occurrences keep the same local wall-clock time every day (so a 10am
      // meeting stays at 10am across DST changes), in the zone the event was
      // written in.
      const evZone = allDay ? timeZone : ev.dtstart.endsWith('Z') ? timeZone : resolveZone(ev.dtstartParams, timeZone)
      const sp = localParts(start, evZone)
      const startN = dayNum(sp.y, sp.mo, sp.d)

      const skipDates = new Set<string>(replacedDates.get(ev.uid ?? '') ?? [])
      for (const x of ev.exdates) {
        try {
          skipDates.add(dateOnlyInZone(parseIcsDate(x.value, x.params, timeZone), timeZone))
        } catch {
          // ignore an unparseable EXDATE
        }
      }

      let untilMs = Infinity
      if (rule.UNTIL) {
        const u = rule.UNTIL
        untilMs = /^\d{8}$/.test(u)
          ? zonedTimeToUtc(Number(u.slice(0, 4)), Number(u.slice(4, 6)), Number(u.slice(6, 8)) + 1, 0, 0, 0, timeZone).getTime()
          : parseIcsDate(u, '', timeZone).getTime()
      }
      const count = rule.COUNT ? parseInt(rule.COUNT, 10) : null

      const occurrenceOn = (n: number): boolean => {
        if (!ruleMatchesDay(rule, startN, n)) return false
        const { y, mo, d } = fromDayNum(n)
        if (zonedTimeToUtc(y, mo, d, sp.h, sp.mi, sp.s, evZone).getTime() > untilMs) return false
        if (skipDates.has(dayString(n))) return false
        if (count !== null) {
          if (n - startN > 20_000) return false
          let seen = 0
          for (let i = startN; i <= n; i++) if (ruleMatchesDay(rule, startN, i)) seen++
          if (seen > count) return false
        }
        return true
      }

      // An occurrence that began up to ceil(duration) days earlier can still
      // be running on the target day (multi-day trips, overnight events).
      const spanDays = Math.ceil(durationMs / 86_400_000)
      for (let n = firstN - spanDays; n <= lastN; n++) {
        if (!occurrenceOn(n)) continue
        const { y, mo, d } = fromDayNum(n)
        const occStart = zonedTimeToUtc(y, mo, d, sp.h, sp.mi, sp.s, evZone)
        const occEnd = new Date(occStart.getTime() + durationMs)
        if (overlapsRange(occStart, occEnd)) results.push({ start: occStart, end: occEnd })
      }
    } catch (err) {
      // Skip events we can't confidently parse rather than risk a false match.
      console.error('failed to parse ICS event', err)
    }
  }

  return results
}

// The busy window around a ride: destinations are now community-configurable
// (not a single fixed stop with a known drive time), so there's no longer a
// basis for an asymmetric to/from adjustment - just a flat buffer around the
// requested pickup time itself, consistent with the "no more than half an
// hour round trip" the spec describes.
const RIDE_BUSY_BUFFER_MIN = 15

function busyWindow(shuttleDate: string, shuttleTime: string, timeZone: string): { start: Date; end: Date } {
  const [ph, pm] = shuttleTime.split(':').map(Number)
  const [y, mo, d] = shuttleDate.split('-').map(Number)
  // Date.UTC (inside zonedTimeToUtc) normalizes out-of-range minutes, so
  // "10 minutes past midnight minus 15" correctly lands on the previous
  // evening of the previous day rather than wrapping to 23:55 of the SAME
  // day (which produced an inverted window that could never conflict).
  return {
    start: zonedTimeToUtc(y, mo, d, ph, pm - RIDE_BUSY_BUFFER_MIN, 0, timeZone),
    end: zonedTimeToUtc(y, mo, d, ph, pm + RIDE_BUSY_BUFFER_MIN, 0, timeZone)
  }
}

async function checkCalendarAvailability(
  feedUrl: string | null | undefined,
  shuttleDate: string,
  shuttleTime: string
): Promise<{ available: boolean; checked: boolean; error?: string }> {
  if (!feedUrl) return { available: true, checked: false }
  try {
    // webcal:// is just https:// under another name (Apple/Outlook share
    // links use it); fetch() can't open the webcal scheme itself.
    const url = feedUrl.trim().replace(/^webcal:\/\//i, 'https://')
    const res = await fetch(url)
    if (!res.ok) {
      return { available: true, checked: false, error: `feed fetch failed: ${res.status}` }
    }
    const text = await res.text()
    // A 200 response that isn't actually a calendar (e.g. a sign-in page) would
    // otherwise parse as "no events" and silently look like a free calendar.
    if (!/BEGIN:VCALENDAR/i.test(text)) {
      return { available: true, checked: false, error: 'feed is not an iCalendar (.ics) file' }
    }
    const window = busyWindow(shuttleDate, shuttleTime, ICS_TIMEZONE)
    const events = eventsInRange(text, window.start, window.end, ICS_TIMEZONE)
    const conflict = events.some((ev) => ev.start < window.end && ev.end > window.start)
    return { available: !conflict, checked: true }
  } catch (err) {
    console.error('calendar feed check failed', err)
    return { available: true, checked: false, error: String(err) }
  }
}

// A neighbor who has already committed to give another ride can't reasonably
// be asked to give this one too if the two are too close together - treat
// them as unavailable for two hours around any ride they've already
// accepted. This is independent of (and checked in addition to) external
// calendar sync, since it's the app's own data and applies to every
// neighbor, synced or not.
const COMMITTED_RIDE_BUFFER_MS = 2 * 60 * 60 * 1000

function toUtcMillis(dateStr: string, timeStr: string, timeZone: string): number {
  const [y, mo, d] = dateStr.split('-').map(Number)
  const [h, mi] = timeStr.split(':').map(Number)
  return zonedTimeToUtc(y, mo, d, h, mi, 0, timeZone).getTime()
}

async function hasCommittedRideConflict(driverId: string, shuttleDate: string, shuttleTime: string): Promise<boolean> {
  const target = toUtcMillis(shuttleDate, shuttleTime, ICS_TIMEZONE)
  const { data, error } = await supabaseAdmin
    .from('ride_offers')
    .select('ride_request:ride_requests(shuttle_date, shuttle_time)')
    .eq('driver_id', driverId)
    .eq('status', 'accepted')

  if (error || !data) return false

  for (const row of data as unknown as Array<{ ride_request: { shuttle_date: string; shuttle_time: string } | null }>) {
    const committed = row.ride_request
    if (!committed) continue
    const committedTime = toUtcMillis(committed.shuttle_date, committed.shuttle_time, ICS_TIMEZONE)
    if (Math.abs(committedTime - target) < COMMITTED_RIDE_BUFFER_MS) return true
  }
  return false
}

// Destinations are community-configurable now (not a single fixed shuttle
// stop with a known drive time), so there's no basis left for computing a
// derived "leave N minutes early" buffer - the date/time a requester picks
// IS the pickup time, full stop. This just describes *where* the pickup
// happens for the chosen direction: home when heading out, the destination
// itself when heading back. Duplicated from src/lib/format.ts since this
// edge function runs in a separate Deno runtime with no shared import.
function pickupLocationLabel(direction: string, destinationName?: string | null): string {
  if (direction === 'to_shuttle') return 'Pick up from home.'
  return destinationName ? `Pick up from ${destinationName}.` : 'Pick up from the destination.'
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const { ride_request_id } = await req.json()
    if (!ride_request_id) {
      return new Response(JSON.stringify({ error: 'ride_request_id is required' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const { data: rideRequest, error: rrError } = await supabaseAdmin
      .from('ride_requests')
      .select('*, requester:profiles!ride_requests_requester_id_fkey(*), destination:destinations(name)')
      .eq('id', ride_request_id)
      .single()

    if (rrError || !rideRequest) {
      return new Response(JSON.stringify({ error: rrError?.message ?? 'ride request not found' }), {
        status: 404,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Every profile belongs to exactly one community, and requests must
    // never fan out across communities - unlike the availability checks
    // below (which fail OPEN on error, since worst case is asking someone
    // who's busy), this fails CLOSED: if the requester somehow has no
    // community_id, that's a data integrity problem, not something to
    // paper over by silently asking the entire user base.
    if (!rideRequest.requester?.community_id) {
      return new Response(JSON.stringify({ error: 'requester has no community_id' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const { data: neighbors, error: neighborsError } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .eq('community_id', rideRequest.requester.community_id)
      .neq('id', rideRequest.requester_id)

    if (neighborsError) {
      return new Response(JSON.stringify({ error: neighborsError.message }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const direction = rideRequest.direction === 'to_shuttle' ? 'traveling out' : 'returning home'
    const requesterName = rideRequest.requester?.full_name ?? 'A neighbor'
    const destinationName = (rideRequest.destination as { name: string } | null)?.name
    const destinationSuffix = destinationName
      ? rideRequest.direction === 'to_shuttle'
        ? ` to ${destinationName}`
        : ` from ${destinationName}`
      : ''
    const guidance = pickupLocationLabel(rideRequest.direction, destinationName)

    // Audience control: a requester can restrict which neighbors their own
    // requests go to (everyone / everyone except some / only some), set
    // once as a persistent profile preference rather than chosen per
    // request. This is a hard gate applied before calendar/committed-ride
    // availability - an excluded neighbor never gets an offer row at all,
    // same as if they didn't exist in the community. On a lookup failure,
    // fail open to "everyone" (same philosophy as the calendar checks
    // below) rather than silently asking no one.
    const audienceMode = rideRequest.requester?.request_audience_mode ?? 'everyone'
    let neighborPool = neighbors ?? []

    if (audienceMode !== 'everyone') {
      const { data: audienceRows, error: audienceError } = await supabaseAdmin
        .from('request_audience_members')
        .select('member_id')
        .eq('requester_id', rideRequest.requester_id)

      if (audienceError) {
        console.error('failed to load audience selections, defaulting to everyone', audienceError)
      } else {
        const memberIds = new Set((audienceRows ?? []).map((r) => r.member_id as string))
        neighborPool =
          audienceMode === 'only'
            ? neighborPool.filter((n) => memberIds.has(n.id))
            : neighborPool.filter((n) => !memberIds.has(n.id))
      }
    }

    let asked = 0
    const emailResults: EmailResult[] = []
    const availabilityChecks: Array<{ to: string; checked: boolean; available: boolean; error?: string }> = []

    for (const neighbor of neighborPool) {
      let available = true
      let checked = false
      let checkError: string | undefined

      if (neighbor.calendar_integrated && neighbor.calendar_feed_url) {
        const result = await checkCalendarAvailability(
          neighbor.calendar_feed_url,
          rideRequest.shuttle_date,
          rideRequest.shuttle_time
        )
        available = result.available
        checked = result.checked
        checkError = result.error
      }

      // Checked regardless of calendar sync - this uses the app's own data,
      // not an external feed.
      if (available) {
        const conflict = await hasCommittedRideConflict(neighbor.id, rideRequest.shuttle_date, rideRequest.shuttle_time)
        if (conflict) {
          available = false
          checked = true
          checkError = 'already committed to another ride within 2 hours'
        }
      }

      if (neighbor.calendar_integrated || checked) {
        availabilityChecks.push({ to: neighbor.email, checked, available, error: checkError })
      }

      const { data: offer, error: offerError } = await supabaseAdmin
        .from('ride_offers')
        .upsert(
          {
            ride_request_id: rideRequest.id,
            driver_id: neighbor.id,
            status: available ? 'pending' : 'declined'
          },
          { onConflict: 'ride_request_id,driver_id' }
        )
        .select('*')
        .single()

      if (offerError) {
        console.error('offer upsert failed', offerError)
        continue
      }

      if (offer.status !== 'pending') continue

      asked += 1
      const subject = `Ride requested: ${requesterName} is ${direction}`
      const intro = `<p>${requesterName} is ${direction}${destinationSuffix} and needs a ride on ${rideRequest.shuttle_date} at ${rideRequest.shuttle_time}.</p><p>${guidance}</p>`
      const body = neighbor.calendar_integrated
        ? `${intro}<p>You're free at that time. <a href="${APP_URL}">Open the app</a> to offer to give this ride.</p>`
        : `${intro}<p>Are you available and willing to give this ride? <a href="${APP_URL}">Open the app</a> to respond.</p>`

      await supabaseAdmin.from('notifications').insert({
        user_id: neighbor.id,
        type: 'ride_requested',
        title: 'Ride requested',
        body: `${requesterName} is ${direction}${destinationSuffix} on ${rideRequest.shuttle_date} at ${rideRequest.shuttle_time}. ${guidance}`,
        ride_request_id: rideRequest.id,
        related_user_id: rideRequest.requester_id
      })

      if (neighbor.email_notifications_enabled !== false) {
        emailResults.push(await sendEmail(neighbor.email, subject, body))
      } else {
        emailResults.push({ to: neighbor.email, sent: false, error: 'opted out of email notifications' })
      }
    }

    console.log(
      'availability',
      JSON.stringify({
        ride_request_id: rideRequest.id,
        date: rideRequest.shuttle_date,
        time: rideRequest.shuttle_time,
        neighbors_in_pool: neighborPool.length,
        asked,
        checks: availabilityChecks.map(({ checked, available, error }) => ({ checked, available, error }))
      })
    )

    return new Response(
      JSON.stringify({
        ok: true,
        neighbors_asked: asked,
        from_email: FROM_EMAIL,
        email_results: emailResults,
        availability_checks: availabilityChecks
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (err) {
    console.error(err)
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})
