/**
 * What-if transit editor (replaces the old "Sketch a line").
 *
 * Draw one new line (every tap is a station; tap near the line to insert one, drag to move, select + Delete to
 * remove), drop standalone stations, pick the mode, and see before / after / change for
 *   - residents within an 800 m walk along the street network of any station, and
 *   - residents within 30 minutes of the "From" point (walk + ride + transfer, new line included),
 * both computed by the shared reach engine on the shared reach dataset (the same files and code the
 * Neighborhood Atlas uses). The heavy lifting runs in a Web Worker. State lives in the URL (wi=; old sk= links
 * are converted on load).
 */
import maplibregl, { GeoJSONSource } from 'maplibre-gl';
import type { Marker } from 'maplibre-gl';
import { snapshots } from './station-catalog';
import { TransitMap } from './map';
import { formatCompactPop } from './stats';
import { MODES, MODE_BY_CODE, ModeCode } from './types';
import {
  EditorStation,
  LonLat,
  MAX_EXTRA_STATIONS,
  MAX_LINE_STATIONS,
  WALK_M,
  WhatIfResult,
  WhatIfState,
  emptyState,
  encodeState,
  matchInterchanges,
  nearestExisting,
  nearestSegment,
} from './whatif-model';
import type { CityInfo, WorkerRequest, WorkerResponse } from './whatif-worker';

/** Where the versioned reach dataset is served. Same origin as the Neighborhood Atlas on GitHub Pages. */
export const REACH_VERSION = 'v1';
const DEFAULT_REACH_BASE = `https://torehan06.github.io/neighborhood-atlas/reach/${REACH_VERSION}`;

/**
 * Base URL of the dataset directory (e.g. `https://host/reach/v1`). Build-time override: VITE_REACH_BASE_URL.
 * For local testing only localhost may be pointed elsewhere with `?reach=<url>`: a link must not be able to
 * make the site show numbers from an arbitrary host.
 */
export function reachBaseUrl(): string {
  const env = (import.meta.env.VITE_REACH_BASE_URL as string | undefined) || '';
  const q = new URLSearchParams(window.location.search).get('reach');
  if (q && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(q)) return q.replace(/\/+$/, '');
  return (env || DEFAULT_REACH_BASE).replace(/\/+$/, '');
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

type Tool = 'line' | 'station' | 'origin';
export interface WhatIfContext {
  cityId: string;
  cityName: string;
}

const LINE_COLOR = '#f472b6';
const INSERT_PX = 14;

export class WhatIf {
  private readonly tm: TransitMap;
  private readonly card: HTMLElement;
  private readonly body: HTMLElement;
  private readonly toggleBtn: HTMLButtonElement;
  private active = false;
  private state: WhatIfState = emptyState();
  private history: WhatIfState[] = [];
  private tool: Tool = 'line';
  private selected: { kind: 'line' | 'extra'; index: number } | null = null;
  private ctx: WhatIfContext | null = null;
  private markers: Marker[] = [];
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, (r: WorkerResponse) => void>();
  private loadedCity: string | null = null;
  private loading: Promise<CityInfo> | null = null;
  private info: CityInfo | null = null;
  private result: WhatIfResult | null = null;
  private error = '';
  private recalcTimer: number | null = null;
  private available: Set<string> | null = null;
  private readonly onActiveChange: (active: boolean) => void;
  private readonly onChange: () => void;

  constructor(tm: TransitMap, onActiveChange: (active: boolean) => void, onChange: () => void = () => {}) {
    this.tm = tm;
    this.onActiveChange = onActiveChange;
    this.onChange = onChange;
    this.card = document.getElementById('scenario-card')!;
    this.body = document.getElementById('scenario-body')!;
    this.toggleBtn = document.getElementById('scenario-btn') as HTMLButtonElement;
    // the button is wired in main.ts, which picks this editor or the older sketch (scenario-choice.ts)
    document.getElementById('scenario-undo')!.addEventListener('click', () => this.undo());
    document.getElementById('scenario-clear')!.addEventListener('click', () => {
      this.push();
      this.state = { ...emptyState(this.state.mode) };
      this.selected = null;
      this.changed();
    });
    document.getElementById('scenario-done')!.addEventListener('click', () => this.stop());
    document.getElementById('scenario-share')?.addEventListener('click', () => void this.share());
    document.getElementById('wi-delete')!.addEventListener('click', () => this.deleteSelected());
    this.card.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) =>
      b.addEventListener('click', () => {
        this.tool = b.dataset.tool as Tool;
        this.syncChrome();
      })
    );
    const modes = document.getElementById('wi-modes')!;
    modes.innerHTML = MODES.map((m) => `<button type="button" class="wi-mode" data-mode="${m.code}" style="--c:${m.color}" title="${m.label}" aria-label="${m.label}">${m.shortLabel}</button>`).join('');
    modes.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) =>
      b.addEventListener('click', () => {
        const mode = b.dataset.mode as ModeCode;
        if (mode === this.state.mode) return;
        this.push();
        this.state = { ...this.state, mode, headwayMin: null, speedKmh: null };
        this.changed();
      })
    );
    const num = (id: string, key: 'headwayMin' | 'speedKmh') =>
      document.getElementById(id)!.addEventListener('input', (e) => {
        const raw = (e.target as HTMLInputElement).value.trim();
        const v = raw === '' ? null : Number(raw);
        this.state = { ...this.state, [key]: v !== null && Number.isFinite(v) && v > 0 && v <= 400 ? Math.round(v * 10) / 10 : null };
        this.syncChrome(false);
        this.onChange();
        this.scheduleRecalc();
      });
    num('wi-headway', 'headwayMin');
    num('wi-speed', 'speedKmh');
    this.ready = this.fetchIndex();
  }

  public isActive(): boolean {
    return this.active;
  }

  /** URL hash value (wi=) for the current editor state, or null when there is nothing to share. */
  public shareParam(): string | null {
    return this.active ? encodeState(this.state) : null;
  }

  /** Resolves once the dataset index has been read (or failed: then no city has the editor). */
  public ready: Promise<void> = Promise.resolve();

  /** Cities that have reach data (index.json of the dataset); the older sketch is used for the others. */
  private async fetchIndex(): Promise<void> {
    try {
      const r = await fetch(`${reachBaseUrl()}/index.json`);
      if (!r.ok) throw new Error(String(r.status));
      const j = (await r.json()) as { cities: { id: string }[] };
      this.available = new Set(j.cities.map((c) => c.id));
    } catch {
      this.available = new Set();
    }
    for (const id of snapshots) this.available.add(id);
    this.syncAvailability();
  }

  /** Cities of the reach dataset, or null while the index is still loading. */
  public availableCities(): Set<string> | null {
    return this.available;
  }

  private syncAvailability(): void {
    if (!this.ctx) return;
    if (this.available && !this.available.has(this.ctx.cityId) && this.active) this.stop();
  }

  public update(ctx: WhatIfContext): void {
    const changed = this.ctx?.cityId !== ctx.cityId;
    this.ctx = ctx;
    this.syncAvailability();
    if (changed) {
      this.result = null;
      this.info = null;
    }
    if (this.active) this.scheduleRecalc();
  }

  /** Restore a link: a wi= state, or an old sketch already converted by the caller. */
  public load(state: WhatIfState): void {
    this.start();
    this.state = state;
    this.history = [];
    const pts = [...state.line, ...state.extras];
    if (pts.length) {
      const lons = pts.map((v) => v.lon);
      const lats = pts.map((v) => v.lat);
      this.tm.map.fitBounds(
        [
          [Math.min(...lons), Math.min(...lats)],
          [Math.max(...lons), Math.max(...lats)],
        ],
        { padding: { top: 260, bottom: 140, left: 40, right: 40 }, maxZoom: 13.5, duration: 0, bearing: this.tm.map.getBearing() }
      );
    }
    this.changed(true);
  }

  /** Start editing, optionally with a first station (e.g. from a "biggest gap"). */
  public start(first?: [number, number]): void {
    this.ensureLayers();
    this.active = true;
    this.state = emptyState();
    this.history = [];
    this.selected = null;
    this.tool = 'line';
    if (first) this.state.line = [{ lon: first[0], lat: first[1] }];
    this.tm.clickOverride = (ll) => this.onMapClick(ll);
    this.tm.clearInspect();
    this.card.classList.remove('hidden');
    this.toggleBtn.classList.add('active');
    this.tm.map.getCanvas().style.cursor = 'crosshair';
    this.onActiveChange(true);
    this.changed(true);
    this.ensureCity().catch(() => {});
  }

  public stop(): void {
    this.active = false;
    this.state = emptyState();
    this.selected = null;
    this.tm.clickOverride = null;
    this.card.classList.add('hidden');
    this.toggleBtn.classList.remove('active');
    this.tm.map.getCanvas().style.cursor = '';
    this.clearMarkers();
    this.setLine([]);
    this.onActiveChange(false);
    this.onChange();
  }

  // ── editing ─────────────────────────────────────────────────────────────────────────────────────────────
  private push(): void {
    this.history.push(JSON.parse(JSON.stringify(this.state)) as WhatIfState);
    if (this.history.length > 50) this.history.shift();
  }

  private undo(): void {
    const prev = this.history.pop();
    if (!prev) return;
    this.state = prev;
    this.selected = null;
    this.changed();
  }

  private onMapClick(ll: LonLat): void {
    const s = this.state;
    if (this.tool === 'origin') {
      this.push();
      this.state = { ...s, origin: ll };
      this.changed();
      return;
    }
    const existing = nearestExisting(this.info?.stations ?? [], ll);
    const point: EditorStation = existing ? { lon: existing.lon, lat: existing.lat, station: existing.id } : { lon: ll[0], lat: ll[1] };
    if (this.tool === 'station') {
      if (s.extras.length >= MAX_EXTRA_STATIONS) return;
      this.push();
      this.state = { ...s, extras: [...s.extras, { lon: ll[0], lat: ll[1] }] };
      this.selected = null;
      this.changed();
      return;
    }
    if (s.line.length >= MAX_LINE_STATIONS) return;
    this.push();
    // Tap close to the drawn line (in screen pixels): insert there instead of appending.
    let at = s.line.length;
    const seg = nearestSegment(s.line, ll);
    if (seg) {
      const p = this.tm.map.project(ll);
      const a = this.tm.map.project([s.line[seg.index].lon, s.line[seg.index].lat]);
      const b = this.tm.map.project([s.line[seg.index + 1].lon, s.line[seg.index + 1].lat]);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
      if (Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y) <= INSERT_PX) at = seg.index + 1;
    }
    const line = s.line.slice();
    line.splice(at, 0, point);
    this.state = { ...s, line };
    this.selected = null;
    this.changed();
  }

  private deleteSelected(): void {
    const sel = this.selected;
    if (!sel) return;
    this.push();
    const s = this.state;
    this.state = sel.kind === 'line' ? { ...s, line: s.line.filter((_, i) => i !== sel.index) } : { ...s, extras: s.extras.filter((_, i) => i !== sel.index) };
    this.selected = null;
    this.changed();
  }

  private moveStation(kind: 'line' | 'extra', index: number, ll: LonLat): void {
    this.push();
    const s = this.state;
    const e = kind === 'line' ? nearestExisting(this.info?.stations ?? [], ll) : null;
    const p: EditorStation = e ? { lon: e.lon, lat: e.lat, station: e.id } : { lon: ll[0], lat: ll[1] };
    this.state = kind === 'line' ? { ...s, line: s.line.map((q, i) => (i === index ? p : q)) } : { ...s, extras: s.extras.map((q, i) => (i === index ? p : q)) };
    this.changed();
  }

  // ── map drawing ─────────────────────────────────────────────────────────────────────────────────────────
  private ensureLayers(): void {
    const map = this.tm.map;
    if (map.getSource('scenario-src')) return;
    map.addSource('scenario-src', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'scenario-line',
      type: 'line',
      source: 'scenario-src',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': LINE_COLOR, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2, 13, 4], 'line-opacity': 0.9 },
    });
  }

  private setLine(coords: LonLat[]): void {
    const src = this.tm.map.getSource('scenario-src') as GeoJSONSource | undefined;
    if (!src) return;
    const features: GeoJSON.Feature[] = coords.length >= 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } }] : [];
    src.setData({ type: 'FeatureCollection', features });
  }

  private clearMarkers(): void {
    this.markers.forEach((m) => m.remove());
    this.markers = [];
  }

  private addMarker(cls: string, label: string, lon: number, lat: number, onMove: (ll: LonLat) => void, onSelect?: () => void, color?: string): void {
    const el = document.createElement('div');
    el.className = `wi-mk ${cls}`;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', label);
    el.title = label;
    if (color) el.style.setProperty('--c', color);
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      onSelect?.();
    });
    const mk = new maplibregl.Marker({ element: el, draggable: true }).setLngLat([lon, lat]).addTo(this.tm.map);
    mk.on('dragend', () => {
      const p = mk.getLngLat();
      onMove([p.lng, p.lat]);
    });
    this.markers.push(mk);
  }

  private redraw(): void {
    const s = this.state;
    this.clearMarkers();
    this.setLine(s.line.map((p) => [p.lon, p.lat] as LonLat));
    const color = MODE_BY_CODE[s.mode].color;
    s.line.forEach((p, i) => {
      const sel = this.selected?.kind === 'line' && this.selected.index === i;
      this.addMarker(
        `${p.station !== undefined ? 'wi-ix' : ''} ${sel ? 'wi-sel' : ''}`,
        `Line station ${i + 1}${p.station !== undefined ? ' (existing station)' : ''}`,
        p.lon,
        p.lat,
        (ll) => this.moveStation('line', i, ll),
        () => this.select('line', i),
        color
      );
    });
    s.extras.forEach((p, i) => {
      const sel = this.selected?.kind === 'extra' && this.selected.index === i;
      this.addMarker(`wi-extra ${sel ? 'wi-sel' : ''}`, `Standalone station ${i + 1}`, p.lon, p.lat, (ll) => this.moveStation('extra', i, ll), () => this.select('extra', i), color);
    });
    const from = s.origin ?? (s.line[0] ? ([s.line[0].lon, s.line[0].lat] as LonLat) : null);
    if (from && this.reachShown()) {
      this.addMarker('wi-from', 'Start of the 30-minute trip (drag to move)', from[0], from[1], (ll) => {
        this.push();
        this.state = { ...this.state, origin: ll };
        this.changed();
      });
    }
  }

  private select(kind: 'line' | 'extra', index: number): void {
    this.selected = this.selected?.kind === kind && this.selected.index === index ? null : { kind, index };
    this.redraw();
    this.syncChrome(false);
  }

  private reachShown(): boolean {
    return !this.info || (this.info.lineCount > 0 && this.info.rideSources.length > 0);
  }

  // ── chrome ──────────────────────────────────────────────────────────────────────────────────────────────
  private changed(skipUrl = false): void {
    this.redraw();
    this.syncChrome();
    if (!skipUrl) this.onChange();
    this.scheduleRecalc();
  }

  private syncChrome(renderBody = true): void {
    const s = this.state;
    this.card.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === this.tool));
    this.card.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === s.mode));
    (document.querySelector('[data-tool="origin"]') as HTMLElement).classList.toggle('hidden', !this.reachShown());
    const model = this.info?.models[s.mode];
    const hw = document.getElementById('wi-headway') as HTMLInputElement;
    const sp = document.getElementById('wi-speed') as HTMLInputElement;
    hw.placeholder = model ? String(model.headwayMin) : '';
    sp.placeholder = model ? String(model.speedKmh) : '';
    if (document.activeElement !== hw) hw.value = s.headwayMin === null ? '' : String(s.headwayMin);
    if (document.activeElement !== sp) sp.value = s.speedKmh === null ? '' : String(s.speedKmh);
    const hint: Record<Tool, string> = {
      line: 'Tap the map to add a station to the new line. Tap on the line to insert one. Drag a station to move it; tap it to select it.',
      station: 'Tap the map to drop a standalone station. Drag to move; tap to select.',
      origin: 'Tap the map to set where the 30-minute trip starts (or drag the blue From marker).',
    };
    document.getElementById('wi-hint')!.textContent = hint[this.tool];
    const sel = document.getElementById('wi-selbar')!;
    sel.classList.toggle('hidden', !this.selected);
    document.getElementById('scenario-share')?.classList.toggle('hidden', s.line.length + s.extras.length === 0);
    if (renderBody) this.render();
  }

  private async share(): Promise<void> {
    this.onChange();
    const url = window.location.href;
    const btn = document.getElementById('scenario-share');
    try {
      if (navigator.share && matchMedia('(pointer: coarse)').matches) {
        await navigator.share({ title: 'Transit Reach: what if', url });
        return;
      }
      await navigator.clipboard.writeText(url);
      if (btn) {
        btn.textContent = 'Link copied';
        window.setTimeout(() => (btn.textContent = 'Share'), 1600);
      }
    } catch {
      /* user cancelled share sheet or clipboard blocked */
    }
  }

  // ── worker ──────────────────────────────────────────────────────────────────────────────────────────────
  private call(req: DistributiveOmit<WorkerRequest, 'id'>): Promise<WorkerResponse> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./whatif-worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const cb = this.pending.get(ev.data.id);
        if (cb) {
          this.pending.delete(ev.data.id);
          cb(ev.data);
        }
      };
      this.worker.onerror = () => {
        this.pending.forEach((cb, id) => cb({ id, ok: false, error: 'the calculation worker failed to start' }));
        this.pending.clear();
        this.worker = null;
        this.loadedCity = null;
        this.loading = null;
      };
    }
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.worker!.postMessage({ ...req, id } as WorkerRequest);
    });
  }

  private ensureCity(): Promise<CityInfo> {
    const ctx = this.ctx;
    if (!ctx) return Promise.reject(new Error('no city'));
    if (this.loadedCity === ctx.cityId && this.info) return Promise.resolve(this.info);
    if (this.loading && this.loadedCity === ctx.cityId) return this.loading;
    this.loadedCity = ctx.cityId;
    this.info = null;
    this.error = '';
    this.render();
    const p = this.call({ type: 'load', base: snapshots.has(ctx.cityId) ? new URL(import.meta.env.BASE_URL + 'reach/v2', location.origin).href : reachBaseUrl(), cityId: ctx.cityId }).then((r) => {
      if (!r.ok || r.type !== 'load') throw new Error(r.ok ? 'unexpected reply' : r.error);
      this.info = r.info;
      // links remember positions, not ids: re-attach to existing stations
      this.state = matchInterchanges(this.state, r.info.stations);
      this.changed();
      return r.info;
    });
    this.loading = p;
    p.catch((e: Error) => {
      this.error = `Could not load the reach data for this city (${e.message}).`;
      this.loadedCity = null;
      this.loading = null;
      this.render();
    });
    return p;
  }

  private scheduleRecalc(): void {
    if (this.recalcTimer !== null) window.clearTimeout(this.recalcTimer);
    this.recalcTimer = window.setTimeout(() => {
      this.recalcTimer = null;
      void this.recalc();
    }, 200);
  }

  private async recalc(): Promise<void> {
    if (!this.active || !this.ctx) return;
    if (this.state.line.length + this.state.extras.length === 0) {
      this.result = null;
      this.render();
      return;
    }
    try {
      await this.ensureCity();
    } catch {
      return;
    }
    const cityAtStart = this.ctx.cityId;
    const r = await this.call({ type: 'compute', state: this.state });
    if (!this.ctx || this.ctx.cityId !== cityAtStart) return;
    if (!r.ok || r.type !== 'compute') {
      this.error = `Calculation failed (${r.ok ? 'unexpected reply' : r.error}).`;
    } else {
      this.error = '';
      this.result = r.result;
    }
    this.render();
  }

  // ── numbers ─────────────────────────────────────────────────────────────────────────────────────────────
  private render(): void {
    const ctx = this.ctx;
    const s = this.state;
    if (this.error) {
      this.body.innerHTML = `<p class="scenario-hint wi-err">${esc(this.error)}</p>`;
      return;
    }
    if (!this.info) {
      this.body.innerHTML = `<p class="scenario-hint">Loading the street network and population for ${esc(ctx?.cityName ?? 'this city')}…</p>`;
      return;
    }
    if (s.line.length + s.extras.length === 0) {
      this.body.innerHTML = `<p class="scenario-hint">Add stations to see the change in residents within an ${WALK_M} m walk${this.reachShown() ? ' and within 30 minutes' : ''}.</p>${this.provenance()}`;
      return;
    }
    const r = this.result;
    if (!r) {
      this.body.innerHTML = `<p class="scenario-hint">Calculating…</p>`;
      return;
    }
    const total = r.walk.totalPopulation;
    const delta = (a: number, b: number) => {
      const d = b - a;
      const pts = total > 0 ? (d / total) * 100 : 0;
      const sign = d > 0 ? '+' : d < 0 ? '−' : '±';
      return `<span class="${d > 0 ? 'wi-up' : d < 0 ? 'wi-down' : ''}">${sign}${formatCompactPop(Math.abs(d))}</span><small>${sign}${Math.abs(pts).toFixed(1)} pts</small>`;
    };
    const row = (label: string, sub: string, b: number, a: number) =>
      `<tr><th scope="row">${label}<small>${sub}</small></th><td>${formatCompactPop(b)}</td><td>${formatCompactPop(a)}</td><td class="wi-delta">${delta(b, a)}</td></tr>`;
    let rows = row(`Residents within ${r.walkM} m walk`, 'of any station', r.walk.before.population, r.walk.after.population);
    if (r.reach) {
      rows += row(`Residents within ${r.reach.minutes} min`, 'of the From point', r.reach.before.population, r.reach.after.population);
    }
    const notes: string[] = [];
    if (r.stationsIgnored > 0) notes.push(`${r.stationsIgnored} station${r.stationsIgnored === 1 ? ' is' : 's are'} more than 400 m from any street and count for nothing.`);
    if (r.reach && !r.reach.originOnStreet) notes.push('The From point is more than 400 m from any street, so the 30-minute figure is empty.');
    if (r.reach && s.line.length < 2) notes.push('Draw a line with at least two stations for the 30-minute figure to change.');
    this.body.innerHTML = `
      <table class="wi-table">
        <thead><tr><th></th><th>Before</th><th>After</th><th>Change</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="scenario-stats">
        <span>${r.stationsPlaced} new station${r.stationsPlaced === 1 ? '' : 's'}</span>
        ${r.line ? `<span>line ${r.line.lengthKm.toFixed(1)} km, ${r.line.rideMinutes.toFixed(0)} min end to end</span>` : ''}
        ${r.reach ? '' : '<span>30-minute figure not available for this city</span>'}
      </div>
      ${notes.map((n) => `<p class="scenario-hint wi-warn">${esc(n)}</p>`).join('')}
      ${this.provenance()}`;
  }

  private provenance(): string {
    const info = this.info;
    if (!info) return '';
    const m = info.models[this.state.mode];
    const speed = this.state.speedKmh ?? m.speedKmh;
    const head = this.state.headwayMin ?? m.headwayMin;
    const reach = this.reachShown();
    const rides = info.rideSources.join(', ');
    return `<p class="scenario-note wi-label">Dataset reach-data ${this.ctx && snapshots.has(this.ctx.cityId) ? 'v2' : REACH_VERSION}, built ${info.built}${reach ? ' · ride times of the new line are a model' : ''}</p>
      <details class="wi-method">
        <summary>Method and data</summary>
        <p class="scenario-note">Same files and engine as the Neighborhood Atlas: OpenStreetMap streets and stations, GHSL R2023A population (100 m cells).
        Walk: network distance along streets at ${WALK_M} m; population counted inside the city boundary only.
        ${
          reach
            ? `30 min: walking 4.8 km/h, boarding wait of half the headway, 3 min per transfer. Ride times of existing lines: ${esc(rides)}. The new line is a model, not a timetable: ${speed} km/h, ${head} min headway, ${m.dwellSec} s per stop, route ×${m.circuity} the straight line.`
            : 'The 30-minute figure is hidden: this city has no lines with a ride-time source in the dataset.'
        }</p>
      </details>`;
  }
}
