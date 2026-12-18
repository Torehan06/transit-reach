/* Product strip and city picker shared with the Neighborhood Atlas (src/shared/brand is a byte-for-byte copy of the Atlas's
   site/shared/brand/v1, checked by tests/brand.test.mjs). This file only wires it to Transit Reach's data. */
import './shared/brand/brand.css';
import './shared/brand/brand.js';
import atlasCities from './atlas-cities.json';
import { ATLAS_BASE, Passthrough, atlasHref } from './deeplink';
import { cityLabel } from './regions';
import type { CitySummary } from './types';

interface BrandApi {
  mount(host: HTMLElement, cfg: Record<string, unknown>): { setValue(id: string): void; setItems(items: unknown[]): void; close(): void };
  continentOf(c: { id: string; country: string; region?: string }): string;
}
const Brand = (window as unknown as { Brand: BrandApi }).Brand;

export interface BrandHooks {
  cities: () => CitySummary[];
  cityId: () => string;
  pickCity: (id: string) => void;
  /** Where the visitor is on the map: the Atlas link carries this point (and the unit the Atlas sent us from, if any). */
  place: () => { lon: number; lat: number; unitId?: string } | null;
  passthrough: () => Passthrough;
}

export function brandItems(cities: CitySummary[]): { id: string; label: string; sub: string; group: string; keys: string[] }[] {
  return cities.map((c) => ({ id: c.id, label: c.name, sub: c.country, group: Brand.continentOf(c), keys: [cityLabel(c)] }));
}

export function mountBrand(hooks: BrandHooks): { setValue(id: string): void } {
  const host = document.getElementById('brand') as HTMLElement;
  const bar = Brand.mount(host, {
    product: 'transit',
    labels: { atlas: 'Neighborhoods', transit: 'Transit', nav: 'Product', picker: 'City', search: 'Search cities', none: 'No city matches' },
    lang: 'en',
    items: brandItems(hooks.cities()),
    value: hooks.cityId(),
    homeHref: '',
    href: { atlas: () => atlasHref(atlasCities, hooks.cityId(), hooks.place(), hooks.passthrough()) },
    onPick: hooks.pickCity,
    footer: {
      label: `Neighborhood profiles for ${atlasCities.atlas.length} cities in the Atlas`,
      get href() {
        const pt = hooks.passthrough();
        const q = new URLSearchParams();
        if (pt.lang) q.set('lang', pt.lang);
        if (pt.mode) q.set('mode', pt.mode);
        return ATLAS_BASE + (q.toString() ? '?' + q.toString() : '');
      },
    },
  });
  return bar;
}
