import { Network, overlay, snapshots } from './station-catalog';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';

import { CompareModal } from './compare';
import { AnalysisUI } from './analysis-ui';
import { cityLabel, fillCitySelect } from './regions';
import { ReachChart } from './reach';
import { WhatIf } from './whatif';
import { Sketch } from './sketch';
import { linkTarget, scenarioKind } from './scenario-choice';
import { decodeSketch, decodeState, stateFromSketch, WhatIfState } from './whatif-model';
import { CircleTool } from './circle';
import { NresEntry, loadNres, nresFor, nresPct } from './nres';
import { drawBarriers, findBarriers, renderBarriers } from './barriers';
import { UcStats, loadUrbanData, ucFor, urbanManifest } from './urban';
import { findGaps, renderGaps } from './gaps';
import { BottomSheet } from './sheet';
import atlasCities from './atlas-cities.json';
import { mountBrand } from './brand';
import { DeepLink, Passthrough, atlasUrl, deepLinkParams, parseDeepLink, parsePassthrough } from './deeplink';
import { InspectResult, StreetMode, TransitMap } from './map';
import {
  DEFAULT_DISTANCE_M,
  computeCityCoverage,
  formatMinutes,
  medianWalkM,
  DETOUR_FACTOR,
  formatArea,
  formatCompactPop,
  formatDistance,
  formatShortDistance,
  formatWalkMinutes,
  peoplePerDotForZoom,
} from './stats';
import {
  AppState,
  CitySummary,
  DistanceUnit,
  MODES,
  MODE_BY_CODE,
  ModeCode,
  StationRecord,
  StationTuple,
  SummaryManifest,
} from './types';

let manifest: SummaryManifest;
let transitMap: TransitMap;
let compareModal: CompareModal;
let reachChart: ReachChart;
let scenario: WhatIf;
let sketch: Sketch;
let networkAnalysis: AnalysisUI;
let circleTool: CircleTool;
const stationCache = new Map<string, StationRecord[]>();
let lastInspect: InspectResult | null = null;

const state: AppState = {
  cityId: '',
  distanceM: DEFAULT_DISTANCE_M,
  unit: 'mi',
  enabledModes: new Set<ModeCode>(MODES.map((m) => m.code)),
  showDots: true,
  showStations: true,
  area: 'city',
};

// DOM references
const citySelect = document.getElementById('city-select') as HTMLSelectElement;
const boundaryNoteEl = document.getElementById('city-boundary-note')!;
const dataWarningEl = document.getElementById('city-data-warning')!;
const kpiPopPct = document.getElementById('kpi-pop-pct')!;
const kpiPopBar = document.getElementById('kpi-pop-bar')!;
const kpiPopSub = document.getElementById('kpi-pop-sub')!;
const kpiAreaPct = document.getElementById('kpi-area-pct')!;
const kpiAreaBar = document.getElementById('kpi-area-bar')!;
const kpiAreaSub = document.getElementById('kpi-area-sub')!;

const mobileCityName = document.getElementById('mobile-city-name')!;
const mobileCitySelect = document.getElementById('mobile-city-select') as HTMLSelectElement;
const mobilePopPct = document.getElementById('mobile-pop-pct')!;
const mobileAreaPct = document.getElementById('mobile-area-pct')!;

const distanceSlider = document.getElementById('distance-slider') as HTMLInputElement;
const distanceValueEl = document.getElementById('distance-value')!;
const walkTimeEl = document.getElementById('walk-time')!;
const tickMid = document.getElementById('tick-mid')!;
const tickMax = document.getElementById('tick-max')!;
const unitMiBtn = document.getElementById('unit-mi')!;
const unitKmBtn = document.getElementById('unit-km')!;

const modeGrid = document.getElementById('mode-grid')!;
const toggleDots = document.getElementById('toggle-dots') as HTMLInputElement;
const toggleStations = document.getElementById('toggle-stations') as HTMLInputElement;

const legendPpd = document.getElementById('legend-ppd')!;
const legendDotsItem = document.getElementById('legend-dots-item')!;
const loadingPill = document.getElementById('loading-pill')!;

const inspectCard = document.getElementById('inspect-card')!;
const inspectDist = document.getElementById('inspect-dist')!;
const inspectBody = document.getElementById('inspect-body')!;

const controlPanel = document.getElementById('control-panel')!;
const gapsList = document.getElementById('gaps-list')!;
const sheet = new BottomSheet(
  controlPanel,
  document.getElementById('sheet-handle')!,
  document.querySelector('.slider-section') as HTMLElement
);

function currentCity(): CitySummary {
  return manifest.cities[state.cityId];
}

/** Stats for the current view (city limits or urban area); map data always comes from currentCity(). */
let statsManifest: SummaryManifest;
let urbanData: Record<string, UcStats> | null = null;
function statsCity(): CitySummary {
  return statsManifest?.cities[state.cityId] ?? currentCity();
}

function updateBoundaryNote(): void {
  const c = statsCity();
  boundaryNoteEl.textContent =
    state.area === 'urban'
      ? c.uc_missing
        ? `No urban-centre data for this city; showing ${currentCity().boundary_desc}.`
        : `${c.boundary_desc} Dots are only drawn inside the city limits; the dashed line marks the urban area.`
      : currentCity().boundary_desc;
  document.querySelectorAll<HTMLButtonElement>('[data-street-mode]').forEach((b) =>
    b.addEventListener('click', () => setStreetMode(b.dataset.streetMode === 'reach' ? 'reach' : 'time'))
  );

  document.querySelectorAll<HTMLButtonElement>('[data-area]').forEach((b) => {
    const on = b.dataset.area === state.area;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  transitMap?.setUrbanOutline(state.area === 'urban' && urbanData ? ucFor(urbanData, state.cityId)?.geom ?? null : null);
}

let streetMode: StreetMode = 'time';
function setStreetMode(mode: StreetMode): void {
  streetMode = mode;
  transitMap?.setStreetMode(mode);
  document.querySelectorAll<HTMLButtonElement>('[data-street-mode]').forEach((b) => {
    const on = b.dataset.streetMode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll('.legend-reach').forEach((el) => el.classList.toggle('hidden', mode !== 'reach'));
  document.querySelector('.legend-walk')?.classList.toggle('hidden', mode !== 'time');
  syncHashState();
}

async function setArea(area: 'city' | 'urban'): Promise<void> {
  if (area === 'urban') {
    try {
      urbanData = await loadUrbanData(dataAssetUrl('data/summary_uc.json'));
      await overlay(urbanData, 'summary_uc.json');
    } catch {
      boundaryNoteEl.textContent = 'Urban-area data could not be loaded.';
      return;
    }
    statsManifest = urbanManifest(manifest, urbanData);
  } else {
    statsManifest = manifest;
  }
  state.area = area;
  document.body.classList.toggle('area-urban', area === 'urban');
  compareModal.setManifest(statsManifest);
  reachChart.setManifest(statsManifest);
  renderModeToggles();
  updateBoundaryNote();
  onSettingsChanged();
}

function parseHashState(): void {
  const raw = window.location.hash.replace(/^#/, '');
  if (!raw) return;
  const params = new URLSearchParams(raw);
  const cid = params.get('city');
  if (cid && manifest.cities[cid]) {
    state.cityId = cid;
  }
  const dl = parseDeepLink(params, (id) => Boolean(manifest.cities[id]));
  if (dl) {
    deepLink = dl;
    state.cityId = dl.city;
  } else if (cid && deepLink && deepLink.city !== state.cityId) {
    clearDeepLink();
  }
  passthrough = parsePassthrough(params);
  const rawD = params.get('d');
  if (rawD !== null && rawD !== '') {
    const d = Number(rawD);
    if (Number.isFinite(d) && d >= 0 && d <= 3219) {
      state.distanceM = Math.round(d);
    }
  }
  const rawModes = params.get('modes');
  if (rawModes !== null && /^[mtcbfu]*$/.test(rawModes)) state.enabledModes = new Set([...rawModes] as ModeCode[]);
  const u = params.get('u');
  if (u === 'mi' || u === 'km') {
    state.unit = u;
  }
  pendingArea = params.get('a') === 'u' ? 'urban' : 'city';
  pendingStreetMode = params.get('s') === 'r' ? 'reach' : 'time';
  const cmp = params.get('cmp');
  pendingOverlays = cmp ? cmp.split('.').filter((id) => manifest.cities[id]).slice(0, 3) : [];
  // wi= is the what-if editor; sk= is the older "Sketch a line" link, converted into the same editor state
  const wi = params.get('wi');
  const sk = params.get('sk');
  pendingWi = wi ? decodeState(wi) : null;
  pendingSk = sk ? decodeSketch(sk) : null;
  networkAnalysis?.restore(params.get('analysis'));
  const cp = params.get('c');
  pendingCircle = cp ? CircleTool.parse(cp) : null;
}

/** A neighbourhood the Atlas sent us to (#at=, bb=, nm=, nb=), kept in the URL while its city is open. */
let brandBar: { setValue(id: string): void } | null = null;
let deepLink: DeepLink | null = null;
/** lang= and mode= belong to the Atlas; Transit Reach is English only and passes them through to every link back. */
let passthrough: Passthrough = { lang: null, mode: null };

let pendingCircle: { center: [number, number]; radius: number } | null = null;
let pendingStreetMode: StreetMode = 'time';
let pendingArea: 'city' | 'urban' = 'city';
let pendingWi: WhatIfState | null = null;
let pendingSk: { vertices: [number, number][]; spacing: number } | null = null;

let pendingOverlays: string[] = [];

function stopScenarios(): void {
  if (scenario?.isActive()) scenario.stop();
  if (sketch?.isActive()) sketch.stop();
}

/** Which tool the current city gets: the what-if editor (reach dataset cities) or the older Sketch a line. */
function currentScenarioKind() {
  return scenarioKind(scenario.availableCities(), state.cityId);
}

async function startNewLine(first?: [number, number]): Promise<void> {
  await scenario.ready;
  if (currentScenarioKind() === 'whatif') scenario.start(first);
  else sketch.start(first);
}

function syncScenarioButton(): void {
  if (!scenario) return;
  const label = document.getElementById('scenario-btn-label');
  const btn = document.getElementById('scenario-btn');
  const whatif = currentScenarioKind() === 'whatif';
  if (label) label.textContent = whatif ? 'What if: new line' : 'Sketch a line';
  btn?.setAttribute('aria-label', whatif ? 'What-if: draw a new line and stations' : 'Sketch a new line (older estimate)');
  btn?.classList.remove('hidden');
}

function syncHashState(): void {
  const params = new URLSearchParams();
  params.set('city', state.cityId);
  params.set('d', String(state.distanceM));
  params.set('u', state.unit);
  params.set('modes', [...state.enabledModes].sort().join(''));
  if (reachChart?.overlays.length) params.set('cmp', reachChart.overlays.join('.'));
  if (state.area === 'urban') params.set('a', 'u');
  if (streetMode === 'reach') params.set('s', 'r');
  if (passthrough.lang) params.set('lang', passthrough.lang);
  if (passthrough.mode) params.set('mode', passthrough.mode);
  if (deepLink && deepLink.city === state.cityId) {
    for (const [k, v] of Object.entries(deepLinkParams(deepLink))) params.set(k, v);
  }
  const wi = scenario?.shareParam();
  if (wi) params.set('wi', wi);
  const sk = sketch?.shareParam();
  if (sk) params.set('sk', sk);
  const analysis = networkAnalysis?.shareParam();
  if (analysis) params.set('analysis', analysis);
  const cp = circleTool?.shareParam();
  if (cp) params.set('c', cp);
  history.replaceState(null, '', `#${params.toString()}`);
}

function populateCitySelector(): void {
  const cities = Object.values(manifest.cities);
  fillCitySelect(citySelect, cities);
  fillCitySelect(mobileCitySelect, cities);
  // show the city from the link right away; selectCity() only runs once the map is ready, and until then the
  // selects would show the first option of the list
  citySelect.value = state.cityId;
  mobileCitySelect.value = state.cityId;
  mobileCityName.textContent = manifest.cities[state.cityId]?.name ?? '';
}

function renderModeToggles(): void {
  const city = statsCity();
  modeGrid.innerHTML = '';

  for (const m of MODES) {
    const count = city.station_counts[m.code] || 0;
    const active = state.enabledModes.has(m.code);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `mode-pill${active ? ' active' : ''}${count === 0 ? ' empty' : ''}`;
    btn.dataset.mode = m.code;
    btn.setAttribute('aria-pressed', String(active));
    btn.innerHTML = `
      <span class="mode-dot" style="background:${m.color}"></span>
      <span class="mode-label">${m.shortLabel}</span>
      <span class="mode-count">${count}</span>
    `;
    btn.addEventListener('click', () => {
      if (state.enabledModes.has(m.code)) {
        state.enabledModes.delete(m.code);
      } else {
        state.enabledModes.add(m.code);
      }
      onSettingsChanged();
    });
    modeGrid.appendChild(btn);
  }
}

function updateModePillStates(): void {
  const city = statsCity();
  modeGrid.querySelectorAll<HTMLButtonElement>('.mode-pill').forEach((btn) => {
    const code = btn.dataset.mode as ModeCode;
    const count = city.station_counts[code] || 0;
    const active = state.enabledModes.has(code);
    btn.classList.toggle('active', active);
    btn.classList.toggle('empty', count === 0);
    btn.setAttribute('aria-pressed', String(active));
    const countEl = btn.querySelector('.mode-count');
    if (countEl) countEl.textContent = String(count);
  });
}

function updateDistanceUI(): void {
  distanceSlider.value = String(state.distanceM);
  distanceValueEl.textContent = formatDistance(state.distanceM, state.unit);
  walkTimeEl.textContent = formatWalkMinutes(state.distanceM);

  unitMiBtn.classList.toggle('active', state.unit === 'mi');
  unitKmBtn.classList.toggle('active', state.unit === 'km');

  tickMid.textContent = state.unit === 'mi' ? '1.0 mi' : '1.6 km';
  tickMax.textContent = state.unit === 'mi' ? '2.0 mi' : '3.2 km';
}

let nresData: Record<string, NresEntry> | null = null;
const nresSource = (cityId: string) => nresFor(nresData, cityId, state.area === 'urban');

function updateCoverageKPIs(): void {
  const city = statsCity();
  const med = medianWalkM(city, state.enabledModes, manifest.bucket_step_m);
  document.getElementById('kpi-median')!.textContent = med === null ? '40+ min' : formatMinutes(med);
  const nwrap = document.getElementById('kpi-nres-wrap')!;
  const npct = nresData ? nresPct(nresSource(state.cityId), state.enabledModes, state.distanceM, manifest.bucket_step_m) : null;
  nwrap.classList.toggle('hidden', npct === null);
  if (npct !== null) document.getElementById('kpi-nres')!.textContent = `${npct.toFixed(1)}%`;
  const stats = computeCityCoverage(
    city,
    state.enabledModes,
    state.distanceM,
    manifest.bucket_step_m
  );

  const popText = `${stats.popPct.toFixed(1)}%`;
  const areaText = `${stats.areaPct.toFixed(1)}%`;

  kpiPopPct.textContent = popText;
  kpiPopBar.style.width = `${Math.min(100, stats.popPct)}%`;
  kpiPopSub.textContent = `${formatCompactPop(stats.coveredPop)} of ${formatCompactPop(stats.totalPop)}`;

  kpiAreaPct.textContent = areaText;
  kpiAreaBar.style.width = `${Math.min(100, stats.areaPct)}%`;
  kpiAreaSub.textContent = `${formatArea(stats.coveredAreaKm2, state.unit)} of ${formatArea(stats.totalAreaKm2, state.unit)}`;

  mobilePopPct.textContent = popText;
  mobileAreaPct.textContent = areaText;
}

function updateLegendZoom(zoom: number): void {
  const ppd = peoplePerDotForZoom(zoom);
  legendPpd.textContent = `1 dot = ${ppd.toLocaleString()} people`;
}

const deepPill = document.getElementById('deeplink-pill') as HTMLElement;
const deepName = document.getElementById('deeplink-name') as HTMLElement;
const deepBack = document.getElementById('deeplink-back') as HTMLAnchorElement;

/** Frame the neighbourhood the Atlas sent us to and offer the way back (same language and mode). */
function showDeepLink(): void {
  if (!deepLink) return;
  transitMap.focusPlace(deepLink.at, deepLink.bbox, deepLink.name);
  const back = atlasUrl(atlasCities, deepLink.city, deepLink.at[0], deepLink.at[1], passthrough, deepLink.unitId);
  deepName.textContent = deepLink.name || 'Place from the Neighborhood Atlas';
  if (back) deepBack.href = back;
  deepBack.classList.toggle('hidden', !back);
  deepPill.classList.remove('hidden');
}

function clearDeepLink(): void {
  deepLink = null;
  transitMap?.clearFocus();
  deepPill?.classList.add('hidden');
}

function inspectAtlasLink(lon: number, lat: number): string {
  const href = atlasUrl(atlasCities, state.cityId, lon, lat, passthrough);
  return href
    ? `<a class="inspect-atlas" href="${escapeHtml(href)}" target="_blank" rel="noopener">Neighborhood profile in the Atlas ↗</a>`
    : '';
}

function renderInspectCard(res: InspectResult | null): void {
  lastInspect = res;
  if (!res) {
    inspectCard.classList.add('hidden');
    return;
  }

  inspectCard.classList.remove('hidden');

  if (res.noModesEnabled) {
    inspectDist.textContent = 'No transit modes enabled';
    inspectBody.innerHTML = '<div class="inspect-empty">Turn on at least one transit mode to measure walking distance.</div>';
    return;
  }

  if (!res.best) {
    inspectDist.textContent = 'Over 10 km from transit';
    inspectBody.innerHTML = '<div class="inspect-empty">No reachable station for the selected modes within 10 km on foot.</div>';
    return;
  }

  const best = res.best;
  const meta = MODE_BY_CODE[best.mode];
  // Beyond the precomputed network range only the straight-line distance is known;
  // estimate the walk as straight line × detour factor and say so.
  const estWalkM = best.approx ? best.distanceM * DETOUR_FACTOR : best.distanceM;
  const distStr = best.approx
    ? `≈ ${formatShortDistance(estWalkM, state.unit)}`
    : best.distanceM === 0
      ? 'At station'
      : formatShortDistance(best.distanceM, state.unit);
  const walkStr = best.approx
    ? ` · ${formatWalkMinutes(estWalkM)} (est. from ${formatShortDistance(best.distanceM, state.unit)} straight-line × ${DETOUR_FACTOR})`
    : best.distanceM === 0
      ? ''
      : ` · ${formatWalkMinutes(best.distanceM)}`;
  const within = !best.approx && res.withinReach;
  const reachClass = within ? 'in-reach' : 'out-reach';
  const reachLabel = within ? 'Within reach' : 'Beyond slider';

  inspectDist.innerHTML = `
    <span>${distStr}<span class="inspect-walk">${walkStr}</span></span>
    <span class="reach-badge ${reachClass}">${reachLabel}</span>
  `;

  const primaryHtml = `
    <div class="inspect-primary">
      <span class="mode-dot" style="background:${meta.color}"></span>
      <span class="inspect-station">${escapeHtml(best.station.name)}</span>
      <span class="inspect-mode-tag">${meta.shortLabel}</span>
    </div>
  `;

  const others = res.byMode.slice(1, 4);
  const othersHtml = others.length
    ? `<div class="inspect-others">${others
        .map((hit) => {
          const hm = MODE_BY_CODE[hit.mode];
          return `<div class="inspect-other-row">
            <span class="mode-dot" style="background:${hm.color}"></span>
            <span class="other-name">${escapeHtml(hit.station.name)}</span>
            <span class="other-dist">${formatShortDistance(hit.distanceM, state.unit)}</span>
          </div>`;
        })
        .join('')}</div>`
    : '';

  inspectBody.innerHTML = primaryHtml + othersHtml + inspectAtlasLink(best.station.lon, best.station.lat);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[ch] ?? ch;
  });
}

const BARRIERS_HINT =
  '<p class="gaps-empty">People close to a station as the crow flies but far from one on foot: highways, rail lines, rivers, superblocks.</p>';
let barriersModesKey = '';
function resetBarriers(): void {
  const el = document.getElementById('barriers-list');
  if (el) el.innerHTML = BARRIERS_HINT;
  if (transitMap) drawBarriers(transitMap, []);
  barriersModesKey = '';
}

function updateAnalysis(): void {
  void networkAnalysis?.update(state);
  const modesKey = [...state.enabledModes].sort().join('');
  if (barriersModesKey && barriersModesKey !== modesKey) resetBarriers();
  const city = statsCity();
  reachChart?.update({ cityId: state.cityId, enabledModes: state.enabledModes, distanceM: state.distanceM, unit: state.unit });
  circleTool?.update({ modes: [...state.enabledModes], distanceM: state.distanceM, unit: state.unit });
  scenario?.update({ cityId: state.cityId, cityName: city.name });
  sketch?.update({ modes: [...state.enabledModes], distanceM: state.distanceM, unit: state.unit, cityPop: city.ghsl_pop, cityName: city.name });
  syncScenarioButton();
}

function onSettingsChanged(): void {
  updateDistanceUI();
  updateModePillStates();
  updateCoverageKPIs();
  updateAnalysis();
  legendDotsItem.classList.toggle('hidden', !state.showDots);
  transitMap.updateFilter(state.enabledModes, state.distanceM, state.showDots, state.showStations);
  compareModal.syncState(state);
  if (lastInspect) {
    renderInspectCard({
      ...lastInspect,
      withinReach: lastInspect.best !== null && lastInspect.best.distanceM <= state.distanceM,
    });
  }
  syncHashState();
}

const networks = new Map<string, Network>();

function dataAssetUrl(relPath: string): string {
  const base = new URL(import.meta.env.BASE_URL, window.location.origin);
  return new URL(relPath, base).href;
}

async function loadStations(cityId: string): Promise<StationRecord[]> {
  const cached = stationCache.get(cityId);
  if (cached) return cached;

  const url = dataAssetUrl(snapshots.has(cityId) ? `network/${cityId}.json` : `data/stations/${cityId}.json`);
  const resp = await fetch(url, { cache: 'no-cache' });
  if (!resp.ok) throw new Error(`Failed to fetch stations for ${cityId}`);
  const payload = await resp.json();
  if (snapshots.has(cityId)) networks.set(cityId, payload);
  const tuples: StationTuple[] = networks.get(cityId)?.stations ?? payload;
  const records: StationRecord[] = tuples.map(([id, mode, name, lon, lat, inside]) => ({
    id,
    mode,
    name,
    lon,
    lat,
    inside: inside === 1,
  }));
  stationCache.set(cityId, records);
  return records;
}

async function selectCity(cityId: string): Promise<void> {
  if (!manifest.cities[cityId]) return;
  if (deepLink && deepLink.city !== cityId) clearDeepLink();
  state.cityId = cityId;
  const city = currentCity();

  citySelect.value = cityId;
  brandBar?.setValue(cityId);
  mobileCitySelect.value = cityId;
  mobileCityName.textContent = city.name;
  mobileCitySelect.setAttribute('aria-label', `City: ${cityLabel(city)}`);
  updateBoundaryNote();
  if (city.data_warning) {
    dataWarningEl.textContent = city.data_warning;
    dataWarningEl.classList.remove('hidden');
  } else {
    dataWarningEl.textContent = '';
    dataWarningEl.classList.add('hidden');
  }
  renderModeToggles();
  updateCoverageKPIs();
  stopScenarios();
  if (circleTool?.isActive()) circleTool.stop();
  gapsList.innerHTML = '<p class="gaps-empty">The largest clusters of people beyond the walking distance, in the area on screen.</p>';
  resetBarriers();
  updateAnalysis();
  sheet.snapTo(sheet.current, false); // content height may have changed
  syncHashState();

  loadingPill.classList.remove('hidden');
  try {
    const stations = await loadStations(cityId);
    await transitMap.loadCity(
      city,
      stations,
      state.enabledModes,
      state.distanceM,
      state.showDots,
      state.showStations,
      networks.get(cityId)
    );
    if (state.cityId === cityId) networkAnalysis?.refresh();
    if (state.cityId === cityId && deepLink?.city === cityId) showDeepLink();
  } catch (err) {
    console.error('Error loading city:', err);
  } finally {
    loadingPill.classList.add('hidden');
  }
}

function bindEvents(): void {
  citySelect.addEventListener('change', () => {
    selectCity(citySelect.value);
  });
  mobileCitySelect.addEventListener('change', () => {
    selectCity(mobileCitySelect.value);
    sheet.snapTo('peek');
  });

  distanceSlider.addEventListener('input', () => {
    state.distanceM = Number(distanceSlider.value);
    onSettingsChanged();
  });

  const setUnit = (unit: DistanceUnit) => {
    if (state.unit === unit) return;
    state.unit = unit;
    onSettingsChanged();
    if (lastInspect) renderInspectCard(lastInspect);
  };
  unitMiBtn.addEventListener('click', () => setUnit('mi'));
  unitKmBtn.addEventListener('click', () => setUnit('km'));

  document.getElementById('modes-all-btn')?.addEventListener('click', () => {
    state.enabledModes = new Set<ModeCode>(MODES.map((m) => m.code));
    onSettingsChanged();
  });

  document.getElementById('modes-rail-btn')?.addEventListener('click', () => {
    state.enabledModes = new Set<ModeCode>(['m', 't', 'c']);
    onSettingsChanged();
  });

  toggleDots.addEventListener('change', () => {
    state.showDots = toggleDots.checked;
    onSettingsChanged();
  });

  toggleStations.addEventListener('change', () => {
    state.showStations = toggleStations.checked;
    onSettingsChanged();
  });

  document.getElementById('inspect-close')?.addEventListener('click', () => {
    transitMap.clearInspect();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-street-mode]').forEach((b) =>
    b.addEventListener('click', () => setStreetMode(b.dataset.streetMode === 'reach' ? 'reach' : 'time'))
  );

  document.querySelectorAll<HTMLButtonElement>('[data-area]').forEach((b) =>
    b.addEventListener('click', () => void setArea(b.dataset.area === 'urban' ? 'urban' : 'city'))
  );

  const openCompare = () => compareModal.open(state);
  document.getElementById('compare-btn')?.addEventListener('click', openCompare);
  document.getElementById('mobile-compare-btn')?.addEventListener('click', openCompare);


  document.getElementById('deeplink-close')?.addEventListener('click', () => {
    clearDeepLink();
    syncHashState();
  });

  window.addEventListener('hashchange', () => {
    const prevCity = state.cityId;
    const prevDeep = deepLink;
    parseHashState();
    if (deepLink && deepLink !== prevDeep && state.cityId === prevCity) showDeepLink();
    if (state.cityId !== prevCity) {
      void selectCity(state.cityId).then(() => onSettingsChanged()); // also sync slider/filters from the new hash
    } else {
      onSettingsChanged();
    }
    if (manifest.has_uc && pendingArea !== state.area) void setArea(pendingArea);
    if (pendingStreetMode !== streetMode) setStreetMode(pendingStreetMode);
  });

  let wasDesktop = window.innerWidth >= 768;
  window.addEventListener('resize', () => {
    const nowDesktop = window.innerWidth >= 768;
    if (nowDesktop !== wasDesktop) {
      wasDesktop = nowDesktop;
      transitMap?.map.resize();
      transitMap?.fitCurrentCity(250);
    }
  });
}

async function bootstrap(): Promise<void> {
  const summaryUrl = dataAssetUrl('data/summary.json');
  const resp = await fetch(summaryUrl, { cache: 'no-cache' }); // revalidate so newly shipped cities show up immediately
  if (!resp.ok) {
    throw new Error(`Could not load summary.json (${resp.status})`);
  }
  manifest = (await resp.json()) as SummaryManifest;
  await overlay(manifest.cities, 'summary.json');

  const cityIds = Object.keys(manifest.cities);
  if (cityIds.length === 0) {
    throw new Error('No cities found in summary.json');
  }

  state.cityId = manifest.cities['istanbul']
    ? 'istanbul'
    : cityIds[0];
  parseHashState();

  populateCitySelector();
  brandBar = mountBrand({
    cities: () => Object.values(manifest.cities),
    cityId: () => state.cityId,
    pickCity: (id) => {
      void selectCity(id);
      sheet?.snapTo('peek');
    },
    // the Atlas link carries where the map is looking, or the neighbourhood the Atlas sent us from while it is still the focus
    place: () => {
      if (deepLink && deepLink.city === state.cityId) return { lon: deepLink.at[0], lat: deepLink.at[1], unitId: deepLink.unitId };
      const c = transitMap?.map.getCenter();
      return c ? { lon: c.lng, lat: c.lat } : null;
    },
    passthrough: () => passthrough,
  });
  updateDistanceUI();

  compareModal = new CompareModal((cid) => {
    selectCity(cid);
  });
  compareModal.init(manifest);
  statsManifest = manifest;
  document.querySelector('.area-toggle')?.classList.toggle('hidden', !manifest.has_uc);

  reachChart = new ReachChart({
    onDistancePick: (m) => {
      state.distanceM = m;
      onSettingsChanged();
    },
    onOverlaysChanged: () => syncHashState(),
  });
  reachChart.init(manifest, (sel) => fillCitySelect(sel, Object.values(manifest.cities)));
  reachChart.overlays = pendingOverlays;

  bindEvents();

  if (manifest.has_nres) {
    loadNres(dataAssetUrl('data/summary_nres.json'))
      .then(async (d) => {
        await overlay(d, 'summary_nres.json');
        nresData = d;
        compareModal.nresSource = nresSource;
        reachChart.nresSource = nresSource;
        updateCoverageKPIs();
        updateAnalysis();
      })
      .catch(() => {
        /* optional layer; the site works without it */
      });
  }

  transitMap = new TransitMap(document.getElementById('map')!, {
    onReady: () => {
      // Dev-only hook for browser smoke tests; stripped from production builds.
      if (import.meta.env.DEV) (window as unknown as { __transitMap: TransitMap }).__transitMap = transitMap;
      updateLegendZoom(transitMap.map.getZoom());
      if (pendingStreetMode === 'reach') setStreetMode('reach');
      selectCity(state.cityId);
      if (pendingArea === 'urban' && manifest.has_uc) void setArea('urban');
      const cp = pendingCircle;
      if (cp) {
        pendingCircle = null;
        transitMap.map.once('idle', () => circleTool.start(cp.center, cp.radius));
      }
      const wi = pendingWi;
      const sk = pendingSk;
      pendingWi = pendingSk = null;
      if (wi || sk) {
        transitMap.map.once('idle', () => {
          void scenario.ready.then(() => {
            const kind = scenarioKind(scenario.availableCities(), state.cityId);
            const target = linkTarget(kind, { wi: wi ? 'wi' : null, sk: sk ? 'sk' : null });
            if (target === 'whatif') scenario.load(wi ?? stateFromSketch(sk!));
            else if (target === 'sketch') sketch.load(sk!.vertices, sk!.spacing);
          });
        });
      }
    },
    onZoom: (z) => updateLegendZoom(z),
    onInspect: (res) => renderInspectCard(res),
  });

  networkAnalysis = new AnalysisUI(transitMap, state, () => syncHashState(), () => {
    stopScenarios();
    if (circleTool?.isActive()) circleTool.stop();
    sheet.snapTo('peek');
  }, () => sheet.snapTo('peek'), () => (state.area === 'city' ? currentCity().ghsl_pop : null));

  circleTool = new CircleTool(
    transitMap,
    (active) => {
      if (active) networkAnalysis?.stopDrawing();
      document.body.classList.toggle('circle-active', active);
      if (active) {
        stopScenarios();
        sheet.snapTo('peek');
      }
      updateAnalysis();
    },
    () => syncHashState()
  );

  const onScenarioActive = (active: boolean) => {
    if (active) networkAnalysis?.stopDrawing();
    document.body.classList.toggle('scenario-active', active);
    if (active && circleTool.isActive()) circleTool.stop();
    if (active) sheet.snapTo('peek');
    updateAnalysis();
  };
  scenario = new WhatIf(transitMap, onScenarioActive, () => syncHashState());
  sketch = new Sketch(transitMap, onScenarioActive, () => syncHashState());
  void scenario.ready.then(syncScenarioButton);
  document.getElementById('scenario-btn')!.addEventListener('click', () => {
    if (scenario.isActive()) scenario.stop();
    else if (sketch.isActive()) sketch.stop();
    else void startNewLine();
  });

  document.getElementById('barriers-btn')!.addEventListener('click', () => {
    const res = findBarriers(transitMap, [...state.enabledModes]);
    drawBarriers(transitMap, res.points);
    barriersModesKey = [...state.enabledModes].sort().join('');
    renderBarriers(document.getElementById('barriers-list')!, res, state.unit, (c) =>
      transitMap.map.flyTo({ center: [c.lon, c.lat], zoom: Math.max(transitMap.map.getZoom(), 14) }),
      (c) => networkAnalysis.shortcutFrom([c.lon, c.lat])
    );
    sheet.snapTo(sheet.current, false);
  });

  document.getElementById('gaps-btn')!.addEventListener('click', () => {
    const { gaps, peoplePerDot } = findGaps(transitMap, [...state.enabledModes], state.distanceM);
    renderGaps(
      gapsList,
      gaps,
      peoplePerDot,
      state.unit,
      (g) => transitMap.map.flyTo({ center: [g.lon, g.lat], zoom: Math.max(transitMap.map.getZoom(), 13) }),
      (g) => {
        transitMap.map.flyTo({ center: [g.lon, g.lat], zoom: Math.max(transitMap.map.getZoom(), 12.5) });
        void startNewLine([g.lon, g.lat]);
      }
    );
    sheet.snapTo(sheet.current, false);
  });
}

bootstrap().catch((err) => {
  console.error(err);
  loadingPill.textContent = 'Failed to load data — check console';
  loadingPill.classList.remove('hidden');
});
