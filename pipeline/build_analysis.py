#!/usr/bin/env python3
"""Build optional, city-limit-only interactive analysis data without touching map assets.

    .venv/bin/python pipeline/build_analysis.py ankara
    .venv/bin/python pipeline/build_analysis.py --all --skip-existing --continue-on-error
    .venv/bin/python pipeline/build_analysis.py --convert-v1 delft          # v1 .json.gz -> v2 .bin.gz, no OSM
    .venv/bin/python pipeline/build_analysis.py --rebuild-on-mismatch --cleanup some-city
    .venv/bin/python pipeline/build_analysis.py --all --refresh-tiles --skip-existing --rebuild-on-mismatch --cleanup

Output is the compact v2 bundle public/data/analysis/<id>.bin.gz (layout: see analysis_codec.py) plus
manifest.json. Existing map station identities must match the freshly extracted source exactly; on a
mismatch the build stops, unless --rebuild-on-mismatch re-runs build_city's full build (with the UC
pass) for the city first, so map, stations and analysis share one OSM vintage.

--refresh-tiles re-runs that full map build for every city whose PMTiles archive predates the current
TILE_MAXZOOM (older archives stop at z13); with --skip-existing the analysis bundle is then rebuilt only
when the refreshed stations no longer match the bundle's station fingerprint.
"""
from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import json
import shutil
import sys
from pathlib import Path

import numpy as np
import osmium
from shapely import wkb
from shapely.ops import unary_union
import pyproj
import requests
from scipy.sparse import csr_matrix
import shapely
from shapely.geometry import shape
from shapely import make_valid

from analysis_codec import contract_graph, encode_v2, simplify_geometry, write_v2
from build_city import CACHE_DIR, PUBLIC_DATA, load_cities_config
from osm_extract import ensure_city_pbf, extract_city_osm, _fold_name
from tiles_config import TILE_MAXZOOM
from population import MOLLWEIDE_CRS, process_population
from routing import compute_walking_distances, station_connectors

OUT = PUBLIC_DATA / 'analysis'


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix('.json.tmp')
    with tmp.open('w', encoding='utf-8') as f:
        json.dump(value, f, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    tmp.replace(path)




def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def pbf_source_url(city):
    cfg = city['pbf']
    if cfg['source'] == 'bbbike':
        return f"https://download.bbbike.org/osm/bbbike/{cfg['name']}/{cfg['name']}.osm.pbf"
    return f"https://download.geofabrik.de/{cfg['path']}"


def cleanup_pbf(city, later_targets=()):
    """Delete the city's cached pbf slice(s); mirrors build_city --cleanup."""
    cfg = city['pbf']
    if cfg['source'] == 'bbbike':
        (CACHE_DIR / 'pbf' / f"{cfg['name']}.osm.pbf").unlink(missing_ok=True)
    elif cfg['source'] == 'geofabrik':
        (CACHE_DIR / 'pbf' / f"city_{city['id']}.osm.pbf").unlink(missing_ok=True)
        raw_name = Path(cfg['path']).name
        if not any(c['pbf'].get('source') == 'geofabrik' and Path(c['pbf']['path']).name == raw_name for c in later_targets):
            (CACHE_DIR / 'pbf' / raw_name).unlink(missing_ok=True)


# ── generic administrative districts ──────────────────────────────────────────
def read_admin_candidates(pbf, boundary):
    """All named boundary=administrative polygons (level 2..12) that intersect the boundary: [(level, name, geom)]."""
    from shapely.prepared import prep
    prepared = prep(boundary)
    factory = osmium.geom.WKBFactory()
    areas = (osmium.FileProcessor(str(pbf)).with_areas(osmium.filter.KeyFilter('boundary'))
             .with_filter(osmium.filter.EntityFilter(osmium.osm.AREA)))
    out = []
    for area in areas:
        tags = area.tags
        if area.from_way() or tags.get('boundary') != 'administrative':
            continue
        try:
            level = int(tags.get('admin_level', ''))
        except ValueError:
            continue
        name = tags.get('name') or tags.get('name:en')
        if not name or not 2 <= level <= 12:
            continue
        try:
            geom = make_valid(wkb.loads(factory.create_multipolygon(area)))
        except Exception:
            continue
        if not geom.is_empty and prepared.intersects(geom):
            out.append((level, name, geom))
    return out


def own_admin_level(city, candidates, boundary):
    """The admin level of the city's own boundary: configured, else the best-matching OSM unit, else None."""
    levels = city['boundary'].get('admin_level')
    levels = [levels] if isinstance(levels, str) else list(levels or [])
    ints = [int(x) for x in levels if str(x).isdigit()]
    if ints:
        return max(ints)
    best, best_iou = None, 0.8
    for level, _name, geom in candidates:
        inter = geom.intersection(boundary).area
        union = geom.area + boundary.area - inter
        if union > 0 and inter / union >= best_iou:
            best, best_iou = level, inter / union
    return best


def select_generic_districts(candidates, boundary, lon, lat, own_level, min_units=3, min_cover=0.9):
    """Pick the shallowest admin level deeper than own_level whose boundary-clipped units number >= min_units
    and contain >= min_cover of the populated cells. Returns {'level','units':[(name, geom)],'coverage','report'}
    or {'level': None, 'reason': str, 'report': [...]}."""
    by_level = {}
    for level, name, geom in candidates:
        if own_level is not None and level <= own_level:
            continue
        clipped = geom.intersection(boundary)
        if not clipped.is_empty and clipped.area > 1e-9:
            by_level.setdefault(level, []).append((name, clipped))
    report = []
    lon, lat = np.asarray(lon), np.asarray(lat)
    for level in sorted(by_level):
        units = by_level[level]
        covered = np.zeros(len(lon), dtype=bool)
        for _name, geom in units:
            covered |= shapely.intersects_xy(geom, lon, lat)
        frac = float(covered.mean()) if len(lon) else 0.0
        report.append((level, len(units), frac))
        if len(units) >= min_units and frac >= min_cover:
            return {'level': level, 'units': sorted(units, key=lambda u: u[0]), 'coverage': frac, 'report': report}
    if not report:
        reason = 'no OpenStreetMap administrative subdivisions deeper than the city boundary were found'
    else:
        best = max(report, key=lambda r: r[2])
        reason = (f'no single OpenStreetMap admin level has at least {min_units} units covering {min_cover:.0%} of populated cells '
                  f'(best: level {best[0]}, {best[1]} units, {best[2]:.0%})')
    return {'level': None, 'units': [], 'reason': reason, 'report': report}


def assign_districts(geoms, lon, lat):
    """District index per cell (first covering geometry wins); len(geoms) = unassigned."""
    out = np.full(len(lon), len(geoms), dtype=np.int64)
    for j, geom in enumerate(geoms):
        todo = out == len(geoms)
        if not todo.any():
            break
        hit = shapely.intersects_xy(geom, lon[todo], lat[todo])
        idx = np.flatnonzero(todo)[hit]
        out[idx] = j
    return out


def explicit_districts(city, osm):
    """CBS (Dutch cities) or OSM districts when the city limit is a union of named districts."""
    cid = city['id']
    districts, district_source = [], None
    cbs_codes = {'delft': 'GM0503', 'utrecht': 'GM0344', 'the-hague': 'GM0518', 'rotterdam': 'GM0599', 'amsterdam': 'GM0363'}
    district_path = CACHE_DIR / 'districts' / f'{cid}.geojson'
    if cid in cbs_codes and not district_path.exists():
        url = 'https://api.pdok.nl/cbs/wijken-en-buurten-2025/ogc/v1/collections/wijken/items'
        try:
            response = requests.get(url, params={'gemeentecode': cbs_codes[cid], 'limit': 100, 'f': 'json'}, timeout=60)
            response.raise_for_status()
            data = response.json()
            features = list(data.get('features', []))
            links = data.get('links', [])
            visited = set()
            while next((link.get('href') for link in links if link.get('rel') == 'next'), None):
                next_url = next(link['href'] for link in links if link.get('rel') == 'next')
                if next_url in visited or not next_url.startswith('https://api.pdok.nl/'):
                    raise RuntimeError('invalid CBS district pagination')
                visited.add(next_url)
                response = requests.get(next_url, timeout=60)
                response.raise_for_status()
                page = response.json()
                features.extend(page.get('features', []))
                links = page.get('links', [])
            data['features'] = features
            data['numberReturned'] = len(features)
            data['links'] = [link for link in data.get('links', []) if link.get('rel') != 'next']
            write_json(district_path, data)
        except requests.RequestException as exc:
            print(f'  [analysis] CBS districts unavailable for {cid}: {exc}', file=sys.stderr)
    if cid in cbs_codes and district_path.exists():
        source = json.loads(district_path.read_text())
        features = source.get('features', [])
        if not features or source.get('numberReturned') != len(features) or any(link.get('rel') == 'next' for link in source.get('links', [])):
            raise RuntimeError(f'{cid}: incomplete CBS district response')
        if any(f.get('properties', {}).get('gemeentecode') != cbs_codes[cid] or f['properties'].get('jaar') != 2025 for f in features):
            raise RuntimeError(f'{cid}: CBS district municipality/year mismatch')
        for f in sorted(features, key=lambda f: f['properties']['wijkcode']):
            geom = make_valid(shape(f['geometry'])).intersection(osm.boundary_wgs84)
            if not geom.is_empty:
                districts.append((f['properties']['wijknaam'], geom))
        district_source = 'CBS Wijken en Buurten 2025 (PDOK), ' + cbs_codes[cid]
    else:
        # Some configured city limits are unions of named OSM districts.
        names = city['boundary'].get('names', []) if len(city['boundary'].get('names', [])) > 1 else []
        if names:
            pbf = ensure_city_pbf(city, CACHE_DIR)
            wanted = {_fold_name(name): [] for name in names}
            factory = osmium.geom.WKBFactory()
            areas = (osmium.FileProcessor(str(pbf)).with_areas(osmium.filter.KeyFilter('boundary'))
                     .with_filter(osmium.filter.EntityFilter(osmium.osm.AREA)))
            levels = city['boundary'].get('admin_level')
            levels = {levels} if isinstance(levels, str) else set(levels or [])
            for area in areas:
                tags = area.tags
                if area.from_way() or tags.get('boundary') != 'administrative' or (levels and tags.get('admin_level') not in levels):
                    continue
                match = next((key for key in ('name', 'name:en', 'official_name', 'short_name', 'int_name')
                              if tags.get(key) and _fold_name(tags.get(key)) in wanted), None)
                if match is None:
                    continue
                try:
                    geom = make_valid(wkb.loads(factory.create_multipolygon(area)))
                except Exception:
                    continue
                if not geom.is_empty and geom.intersects(osm.boundary_wgs84):
                    wanted[_fold_name(tags.get(match))].append(geom)
            missing = [name for name in names if not wanted[_fold_name(name)]]
            if missing:
                # The configured names are not all subdivisions in this extract (e.g. the city itself
                # is one named unit): fall back to the generic admin-level selection, never fail the bundle.
                print(f'  [analysis] named districts incomplete (missing {missing}); trying generic admin levels')
                return [], None
            for name in names:
                districts.append((name, unary_union(wanted[_fold_name(name)]).intersection(osm.boundary_wgs84)))
            district_source = 'OpenStreetMap administrative boundaries'
    return districts, district_source


def rebuild_map(city):
    """Run build_city's full build (same functions as its CLI, incl. the UC pass) for one city."""
    import build_city
    cities = load_cities_config()
    by_id = {c['id']: c for c in cities}
    summary = build_city.load_summary()
    ucdb = build_city.load_ucdb()
    previous = summary['cities'].get(city['id'], {})
    entry = build_city.build_one_city(city)
    build_city.add_uc(entry, city, ucdb, by_id)
    # Recompute workplaces stats from the same extract; a rebuild must never silently drop
    # them (save_summary writes summary_nres.json only from entries that carry 'nres').
    cid = city['id']
    try:
        entry['nres'] = build_city.build_nres_stats(city, ucdb, by_id)
    except Exception as exc:
        print(f'  [NRES][ERROR] {cid}: {exc}; keeping previous workplaces stats', file=sys.stderr)
        if previous.get('nres'):
            entry['nres'] = previous['nres']
    finally:
        shutil.rmtree(build_city.TMP_DIR / f'{cid}__nres', ignore_errors=True)
        (build_city.CACHE_DIR / 'pbf' / f'city_{cid}__nres.osm.pbf').unlink(missing_ok=True)
        if city.get('uc_pbf', {}).get('path'):
            (build_city.CACHE_DIR / 'pbf' / Path(city['uc_pbf']['path']).name).unlink(missing_ok=True)
    summary['cities'][cid] = entry
    build_city.save_summary(summary, [c['id'] for c in cities])


def tiles_stale(cid) -> bool:
    """True when the city's PMTiles archive is missing or was built for another max zoom."""
    from pmtiles.reader import MmapSource, Reader
    path = PUBLIC_DATA / 'tiles' / f'{cid}.pmtiles'
    if not path.exists():
        return True
    with open(path, 'rb') as f:
        return Reader(MmapSource(f)).header()['max_zoom'] != TILE_MAXZOOM


def bundle_fingerprint(cid):
    """stationFingerprint from an existing v2 bundle header (None if absent or not v2)."""
    path = OUT / f'{cid}.bin.gz'
    if not path.exists():
        return None
    import struct
    with gzip.open(path, 'rb') as f:
        head = f.read(8)
        if head[:4] != b'TRA2':
            return None
        (hlen,) = struct.unpack('<I', head[4:8])
        return json.loads(f.read(hlen).decode('utf-8')).get('stationFingerprint')


def station_fingerprint(cid):
    path = PUBLIC_DATA / 'stations' / f'{cid}.json'
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def build(city, rebuild_on_mismatch=False):
    cid = city['id']
    osm = extract_city_osm(city, CACHE_DIR)
    station_path = PUBLIC_DATA / 'stations' / f'{cid}.json'

    def rows_of(o):
        return [[s.station_id, s.mode, s.name, s.lon, s.lat, int(s.inside_boundary)] for s in o.stations]

    def matches(o):
        return station_path.exists() and json.loads(station_path.read_text()) == rows_of(o)

    if not matches(osm):
        if not rebuild_on_mismatch:
            raise RuntimeError(f'{cid}: extracted stations do not match published station data; rebuild map assets from the same OSM extract first (or pass --rebuild-on-mismatch)')
        print(f'  [analysis] {cid}: stations differ from published map data; rebuilding map assets first')
        rebuild_map(city)
        osm = extract_city_osm(city, CACHE_DIR)
        if not matches(osm):
            raise RuntimeError(f'{cid}: stations still differ after rebuilding map assets')
    fingerprint = hashlib.sha256(station_path.read_bytes()).hexdigest()
    pbf = ensure_city_pbf(city, CACHE_DIR)
    provenance = {'pbfSource': pbf_source_url(city), 'pbfFile': pbf.name, 'sliceSha256': sha256_file(pbf),
                  'built': datetime.date.today().isoformat()}
    routing = compute_walking_distances(osm.node_xy, osm.edge_u, osm.edge_v, osm.edge_len, osm.stations)
    # Match scipy's CSR behavior: duplicate undirected edges are added, not minimized.
    n = len(osm.node_xy)
    weights = np.maximum(osm.edge_len.astype(np.float32), 0.5)
    graph = csr_matrix((np.concatenate([weights, weights]),
                        (np.concatenate([osm.edge_u, osm.edge_v]), np.concatenate([osm.edge_v, osm.edge_u]))), shape=(n, n)).tocoo()
    fwd = graph.row < graph.col
    eu, ev, ew = graph.row[fwd], graph.col[fwd], graph.data[fwd]

    to_wgs = pyproj.Transformer.from_crs(MOLLWEIDE_CRS, 'EPSG:4326', always_xy=True)
    parts = []

    def collect(mx, my, pop, nodes, snap):
        selected = np.flatnonzero(pop > 0)
        lon, lat = to_wgs.transform(mx[selected], my[selected])
        node = np.asarray(nodes)[selected].astype(np.int64)
        parts.append((np.asarray(lon), np.asarray(lat), node, np.where(node >= 0, np.asarray(snap)[selected], 0.0), np.asarray(pop)[selected]))

    result = process_population(osm.boundary_wgs84, osm.utm_crs, routing, CACHE_DIR / 'ghsl', None, cell_callback=collect)
    clon = np.concatenate([p[0] for p in parts]) if parts else np.zeros(0)
    clat = np.concatenate([p[1] for p in parts]) if parts else np.zeros(0)
    cnode = np.concatenate([p[2] for p in parts]) if parts else np.zeros(0, dtype=np.int64)
    csnap = np.concatenate([p[3] for p in parts]) if parts else np.zeros(0)
    cpop = np.concatenate([p[4] for p in parts]) if parts else np.zeros(0)

    districts, district_source = explicit_districts(city, osm)
    unavailable_reason = None
    if not districts:
        candidates = read_admin_candidates(pbf, osm.boundary_wgs84)
        own = own_admin_level(city, candidates, osm.boundary_wgs84)
        picked = select_generic_districts(candidates, osm.boundary_wgs84, clon, clat, own)
        if picked['level'] is not None:
            districts = picked['units']
            district_source = f"OpenStreetMap administrative boundaries (admin_level {picked['level']})"
            print(f"  [analysis] generic districts: admin_level {picked['level']}, {len(districts)} units, {picked['coverage']:.1%} of populated cells")
        else:
            unavailable_reason = picked['reason']
            print(f'  [analysis] districts unavailable: {unavailable_reason}')
    cdist = assign_districts([g for _, g in districts], clon, clat)
    assigned = float(cpop[cdist < len(districts)].sum())
    coverage = assigned / result.total_pop if result.total_pop else 0.0
    print(f'  [analysis] district-assigned population: {coverage:.1%}')

    stations = [[s.station_id, s.mode, station_connectors(s, routing.valid_node_indices, routing.valid_kdtree)] for s in osm.stations]
    keep = np.zeros(n, dtype=bool)
    keep[cnode[cnode >= 0]] = True
    for _, _, conns in stations:
        for node, _w in conns:
            keep[node] = True
    kept, nu, nv, nw, old_to_new = contract_graph(n, eu, ev, ew, keep)
    print(f'  [analysis] contracted street graph: {n:,} -> {len(kept):,} nodes, {len(eu):,} -> {len(nu):,} edges')
    stations = [[sid, mode, [[int(old_to_new[node]), w] for node, w in conns]] for sid, mode, conns in stations]
    cnode_new = np.where(cnode >= 0, old_to_new[np.where(cnode >= 0, cnode, 0)], -1)
    meta = {'boundary': city['boundary_desc'], 'stationFingerprint': fingerprint,
            'districtsAvailable': bool(districts), 'districtSource': district_source,
            'districtPopulationAssignedFraction': coverage, 'provenance': provenance, 'graphPruned': True}
    if unavailable_reason:
        meta['districtUnavailableReason'] = unavailable_reason
    dlist = [{'name': name, 'geometry': simplify_geometry(geom)} for name, geom in districts] + [{'name': 'Unassigned', 'geometry': None}]
    raw = encode_v2(meta, osm.node_lonlat[kept, 0], osm.node_lonlat[kept, 1], nu, nv, nw, cnode_new, csnap, cpop, cdist, stations, dlist)
    dest = OUT / f'{cid}.bin.gz'
    write_v2(dest, raw)
    print(f"  [analysis] {cid}: {len(cpop):,} populated cells, {result.total_pop:,.0f} residents, {dest.stat().st_size / 1e6:.2f} MB")
    return bool(districts)


def convert_v1(cid, backup_dir=None):
    """Convert public/data/analysis/<id>.json.gz to v2 without OSM; delete v1 only once v2 validates."""
    from validate_analysis import summary_entry_for, validate
    src = OUT / f'{cid}.json.gz'
    dest = OUT / f'{cid}.bin.gz'
    b = json.loads(gzip.open(src, 'rt', encoding='utf-8').read())
    if b.get('version') != 1:
        raise RuntimeError(f'{cid}: not a v1 bundle')
    nodes = np.asarray(b['nodes'], dtype=np.float64).reshape(-1, 2)
    n = len(nodes)
    edges = np.asarray(b['edges'], dtype=np.float64).reshape(-1, 3)
    cells = np.asarray(b['cells'], dtype=np.float64).reshape(-1, 4)
    keep = np.zeros(n, dtype=bool)
    cnode = cells[:, 0].astype(np.int64)
    keep[cnode[cnode >= 0]] = True
    for s in b['stations']:
        for node, _w in s[2]:
            keep[int(node)] = True
    kept, nu, nv, nw, old_to_new = contract_graph(n, edges[:, 0].astype(np.int64), edges[:, 1].astype(np.int64), edges[:, 2].astype(np.float32), keep)
    stations = [[s[0], s[1], [[int(old_to_new[int(node)]), float(w)] for node, w in s[2]]] for s in b['stations']]
    cnode_new = np.where(cnode >= 0, old_to_new[np.where(cnode >= 0, cnode, 0)], -1)
    meta = {k: b[k] for k in ('boundary', 'stationFingerprint', 'districtsAvailable', 'districtSource', 'districtPopulationAssignedFraction') if k in b}
    meta['provenance'] = {'convertedFrom': 'v1', 'built': datetime.date.today().isoformat(),
                          'note': 'converted from the v1 JSON bundle without re-extracting OpenStreetMap'}
    dlist = []
    for d in b['districts']:
        geom = shape(d['geometry']) if d['geometry'] else None
        dlist.append({'name': d['name'], 'geometry': simplify_geometry(geom) if geom is not None else None})
    raw = encode_v2(meta, nodes[kept, 0], nodes[kept, 1], nu, nv, nw, cnode_new, cells[:, 1], cells[:, 2], cells[:, 3].astype(np.int64), stations, dlist)
    write_v2(dest, raw)
    try:
        r = validate(dest, summary_entry_for(cid), compare_v1=src)
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    print(f"  [analysis] {cid}: v1 {src.stat().st_size / 1e6:.2f} MB -> v2 {dest.stat().st_size / 1e6:.2f} MB "
          f"({n:,} -> {len(kept):,} nodes); validated, max v1 distance diff {r['v1Compare']['maxDistanceDiffM']:.4f} m")
    if backup_dir:
        Path(backup_dir).mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, Path(backup_dir) / src.name)
    src.unlink()
    return bool(b.get('districtsAvailable'))


def repack(cid):
    """Re-contract an existing v2 bundle with dead-end/component pruning, without OpenStreetMap.

    Works on the decoded integers (coordinates 1e-6 deg, weights mm), so the result is what a fresh
    build would store; every cell's per-mode walking distance must come out unchanged (to 1 mm).
    """
    from analysis_codec import decode_v2
    from validate_analysis import load_any, mode_node_distances, summary_entry_for, validate
    path = OUT / f'{cid}.bin.gz'
    d = decode_v2(path.read_bytes())
    h = d['header']
    if h.get('graphPruned'):
        return None
    n = len(d['lon'])
    cn = d['cell_node']
    keep = np.zeros(n, dtype=bool)
    keep[cn[cn >= 0]] = True
    for _sid, _mode, conns in h['stations']:
        for node, _w in conns:
            keep[int(node)] = True
    kept, nu, nv, nw, o2n = contract_graph(n, d['edge_a'], d['edge_b'], d['edge_w'].astype(np.float64), keep)
    stations = [[sid, mode, [[int(o2n[int(node)]), w] for node, w in conns]] for sid, mode, conns in h['stations']]
    cn_new = np.where(cn >= 0, o2n[np.where(cn >= 0, cn, 0)], -1)
    meta = {k: v for k, v in h.items() if k not in ('version', 'counts', 'stations', 'districts')}
    meta['graphPruned'] = True
    meta['provenance'] = dict(h.get('provenance') or {}, repacked=datetime.date.today().isoformat())
    raw = encode_v2(meta, d['lon'][kept], d['lat'][kept], nu, nv, nw, cn_new, d['cell_snap'], d['cell_pop'],
                    d['cell_district'], stations, h['districts'])
    tmp = OUT / f'{cid}.repack.bin.gz'
    write_v2(tmp, raw)
    try:
        # Same cells, same order: per-mode walking distance of every cell, before vs after.
        old_g = {'n': n, 'ea': d['edge_a'], 'eb': d['edge_b'], 'ew': d['edge_w'], 'stations': h['stations']}
        new_g = {'n': len(kept), 'ea': nu, 'eb': nv, 'ew': nw, 'stations': stations}
        valid = cn >= 0
        worst = 0.0
        for mode in sorted({s[1] for s in h['stations']}):
            a, b = mode_node_distances(old_g, mode), mode_node_distances(new_g, mode)
            da = a[cn[valid]] + d['cell_snap'][valid]
            db = b[cn_new[valid]] + d['cell_snap'][valid]
            assert np.array_equal(np.isfinite(da), np.isfinite(db)), f'{mode}: reachable cells differ'
            fin = np.isfinite(da)
            if fin.any():
                worst = max(worst, float(np.abs(da[fin] - db[fin]).max()))
        # The written file must decode to the same graph and still reproduce the published curves.
        written = load_any(tmp)
        assert written['n'] == len(kept) and len(written['ea']) == len(nu), 'written bundle does not round-trip'
        assert worst <= 0.0015, f'cell distances moved by {worst:.4f} m'
        validate(tmp, summary_entry_for(cid))
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    before = path.stat().st_size
    tmp.replace(path)
    return before, path.stat().st_size, worst


def read_v2_header(path):
    import struct
    with gzip.open(path, 'rb') as f:
        head = f.read(8)
        if head[:4] != b'TRA2':
            raise RuntimeError(f'{path}: not a v2 bundle')
        return json.loads(f.read(struct.unpack('<I', head[4:8])[0]).decode('utf-8'))


def write_manifest():
    """Derive availability only from complete bundles on disk."""
    manifest_path = OUT / 'manifest.json'
    previous = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    formats = {}
    for p in sorted(OUT.glob('*.json.gz')):
        formats[p.name.removesuffix('.json.gz')] = 'v1'
    for p in sorted(OUT.glob('*.bin.gz')):
        formats[p.name.removesuffix('.bin.gz')] = 'v2'
    district_cities = set()
    for cid, fmt in formats.items():
        if fmt == 'v2':
            if read_v2_header(OUT / f'{cid}.bin.gz').get('districtsAvailable'):
                district_cities.add(cid)
        elif cid in previous.get('districtCities', []):
            district_cities.add(cid)
        else:
            with gzip.open(OUT / f'{cid}.json.gz', 'rt', encoding='utf-8') as f:
                if json.load(f).get('districtsAvailable'):
                    district_cities.add(cid)
    cities = sorted(formats)
    write_json(manifest_path, {'version': 2, 'cities': cities, 'formats': {c: formats[c] for c in cities},
                               'districtCities': sorted(district_cities), 'compression': 'gzip'})


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('cities', nargs='*')
    parser.add_argument('--all', action='store_true')
    parser.add_argument('--skip-existing', action='store_true')
    parser.add_argument('--continue-on-error', action='store_true')
    parser.add_argument('--convert-v1', action='store_true', help='convert existing v1 .json.gz bundles to v2 without OSM extraction')
    parser.add_argument('--backup-dir', type=Path, help='with --convert-v1: copy each v1 file here before deleting it')
    parser.add_argument('--rebuild-on-mismatch', action='store_true', help='if stations differ from published data, run build_city for the city first')
    parser.add_argument('--cleanup', action='store_true', help='delete cached pbf slices after each city')
    parser.add_argument('--manifest-only', action='store_true')
    parser.add_argument('--repack', action='store_true',
                        help='prune and re-contract existing v2 bundles in place (no OSM); cell distances must not change')
    parser.add_argument('--refresh-tiles', action='store_true',
                        help=f'first re-run the full map build for cities whose PMTiles max zoom is not {TILE_MAXZOOM}')
    args = parser.parse_args()
    if args.manifest_only:
        write_manifest()
        return
    cities = load_cities_config()
    by_id = {c['id']: c for c in cities}
    if not args.all and not args.cities:
        parser.error('supply city IDs or --all')
    unknown = set(args.cities) - by_id.keys()
    if unknown:
        parser.error(f'unknown city IDs: {sorted(unknown)}')
    targets = cities if args.all else [by_id[cid] for cid in args.cities]
    if args.repack:
        failed, before, after = [], 0, 0
        for city in targets:
            cid = city['id']
            if not (OUT / f'{cid}.bin.gz').exists():
                continue
            try:
                r = repack(cid)
            except Exception as exc:
                print(f'[repack][ERROR] {cid}: {exc}', file=sys.stderr)
                failed.append(cid)
                continue
            if r is None:
                continue
            before += r[0]; after += r[1]
            print(f'  [repack] {cid}: {r[0] / 1e6:.2f} -> {r[1] / 1e6:.2f} MB, max cell distance change {r[2] * 1000:.1f} mm', flush=True)
        print(f'[repack] total {before / 1e6:.1f} -> {after / 1e6:.1f} MB; failed: {failed or "none"}')
        write_manifest()
        sys.exit(1 if failed else 0)
    if args.convert_v1:
        targets = [c for c in targets if (OUT / f"{c['id']}.json.gz").exists()]
    failed = []
    for idx, city in enumerate(targets):
        cid = city['id']
        has_bundle = (OUT / f'{cid}.bin.gz').exists() or (OUT / f'{cid}.json.gz').exists()
        refresh = args.refresh_tiles and not args.convert_v1 and tiles_stale(cid)
        if args.skip_existing and not args.convert_v1 and has_bundle and not refresh:
            print(f'Skipping {cid}')
            continue
        try:
            if refresh:
                print(f'  [tiles] {cid}: archive max zoom is not {TILE_MAXZOOM}; rebuilding map assets')
                rebuild_map(city)
                if args.skip_existing and has_bundle and bundle_fingerprint(cid) == station_fingerprint(cid):
                    # Same stations is not enough: the map rebuild recomputes the summary curves from its own
                    # street graph, so keep the bundle only if it still reproduces them.
                    from validate_analysis import summary_entry_for, validate
                    try:
                        validate(OUT / f'{cid}.bin.gz', summary_entry_for(cid))
                        print(f'  [analysis] {cid}: stations unchanged and bundle validates; keeping it')
                        continue
                    except AssertionError as exc:
                        print(f'  [analysis] {cid}: existing bundle no longer matches the summary ({exc}); rebuilding')
            if args.convert_v1:
                convert_v1(cid, args.backup_dir)
            else:
                build(city, args.rebuild_on_mismatch)
                if (OUT / f'{cid}.json.gz').exists():
                    (OUT / f'{cid}.json.gz').unlink()  # superseded by the fresh v2 bundle
                from validate_analysis import summary_entry_for, validate
                validate(OUT / f'{cid}.bin.gz', summary_entry_for(cid))  # AssertionError -> reported as failed
                print(f'  [analysis] {cid}: bundle reproduces the summary curves')
        except Exception as exc:
            print(f'[analysis][ERROR] {cid}: {exc}', file=sys.stderr)
            failed.append(cid)
            if not args.continue_on_error:
                break
        finally:
            if args.cleanup and not args.convert_v1:
                cleanup_pbf(city, targets[idx + 1:])
    write_manifest()
    if failed:
        sys.exit(1)


if __name__ == '__main__':
    main()
