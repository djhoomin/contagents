// Five-field cron in the server's local time: minute, hour, day of month, month and day of week, with *, lists, ranges and steps.
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const MINUTE = 60_000, MAX_SCAN = 31 * 24 * 60;

// Returns the allowed values of each field, or null when the expression is malformed.
export function parseCron(cron: string): Set<number>[] | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const out: Set<number>[] = [];
  for (const [i, field] of fields.entries()) {
    const [lo, hi] = RANGES[i], set = new Set<number>();
    for (const item of field.split(',')) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return null;
      const from = m[1] === '*' ? lo : Number(m[2]), to = m[1] === '*' ? hi : m[3] !== undefined ? Number(m[3]) : m[4] ? hi : from, step = m[4] ? Number(m[4]) : 1;
      if (from < lo || to > hi || from > to || step < 1) return null;
      for (let v = from; v <= to; v += step) set.add(i === 4 ? v % 7 : v); // 7 is also Sunday
    }
    out.push(set);
  }
  return out;
}

export function matches(f: Set<number>[], d: Date): boolean {
  const [min, hour, dom, month, dow] = f;
  if (!min.has(d.getMinutes()) || !hour.has(d.getHours()) || !month.has(d.getMonth() + 1)) return false;
  // As in cron, when both day fields are restricted a day matches if either does.
  const anyDom = dom.size === 31, anyDow = dow.size === 7;
  return anyDom && anyDow ? true : anyDom ? dow.has(d.getDay()) : anyDow ? dom.has(d.getDate()) : dom.has(d.getDate()) || dow.has(d.getDay());
}

// True when the expression names a minute after last and up to now. Many missed minutes still count once, and the scan stops at 31 days.
export function due(f: Set<number>[], last: number, now: number): boolean {
  const end = Math.floor(now / MINUTE);
  for (let m = Math.max(Math.floor(last / MINUTE) + 1, end - MAX_SCAN); m <= end; m++) if (matches(f, new Date(m * MINUTE))) return true;
  return false;
}

// The next count matching minutes after from. A time that never comes, such as 30 February, ends the scan after a year with fewer times.
export function next(f: Set<number>[], from: number, count: number): number[] {
  const out: number[] = [], start = Math.floor(from / MINUTE) + 1;
  for (let m = start; m <= start + 366 * 24 * 60 && out.length < count; m++) if (matches(f, new Date(m * MINUTE))) out.push(m * MINUTE);
  return out;
}
