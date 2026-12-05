#!/usr/bin/env python3
"""Replay an analysis bundle (v1 .json.gz or v2 .bin.gz) against its summary entry.

    .venv/bin/python pipeline/validate_analysis.py --city delft
    .venv/bin/python pipeline/validate_analysis.py --city delft --compare-v1 tmp/analysis-v1-backup/delft.json.gz
    .venv/bin/python pipeline/validate_analysis.py public/data/analysis/delft.bin.gz entry.json

Checks: population curves replay within 1 person; district populations (incl. Unassigned) sum to the
total cell population within 0.5; that total equals the summary ghsl_pop within 0.51; with
--compare-v1, v2 graph distances at every shared node match the v1 graph within 0.05 m.
Importable: validate(bundle_path, summary_entry, compare_v1=None) -> dict (raises AssertionError).
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

sys.path.insert(0, str(Path(__file__).resolve().parent))
from analysis_codec import decode_v2  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
ANALYSIS_DIR = ROOT / 'public' / 'data' / 'analysis'
MODES = 'mtcbfu'
LIMIT = 3600


def load_any(path) -> Dict[str, Any]:
    """Return a uniform dict: version, n, lon, lat, ea, eb, ew, cell_node/snap/pop/district, stations, n_districts."""
    path = Path(path)
    raw = gzip.open(path, 'rb').read() if path.suffix == '.gz' else path.read_bytes()
    if raw[:4] == b'TRA2':
        d = decode_v2(raw)
        h = d['header']
        return {'version': 2, 'n': len(d['lon']), 'lon': d['lon'], 'lat': d['lat'],
                'ea': d['edge_a'], 'eb': d['edge_b'], 'ew': d['edge_w'],
                'cell_node': d['cell_node'], 'cell_snap': d['cell_snap'], 'cell_pop': d['cell_pop'],
                'cell_district': d['cell_district'], 'stations': h['stations'], 'n_districts': len(h['districts']),
                'header': h}
    b = json.loads(raw.decode('utf-8'))
    assert b['version'] == 1
    nodes = np.asarray(b['nodes'], dtype=np.float64).reshape(-1, 2)
    edges = np.asarray(b['edges'], dtype=np.float64).reshape(-1, 3)
    cells = np.asarray(b['cells'], dtype=np.float64).reshape(-1, 4)
    return {'version': 1, 'n': len(nodes), 'lon': nodes[:, 0], 'lat': nodes[:, 1],
            'ea': edges[:, 0].astype(np.int64), 'eb': edges[:, 1].astype(np.int64), 'ew': edges[:, 2],
            'cell_node': cells[:, 0].astype(np.int64), 'cell_snap': cells[:, 1], 'cell_pop': cells[:, 2],
            'cell_district': cells[:, 3].astype(np.int64), 'stations': b['stations'],
            'n_districts': len(b['districts']), 'header': b}


def _dedupe_min(a, b, w):
    """Parallel edges: keep the shortest (scipy's CSR would otherwise sum duplicates)."""
    a, b = np.minimum(a, b), np.maximum(a, b)
    order = np.lexsort((w, b, a))
    a, b, w = a[order], b[order], w[order]
    first = np.ones(len(a), dtype=bool)
    first[1:] = (a[1:] != a[:-1]) | (b[1:] != b[:-1])
    return a[first], b[first], w[first]


def mode_node_distances(g: Dict[str, Any], mode: str) -> Optional[np.ndarray]:
    n = g['n']
    stations = [s for s in g['stations'] if s[1] == mode]
    if not stations:
        return None
    ea, eb, ew = _dedupe_min(g['ea'], g['eb'], g['ew'])
    vs = [(n + i, int(link[0]), float(link[1])) for i, s in enumerate(stations) for link in s[2]]
    va = np.array([x[0] for x in vs], dtype=np.int64)
    vb = np.array([x[1] for x in vs], dtype=np.int64)
    vw = np.array([x[2] for x in vs], dtype=np.float64)
    u = np.concatenate((ea, eb, va, vb)).astype(np.int32)
    v = np.concatenate((eb, ea, vb, va)).astype(np.int32)
    w = np.concatenate((ew, ew, vw, vw)).astype(np.float32)
    graph = csr_matrix((w, (u, v)), shape=(n + len(stations), n + len(stations)))
    return dijkstra(graph, directed=False, indices=np.arange(n, n + len(stations)), min_only=True, limit=LIMIT)[:n]


def validate(bundle_path, summary_entry: Dict[str, Any], compare_v1=None) -> Dict[str, Any]:
    g = load_any(bundle_path)
    n = g['n']
    cn, pop = g['cell_node'], g['cell_pop']
    assert np.all(pop > 0), 'non-positive cell population'
    assert np.all((cn >= -1) & (cn < n)), 'cell node out of range'
    assert np.all((g['cell_district'] >= 0) & (g['cell_district'] < g['n_districts'])), 'cell district out of range'
    assert np.all((g['ea'] >= 0) & (g['ea'] < n) & (g['eb'] >= 0) & (g['eb'] < n)), 'edge node out of range'
    total = float(pop.sum())
    district_sums = np.bincount(g['cell_district'], weights=pop, minlength=g['n_districts'])
    assert abs(district_sums.sum() - total) <= 0.5, f'district populations {district_sums.sum()} != cells {total}'
    assert abs(total - summary_entry['ghsl_pop']) <= 0.51, f"cell population {total} != summary ghsl_pop {summary_entry['ghsl_pop']}"
    mode_dist: Dict[str, np.ndarray] = {}
    node_dist: Dict[str, np.ndarray] = {}
    for bit, mode in enumerate(MODES):
        if not summary_entry['available_modes_mask'] & (1 << bit):
            continue
        dist = mode_node_distances(g, mode)
        if dist is None:
            continue
        dist = dist.astype(np.float32)
        node_dist[mode] = dist
        out = np.full(len(cn), np.inf, dtype=np.float32)
        valid = cn >= 0
        out[valid] = g['cell_snap'][valid].astype(np.float32) + dist[cn[valid]]
        mode_dist[mode] = out
    max_delta = 0
    for mask_str, curve in summary_entry['pop_curves'].items():
        mask = int(mask_str)
        dist = np.minimum.reduce([mode_dist[m] for i, m in enumerate(MODES) if mask & (1 << i)])
        # v2 quantises distances (weights 1 mm, snap 1 cm), so a cell within 0.05 m of a bucket edge may
        # legitimately fall on either side; v1 is exact.
        tol = 0.05 if g['version'] == 2 else 0.0
        delta = 0
        for bucket, expected in enumerate(curve):
            lo = round(float(pop[dist <= bucket * 100 - tol].sum()))
            hi = round(float(pop[dist <= bucket * 100 + tol].sum()))
            delta = max(delta, lo - expected, expected - hi, 0)
        max_delta = max(max_delta, delta)
        if delta > 1:
            raise AssertionError(f'mask {mask}: population curve differs by up to {delta} people')
    result: Dict[str, Any] = {
        'version': g['version'], 'nodes': n, 'edges': len(g['ea']), 'cells': len(cn), 'districts': g['n_districts'],
        'curves': len(summary_entry['pop_curves']), 'maxCurveDelta': max_delta, 'totalPopulation': total,
        'districtPopulationSum': float(district_sums.sum()),
    }
    if compare_v1:
        ref = load_any(compare_v1)
        key = lambda x: np.rint(x['lon'] * 1e6).astype(np.int64) * 1_000_000_007 + np.rint(x['lat'] * 1e6).astype(np.int64)
        k1, k2 = key(ref), key(g)
        u1, c1 = np.unique(k1, return_counts=True)
        u2, c2 = np.unique(k2, return_counts=True)
        unique_both = np.intersect1d(u1[c1 == 1], u2[c2 == 1])
        order1, order2 = np.argsort(k1), np.argsort(k2)
        idx1 = order1[np.searchsorted(k1[order1], unique_both)]
        idx2 = order2[np.searchsorted(k2[order2], unique_both)]
        assert len(unique_both) >= 0.9 * int((c2 == 1).sum()), 'too few v2 nodes matched to v1 nodes'
        worst = 0.0
        for mode in node_dist:
            d1 = mode_node_distances(ref, mode)
            d2 = node_dist[mode].astype(np.float64)
            a, b = d1[idx1], d2[idx2]
            both = np.isfinite(a) & np.isfinite(b)
            # nodes finite on only one side must sit right at the 3600 m search limit
            lone = np.isfinite(a) != np.isfinite(b)
            edge = np.where(np.isfinite(a), a, b)[lone]
            assert np.all(edge >= LIMIT - 0.05), f'{mode}: reachability differs away from the search limit'
            if both.any():
                worst = max(worst, float(np.abs(a[both] - b[both]).max()))
        assert worst <= 0.05, f'v2 distances differ from v1 by {worst:.4f} m'
        # Same per-cell population/district totals.
        assert abs(float(ref['cell_pop'].sum()) - total) <= 0.5
        result['v1Compare'] = {'sharedNodes': int(len(unique_both)), 'maxDistanceDiffM': worst}
    return result


def summary_entry_for(city: str) -> Dict[str, Any]:
    summary = json.loads((ROOT / 'public' / 'data' / 'summary.json').read_text())
    return summary['cities'][city]


def bundle_for(city: str) -> Path:
    for name in (f'{city}.bin.gz', f'{city}.json.gz'):
        if (ANALYSIS_DIR / name).exists():
            return ANALYSIS_DIR / name
    raise FileNotFoundError(f'no analysis bundle for {city}')


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('bundle', type=Path, nargs='?')
    p.add_argument('entry', type=Path, nargs='?', help='Single-city summary entry JSON')
    p.add_argument('--city', help='Validate public/data/analysis/<id> against public/data/summary.json')
    p.add_argument('--compare-v1', type=Path, help='Original v1 .json.gz to compare graph distances with')
    a = p.parse_args()
    if a.city:
        bundle, entry = a.bundle or bundle_for(a.city), summary_entry_for(a.city)
    elif a.bundle and a.entry:
        bundle, entry = a.bundle, json.loads(a.entry.read_text())
    else:
        p.error('give --city <id> or <bundle> <entry.json>')
    r = validate(bundle, entry, a.compare_v1)
    print(f"Verified {r['curves']} population curves (max delta {r['maxCurveDelta']}), {r['cells']:,} populated cells, "
          f"{r['nodes']:,} nodes, {r['edges']:,} edges, {r['districts']} districts, population {r['totalPopulation']:.1f}")
    if 'v1Compare' in r:
        print(f"v1 comparison: {r['v1Compare']['sharedNodes']:,} shared nodes, max distance difference {r['v1Compare']['maxDistanceDiffM']:.4f} m")


if __name__ == '__main__':
    main()
