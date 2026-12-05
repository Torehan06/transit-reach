/** Pure CSV builder for the city ranking export. */
import { DisplayCells, RowData, displayCells } from './ranking';
import { formatDistance } from './stats';
import { DistanceUnit, MODES, ModeCode } from './types';

/** GHS-UCDB R2024A urban-centre definition (see src/urban.ts). */
export const URBAN_BOUNDARY_DEFINITION =
  'GHS-UCDB R2024A urban centre (EC JRC, CC BY 4.0): contiguous 1 km² cells of at least 1,500 people/km² and at least 50,000 people in total';

export interface CsvMeta {
  distanceM: number;
  unit: DistanceUnit;
  modes: Set<ModeCode>;
  area: 'city' | 'urban';
  /** ISO timestamp supplied by the caller (keeps this module pure). */
  generated: string;
  hasNres: boolean;
}

export const csvColumns = (hasNres: boolean): string[] => [
  'Rank', 'City', 'Country', 'Population', 'Population covered (%)',
  'Area covered (%)', 'Diagnosis', 'Diagnosis near (%)', 'Diagnosis far (%)',
  'Median walk', ...(hasNres ? ['Workplaces in reach (%)'] : []), 'Stations',
  'Walk threshold', 'Walk threshold (m)', 'Unit', 'Selected transit modes',
  'Area view', 'Boundary definition', 'Boundary detail', 'Export generated',
];

/** Spreadsheet-safe quoting; text starting with a formula character is prefixed with an apostrophe. */
export function csvEscape(value: string | number): string {
  const text = String(value);
  const safe = typeof value === 'string' && /^[\s]*[=+@-]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function csvRecord(row: RowData, rank: number, meta: CsvMeta): (string | number)[] {
  const c: DisplayCells = displayCells(row);
  const modes = MODES.filter((m) => meta.modes.has(m.code)).map((m) => m.shortLabel).join(', ') || 'None';
  return [
    rank, c.name, c.country, c.totalPop, c.popPct, c.areaPct, c.diagShort, c.diagNear, c.diagFar, c.median,
    ...(meta.hasNres ? [c.nres] : []), c.stations,
    formatDistance(meta.distanceM, meta.unit), meta.distanceM, meta.unit, modes,
    meta.area === 'urban' ? 'Urban area' : 'City limits',
    meta.area === 'urban' ? URBAN_BOUNDARY_DEFINITION : row.city.boundary_desc,
    meta.area === 'urban' ? row.city.boundary_desc : '',
    meta.generated,
  ];
}

/** One header row + one row per ranked city, in the order given. */
export function buildRankingCsv(rows: RowData[], meta: CsvMeta): string {
  const records = rows.map((row, i) => csvRecord(row, i + 1, meta));
  return [csvColumns(meta.hasNres), ...records].map((r) => r.map(csvEscape).join(',')).join('\r\n') + '\r\n';
}
