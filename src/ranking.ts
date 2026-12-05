/**
 * Pure ranking/row computation for the city comparison table. The table and the
 * CSV export both render from the same rankRows() result and the same
 * displayCells() strings, so they cannot drift apart.
 */
import { formatMinutes, computeCityCoverage, medianWalkM } from './stats';
import { continentOf } from './regions';
import { Diagnosis, diagnose } from './reach';
import { NresStats, nresPct } from './nres';
import { rankable } from './urban';
import { CitySummary, CoverageStats, ModeCode, SummaryManifest } from './types';

export type SortKey = 'popPct' | 'areaPct' | 'coveredPop' | 'diag' | 'median' | 'nres' | 'stations' | 'name';

export interface RowData {
  city: CitySummary;
  stats: CoverageStats;
  diag: Diagnosis | null;
  median: number | null;
  nres: number | null;
}

export interface RankOptions {
  modes: Set<ModeCode>;
  distanceM: number;
  region: string;
  sortKey: SortKey;
  nresSource?: ((cityId: string) => NresStats | null) | null;
}

export function rankRows(manifest: SummaryManifest, o: RankOptions): RowData[] {
  const rows: RowData[] = Object.values(manifest.cities)
    .filter(rankable)
    .filter((c) => o.region === 'All' || continentOf(c) === o.region)
    .map((city) => ({
      city,
      stats: computeCityCoverage(city, o.modes, o.distanceM, manifest.bucket_step_m),
      diag: diagnose(city, o.modes, manifest.bucket_step_m),
      median: medianWalkM(city, o.modes, manifest.bucket_step_m),
      nres: o.nresSource ? nresPct(o.nresSource(city.id), o.modes, o.distanceM, manifest.bucket_step_m) : null,
    }));
  rows.sort((a, b) => {
    switch (o.sortKey) {
      case 'popPct': return b.stats.popPct - a.stats.popPct;
      case 'areaPct': return b.stats.areaPct - a.stats.areaPct;
      case 'coveredPop': return b.stats.coveredPop - a.stats.coveredPop;
      case 'median': return (a.median ?? 1e9) - (b.median ?? 1e9);
      case 'nres': return (b.nres ?? -1) - (a.nres ?? -1);
      case 'diag': return (b.diag?.rank ?? -1) - (a.diag?.rank ?? -1) || (b.diag?.near ?? 0) - (a.diag?.near ?? 0);
      case 'stations': return b.stats.activeStations - a.stats.activeStations;
      case 'name': return a.city.name.localeCompare(b.city.name);
    }
  });
  return rows;
}

/** The exact strings a row shows, shared by the table and the CSV. Empty string = no value. */
export interface DisplayCells {
  name: string;
  country: string;
  totalPop: number;
  popPct: string;
  areaPct: string;
  diagShort: string;
  diagNear: string;
  diagFar: string;
  median: string;
  nres: string;
  stations: number;
}

export function displayCells(row: RowData): DisplayCells {
  return {
    name: row.city.name,
    country: row.city.country,
    totalPop: row.stats.totalPop,
    popPct: row.stats.popPct.toFixed(1),
    areaPct: row.stats.areaPct.toFixed(1),
    diagShort: row.diag?.short ?? '',
    diagNear: row.diag?.near.toFixed(0) ?? '',
    diagFar: row.diag?.far.toFixed(0) ?? '',
    median: row.median === null ? '40+ min' : formatMinutes(row.median),
    nres: row.nres === null ? '' : row.nres.toFixed(0),
    stations: row.stats.activeStations,
  };
}
