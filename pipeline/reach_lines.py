"""Transit lines for the reach dataset: ordered stop sequences from OpenStreetMap route relations,
ride times and headways from an explicit, labelled model. Spec: docs/reach-data.md ("lines.json")."""
from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy.spatial import cKDTree

# One model per mode. These are planning assumptions, not measurements; they are written verbatim into
# lines.json so every consumer can show them. Changing any value is a new dataset version.
MODELS: Dict[str, Dict[str, float]] = {
    'm': {'speedKmh': 33.0, 'circuity': 1.15, 'dwellSec': 30, 'headwayMin': 5},
    't': {'speedKmh': 20.0, 'circuity': 1.15, 'dwellSec': 20, 'headwayMin': 8},
    'c': {'speedKmh': 45.0, 'circuity': 1.15, 'dwellSec': 45, 'headwayMin': 15},
    'b': {'speedKmh': 22.0, 'circuity': 1.15, 'dwellSec': 25, 'headwayMin': 8},
    'f': {'speedKmh': 18.0, 'circuity': 1.15, 'dwellSec': 120, 'headwayMin': 30},
    'u': {'speedKmh': 12.0, 'circuity': 1.15, 'dwellSec': 30, 'headwayMin': 10},
}
MATCH_RADIUS_M = 200.0
STOP_ONLY_ROLES = {'stop', 'stop_entry_only', 'stop_exit_only'}
PLATFORM_ROLES = {'platform', 'platform_entry_only', 'platform_exit_only'}


@dataclass
class Route:
    rel_id: int
    mode: str
    ref: str
    name: str
    interval_min: Optional[float]
    members: List[Tuple[str, int, str]]  # (type n|w, ref, role) in relation order


def parse_interval_minutes(tags: Dict[str, str]) -> Optional[float]:
    """OSM `interval` (or `headway`) tag as minutes: '10', '7.5' or 'hh:mm[:ss]'. Anything else: None."""
    for key in ('interval', 'headway'):
        v = (tags.get(key) or '').strip()
        if not v:
            continue
        if re.fullmatch(r'\d+(\.\d+)?', v):
            minutes = float(v)
        else:
            m = re.fullmatch(r'(\d{1,2}):(\d{2})(?::(\d{2}))?', v)
            if not m:
                continue
            minutes = int(m.group(1)) * 60 + int(m.group(2)) + int(m.group(3) or 0) / 60.0
        if 1.0 <= minutes <= 240.0:
            return round(minutes, 2)
    return None


def stop_members(members: Sequence[Tuple[str, int, str]]) -> List[Tuple[str, int]]:
    """Ordered stop references of a route: stop_position nodes if present, else platforms, else station-role members."""
    for roles in (STOP_ONLY_ROLES, PLATFORM_ROLES, {'station'}):
        picked = [(t, r) for t, r, role in members if role in roles]
        if picked:
            return picked
    return []


def extract_routes(pbf, overrides: Dict[str, Any], classify: Callable[[Dict[str, str], Dict[str, Any]], Optional[str]]) -> List[Route]:
    import osmium
    fp = (osmium.FileProcessor(str(pbf))
          .with_filter(osmium.filter.EntityFilter(osmium.osm.RELATION))
          .with_filter(osmium.filter.KeyFilter('route', 'construction', 'construction:route')))
    routes: List[Route] = []
    for r in fp:
        tags = {t.k: t.v for t in r.tags}
        mode = classify(tags, overrides)
        if mode is None or tags.get('public_transport') == 'stop_area':
            continue
        members = [(m.type, m.ref, m.role) for m in r.members if m.type in ('n', 'w')]
        routes.append(Route(r.id, mode, tags.get('ref', ''), tags.get('name', ''), parse_interval_minutes(tags), members))
    return routes


def resolve_points(pbf, routes: Sequence[Route]) -> Dict[Tuple[str, int], Tuple[float, float]]:
    """(type, id) -> (lon, lat) for the stop members of the routes (way = centroid of its nodes)."""
    import osmium
    nodes, ways = set(), set()
    for rt in routes:
        for t, ref in stop_members(rt.members):
            (nodes if t == 'n' else ways).add(ref)
    out: Dict[Tuple[str, int], Tuple[float, float]] = {}
    if nodes:
        fp = (osmium.FileProcessor(str(pbf)).with_filter(osmium.filter.EntityFilter(osmium.osm.NODE))
              .with_filter(osmium.filter.IdFilter(sorted(nodes))))
        for n in fp:
            if n.location.valid():
                out[('n', n.id)] = (n.location.lon, n.location.lat)
    if ways:
        fp = (osmium.FileProcessor(str(pbf)).with_locations().with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
              .with_filter(osmium.filter.IdFilter(sorted(ways))))
        for w in fp:
            pts = [(nd.lon, nd.lat) for nd in w.nodes if nd.location.valid()]
            if pts:
                out[('w', w.id)] = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    return out


class StationMatcher:
    """Nearest station of one mode to a point, using the merged stations' platform/entrance points."""

    def __init__(self, stations: Sequence[Any], to_utm: Callable[[float, float], Tuple[float, float]]):
        self.to_utm = to_utm
        self.trees: Dict[str, Tuple[cKDTree, np.ndarray]] = {}
        by_mode: Dict[str, List[Tuple[float, float, int]]] = {}
        for s in stations:
            pts = list(s.access_xy) if s.access_xy else []
            pts.append((s.x, s.y))
            for x, y in pts:
                by_mode.setdefault(s.mode, []).append((x, y, s.station_id))
        for mode, rows in by_mode.items():
            arr = np.asarray(rows, dtype=np.float64)
            self.trees[mode] = (cKDTree(arr[:, :2]), arr[:, 2].astype(np.int64))

    def match(self, mode: str, lon: float, lat: float) -> Optional[int]:
        if mode not in self.trees:
            return None
        x, y = self.to_utm(lon, lat)
        tree, ids = self.trees[mode]
        d, i = tree.query([x, y], k=1, distance_upper_bound=MATCH_RADIUS_M)
        return int(ids[i]) if np.isfinite(d) else None


def build_lines(routes: Sequence[Route], points: Dict[Tuple[str, int], Tuple[float, float]], matcher: StationMatcher,
                station_xy: Dict[int, Tuple[float, float]]) -> List[Dict[str, Any]]:
    """One directed line per distinct (mode, stop sequence). Ride times are the model; headway is the OSM
    interval tag when present, else the mode default. Both are labelled in `src`."""
    seen: Dict[Tuple[str, Tuple[int, ...]], Dict[str, Any]] = {}
    for rt in sorted(routes, key=lambda r: r.rel_id):
        stops: List[int] = []
        for key in stop_members(rt.members):
            p = points.get(key)
            sid = matcher.match(rt.mode, p[0], p[1]) if p else None
            if sid is not None and (not stops or stops[-1] != sid):
                stops.append(sid)
        if len(stops) < 2:
            continue
        k = (rt.mode, tuple(stops))
        if k in seen:
            # keep the interval of whichever duplicate states one
            if seen[k]['headwayMin'] is None and rt.interval_min is not None:
                seen[k]['headwayMin'] = rt.interval_min
                seen[k]['src']['headway'] = 'osm-tag'
            continue
        model = MODELS[rt.mode]
        speed = model['speedKmh'] / 3.6
        ride = []
        for a, b in zip(stops, stops[1:]):
            (x0, y0), (x1, y1) = station_xy[a], station_xy[b]
            ride.append(int(round(math.hypot(x1 - x0, y1 - y0) * model['circuity'] / speed + model['dwellSec'])))
        seen[k] = {
            'mode': rt.mode, 'ref': rt.ref, 'name': rt.name or rt.ref, 'osm': f'r{rt.rel_id}',
            'stops': stops, 'rideSec': ride,
            'headwayMin': rt.interval_min,
            'src': {'stops': 'osm-route-relation', 'ride': 'model', 'headway': 'osm-tag' if rt.interval_min is not None else 'model-default'},
        }
    lines = []
    for i, ln in enumerate(sorted(seen.values(), key=lambda l: (l['mode'], l['ref'], l['osm']))):
        ln['id'] = i
        if ln['headwayMin'] is None:
            ln['headwayMin'] = MODELS[ln['mode']]['headwayMin']
        lines.append({k: ln[k] for k in ('id', 'mode', 'ref', 'name', 'osm', 'stops', 'rideSec', 'headwayMin', 'src')})
    return lines
