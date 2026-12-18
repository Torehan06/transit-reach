#!/usr/bin/env python3
"""Sanity-check an assembled public/data tree before it is packed into a data release.

    python pipeline/validate_data.py [--baseline old-summary.json] [--max-mb 950]

Hard failures: a city of cities.json without tiles / stations / summary entry, an unreadable file, an empty
population, a site larger than the GitHub Pages budget. With --baseline (the summary.json of an earlier release) it
also prints, per shared city, how the resident count and station counts changed, and fails when the new build
has fewer cities than the baseline.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / 'public' / 'data'


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--baseline', type=Path)
    p.add_argument('--cities', help='space separated ids to check (default: all of cities.json)')
    p.add_argument('--max-mb', type=float, default=950)
    a = p.parse_args()
    cities_cfg = json.loads((ROOT / 'cities.json').read_text())
    cfg = a.cities.split() if a.cities else [c['id'] for c in cities_cfg]
    # a city with no stations in OpenStreetMap is allowed only when cities.json says so (data_warning)
    no_stations_ok = {c['id'] for c in cities_cfg if c.get('data_warning')}
    summary = json.loads((DATA / 'summary.json').read_text(encoding='utf-8'))['cities']
    bad = []
    for cid in cfg:
        if cid not in summary:
            bad.append(f'{cid}: no summary entry'); continue
        tiles = DATA / 'tiles' / f'{cid}.pmtiles'
        if not tiles.exists() or tiles.stat().st_size == 0:
            bad.append(f'{cid}: no tiles')
        try:
            st = json.loads((DATA / 'stations' / f'{cid}.json').read_text(encoding='utf-8'))
            assert st or cid in no_stations_ok, 'empty'
        except Exception as e:  # noqa: BLE001
            bad.append(f'{cid}: stations {e!r}')
        if not summary[cid].get('ghsl_pop', 0) > 0:
            bad.append(f'{cid}: no population')
    total = sum(f.stat().st_size for f in DATA.rglob('*') if f.is_file())
    print(f'{len(summary)} cities in summary.json, {len(cfg)} in cities.json, data {total / 1e6:.0f} MB')
    if total > a.max_mb * 1e6:
        bad.append(f'data is {total / 1e6:.0f} MB, over the {a.max_mb:.0f} MB budget (Pages limit is 1 GB for the whole site)')
    if a.baseline and a.baseline.exists():
        old = json.loads(a.baseline.read_text(encoding='utf-8'))['cities']
        shared = [c for c in old if c in summary]
        print(f'baseline: {len(old)} cities, {len(shared)} shared, {len([c for c in summary if c not in old])} new')
        if not a.cities and len(summary) < len(old):
            bad.append(f'fewer cities than the baseline ({len(summary)} < {len(old)}): {sorted(set(old) - set(summary))}')
        moved = []
        for c in shared:
            o, n = old[c].get('ghsl_pop') or 0, summary[c].get('ghsl_pop') or 0
            if o and abs(n - o) / o > 0.02:
                moved.append((abs(n - o) / o, c, o, n))
            if old[c].get('station_counts') != summary[c].get('station_counts'):
                print(f'  stations changed in {c}: {old[c].get("station_counts")} -> {summary[c].get("station_counts")}')
        print(f'{len(moved)} cities with resident count changed by more than 2 % vs the baseline')
        for r, c, o, n in sorted(moved, reverse=True)[:40]:
            print(f'  {c}: {o:,} -> {n:,} ({r * 100:.1f} %)')
    for b in bad:
        print('FAIL', b, file=sys.stderr)
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
