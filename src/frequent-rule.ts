/** Frequent-service rule selection and the analysis share-parameter format (pure, unit-tested). */
export type FrequentWindow = { windowStart: string; windowEnd: string; stationIds: number[]; corridorStationIds?: number[] };
export type ScheduleIds = { windowStart: string; windowEnd: string; headwayMinutes?: number; stationIds: number[]; corridorStationIds?: number[]; windows?: FrequentWindow[] };
export type WindowChoice = { start: string; end: string; ids: number[]; label: string };

const isIds = (v: unknown): v is number[] => Array.isArray(v) && v.every(n => Number.isInteger(n));

/** The corridor figure is offered only when the default window and every extra window carry it. */
export function corridorAvailable(s: ScheduleIds): boolean {
  return isIds(s.corridorStationIds) && (s.windows ?? []).every(w => !w || isIds(w.corridorStationIds));
}

/** Windows with the station set for the chosen rule. Corridor falls back to strict when unavailable. */
export function scheduleWindows(s: ScheduleIds, corridor: boolean): WindowChoice[] {
  const useCorridor = corridor && corridorAvailable(s);
  const out: WindowChoice[] = [{ start: s.windowStart, end: s.windowEnd, ids: useCorridor ? s.corridorStationIds! : s.stationIds, label: `${s.windowStart}–${s.windowEnd} (default)` }];
  for (const w of s.windows ?? []) {
    if (w && Array.isArray(w.stationIds) && !(w.windowStart === s.windowStart && w.windowEnd === s.windowEnd)) out.push({ start: w.windowStart, end: w.windowEnd, ids: useCorridor ? w.corridorStationIds! : w.stationIds, label: `${w.windowStart}–${w.windowEnd}` });
  }
  return out;
}

export type SharedAnalysis<P> = { p: P[]; w: P; c?: 1 };
/** JSON for the `analysis` hash param; null when nothing differs from the defaults. Older links lack `c` (strict rule). */
export function encodeAnalysis<P>(proposals: P[][], shortcut: P[], corridor: boolean): string | null {
  if (!proposals.some(p => p.length) && !shortcut.length && !corridor) return null;
  const obj: Record<string, unknown> = { p: proposals, w: shortcut };
  if (corridor) obj.c = 1;
  return JSON.stringify(obj);
}
/** True only for an explicit corridor flag; missing or malformed input means the strict rule. */
export function decodeCorridor(raw: string | null): boolean {
  if (!raw) return false;
  try { return JSON.parse(raw)?.c === 1; } catch { return false; }
}
