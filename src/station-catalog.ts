import type { StationTuple } from './types';

type Stop = {status: 'open'; id: number; transfer?: string}
  | {status: 'not_yet_open'; name: string; lat: number; lon: number};
export type Network = {
  stations: StationTuple[];
  lines: {ref: string; mode: string; stops: Stop[]; geometry: number[][][]}[];
};

// An incremental snapshot takes precedence over the unchanged data-v4 archive.
export function cityAsset(city: string, path: string): string {
  return (city === 'istanbul' ? 'network/' : 'data/') + path;
}

export async function overlay<T>(cities: Record<string, T>, filename: string) {
  const url = new URL(import.meta.env.BASE_URL + 'network/' + filename, location.origin);
  const r = await fetch(url, {cache: 'no-cache'});
  if (!r.ok) throw new Error('Missing station snapshot ' + filename);
  Object.assign(cities, (await r.json()).cities);
}

export function serviceFeatures(network?: Network): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const line of network?.lines ?? []) {
    const {ref, mode} = line;
    features.push({type:'Feature', properties:{mode}, geometry:{type:'MultiLineString',
      coordinates:line.geometry.map(segment => segment.map(([lat, lon]) => [lon, lat]))}});
    for (const stop of line.stops) {
      const closed = stop.status === 'not_yet_open';
      const [, , name, lon, lat] = closed
        ? [null, null, stop.name, stop.lon, stop.lat] as const : network!.stations[stop.id];
      const detail = closed ? ' · Not yet open' : stop.transfer ? ' ↔ ' + stop.transfer : '';
      features.push({type:'Feature', geometry:{type:'Point', coordinates:[lon, lat]},
        properties:{mode, closed, label:ref + ' · ' + name + detail}});
    }
  }
  return {type:'FeatureCollection', features};
}
