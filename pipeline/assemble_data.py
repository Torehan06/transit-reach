#!/usr/bin/env python3
"""Merge the per-chunk outputs of the 'Rebuild city data' workflow into one public/data tree.

    python pipeline/assemble_data.py parts/            # parts/<chunk>/{tiles,stations,analysis,summary*.json}

Per-city files (tiles, stations, analysis bundles) never collide between chunks and are copied; the summary files are
merged city by city with build_city.save_summary so the result is identical in shape to a single-process build.
Fails if a city of cities.json is missing from the result, or present twice.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_city  # noqa: E402


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('parts', type=Path)
    p.add_argument('--cities', help='space separated ids that must all be present (default: every city in cities.json)')
    a = p.parse_args()
    out = build_city.PUBLIC_DATA
    ordered = [c['id'] for c in build_city.load_cities_config()]
    want = a.cities.split() if a.cities else ordered
    cfg_warnings = {c['id']: c['data_warning'] for c in build_city.load_cities_config() if c.get('data_warning')}
    merged = {'cities': {}}
    seen_files = set()
    for part in sorted(d for d in a.parts.iterdir() if d.is_dir()):
        root = part / 'data' if (part / 'data').is_dir() else part
        sm = root / 'summary.json'
        if not sm.exists():
            print(f'skip {part.name}: no summary.json', file=sys.stderr)
            continue
        s = json.loads(sm.read_text(encoding='utf-8'))
        for k, v in s.items():
            if k != 'cities':
                merged.setdefault(k, v)
        for cid, entry in s['cities'].items():
            assert cid not in merged['cities'], f'{cid} built by two chunks'
            # the warning text lives in cities.json: take the current one even if the chunk was built before it was edited
            warn = cfg_warnings.get(cid)
            if warn:
                entry['data_warning'] = warn
            merged['cities'][cid] = entry
        for name in ('summary_uc.json', 'summary_nres.json'):
            f = root / name
            if f.exists():
                for cid, val in json.loads(f.read_text(encoding='utf-8')).get('cities', {}).items():
                    if cid in s['cities']:
                        merged['cities'][cid]['uc' if name == 'summary_uc.json' else 'nres'] = val
        for sub in ('tiles', 'stations', 'analysis'):
            for f in sorted((root / sub).glob('*')) if (root / sub).is_dir() else []:
                if sub == 'analysis' and f.name == 'manifest.json':
                    continue
                key = (sub, f.name)
                assert key not in seen_files, f'{sub}/{f.name} produced by two chunks'
                seen_files.add(key)
                (out / sub).mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, out / sub / f.name)
    missing = [c for c in want if c not in merged['cities']]
    assert not missing, f'cities missing from the build: {missing}'
    for cid in want:
        assert (out / 'tiles' / f'{cid}.pmtiles').exists(), f'no tiles for {cid}'
        assert (out / 'stations' / f'{cid}.json').exists(), f'no stations for {cid}'
    build_city.save_summary(merged, ordered)
    print(f'assembled {len(merged["cities"])} cities, {len(seen_files)} files into {out}')


if __name__ == '__main__':
    main()
