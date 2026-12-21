import type { StationTuple } from './types';

type Stop = {status: 'open'; id: number; transfer?: string}
  | {status: 'not_yet_open'; name: string; lat: number; lon: number};
export type Network = {
  stations: StationTuple[];
  lines: {ref: string; mode: string; stops: Stop[]; geometry: number[][][]}[];
};

// An incremental snapshot takes precedence over the unchanged data-v4 archive.
export const snapshots = new Set<string>();

export function cityAsset(city: string, path: string): string {
  return (snapshots.has(city) ? 'network/' : 'data/') + path;
}

export async function overlay<T>(cities: Record<string, T>, filename: string) {
  const url = new URL(import.meta.env.BASE_URL + 'network/' + filename, location.origin);
  const r = await fetch(url, {cache: 'no-cache'});
  if (!r.ok) throw new Error('Missing station snapshot ' + filename);
  const patch = (await r.json()).cities;
  if (filename === 'summary.json') {
    for (const id of Object.keys(patch)) snapshots.add(id);
  }
  Object.assign(cities, patch);
}

export function serviceFeatures(network?: Network): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  if (!network) return {type: 'FeatureCollection', features};
  for (const line of network.lines) {
    const {ref, mode} = line;
    features.push({type:'Feature', properties:{mode}, geometry:{type:'MultiLineString',
      coordinates:line.geometry.map(segment => segment.map(([lat, lon]) => [lon, lat]))}});
    for (const stop of line.stops) {
      const closed = stop.status === 'not_yet_open';
      const [name, lon, lat] = closed
        ? [stop.name, stop.lon, stop.lat] as const
        : [network.stations[stop.id][2], network.stations[stop.id][3], network.stations[stop.id][4]] as const;
      const detail = closed ? ' · Not yet open' : stop.transfer ? ' ↔ ' + stop.transfer : '';
      features.push({type:'Feature', geometry:{type:'Point', coordinates:[lon, lat]},
        properties:{mode, closed, label:ref + ' · ' + name.replace('60.Yıl', '60. Yıl') + detail}});
    }
  }
  return {type:'FeatureCollection', features};
}
