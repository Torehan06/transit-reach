import type { GeoJSONSource } from 'maplibre-gl';
import { TransitMap, haversineMeters } from './map';
import { formatDistance } from './stats';
import { CityFeatures, featuresFor, loadFeatures, unavailableReason } from './features';
import { AppState, MODES, MODE_BY_CODE, ModeCode } from './types';
import { cityAsset } from './station-catalog';
import { loadAnalysis } from './analysis-data';
import { FrequentWindow, corridorAvailable, scheduleWindows, encodeAnalysis, decodeCorridor } from './frequent-rule';
import { AnalysisData, cellCovered, distances, snapToEdge, snapSeeds, snapDistance, shortcutLinks, EdgeSnap, reachableEdges, modeDistances, proposalMetrics, shortcutMetrics } from './network-analysis';

type Point = [number, number];
type Schedule = { version: 1; stationFingerprint: string; provenance: { name: string; url: string }[]; timezone: string; dates: string[]; windowStart: string; windowEnd: string; headwayMinutes: number; serviceNote?: string; stationIds: number[]; corridorStationIds?: number[]; matchedStationIds: number[]; windows?: FrequentWindow[] };
const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const fmt = (n: number) => Math.round(n).toLocaleString();
const WALK_M_PER_MIN = 5000 / 60;
const SLOT_COLORS = ['#f472b6', '#38bdf8'];
const SLOT_NAMES = ['A', 'B'];
function lineLength(vertices: Point[]): number { return vertices.slice(1).reduce((n, p, i) => n + haversineMeters(vertices[i][0], vertices[i][1], p[0], p[1]), 0); }
function proposalStations(vertices: Point[]): Point[] {
  if (vertices.length < 2) return [];
  const out: Point[] = [vertices[0]]; let carry = 0;
  for (let i = 1; i < vertices.length; i++) {
    const a = vertices[i - 1], b = vertices[i]; const len = haversineMeters(a[0], a[1], b[0], b[1]);
    if (!len) continue;
    let d = 800 - carry;
    while (d <= len) { const t = d / len; out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); d += 800; }
    carry = len - (d - 800);
  }
  const end = vertices[vertices.length - 1], last = out[out.length - 1];
  if (haversineMeters(last[0], last[1], end[0], end[1]) > 280) out.push(end);
  return out;
}
function bounds(g: GeoJSON.Geometry): [number, number, number, number] | null {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const walk = (c: unknown): void => { if (Array.isArray(c) && typeof c[0] === 'number') { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1] as number); n = Math.max(n, c[1] as number); } else if (Array.isArray(c)) c.forEach(walk); };
  if (g.type === 'GeometryCollection') g.geometries.forEach(x => walk((x as { coordinates?: unknown }).coordinates)); else walk(g.coordinates);
  return Number.isFinite(w) ? [w, s, e, n] : null;
}
const asset = (path: string) => new URL(path, new URL(import.meta.env.BASE_URL, location.origin)).href;
export class AnalysisUI {
  private data: AnalysisData | null = null;
  private schedule: Schedule | null = null;
  private features: CityFeatures | null = null;
  private city = '';
  private loading = false;
  private districtSort: 'uncovered' | 'coverage' = 'uncovered';
  private baselineCache: { key: string; dist: Float64Array } | null = null;
  private resultCache = new Map<string, Float64Array>();
  private seedCache = new Map<string, EdgeSnap | null>();
  private request = 0;
  private proposals: Point[][] = [[], []];
  private active = 0;
  private drawing: 'proposal' | 'shortcut' | null = null;
  private clickHandler: ((p: Point) => void) | null = null;
  private shortcut: Point[] = [];
  private station: number | null = null;
  private district: number | null = null;
  private shareUrl = '';
  private showFrequent = false;
  private corridor = false;
  private windowIndex = 0;
  private pendingRestore: string | null | undefined;
  private doneButton: HTMLButtonElement;
  private stationCard: HTMLElement;
  private stationBody: HTMLElement;
  private state: AppState;
  private panel: HTMLElement;
  constructor(private tm: TransitMap, state: AppState, private changed: () => void, private onDraw: () => void = () => {}, private onFocusMap: () => void = () => {}, private cityPopulation: () => number | null = () => null) {
    this.state = state;
    this.panel = document.createElement('section');
    this.panel.className = 'control-section analysis-panel';
    this.stationCard = document.getElementById('station-card')!;
    this.stationBody = document.getElementById('station-body')!;
    document.getElementById('station-close')?.addEventListener('click', () => { this.station = null; this.render(); });
    this.doneButton = document.createElement('button');
    this.doneButton.type = 'button'; this.doneButton.className = 'analysis-done-floating hidden'; this.doneButton.textContent = 'Done drawing';
    this.doneButton.addEventListener('click', () => this.stop()); document.getElementById('app')!.append(this.doneButton);
    document.getElementById('barriers-list')!.closest('section')!.after(this.panel);
    this.panel.addEventListener('click', e => this.handle(e));
    this.panel.addEventListener('change', e => {
      const input = e.target as HTMLInputElement;
      if (input.dataset.action === 'frequent') { this.showFrequent = input.checked; this.render(); }
      if (input.dataset.action === 'corridor') { this.corridor = input.checked; this.render(); this.changed(); }
      if (input.dataset.action === 'window') { this.windowIndex = Number(input.value) || 0; this.render(); }
    });
    this.tm.map.on('click', e => {
      if (this.drawing || this.tm.clickOverride) return;
      const map = this.tm.map;
      // Same hit box as the inspection tool, a little larger for fingers.
      const r = window.matchMedia('(pointer: coarse)').matches ? 14 : 8;
      const st = map.getLayer('stations-layer') ? map.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ['stations-layer'] })[0] : undefined;
      if (st) { this.station = Number(st.properties?.id); this.render(); return; }
      const district = this.data && map.getLayer('analysis-district-fill') ? map.queryRenderedFeatures(e.point, { layers: ['analysis-district-fill'] })[0] : undefined;
      if (district) { this.selectDistrict(Number(district.properties?.index), { fit: false, scroll: true }); return; }
      if (this.station !== null) { this.station = null; this.render(); }
    });
    this.restore(new URLSearchParams(location.hash.slice(1)).get('analysis'));
    this.render();
  }
  shareParam(): string | null { return encodeAnalysis(this.proposals, this.shortcut, this.corridor); }
  restore(raw: string | null): void {
    if (this.city !== this.state.cityId || !this.city) { this.pendingRestore = raw; return; }
    this.applyRestore(raw);
  }
  private applyRestore(raw: string | null): void {
    this.corridor = decodeCorridor(raw);
    if (!raw) { this.proposals = [[], []]; this.shortcut = []; return; }
    try {
      const obj = JSON.parse(raw);
      const valid = (p: unknown): p is Point[] => Array.isArray(p) && p.length <= 60 && p.every(v => Array.isArray(v) && v.length === 2 && v.every((x: unknown) => typeof x === 'number' && Number.isFinite(x)) && Math.abs(v[0]) <= 180 && Math.abs(v[1]) <= 90);
      // Accept one or two sketches so links written by earlier versions keep working.
      if (Array.isArray(obj.p) && obj.p.length >= 1 && obj.p.length <= 2 && obj.p.every(valid) && obj.p.every((p: Point[]) => lineLength(p) <= 100_000) && valid(obj.w ?? []) && lineLength(obj.w ?? []) <= 100_000) {
        this.proposals = [obj.p[0], obj.p[1] ?? []]; this.shortcut = obj.w ?? [];
      }
    } catch { /* ignore malformed links */ }
    this.resultCache.clear();
  }
  async update(state: AppState): Promise<void> {
    this.state = state;
    if (state.area !== 'city' && this.drawing) this.stop();
    if (this.city !== state.cityId) {
      if (this.city) { this.stop(); this.proposals = [[], []]; this.shortcut = []; }
      this.city = state.cityId; this.showFrequent = false; this.windowIndex = 0; let saved: string | null = null; try { saved = localStorage.getItem(`transit-reach-analysis:${this.city}`); } catch { /* storage unavailable */ } if (this.pendingRestore !== undefined) { this.applyRestore(this.pendingRestore ?? saved); this.pendingRestore = undefined; } else this.applyRestore(saved); this.shareUrl = ''; this.baselineCache = null; this.resultCache.clear(); this.seedCache.clear(); this.data = null; this.schedule = null; this.features = null; this.station = null; this.district = null;
      const request = ++this.request;
      this.loading = true; this.render();
      try {
        // features.json says which cities have a schedule file; requesting it for the others would only be a 404.
        // If features.json is missing, fall back to asking for the file.
        const featureFile = await loadFeatures(asset('data/features.json'));
        const hasSchedule = featureFile ? Boolean(featuresFor(featureFile, state.cityId)?.schedules) : true;
        const [data, sched, stations] = await Promise.all([loadAnalysis(state.cityId), hasSchedule ? fetch(asset(`data/schedules/${state.cityId}.json`)).catch(() => null) : Promise.resolve(null), fetch(asset(cityAsset(state.cityId, `stations/${state.cityId}.json`))).catch(() => null)]);
        const schedule = sched?.ok ? await sched.json().catch(() => null) as Schedule | null : null;
        let validSchedule = false; let validData = false;
        if (stations?.ok && crypto.subtle) { const hash = await crypto.subtle.digest('SHA-256', await stations.arrayBuffer()); const hex = [...new Uint8Array(hash)].map(x => x.toString(16).padStart(2, '0')).join(''); validSchedule = hex === schedule?.stationFingerprint; validData = hex === data?.stationFingerprint; }
        if (request !== this.request) return;
        this.features = featuresFor(featureFile, state.cityId);
        // Typed arrays are allowed by the bundle loader, so only check presence and shape loosely.
        this.data = validData && data && data.nodes && data.edges && data.cells && Array.isArray(data.stations) && Array.isArray(data.districts) ? data : null;
        this.schedule = validSchedule && schedule?.version === 1 ? schedule : null;
      } catch { if (request !== this.request) return; }
      this.loading = false;
      // Paint the loading message before CPU-heavy graph calculations.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (request !== this.request) return;
    }
    this.render();
  }
  private source(id: string, data: GeoJSON.FeatureCollection): void {
    if (!this.tm.ready) return;
    const source = this.tm.map.getSource(id) as GeoJSONSource | undefined;
    if (source) source.setData(data); else this.tm.map.addSource(id, { type: 'geojson', data });
  }
  private drawLayers(): void {
    if (!this.tm.ready) return;
    for (const id of ['analysis-lines', 'analysis-catchment', 'analysis-districts', 'analysis-frequent']) if (!this.tm.map.getSource(id)) this.tm.map.addSource(id, { type: 'geojson', data: empty });
    if (!this.tm.map.getLayer('analysis-district-fill')) this.tm.map.addLayer({ id: 'analysis-district-fill', type: 'fill', source: 'analysis-districts', paint: { 'fill-color': '#8b5cf6', 'fill-opacity': ['case', ['==', ['get', 'selected'], true], 0.32, 0.08], 'fill-outline-color': '#a78bfa' } });
    if (!this.tm.map.getLayer('analysis-district-line')) this.tm.map.addLayer({ id: 'analysis-district-line', type: 'line', source: 'analysis-districts', filter: ['==', ['get', 'selected'], true], paint: { 'line-color': '#c4b5fd', 'line-width': 3 } });
    if (!this.tm.map.getLayer('analysis-catchment-line')) this.tm.map.addLayer({ id: 'analysis-catchment-line', type: 'line', source: 'analysis-catchment', paint: { 'line-color': '#facc15', 'line-width': 4, 'line-opacity': 0.9 } });
    if (!this.tm.map.getLayer('analysis-frequent-stations')) this.tm.map.addLayer({ id: 'analysis-frequent-stations', type: 'circle', source: 'analysis-frequent', paint: { 'circle-radius': 7, 'circle-color': '#14b8a6', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
    if (!this.tm.map.getLayer('analysis-proposal-line')) this.tm.map.addLayer({ id: 'analysis-proposal-line', type: 'line', source: 'analysis-lines', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': ['get', 'color'], 'line-width': 4, 'line-dasharray': [2, 1] } });
    if (!this.tm.map.getLayer('analysis-proposal-stations')) this.tm.map.addLayer({ id: 'analysis-proposal-stations', type: 'circle', source: 'analysis-lines', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': ['case', ['==', ['get', 'endpoint'], true], 7, 5], 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 } });
  }
  /** Re-render after map stations finished loading (counts per mode depend on them). */
  public refresh(): void { this.render(); }
  public stopDrawing(): void { if (this.drawing) this.stop(); }
  public shortcutFrom(point: Point): void {
    if (!this.data || this.state.area !== 'city') {
      const list = document.getElementById('barriers-list');
      if (list && !list.querySelector('.analysis-unavailable')) { const note = document.createElement('p'); note.className = 'gaps-note analysis-unavailable'; note.setAttribute('role', 'status'); note.textContent = this.state.area !== 'city' ? 'Shortcut testing needs the City limits view (fixed street-network analysis area).' : `Shortcut testing unavailable: ${unavailableReason('analysis', this.features)}`; list.append(note); }
      return;
    }
    this.shortcut = [point]; this.resultCache.clear(); this.start('shortcut'); this.changed();
  }
  private start(kind: 'proposal' | 'shortcut'): void {
    if (!this.data || this.state.area !== 'city') { this.render(); return; }
    this.onDraw(); this.drawing = kind; this.doneButton.classList.remove('hidden');
    this.clickHandler = p => {
      const target = kind === 'proposal' ? this.proposals[this.active] : this.shortcut;
      if (kind === 'shortcut' && target.length >= 2) target.length = 0;
      if (target.length < 60 && lineLength([...target, p]) <= 100_000) target.push(p);
      this.changed();
      // A shortcut has exactly two endpoints: finish automatically after the second tap.
      if (kind === 'shortcut' && target.length === 2) this.stop(); else this.render();
    };
    this.tm.clickOverride = this.clickHandler;
    this.tm.map.getCanvas().style.cursor = 'crosshair'; this.render();
  }
  private stop(): void { this.drawing = null; this.doneButton.classList.add('hidden'); if (this.tm.clickOverride === this.clickHandler) this.tm.clickOverride = null; this.clickHandler = null; this.tm.map.getCanvas().style.cursor = ''; this.render(); }
  private selectDistrict(index: number | null, o: { fit: boolean; scroll: boolean }): void {
    this.district = index !== null && index === this.district && o.fit ? null : index; this.station = null; this.render();
    if (this.district === null) return;
    if (o.scroll) this.panel.querySelector('[data-action="district"][aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
    const geometry = this.data?.districts[this.district]?.geometry; const b = geometry ? bounds(geometry) : null;
    if (o.fit && b) {
      this.onFocusMap();
      const mobile = window.matchMedia('(max-width: 767px)').matches;
      window.setTimeout(() => this.tm.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: mobile ? { top: 70, left: 24, right: 24, bottom: (document.getElementById('control-panel')?.offsetHeight ?? 150) + 24 } : { top: 40, bottom: 40, right: 40, left: 400 }, maxZoom: 15, duration: 600 }), mobile ? 280 : 0);
    }
  }
  private handle(e: Event): void {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]'); if (!b) return;
    const action = b.dataset.action;
    if (action === 'draw') this.start('proposal');
    if (action === 'shortcut') this.start('shortcut');
    if (action === 'done') this.stop();
    if (action === 'undo') { (this.drawing === 'shortcut' ? this.shortcut : this.proposals[this.active]).pop(); this.changed(); this.render(); }
    if (action === 'clear') { this.proposals[this.active] = []; this.changed(); this.render(); }
    if (action === 'clear-shortcut') { this.shortcut = []; this.changed(); this.render(); }
    if (action === 'slot') { this.active = Number(b.dataset.index) === 1 ? 1 : 0; this.render(); }
    if (action === 'sort') { this.districtSort = b.dataset.sort === 'coverage' ? 'coverage' : 'uncovered'; this.render(); }
    if (action === 'district') this.selectDistrict(Number(b.dataset.index), { fit: true, scroll: false });
    if (action === 'share') { try { localStorage.setItem(`transit-reach-analysis:${this.city}`, this.shareParam() ?? ''); } catch { /* link remains shareable without storage */ } this.changed(); this.shareUrl = location.href; this.render(); const input = this.panel.querySelector<HTMLInputElement>('[data-share-url]'); input?.select(); if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(this.shareUrl).then(() => { const status = this.panel.querySelector('[data-share-status]'); if (status) status.textContent = 'Link copied.'; }).catch(() => {}); }
  }

  private block(title: string, body: string): string { return `<div class="analysis-block"><h4>${title}</h4>${body}</div>`; }
  private unavailable(reason: string): string { return `<p class="analysis-unavailable gaps-note" role="status"><b>Unavailable.</b> ${esc(reason)}</p>`; }
  private availability(): string {
    const f = this.features; const hasData = Boolean(this.data); const sched = Boolean(this.schedule);
    const row = (label: string, ok: boolean, reason: string) => `<li><b>${label}:</b> ${ok ? 'available' : `unavailable (${esc(reason)})`}</li>`;
    const districtOk = hasData && this.data!.districtsAvailable;
    return `<ul class="analysis-avail">${row('Network analysis', hasData, hasData ? '' : unavailableReason('analysis', f))}${row('District coverage', districtOk, hasData ? unavailableReason('districts', f) : 'needs network analysis')}${row('Frequent service', sched, unavailableReason('schedules', f))}</ul>`;
  }
  private modeName(m: ModeCode): string { return MODE_BY_CODE[m]?.shortLabel ?? m; }

  private renderStationCard(): void {
    const id = this.station; const modes = this.state.enabledModes;
    this.stationCard.classList.toggle('hidden', id === null);
    if (id === null) { this.stationBody.textContent = ''; return; }
    const rec = this.tm.getStations().find(s => s.id === id);
    const name = rec?.name ?? `Station ${id}`;
    const head = `<div class="station-name"><b>${esc(name)}</b>${rec ? ` <span class="inspect-mode-tag">${esc(this.modeName(rec.mode))}</span>` : ''}</div>`;
    const na = (why: string) => `${head}<p class="analysis-unavailable gaps-note"><b>Unavailable.</b> ${esc(why)}</p>`;
    const data = this.data;
    if (this.state.area !== 'city') { this.stationBody.innerHTML = na('Station catchments use the fixed city-limit street network; switch to City limits.'); return; }
    if (this.loading) { this.stationBody.innerHTML = `${head}<p class="gaps-note">Loading network data…</p>`; return; }
    if (!data) { this.stationBody.innerHTML = na(unavailableReason('analysis', this.features)); this.source('analysis-catchment', empty); return; }
    const station = data.stations.find(s => s[0] === id);
    if (rec && !modes.has(rec.mode)) { this.stationBody.innerHTML = na(`${this.modeName(rec.mode)} is turned off in the mode filter; turn it on to see this station's catchment and closure impact.`); this.source('analysis-catchment', empty); return; }
    if (!station) { this.stationBody.innerHTML = na('This station is not in the network-analysis data (outside the fixed analysis boundary, or it has no street connection).'); this.source('analysis-catchment', empty); return; }
    if (!modes.has(station[1])) { this.stationBody.innerHTML = na(`${this.modeName(station[1])} is turned off in the mode filter.`); this.source('analysis-catchment', empty); return; }
    const key = [...modes].sort().join(''); const baseline = this.baseline(data);
    const threshold = this.state.distanceM;
    const ownKey = `own:${station[0]}`, remainingKey = `remaining:${key}:${station[0]}`;
    let own = this.resultCache.get(ownKey); if (!own) { own = modeDistances(data, new Set([station[1]]), undefined, [], station[0]); this.resultCache.set(ownKey, own); }
    let remaining = this.resultCache.get(remainingKey); if (!remaining) { remaining = modeDistances(data, modes, station[0]); this.resultCache.set(remainingKey, remaining); }
    let served = 0, lost = 0;
    for (const c of data.cells) { if (cellCovered(c, own, threshold)) served += c[2]; if (cellCovered(c, baseline, threshold) && !cellCovered(c, remaining, threshold)) lost += c[2]; }
    const walk = formatDistance(threshold, this.state.unit);
    this.stationBody.innerHTML = `${head}<dl class="station-stats"><dt>In catchment</dt><dd><b>${fmt(served)}</b> residents within a ${walk} street walk (yellow lines)</dd><dt>Would lose coverage</dt><dd><b>${fmt(lost)}</b> residents if this station closed (no other ${esc(MODES.filter(m => modes.has(m.code)).map(m => m.shortLabel).join(', '))} station within ${walk})</dd></dl><p class="gaps-note">Estimates from population grid cells snapped to the street network.</p>`;
    this.source('analysis-catchment', reachableEdges(data, own, threshold));
  }
  private baseline(data: AnalysisData): Float64Array {
    const key = [...this.state.enabledModes].sort().join('');
    if (!this.baselineCache || this.baselineCache.key !== key) this.baselineCache = { key, dist: modeDistances(data, this.state.enabledModes) };
    return this.baselineCache.dist;
  }
  private snap(data: AnalysisData, p: Point): EdgeSnap | null {
    const k = `${p[0]},${p[1]}`; let v = this.seedCache.get(k);
    if (v === undefined) { v = snapToEdge(data, p); this.seedCache.set(k, v); if (this.seedCache.size > 400) this.seedCache.clear(); }
    return v;
  }

  private render(): void {
    if (!this.panel) return;
    const active = document.activeElement as HTMLElement | null;
    const focusKey = active && this.panel.contains(active) && active.dataset.action ? { a: active.dataset.action, i: active.dataset.index, s: active.dataset.sort } : null;
    const data = this.data;
    if (this.resultCache.size > 10) this.resultCache.clear();
    this.renderStationCard();
    if (this.tm.ready) this.drawLayers();
    if (!data || this.state.area !== 'city') {
      this.source('analysis-catchment', empty);
      if (this.loading && this.state.area === 'city') { this.panel.innerHTML = '<div class="section-label">Network analysis</div><p role="status" class="gaps-note">Loading and verifying city network and schedules…</p>'; return; }
      const reasonAll = this.state.area !== 'city' ? 'Network analysis uses the fixed city-limit street network; switch to City limits to use it.' : unavailableReason('analysis', this.features);
      const names = ['Compare line proposals', 'Station catchments', 'District coverage', 'Walking shortcut simulator'];
      this.panel.innerHTML = `<div class="section-label">Network analysis</div>${this.state.area === 'city' ? this.availability() : ''}${names.map(n => this.block(n, this.unavailable(reasonAll))).join('')}${this.block('Frequent service', this.schedule ? `${this.scheduleSummary(null)}${this.unavailable('Walking coverage to frequent stations needs the street-network analysis data' + (this.state.area !== 'city' ? ' (City limits view).' : ' for this city.'))}` : this.unavailable(unavailableReason('schedules', this.features)))}`;
      return;
    }
    const modes = this.state.enabledModes;
    const key = [...modes].sort().join('');
    const baseline = this.baseline(data);
    const threshold = this.state.distanceM;
    // One pass: totals, and per-district totals incl. cells outside every named district.
    const nd = data.districts.length;
    const per = data.districts.map(() => ({ total: 0, yes: 0 })); const unassigned = { total: 0, yes: 0 };
    let population = 0, covered = 0;
    for (const c of data.cells) { const yes = cellCovered(c, baseline, threshold); population += c[2]; if (yes) covered += c[2]; const t = c[3] >= 0 && c[3] < nd ? per[c[3]] : unassigned; t.total += c[2]; if (yes) t.yes += c[2]; }
    const walk = formatDistance(threshold, this.state.unit);

    // Proposals
    const results = this.proposals.map(points => {
      if (!points.length) return null;
      const stationsPoints = proposalStations(points);
      const snapped = stationsPoints.map(p => this.snap(data, p)).filter((p): p is EdgeSnap => p !== null);
      const cacheKey = `proposal:${JSON.stringify(snapped)}`;
      let proposed = this.resultCache.get(cacheKey);
      if (!proposed) { proposed = distances(data, snapped.flatMap(s => snapSeeds(data, s))); this.resultCache.set(cacheKey, proposed); }
      const dist = baseline.map((v, i) => Math.min(v, proposed![i]));
      return { ...proposalMetrics(data, baseline, dist, threshold, stationsPoints.length), stations: stationsPoints.length, connected: snapped.length, km: lineLength(points) / 1000 };
    });
    const cell = (i: number, f: (r: NonNullable<typeof results[number]>) => string) => { const r = results[i]; return r ? f(r) : '—'; };
    const slotBtn = (i: number) => `<button type="button" class="text-btn" data-action="slot" data-index="${i}" aria-pressed="${this.active === i}"><span class="swatch" style="background:${SLOT_COLORS[i]}"></span>Sketch ${SLOT_NAMES[i]}</button>`;
    const better = results[0] && results[1] ? (results[0].gain === results[1].gain ? 'Both add the same number of residents.' : `Sketch ${results[0].gain > results[1].gain ? 'A' : 'B'} reaches more new residents.`) : '';
    const compare = `<p class="analysis-badge">Sketch estimate</p><p class="gaps-note">Pick a sketch, press Draw, tap route vertices (stations are placed about 800 m apart).</p><div class="analysis-actions">${slotBtn(0)}${slotBtn(1)}<button type="button" class="text-btn" data-action="draw">Draw ${SLOT_NAMES[this.active]}</button><button type="button" class="text-btn" data-action="undo">Undo</button><button type="button" class="text-btn" data-action="clear">Clear ${SLOT_NAMES[this.active]}</button></div>`
      + `<table class="analysis-table"><thead><tr><th scope="col"></th><th scope="col">A</th><th scope="col">B</th></tr></thead><tbody>`
      + `<tr><th scope="row">Stations</th><td>${cell(0, r => `${r.stations}${r.connected < r.stations ? ` (${r.connected} linked)` : ''}`)}</td><td>${cell(1, r => `${r.stations}${r.connected < r.stations ? ` (${r.connected} linked)` : ''}`)}</td></tr>`
      + `<tr><th scope="row">Newly reached residents</th><td>${cell(0, r => '+' + fmt(r.gain))}</td><td>${cell(1, r => '+' + fmt(r.gain))}</td></tr>`
      + `<tr><th scope="row">Coverage gain</th><td>${cell(0, r => '+' + r.percentagePoints.toFixed(2) + ' pp')}</td><td>${cell(1, r => '+' + r.percentagePoints.toFixed(2) + ' pp')}</td></tr>`
      + `<tr><th scope="row">Newly reached per station</th><td>${cell(0, r => fmt(r.perStation))}</td><td>${cell(1, r => fmt(r.perStation))}</td></tr>`
      + `<tr><th scope="row">Line length</th><td>${cell(0, r => r.km.toFixed(1) + ' km')}</td><td>${cell(1, r => r.km.toFixed(1) + ' km')}</td></tr>`
      + `<tr class="analysis-base"><th scope="row">Baseline covered</th><td colspan="2">${fmt(covered)} of ${fmt(population)} (${population ? (100 * covered / population).toFixed(1) : '0.0'}%) within ${walk}</td></tr></tbody></table>${better ? `<p class="gaps-note">${better}</p>` : ''}`
      + `<p class="gaps-note">Method: same fixed ${esc(data.boundary)} analysis area, population grid, enabled modes (${esc(MODES.filter(m => modes.has(m.code)).map(m => m.shortLabel).join(', ') || 'none')}) and ${walk} walking threshold for both. Each resident is counted once per sketch, and results do not depend on map pan or zoom. Stations farther than 500 m from a street are not linked but still count in the per-station divisor. This is a model estimate, not a forecast.</p>`
      + `<div class="analysis-actions"><button type="button" class="text-btn" data-action="share">Save and share both</button>${this.drawing ? '<button type="button" class="text-btn" data-action="done">Done drawing</button>' : ''}</div>${this.shareUrl ? `<div class="analysis-share"><label>Share link <input data-share-url readonly value="${esc(this.shareUrl)}" aria-label="Share link for both proposals"></label><span data-share-status role="status">Copy the selected link if automatic copying is unavailable.</span></div>` : ''}`;

    // Station summary (details are in the map card so they survive scrolling the sheet).
    const stationRec = this.station !== null ? this.tm.getStations().find(s => s.id === this.station) : null;
    const stationBlock = `<p class="gaps-note">Tap a station marker on the map: a card shows its street-network walking catchment (yellow) and how many residents would lose coverage if it closed.${this.station !== null ? ` Selected: <b>${esc(stationRec?.name ?? `Station ${this.station}`)}</b>.` : ''}</p>`;

    // Districts
    let districts: string;
    if (!data.districtsAvailable || !nd) districts = this.unavailable(unavailableReason('districts', this.features));
    else {
      const stats = data.districts.map((d, i) => ({ ...d, i, ...per[i] })).filter(d => !(d.name === 'Unassigned' && !d.geometry)).sort((a, b) => this.districtSort === 'coverage' ? (a.total ? a.yes / a.total : Infinity) - (b.total ? b.yes / b.total : Infinity) : (b.total - b.yes) - (a.total - a.yes));
      const rows = stats.map(d => `<li><button type="button" class="text-btn" data-action="district" data-index="${d.i}" aria-pressed="${this.district === d.i}">${esc(d.name)}<span class="d-num">${d.total ? (100 * d.yes / d.total).toFixed(1) + '% covered' : 'no population'} · ${fmt(d.total - d.yes)} beyond ${walk}</span></button></li>`).join('');
      const sumT = per.reduce((a, d) => a + d.total, 0), sumY = per.reduce((a, d) => a + d.yes, 0);
      const ok = Math.abs(sumT + unassigned.total - population) < 0.5 && Math.abs(sumY + unassigned.yes - covered) < 0.5;
      const kpi = this.cityPopulation(); const diff = kpi ? population - kpi : null;
      const selected = stats.find(d => d.i === this.district);
      districts = `<p class="gaps-note">Same population and ${walk} walking data as the citywide figure. Tap a district here or on the map (purple) to highlight it. ${data.districtSource ? `Source: ${esc(data.districtSource)}.` : ''}</p><div class="analysis-seg" role="group" aria-label="Sort districts"><button type="button" class="text-btn" data-action="sort" data-sort="uncovered" aria-pressed="${this.districtSort === 'uncovered'}">Residents beyond walk</button><button type="button" class="text-btn" data-action="sort" data-sort="coverage" aria-pressed="${this.districtSort === 'coverage'}">Coverage share</button></div><ol class="analysis-districts">${rows}</ol>${selected ? `<p><b>${esc(selected.name)}:</b> ${fmt(selected.yes)} of ${fmt(selected.total)} residents covered.</p>` : ''}`
        + `<p class="analysis-recon" role="status"><b>Reconciliation ${ok ? '(matches)' : '(MISMATCH)'}:</b> named districts ${fmt(sumT)} + unassigned ${fmt(unassigned.total)} = ${fmt(sumT + unassigned.total)} residents (analysis total ${fmt(population)}); covered ${fmt(sumY)} + ${fmt(unassigned.yes)} = ${fmt(sumY + unassigned.yes)} (analysis ${fmt(covered)}).${data.districtPopulationAssignedFraction !== undefined ? ` ${(100 * data.districtPopulationAssignedFraction).toFixed(1)}% of population is assigned to named districts.` : ''}<br>Analysis total ${fmt(population)} vs citywide KPI population ${kpi ? fmt(kpi) : 'n/a'}${diff !== null && kpi ? (Math.abs(diff) < 1 ? ' (identical: same population grid and boundary).' : `: difference ${diff > 0 ? '+' : '−'}${fmt(Math.abs(diff))} (${(100 * diff / kpi).toFixed(2)}%), from rounding of population cells in the analysis bundle.`) : '.'}</p>`;
    }

    // Shortcut
    let shortcut: string;
    const actions = `<div class="analysis-actions"><button type="button" class="text-btn" data-action="shortcut">Draw endpoints</button><button type="button" class="text-btn" data-action="clear-shortcut">Clear shortcut</button></div>`;
    if (this.shortcut.length === 2) {
      const [a, b] = this.shortcut.map(p => this.snap(data, p));
      const linked = !!a && !!b;
      const direct = linked ? snapDistance(data, a!, b!) : 0;
      const shortcutKey = `shortcut:${key}:${JSON.stringify([a, b])}`;
      let dist = this.resultCache.get(shortcutKey); if (!dist) { dist = linked ? modeDistances(data, modes, undefined, shortcutLinks(data, a!, b!)) : baseline; this.resultCache.set(shortcutKey, dist); }
      const offsets = linked ? Math.max(a!.offsetM, b!.offsetM) : 0;
      const offsetNote = linked && offsets > 20 ? ` (endpoints are ${fmt(a!.offsetM)} m and ${fmt(b!.offsetM)} m from the nearest street, not included)` : '';
      const m = shortcutMetrics(data, baseline, dist, threshold);
      const mean = m.meanSavingM / WALK_M_PER_MIN;
      shortcut = `<p class="analysis-badge">Sketch estimate</p>${linked ? '' : '<p class="gaps-note">An endpoint is more than 500 m from the street network, so the link was not added.</p>'}<table class="analysis-table"><tbody><tr><th scope="row">Link length</th><td>${fmt(direct)} m straight between street points${offsetNote}</td></tr><tr><th scope="row">Newly covered residents</th><td>+${fmt(m.gain)}</td></tr><tr><th scope="row">Residents with a shorter walk</th><td>${fmt(m.improvedResidents)}</td></tr><tr><th scope="row">Mean saving</th><td>${mean.toFixed(1)} min per such resident</td></tr><tr><th scope="row">Total saved</th><td>${fmt(m.personMinutesSaved)} person-minutes</td></tr></tbody></table><p class="gaps-note">Walk to the nearest enabled-mode station on the street network with the link added, vs the same baseline as above (${walk} threshold, same modes), at 5 km/h. Only residents with a known walk before and after are counted. Model estimate.</p>${actions}`;
    } else if (this.shortcut.length === 1) shortcut = `<p class="gaps-note" role="status">First endpoint set (yellow dot). ${this.drawing === 'shortcut' ? 'Tap the second endpoint on the map.' : 'Press Draw endpoints, then tap the second endpoint.'}</p>${actions}`;
    else shortcut = `<p class="gaps-note">Use <b>Test a shortcut</b> on a walking-barrier result (the barrier is the first endpoint, you tap the second), or press Draw endpoints and tap two points.</p>${actions}`;

    // Frequent service
    const frequent = this.schedule ? this.frequentBlock(data, population, baseline, key) : this.unavailable(unavailableReason('schedules', this.features));

    this.panel.innerHTML = `<div class="section-label">Network analysis</div>${this.availability()}${this.block('Compare line proposals', compare)}${this.block('Station catchments', stationBlock)}${this.block('District coverage', districts)}${this.block('Walking shortcut simulator', shortcut)}${this.block('Frequent service', frequent)}`;
    if (focusKey) { const sel = `[data-action="${focusKey.a}"]${focusKey.i !== undefined ? `[data-index="${focusKey.i}"]` : ''}${focusKey.s !== undefined ? `[data-sort="${focusKey.s}"]` : ''}`; this.panel.querySelector<HTMLElement>(sel)?.focus({ preventScroll: true }); }

    const lineFeatures: GeoJSON.Feature[] = this.proposals.map((p, i) => ({ p, color: SLOT_COLORS[i] })).filter(x => x.p.length >= 2).map(x => ({ type: 'Feature', properties: { color: x.color }, geometry: { type: 'LineString', coordinates: x.p } }));
    if (this.shortcut.length >= 2) lineFeatures.push({ type: 'Feature', properties: { color: '#facc15' }, geometry: { type: 'LineString', coordinates: this.shortcut } });
    this.shortcut.forEach(p => lineFeatures.push({ type: 'Feature', properties: { color: '#facc15', endpoint: true }, geometry: { type: 'Point', coordinates: p } }));
    this.proposals.forEach((vertices, i) => proposalStations(vertices).forEach(p => lineFeatures.push({ type: 'Feature', properties: { color: SLOT_COLORS[i] }, geometry: { type: 'Point', coordinates: p } })));
    this.source('analysis-lines', { type: 'FeatureCollection', features: lineFeatures });
    if (this.station === null) this.source('analysis-catchment', empty);
    this.source('analysis-districts', { type: 'FeatureCollection', features: data.districts.flatMap((d, i) => d.geometry ? [{ type: 'Feature' as const, properties: { index: i, selected: i === this.district }, geometry: d.geometry }] : []) });
  }

  private scheduleSummary(win: { start: string; end: string } | null, corridor = false): string {
    const s = this.schedule!; const w = win ?? { start: s.windowStart, end: s.windowEnd };
    return `<p class="gaps-note">Frequent = a train, tram or bus (${corridor ? 'pooling same-mode routes to the same next stop' : 'single route, one direction'}) at least every <b>${s.headwayMinutes} minutes</b> on a weekday, ${esc(w.start)}–${esc(w.end)} ${esc(s.timezone)} (${s.dates.map(esc).join(', ')}). ${s.serviceNote ? esc(s.serviceNote) + ' ' : ''}Sources: ${s.provenance.map(p => `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(p.name)}</a>`).join('; ')}.</p>`;
  }
  private frequentBlock(data: AnalysisData, population: number, baseline: Float64Array, key: string): string {
    const s = this.schedule!; const modes = this.state.enabledModes; const threshold = this.state.distanceM;
    const corridorOk = corridorAvailable(s); const useCorridor = this.corridor && corridorOk; const wins = scheduleWindows(s, useCorridor); const wi = Math.min(this.windowIndex, wins.length - 1); const win = wins[wi];
    const frequent = new Set(win.ids); const matched = new Set(s.matchedStationIds);
    const stations = this.tm.getStations();
    const scheduleKey = `schedule:${key}:${wi}:${useCorridor ? 'c' : 's'}`; let sd = this.resultCache.get(scheduleKey); if (!sd) { sd = modeDistances(data, modes, undefined, [], undefined, frequent); this.resultCache.set(scheduleKey, sd); }
    let freqPop = 0, allPop = 0;
    for (const c of data.cells) { if (cellCovered(c, sd, threshold)) freqPop += c[2]; if (cellCovered(c, baseline, threshold)) allPop += c[2]; }
    const enabled = stations.filter(st => modes.has(st.mode)); const qualifying = enabled.filter(st => frequent.has(st.id)); const unknown = enabled.filter(st => !matched.has(st.id));
    const pct = (n: number) => population ? (100 * n / population).toFixed(1) : '0.0';
    const modeRows = MODES.map(m => { const all = stations.filter(st => st.mode === m.code); if (!all.length) return ''; const mt = all.filter(st => matched.has(st.id)).length; const fr = all.filter(st => frequent.has(st.id)).length; return `<tr><th scope="row">${m.shortLabel}${modes.has(m.code) ? '' : ' (off)'}</th><td>${all.length}</td><td>${mt ? mt : 'none'}</td><td>${mt ? fr : 'unknown'}</td><td>${all.length - mt}</td></tr>`; }).join('');
    this.source('analysis-frequent', { type: 'FeatureCollection', features: this.showFrequent ? qualifying.map(st => ({ type: 'Feature' as const, properties: {}, geometry: { type: 'Point' as const, coordinates: [st.lon, st.lat] } })) : [] });
    const ruleControl = `<label class="analysis-check"><input type="checkbox" data-action="corridor" ${useCorridor ? 'checked' : ''}${corridorOk ? '' : ' disabled'}> Pool routes on shared corridors</label>`
      + (corridorOk ? `<p class="gaps-note">${useCorridor ? 'Corridor rule: routes of the same mode heading to the same next stop are pooled, so a station can qualify without any single route meeting the headway.' : 'Strict rule: one route in one direction must meet the headway. Tick the box to also pool same-mode routes heading to the same next stop.'}</p>` : this.unavailable('This city\'s schedule data has no corridor figure, so only the strict single-route rule is available.'));
    return `${wins.length > 1 ? `<label class="analysis-field">Weekday window <select data-action="window" aria-label="Weekday time window">${wins.map((w, i) => `<option value="${i}"${i === wi ? ' selected' : ''}>${esc(w.label)}</option>`).join('')}</select></label>` : ''}${this.scheduleSummary(win, useCorridor)}`
      + `<table class="analysis-table"><thead><tr><th scope="col"></th><th scope="col">All enabled stations</th><th scope="col">Frequent only</th></tr></thead><tbody><tr><th scope="row">Stations</th><td>${enabled.length}</td><td>${qualifying.length}</td></tr><tr><th scope="row">Residents within ${formatDistance(threshold, this.state.unit)}</th><td>${fmt(allPop)} (${pct(allPop)}%)</td><td>${fmt(freqPop)} (${pct(freqPop)}%)</td></tr></tbody></table>`
      + (qualifying.length ? '' : '<p class="gaps-note">No qualifying stations among the enabled modes, so frequent coverage is 0.</p>')
      + `<table class="analysis-table"><caption>Schedule match by mode</caption><thead><tr><th scope="col">Mode</th><th scope="col">Stations</th><th scope="col">With schedule</th><th scope="col">Frequent</th><th scope="col">Unknown</th></tr></thead><tbody>${modeRows}</tbody></table>`
      + `<p class="gaps-note">${unknown.length ? `${unknown.length} enabled station${unknown.length === 1 ? ' has' : 's have'} no schedule match: their service is <b>unknown</b>, not treated as frequent, so frequent coverage is a lower bound.` : 'All enabled stations are matched to schedules.'}${this.features?.scheduleSource ? ` Feed: ${esc(this.features.scheduleSource)}.` : ''}</p><label class="analysis-check"><input type="checkbox" data-action="frequent" ${this.showFrequent ? 'checked' : ''}> Show frequent stations on the map</label>${ruleControl}`;
  }
}
