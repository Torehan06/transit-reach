/**
 * Per-city feature availability (public/data/features.json, written by
 * pipeline/feature_availability.py). The file may not exist yet; callers get null
 * and fall back to detecting availability from the data they actually loaded.
 */
export interface CityFeatures {
  analysis: boolean;
  districts: boolean;
  districtSource: string | null;
  schedules: boolean;
  scheduleModes: string[];
  scheduleSource: string | null;
  notes: string[];
}
export interface FeaturesFile { version: number; generated?: string; cities: Record<string, CityFeatures> }
export type FeatureKind = 'analysis' | 'districts' | 'schedules';

let cache: Promise<FeaturesFile | null> | null = null;

export function loadFeatures(url: string): Promise<FeaturesFile | null> {
  if (!cache) {
    cache = fetch(url, { cache: 'no-cache' })
      .then(r => (r.ok ? r.json() : null))
      .then(j => (j && typeof j === 'object' && j.cities && typeof j.cities === 'object' ? (j as FeaturesFile) : null))
      .catch(() => null);
  }
  return cache;
}

export function featuresFor(file: FeaturesFile | null, cityId: string): CityFeatures | null {
  const c = file?.cities?.[cityId];
  if (!c) return null;
  return {
    analysis: Boolean(c.analysis), districts: Boolean(c.districts), districtSource: c.districtSource ?? null,
    schedules: Boolean(c.schedules), scheduleModes: Array.isArray(c.scheduleModes) ? c.scheduleModes : [],
    scheduleSource: c.scheduleSource ?? null, notes: Array.isArray(c.notes) ? c.notes : [],
  };
}

/** Human-readable reason a feature is unavailable. `f` may be null when features.json is missing. */
export function unavailableReason(kind: FeatureKind, f: CityFeatures | null): string {
  const note = f?.notes.length ? ` ${f.notes.join(' ')}` : '';
  switch (kind) {
    case 'analysis':
      return `No street-network analysis bundle for this city (none built yet, or it no longer matches the current station data).${note}`;
    case 'districts':
      return `No district boundary source for this city, so district coverage cannot be ranked.${note}`;
    case 'schedules':
      return `No schedule feed for this city, so frequent-service coverage cannot be measured.${note}`;
  }
}
