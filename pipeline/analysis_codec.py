"""Analysis bundle v2: street-graph contraction and the compact binary codec.

File: public/data/analysis/<id>.bin.gz  (gzip of the byte layout below; all integers little-endian)

    magic        4 bytes   b'TRA2'
    headerLen    uint32    length of the UTF-8 JSON header in bytes
    header       JSON      metadata (see below), padded with spaces to a multiple of 4 bytes
    9 streams    each = uint32 byteLength + payload, in this fixed order:
        0 nlon   node longitudes: varint(zigzag(delta of round(lon*1e6)))
        1 nlat   node latitudes:  varint(zigzag(delta of round(lat*1e6)))
        2 ea     edge start node a (edges sorted by (a,b), a<b): varint(a - previous a)
        3 eb     edge end node:   varint(zigzag(b - a))
        4 ew     edge weight residual: varint(zigzag(round(w*1000) - chordMm(a,b)))
        5 cnode  cell snap node, cells sorted by node: varint(node+1 - previous (node+1)); 0 = unsnapped
        6 csnap  cell snap distance in centimetres: varint
        7 cdist  cell district index: varint
        8 cpop   cell population, float32, byte-plane shuffled (all byte 0s, then all byte 1s, ...)

Nodes are sorted along a Hilbert curve (16-bit grid over the bbox) so coordinate deltas are small.
Street components without a populated cell or station, and dead-end spurs whose tip is neither, are
pruned first (no path between kept nodes can use them; header graphPruned: true). Only street nodes that
matter are stored: degree != 2 nodes, snap nodes of populated cells and station connector nodes. A run of degree-2 nodes between two kept nodes becomes one edge whose weight
is the exact sum of the chain's float32 edge weights (stored to 1 mm). Parallel edges are retained
(consumers must take min, which both the TS loader's Dijkstra and validate_analysis do implicitly).
chordMm(a,b) is round(1000 * hypot(dlon*cos(latMid)*111195, dlat*111195)) computed from the
quantised coordinates (degrees = int/1e6); decoders compute it identically.

Header JSON keys: version (2), boundary, stationFingerprint, districtsAvailable, districtSource,
districtUnavailableReason (optional), districtPopulationAssignedFraction, counts {nodes,edges,cells},
provenance {pbfSource, sliceSha256, built, ...}, stations [[id, mode, [[node, metres], ...]], ...]
(node indices refer to the sorted node order), districts [{name, geometry}] (geometry simplified
to ~10 m, 6 decimals; the final "Unassigned" entry has geometry null).
"""
from __future__ import annotations

import gzip
import json
import struct
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from shapely.ops import unary_union

MAGIC = b'TRA2'
COORD_SCALE = 1_000_000
WEIGHT_SCALE = 1000
SNAP_SCALE = 100
M_PER_DEG = 111195.0


# ── varint helpers ────────────────────────────────────────────────────────────
def zigzag(x: np.ndarray) -> np.ndarray:
    x = x.astype(np.int64)
    return ((x << 1) ^ (x >> 63)).astype(np.uint64)


def unzigzag(u: np.ndarray) -> np.ndarray:
    u = u.astype(np.uint64)
    return (u >> np.uint64(1)).astype(np.int64) ^ -(u & np.uint64(1)).astype(np.int64)


def enc_varint(a: np.ndarray) -> bytes:
    a = np.asarray(a).astype(np.uint64)
    if not len(a):
        return b''
    nbytes = np.ones(len(a), dtype=np.int64)
    for k in range(1, 10):
        nbytes += (a >= (np.uint64(1) << np.uint64(7 * k))).astype(np.int64)
    starts = np.cumsum(nbytes) - nbytes
    out = np.empty(int(nbytes.sum()), dtype=np.uint8)
    for k in range(int(nbytes.max())):
        sel = nbytes > k
        byte = ((a[sel] >> np.uint64(7 * k)) & np.uint64(0x7F)).astype(np.uint8)
        byte |= ((nbytes[sel] > k + 1).astype(np.uint8) << 7)
        out[starts[sel] + k] = byte
    return out.tobytes()


def dec_varint(buf: bytes, count: Optional[int] = None) -> np.ndarray:
    b = np.frombuffer(buf, dtype=np.uint8)
    if not len(b):
        return np.zeros(0, dtype=np.uint64)
    ends = np.flatnonzero(b < 128)
    starts = np.concatenate(([0], ends[:-1] + 1))
    lengths = ends - starts + 1
    pos = np.arange(len(b)) - np.repeat(starts, lengths)
    vals = (b & 0x7F).astype(np.uint64) << (np.uint64(7) * pos.astype(np.uint64))
    out = np.add.reduceat(vals, starts)
    if count is not None and len(out) != count:
        raise ValueError(f'varint stream has {len(out)} values, expected {count}')
    return out


# ── spatial order ─────────────────────────────────────────────────────────────
def hilbert_index(x: np.ndarray, y: np.ndarray, order: int = 16) -> np.ndarray:
    x = x.astype(np.int64).copy()
    y = y.astype(np.int64).copy()
    d = np.zeros(len(x), dtype=np.int64)
    s = 1 << (order - 1)
    while s > 0:
        rx = ((x & s) > 0).astype(np.int64)
        ry = ((y & s) > 0).astype(np.int64)
        d += s * s * ((3 * rx) ^ ry)
        flip = (ry == 0) & (rx == 1)
        x = np.where(flip, s - 1 - x, x)
        y = np.where(flip, s - 1 - y, y)
        swap = ry == 0
        x, y = np.where(swap, y, x), np.where(swap, x, y)
        x &= s - 1
        y &= s - 1
        s >>= 1
    return d


def chord_mm(lon_a, lat_a, lon_b, lat_b) -> np.ndarray:
    """Chord length in mm between quantised (1e-6 deg) points; mirrored exactly in the TS decoder."""
    lat_mid = (lat_a.astype(np.float64) + lat_b.astype(np.float64)) / 2 / COORD_SCALE
    dx = (lon_b - lon_a).astype(np.float64) / COORD_SCALE * np.cos(np.radians(lat_mid)) * M_PER_DEG
    dy = (lat_b - lat_a).astype(np.float64) / COORD_SCALE * M_PER_DEG
    return np.floor(np.hypot(dx, dy) * WEIGHT_SCALE + 0.5).astype(np.int64)


# ── contraction ───────────────────────────────────────────────────────────────
def prune_mask(n: int, u: np.ndarray, v: np.ndarray, keep: np.ndarray) -> np.ndarray:
    """Edges that can lie on a shortest path between two kept nodes (cells' snap nodes, station connectors).

    Drops connected components without a kept node, then repeatedly strips dead-end spurs whose tip
    is not kept. Neither can be crossed by a path between kept nodes, so every kept-to-kept distance
    (and so every coverage figure) is unchanged. Self-loops are dropped too.
    """
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    u = np.asarray(u, dtype=np.int64)
    v = np.asarray(v, dtype=np.int64)
    keep = np.asarray(keep, dtype=bool)
    alive = u != v
    if n == 0 or not alive.any():
        return alive
    adj = coo_matrix((np.ones(int(alive.sum()), dtype=np.int8), (u[alive], v[alive])), shape=(n, n))
    _, comp = connected_components(adj, directed=False)
    comp_has_keep = np.zeros(comp.max() + 1, dtype=bool)
    comp_has_keep[comp[keep]] = True
    alive &= comp_has_keep[comp[u]]
    while True:
        deg = np.bincount(np.concatenate([u[alive], v[alive]]), minlength=n)
        tip = (deg == 1) & ~keep
        rm = alive & (tip[u] | tip[v])
        if not rm.any():
            return alive
        alive &= ~rm


def contract_graph(n: int, u: np.ndarray, v: np.ndarray, w: np.ndarray, keep: np.ndarray, prune: bool = True
                   ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Contract degree-2 chains. Returns (old_ids_kept, new_u, new_v, new_w64, old_to_new).

    With prune (default), edges no kept-to-kept shortest path can use are removed first (prune_mask).
    A node survives if keep[node], its degree is not 2 (isolated degree-0 nodes are dropped unless
    kept explicitly), or it was forced to survive to break a closed loop back to one kept node.
    Float64 weights are summed exactly as given (used when re-contracting decoded mm weights);
    anything else is treated as the router's float32.
    """
    u = np.asarray(u, dtype=np.int64)
    v = np.asarray(v, dtype=np.int64)
    w = np.asarray(w)
    w = w if w.dtype == np.float64 else w.astype(np.float32)
    ok = prune_mask(n, u, v, keep) if prune else (u != v)
    u, v, w = u[ok], v[ok], w[ok]
    m = len(u)
    deg = np.bincount(np.concatenate([u, v]), minlength=n)
    keepmask = np.asarray(keep, dtype=bool) | (deg == 1) | (deg >= 3)
    src = np.concatenate([u, v])
    dst = np.concatenate([v, u])
    eid = np.concatenate([np.arange(m), np.arange(m)])
    order = np.argsort(src, kind='stable')
    dst_l = dst[order].tolist()
    eid_l = eid[order].tolist()
    ptr = np.concatenate(([0], np.cumsum(deg))).tolist()
    w_l = w.astype(np.float64).tolist()
    keep_l = keepmask.tolist()
    visited = bytearray(n)
    eu: List[int] = []
    ev: List[int] = []
    ew: List[float] = []
    extra: List[int] = []
    for K in np.flatnonzero(keepmask & (deg > 0)).tolist():
        for p in range(ptr[K], ptr[K + 1]):
            x, e = dst_l[p], eid_l[p]
            if keep_l[x]:
                if K < x:
                    eu.append(K); ev.append(x); ew.append(w_l[e])
                continue
            if visited[x]:
                continue
            chain = [x]
            cum = [w_l[e]]  # cum[i] = distance from K to chain[i]
            visited[x] = 1
            prev_e, cur = e, x
            while True:
                a = ptr[cur]
                # degree-2 node: pick the incident edge we did not arrive by
                p0 = a if eid_l[a] != prev_e else a + 1
                nxt, ne = dst_l[p0], eid_l[p0]
                total = cum[-1] + w_l[ne]
                if keep_l[nxt]:
                    end = nxt
                    break
                visited[nxt] = 1
                chain.append(nxt)
                cum.append(total)
                prev_e, cur = ne, nxt
            if end == K:
                mid = len(chain) // 2
                mnode = chain[mid]
                extra.append(mnode)
                eu.append(K); ev.append(mnode); ew.append(cum[mid])
                eu.append(mnode); ev.append(K); ew.append(total - cum[mid])
            else:
                eu.append(K); ev.append(end); ew.append(total)
    if extra:
        keepmask[np.asarray(extra, dtype=np.int64)] = True
    kept = np.flatnonzero(keepmask)
    old_to_new = np.full(n, -1, dtype=np.int64)
    old_to_new[kept] = np.arange(len(kept))
    nu = old_to_new[np.asarray(eu, dtype=np.int64)]
    nv = old_to_new[np.asarray(ev, dtype=np.int64)]
    nw = np.asarray(ew, dtype=np.float64)
    return kept, nu, nv, nw, old_to_new


# ── district geometry ─────────────────────────────────────────────────────────
def _round_coords(obj: Any) -> Any:
    if isinstance(obj, (list, tuple)):
        if obj and isinstance(obj[0], (int, float)):
            return [round(float(c), 6) for c in obj[:2]]
        return [_round_coords(o) for o in obj]
    return obj


def simplify_geometry(geom, tolerance_m: float = 10.0) -> Optional[dict]:
    """Simplify a shapely (WGS84) geometry to ~tolerance_m and round to 6 decimals; returns GeoJSON."""
    from shapely import set_precision, transform
    from shapely.geometry import mapping
    if geom is None or geom.is_empty:
        return None
    lat0 = geom.centroid.y
    k = float(np.cos(np.radians(lat0)))
    fwd = transform(geom, lambda a: a * np.array([k * M_PER_DEG, M_PER_DEG]))
    simp = fwd.simplify(tolerance_m, preserve_topology=True)
    back = transform(simp, lambda a: a / np.array([k * M_PER_DEG, M_PER_DEG]))
    if back.is_empty:
        back = geom
    try:
        back = set_precision(back, 1e-6)
    except Exception:
        pass
    if back.is_empty:
        back = geom
    if back.geom_type == 'GeometryCollection':
        # Clipping can yield mixed collections; keep only the polygonal parts.
        polys = [g for g in back.geoms if g.geom_type in ('Polygon', 'MultiPolygon') and not g.is_empty]
        if not polys:
            return None
        back = unary_union(polys)
    if back.geom_type not in ('Polygon', 'MultiPolygon'):
        return None
    m = mapping(back)
    return {'type': m['type'], 'coordinates': _round_coords(m['coordinates'])}


# ── encode / decode ───────────────────────────────────────────────────────────
def encode_v2(meta: Dict[str, Any], lon: np.ndarray, lat: np.ndarray, eu: np.ndarray, ev: np.ndarray,
              ew: np.ndarray, cell_node: np.ndarray, cell_snap: np.ndarray, cell_pop: np.ndarray,
              cell_district: np.ndarray, stations: List[List[Any]], districts: List[Dict[str, Any]]) -> bytes:
    """Serialise to the uncompressed v2 byte layout. Node indices passed in refer to (lon, lat) order."""
    n = len(lon)
    lonq = np.rint(np.asarray(lon, dtype=np.float64) * COORD_SCALE).astype(np.int64)
    latq = np.rint(np.asarray(lat, dtype=np.float64) * COORD_SCALE).astype(np.int64)
    if n:
        lo_x, hi_x = lonq.min(), lonq.max()
        lo_y, hi_y = latq.min(), latq.max()
        span = max(hi_x - lo_x, hi_y - lo_y, 1)
        gx = ((lonq - lo_x) * 65535 // span)
        gy = ((latq - lo_y) * 65535 // span)
        perm = np.argsort(hilbert_index(gx, gy), kind='stable')
    else:
        perm = np.zeros(0, dtype=np.int64)
    rank = np.empty(n, dtype=np.int64)
    rank[perm] = np.arange(n)
    lonq, latq = lonq[perm], latq[perm]

    a = rank[np.asarray(eu, dtype=np.int64)]
    b = rank[np.asarray(ev, dtype=np.int64)]
    wq = np.rint(np.asarray(ew, dtype=np.float64) * WEIGHT_SCALE).astype(np.int64)
    swap = a > b
    a, b = np.where(swap, b, a), np.where(swap, a, b)
    eorder = np.lexsort((wq, b, a))
    a, b, wq = a[eorder], b[eorder], wq[eorder]
    wres = wq - chord_mm(lonq[a], latq[a], lonq[b], latq[b])

    cn = np.asarray(cell_node, dtype=np.int64)
    cnode = np.where(cn >= 0, rank[np.where(cn >= 0, cn, 0)] + 1, 0)
    corder = np.argsort(cnode, kind='stable')
    cnode = cnode[corder]
    csnap = np.rint(np.asarray(cell_snap, dtype=np.float64)[corder] * SNAP_SCALE).astype(np.int64)
    csnap = np.where(cnode > 0, csnap, 0)
    cdist = np.asarray(cell_district, dtype=np.int64)[corder]
    cpop = np.asarray(cell_pop, dtype=np.float32)[corder]

    st_out = [[int(s[0]), s[1], [[int(rank[int(c[0])]), float(c[1])] for c in s[2]]] for s in stations]
    header = dict(meta)
    header.update({'version': 2, 'counts': {'nodes': int(n), 'edges': int(len(a)), 'cells': int(len(cnode))},
                   'stations': st_out, 'districts': districts})
    hbytes = json.dumps(header, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    hbytes += b' ' * (-len(hbytes) % 4)
    streams = [
        enc_varint(zigzag(np.diff(lonq, prepend=0))),
        enc_varint(zigzag(np.diff(latq, prepend=0))),
        enc_varint(np.diff(a, prepend=0).astype(np.uint64)),
        enc_varint(zigzag(b - a)),
        enc_varint(zigzag(wres)),
        enc_varint(np.diff(cnode, prepend=0).astype(np.uint64)),
        enc_varint(csnap.astype(np.uint64)),
        enc_varint(cdist.astype(np.uint64)),
        cpop.astype('<f4').view(np.uint8).reshape(-1, 4).T.copy().tobytes(),
    ]
    out = [MAGIC, struct.pack('<I', len(hbytes)), hbytes]
    for s in streams:
        out.append(struct.pack('<I', len(s)))
        out.append(s)
    return b''.join(out)


def write_v2(path, raw: bytes) -> None:
    from pathlib import Path
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp')
    with tmp.open('wb') as f:
        with gzip.GzipFile(fileobj=f, mode='wb', mtime=0, filename='', compresslevel=9) as g:
            g.write(raw)
    tmp.replace(path)


def decode_v2(raw: bytes) -> Dict[str, Any]:
    """Decode uncompressed v2 bytes (or gzip, sniffed) into numpy arrays plus the header dict."""
    if raw[:2] == b'\x1f\x8b':
        raw = gzip.decompress(raw)
    if raw[:4] != MAGIC:
        raise ValueError('not an analysis v2 bundle')
    (hlen,) = struct.unpack_from('<I', raw, 4)
    header = json.loads(raw[8:8 + hlen].decode('utf-8'))
    off = 8 + hlen
    parts = []
    for _ in range(9):
        (ln,) = struct.unpack_from('<I', raw, off)
        parts.append(raw[off + 4:off + 4 + ln])
        off += 4 + ln
    c = header['counts']
    nn, ne, nc = c['nodes'], c['edges'], c['cells']
    lonq = np.cumsum(unzigzag(dec_varint(parts[0], nn)))
    latq = np.cumsum(unzigzag(dec_varint(parts[1], nn)))
    a = np.cumsum(dec_varint(parts[2], ne).astype(np.int64))
    b = a + unzigzag(dec_varint(parts[3], ne))
    wq = unzigzag(dec_varint(parts[4], ne)) + chord_mm(lonq[a], latq[a], lonq[b], latq[b])
    cnode = np.cumsum(dec_varint(parts[5], nc).astype(np.int64)) - 1
    snap = dec_varint(parts[6], nc).astype(np.float64) / SNAP_SCALE
    district = dec_varint(parts[7], nc).astype(np.int64)
    pop = np.frombuffer(parts[8], dtype=np.uint8).reshape(4, nc).T.copy().view('<f4').reshape(nc).astype(np.float64)
    return {
        'header': header,
        'lon': lonq / COORD_SCALE, 'lat': latq / COORD_SCALE,
        'edge_a': a, 'edge_b': b, 'edge_w': wq / WEIGHT_SCALE,
        'cell_node': cnode, 'cell_snap': snap, 'cell_pop': pop, 'cell_district': district,
    }


def load_bundle_file(path) -> Dict[str, Any]:
    """Load a .bin.gz (v2) into the decoded dict."""
    return decode_v2(gzip.open(path, 'rb').read())
