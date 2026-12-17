#!/usr/bin/env python3
"""Build the shared reach dataset (docs/reach-data.md): one directory per city under <out>/reach/v<N>/.

    python pipeline/build_reach_data.py --out dist-reach --version 1 delft amsterdam
    python pipeline/build_reach_data.py --out dist-reach --version 1 --index          # (re)write reach/v1/index.json

The street graph, station merging, station connectors, cell snapping and coverage curves come from the same
functions that build Transit Reach's own summary (osm_extract, routing, population), so the stored data
reproduces the published numbers. The builder then verifies that: it decodes what it wrote, re-runs the
distance computation on the decoded graph and compares with the curves of the Transit Reach code path.
"""
from __future__ import annotations

import os
import argparse
import datetime
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from analysis_codec import contract_graph
from reach_codec import decode_pop, decode_walk, encode_pop, encode_walk
from reach_lines import MODELS, StationMatcher, build_lines, extract_routes, resolve_points

CHECK_DISTANCES_M = [400, 800, 1200, 1600, 3200]
MODES = 'mtcbfu'
GENERATOR = 'pipeline/build_reach_data.py'
LINE_MODEL_VERSION = 1


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def write_json_bytes(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


def mask_modes(mask: int) -> str:
    return ''.join(m for i, m in enumerate(MODES) if mask & (1 << i))


def reference_check(result) -> Dict[str, Any]:
    """Reference coverage numbers from the Transit Reach code path (process_population curves)."""
    modes: Dict[str, Any] = {}
    for mask, pop_curve in sorted(result.pop_curves.items(), key=lambda kv: int(kv[0])):
        area_curve = result.area_curves[mask]
        modes[mask_modes(int(mask))] = {
            'population': [int(pop_curve[d // 100]) for d in CHECK_DISTANCES_M],
            'cells': [int(area_curve[d // 100]) for d in CHECK_DISTANCES_M],
        }
    return {'distancesM': CHECK_DISTANCES_M, 'totalPopulation': round(float(result.total_pop), 2),
            'totalCells': int(result.total_land_cells), 'byModes': modes,
            'definition': 'cells whose snap distance + network distance to the nearest station of any listed mode is <= distance'}


BOUNDARY_TOL_M = 0.05  # the files quantise weights to 1 mm and snaps to 1 cm: a cell this close to a threshold may fall either side


def replay_coverage(walk: Dict[str, Any], pop: Dict[str, Any], stations: List[List[Any]]) -> Dict[str, Any]:
    """Recompute coverage from the *decoded files only* (scipy Dijkstra) for every mode set in the check.

    Besides the value at each distance it returns the value at distance -/+ BOUNDARY_TOL_M (`*Lo`, `*Hi`), the
    range any faithful reproduction of the reference must fall in."""
    from validate_analysis import mode_node_distances
    g = {'n': walk['n'], 'ea': walk['ea'], 'eb': walk['eb'], 'ew': walk['ew'], 'stations': [[s[0], s[2], s[6]] for s in stations]}
    present = sorted({s[2] for s in stations}, key=MODES.index)
    node_d = {m: mode_node_distances(g, m) for m in present}
    cn, snap, cpop = pop['node'], pop['snap'], pop['pop']
    ok = cn >= 0
    out: Dict[str, Any] = {}
    for subset in range(1, 1 << len(present)):
        picked = [m for i, m in enumerate(present) if subset >> i & 1]
        best = np.full(len(cn), np.inf)
        for m in picked:
            if node_d[m] is not None:
                best[ok] = np.minimum(best[ok], node_d[m][cn[ok]] + snap[ok])
        entry: Dict[str, Any] = {}
        for key, delta in (('', 0.0), ('Lo', -BOUNDARY_TOL_M), ('Hi', BOUNDARY_TOL_M)):
            entry['population' + key] = [float(cpop[best <= d + delta].sum()) for d in CHECK_DISTANCES_M]
            entry['cells' + key] = [int((best <= d + delta).sum()) for d in CHECK_DISTANCES_M]
        out[''.join(sorted(picked, key=MODES.index))] = entry
    return out


def compare_check(check: Dict[str, Any], replay: Dict[str, Any]) -> float:
    """Raise AssertionError unless every reference value lies within the replay's boundary range (+/- a small slack for
    the reference's rounding and the 0.01-resident storage); returns the worst relative population difference to the replay value."""
    worst = 0.0
    for key, ref in check['byModes'].items():
        got = replay[key]
        for i, d in enumerate(check['distancesM']):
            assert got['cellsLo'][i] <= ref['cells'][i] <= got['cellsHi'][i], \
                f'{key} @ {d} m: cells {ref["cells"][i]} outside replay range [{got["cellsLo"][i]}, {got["cellsHi"][i]}]'
            # cell populations are stored losslessly (float32, as GHSL publishes them), so the only difference left is the
            # reference's rounding of each curve value to whole residents
            slack = 0.5 + 1e-6 * max(1.0, float(ref['population'][i]))
            assert got['populationLo'][i] - slack <= ref['population'][i] <= got['populationHi'][i] + slack, \
                f'{key} @ {d} m: population {ref["population"][i]} outside replay range [{got["populationLo"][i]:.1f}, {got["populationHi"][i]:.1f}] +/- {slack:.1f}'
            worst = max(worst, abs(ref['population'][i] - got['population'][i]) / max(ref['population'][i], 1.0))
    return worst


def diagnose_cells(routing, cnode, csnap, cpop, cnode_stored, walk, stations_rows, tag: str, check_ref=None) -> None:
    """Per-cell comparison of the reference distances (the router, float32) with the distances replayed from the
    decoded files; prints every disagreement larger than the boundary tolerance (used when a check fails)."""
    from validate_analysis import mode_node_distances
    g = {'n': walk['n'], 'ea': walk['ea'], 'eb': walk['eb'], 'ew': walk['ew'], 'stations': [[s[0], s[2], s[6]] for s in stations_rows]}
    check_ref = (check_ref or {}).get('byModes', {})
    ok = cnode >= 0
    snap_q = np.rint(csnap * 100) / 100
    for m in sorted({s[2] for s in stations_rows}, key=MODES.index):
        ref_nd = routing.dist_by_mode.get(m)
        got_nd = mode_node_distances(g, m)
        if ref_nd is None or got_nd is None:
            continue
        ref = np.full(len(cnode), np.inf); got = np.full(len(cnode), np.inf)
        ref[ok] = ref_nd[cnode[ok]].astype(np.float32) + csnap[ok].astype(np.float32)
        got[ok] = got_nd[cnode_stored[ok]] + snap_q[ok]
        both = np.isfinite(ref) & np.isfinite(got)
        diff = np.where(both, np.abs(ref - got), np.where(np.isfinite(ref) != np.isfinite(got), np.inf, 0.0))
        bad = np.flatnonzero((diff > BOUNDARY_TOL_M) & ((np.minimum(ref, got) <= 2000)))
        print(f'  [diag] {tag} mode {m}: {len(bad)} cells with |reference - replay| > {BOUNDARY_TOL_M} m (of {int(ok.sum())}); '
              f'max finite diff {float(diff[both].max()) if both.any() else 0:.4f} m', flush=True)
        if m in check_ref:
            qpop = np.rint(cpop * 100) / 100
            for i, d in enumerate(CHECK_DISTANCES_M):
                sel = ref <= d
                ex, qu = float(cpop[sel].sum()), float(qpop[sel].sum())
                if abs(ex - check_ref[m]['population'][i]) > 1.5 or abs(qu - ex) > 0.5:
                    print(f'    [pop] mode {m} @ {d} m: cells {int(sel.sum())} exact sum {ex:.3f} quantised sum {qu:.3f} reference {check_ref[m]["population"][i]} '
                          f'(min/max cell {cpop[sel].min():.4f}/{cpop[sel].max():.1f}, cells < 0.005: {int((cpop[sel] < 0.005).sum())})', flush=True)
        for i in bad[np.argsort(-cpop[bad])][:12]:
            print(f'    cell {i}: pop {cpop[i]:.3f} ref {ref[i]:.3f} m replay {got[i]:.3f} m snap {csnap[i]:.3f} node {cnode[i]} -> {cnode_stored[i]}', flush=True)


def build_city(city: Dict[str, Any], out_dir: Path, version: int, built: str, cleanup: bool = False) -> Dict[str, Any]:
    import pyproj
    from build_analysis import pbf_source_url, sha256_file, cleanup_pbf
    from build_city import CACHE_DIR
    from osm_extract import _classify_route_relation, ensure_city_pbf, extract_city_osm
    from population import MOLLWEIDE_CRS, process_population
    from routing import compute_walking_distances, station_connectors
    from scipy.sparse import csr_matrix

    cid = city['id']
    osm = extract_city_osm(city, CACHE_DIR)
    pbf = ensure_city_pbf(city, CACHE_DIR)
    routing = compute_walking_distances(osm.node_xy, osm.edge_u, osm.edge_v, osm.edge_len, osm.stations)

    # Same graph the baseline router saw: duplicate undirected edges are summed by the CSR constructor.
    n = len(osm.node_xy)
    weights = np.maximum(osm.edge_len.astype(np.float32), 0.5)
    graph = csr_matrix((np.concatenate([weights, weights]),
                        (np.concatenate([osm.edge_u, osm.edge_v]), np.concatenate([osm.edge_v, osm.edge_u]))), shape=(n, n)).tocoo()
    fwd = graph.row < graph.col
    eu, ev, ew = graph.row[fwd], graph.col[fwd], graph.data[fwd]

    parts: List[Any] = []

    def collect(mx, my, pop, nodes, snap):
        nodes = np.asarray(nodes).astype(np.int64)
        parts.append((nodes, np.where(nodes >= 0, np.asarray(snap), 0.0), np.asarray(pop, dtype=np.float64)))

    result = process_population(osm.boundary_wgs84, osm.utm_crs, routing, CACHE_DIR / 'ghsl', None, cell_callback=collect)
    cnode = np.concatenate([p[0] for p in parts])
    csnap = np.concatenate([p[1] for p in parts])
    cpop = np.concatenate([p[2] for p in parts])

    conns = [[s, station_connectors(s, routing.valid_node_indices, routing.valid_kdtree)] for s in osm.stations]
    keep = np.zeros(n, dtype=bool)
    keep[cnode[cnode >= 0]] = True
    for _s, cs in conns:
        for node, _w in cs:
            keep[node] = True
    kept, nu, nv, nw, old_to_new = contract_graph(n, eu, ev, ew, keep)
    print(f'  [reach] {cid}: contracted street graph {n:,} -> {len(kept):,} nodes, {len(eu):,} -> {len(nu):,} edges', flush=True)
    walk_bytes, rank = encode_walk(osm.node_lonlat[kept, 0], osm.node_lonlat[kept, 1], nu, nv, nw)
    cnode_stored = np.where(cnode >= 0, rank[old_to_new[np.where(cnode >= 0, cnode, 0)]], -1)
    pop_bytes = encode_pop(cnode_stored, csnap, cpop)

    stations_rows = []
    for s, cs in conns:
        stations_rows.append([int(s.station_id), s.name, s.mode, round(float(s.lat), 6), round(float(s.lon), 6), int(s.inside_boundary),
                              [[int(rank[old_to_new[node]]), round(float(w), 3)] for node, w in cs]])
    stations_bytes = write_json_bytes({'v': 1, 'city': cid, 'stations': stations_rows})

    # lines
    to_utm = pyproj.Transformer.from_crs('EPSG:4326', osm.utm_crs, always_xy=True)
    routes = extract_routes(pbf, city.get('mode_overrides', {}), _classify_route_relation)
    points = resolve_points(pbf, routes)
    station_xy = {s.station_id: (s.x, s.y) for s in osm.stations}
    lines = build_lines(routes, points, StationMatcher(osm.stations, to_utm.transform), station_xy)
    lines_bytes = write_json_bytes({'v': 1, 'models': MODELS, 'lines': lines})
    n_osm_tag = sum(1 for l in lines if l['src']['headway'] == 'osm-tag')
    print(f'  [reach] {cid}: {len(osm.stations)} stations, {len(routes)} route relations -> {len(lines)} lines ({n_osm_tag} with an OSM interval tag)', flush=True)

    check = reference_check(result)
    walk = decode_walk(walk_bytes)
    pop = decode_pop(pop_bytes)
    if os.environ.get('REACH_DIAG'):
        diagnose_cells(routing, cnode, csnap, cpop, cnode_stored, walk, stations_rows, cid, check)
    try:
        worst = compare_check(check, replay_coverage(walk, pop, stations_rows))
    except AssertionError:
        diagnose_cells(routing, cnode, csnap, cpop, cnode_stored, walk, stations_rows, cid, check)
        raise
    print(f'  [reach] {cid}: decoded files reproduce the Transit Reach curves (worst relative population error {worst:.2e})', flush=True)

    city_dir = out_dir / 'reach' / f'v{version}' / cid
    shutil.rmtree(city_dir, ignore_errors=True)
    city_dir.mkdir(parents=True)
    blobs = {'stations.json': stations_bytes, 'lines.json': lines_bytes, 'walk.bin': walk_bytes, 'pop.bin': pop_bytes}
    for name, b in blobs.items():
        (city_dir / name).write_bytes(b)
    import gzip
    manifest = {
        'v': 1, 'dataset': 'reach', 'version': version, 'city': cid, 'name': city['name'], 'built': built,
        'counts': {'stations': len(stations_rows), 'lines': len(lines), 'nodes': int(len(walk['lon'])), 'edges': int(len(walk['ea'])), 'cells': int(len(cpop))},
        'totals': {'population': round(float(result.total_pop), 2), 'areaKm2': round(result.total_land_cells * 0.01, 2)},
        'sources': [
            {'name': 'OpenStreetMap contributors', 'licence': 'ODbL 1.0', 'url': pbf_source_url(city),
             'detail': f'extract {pbf.name}, sha256 {sha256_file(pbf)}; walking network, stations and route relations'},
            {'name': 'GHSL GHS-POP R2023A, epoch 2025, 100 m (ESRI:54009)', 'licence': 'CC BY 4.0 (European Commission, JRC)',
             'url': 'https://human-settlement.emergency.copernicus.eu/ghs_pop.php', 'detail': 'residents per 100 m cell'},
            {'name': 'Line model', 'licence': 'this repository', 'url': 'https://github.com/Torehan06/transit-reach',
             'detail': f'{GENERATOR} model v{LINE_MODEL_VERSION}: ride times and default headways, see lines.json models'},
        ],
        'files': {name: {'bytes': len(b), 'sha256': sha256_bytes(b), 'gzipBytes': len(gzip.compress(b, 9, mtime=0))} for name, b in blobs.items()},
        'check': check,
    }
    (city_dir / 'manifest.json').write_bytes(write_json_bytes(manifest))
    total = sum(len(b) for b in blobs.values()) + (city_dir / 'manifest.json').stat().st_size
    print(f'  [reach] {cid}: wrote {total / 1e3:.0f} kB ({", ".join(f"{k} {len(v) / 1e3:.0f} kB" for k, v in blobs.items())})', flush=True)
    if cleanup:
        cleanup_pbf(city)
    return manifest


def write_index(out_dir: Path, version: int, cities_cfg: List[Dict[str, Any]]) -> Dict[str, Any]:
    root = out_dir / 'reach' / f'v{version}'
    names = {c['id']: c['name'] for c in cities_cfg}
    entries = []
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        mpath = d / 'manifest.json'
        if not mpath.exists():
            continue
        m = json.loads(mpath.read_text())
        size = sum(f.stat().st_size for f in d.iterdir())
        entries.append({'id': d.name, 'name': names.get(d.name, m.get('name', d.name)), 'bytes': size,
                        'manifestSha256': sha256_bytes(mpath.read_bytes()), 'counts': m['counts'], 'totals': m['totals']})
    index = {'v': 1, 'dataset': 'reach', 'version': version, 'cities': entries, 'totalBytes': sum(e['bytes'] for e in entries)}
    (root / 'index.json').write_bytes(write_json_bytes(index))
    return index


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('cities', nargs='*')
    p.add_argument('--out', type=Path, required=True, help='output root; files go to <out>/reach/v<version>/<city>/')
    p.add_argument('--version', type=int, default=1)
    p.add_argument('--built', default=datetime.date.today().isoformat())
    p.add_argument('--index', action='store_true', help='only (re)write index.json from the cities already in the output')
    p.add_argument('--cleanup', action='store_true', help='delete cached pbf slices after each city')
    p.add_argument('--continue-on-error', action='store_true')
    args = p.parse_args()
    from build_city import load_cities_config
    cfg = load_cities_config()
    by_id = {c['id']: c for c in cfg}
    if args.index:
        idx = write_index(args.out, args.version, cfg)
        print(f"index: {len(idx['cities'])} cities, {idx['totalBytes'] / 1e6:.1f} MB")
        return
    unknown = set(args.cities) - by_id.keys()
    if unknown or not args.cities:
        p.error(f'unknown or missing city ids: {sorted(unknown)}')
    failed = []
    for cid in args.cities:
        try:
            build_city(by_id[cid], args.out, args.version, args.built, args.cleanup)
        except Exception as exc:  # report, keep going if asked
            print(f'[reach][ERROR] {cid}: {exc!r}', file=sys.stderr, flush=True)
            failed.append(cid)
            if not args.continue_on_error:
                break
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
