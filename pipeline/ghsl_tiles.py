#!/usr/bin/env python3
"""Download the GHSL population tiles needed by a set of cities, one at a time.

    python pipeline/ghsl_tiles.py --out cache/ghsl delft amsterdam

Used by the reach-data workflow so that dozens of parallel build jobs do not all hammer the JRC server
(which times out under load). The builder still downloads any tile this misses.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Dict, List, Set, Tuple

import numpy as np
import pyproj

sys.path.insert(0, str(Path(__file__).resolve().parent))
from population import MOLLWEIDE_CRS, _ensure_ghsl_tile, _ghsl_tiles_for_bounds  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


def tiles_for_bbox(bbox: List[float]) -> Set[Tuple[int, int]]:
    west, south, east, north = bbox
    t = pyproj.Transformer.from_crs('EPSG:4326', MOLLWEIDE_CRS, always_xy=True)
    xs, ys = [], []
    for lon in np.linspace(west, east, 9):
        for lat in np.linspace(south, north, 9):
            x, y = t.transform(lon, lat)
            xs.append(x); ys.append(y)
    return set(_ghsl_tiles_for_bounds(min(xs), min(ys), max(xs), max(ys)))


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('cities', nargs='+')
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    cfg: Dict[str, dict] = {c['id']: c for c in json.loads((ROOT / 'cities.json').read_text())}
    tiles: Set[Tuple[int, int]] = set()
    for cid in args.cities:
        tiles |= tiles_for_bbox(cfg[cid]['bbox'])
    print(f'{len(tiles)} tiles for {len(args.cities)} cities: {sorted(tiles)}', flush=True)
    for r, c in sorted(tiles):
        path = _ensure_ghsl_tile(r, c, args.out)
        print(f'  R{r}_C{c}: {"missing (404)" if path is None else f"{path.stat().st_size / 1e6:.0f} MB"}', flush=True)


if __name__ == '__main__':
    main()
