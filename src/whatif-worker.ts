/// <reference lib="webworker" />
/**
 * Web Worker for the what-if editor: loads one city of the shared reach dataset (fetch, sha256 check, parse) and
 * answers before/after questions with the shared reach engine, off the main thread.
 */
import { loadCity } from '../packages/reach-engine/src/index';
import type { LineModel, ModeCode, ReachCity } from '../packages/reach-engine/src/index';
import { ALL_MODES, computeWhatIf, modelFor } from './whatif-model';
import type { WhatIfState } from './whatif-model';

export interface CityInfo {
  cityId: string;
  version: number;
  built: string;
  lineCount: number;
  stationCount: number;
  /** True when at least one line carries a ride-time source (every v1 line does: `model`). */
  rideSources: string[];
  models: Record<ModeCode, LineModel>;
  stations: { id: number; lon: number; lat: number; mode: ModeCode; name: string }[];
}
export type WorkerRequest =
  | { id: number; type: 'load'; base: string; cityId: string }
  | { id: number; type: 'compute'; state: WhatIfState };
export type WorkerResponse =
  | { id: number; ok: true; type: 'load'; info: CityInfo }
  | { id: number; ok: true; type: 'compute'; result: ReturnType<typeof computeWhatIf> }
  | { id: number; ok: false; error: string };

let city: ReachCity | null = null;
let info: CityInfo | null = null;
const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type === 'load') {
      const c = await loadCity(req.base, req.cityId);
      const manifest = await fetch(`${req.base.replace(/\/+$/, '')}/${encodeURIComponent(req.cityId)}/manifest.json`).then((r) => r.json() as Promise<{ version: number; built: string }>);
      city = c;
      const models = {} as Record<ModeCode, LineModel>;
      for (const m of ALL_MODES) models[m] = modelFor(c.models, m);
      info = {
        cityId: req.cityId,
        version: manifest.version,
        built: manifest.built,
        lineCount: c.lines.length,
        stationCount: c.stations.length,
        rideSources: [...new Set(c.lines.map((l) => l.src.ride))],
        models,
        stations: c.stations.map((s) => ({ id: s.id, lon: s.lon, lat: s.lat, mode: s.mode, name: s.name })),
      };
      ctx.postMessage({ id: req.id, ok: true, type: 'load', info } satisfies WorkerResponse);
    } else {
      if (!city || !info) throw new Error('city not loaded');
      const result = computeWhatIf(city, req.state, info.lineCount > 0 && info.rideSources.length > 0);
      ctx.postMessage({ id: req.id, ok: true, type: 'compute', result } satisfies WorkerResponse);
    }
  } catch (e) {
    ctx.postMessage({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) } satisfies WorkerResponse);
  }
};
