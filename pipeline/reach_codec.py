"""Reach dataset codec: walk.bin (TRW1) and pop.bin (TRP1). Layouts: docs/reach-data.md.

Shares its integer scheme with the analysis bundle codec (analysis_codec.py): 1e-6 degree coordinates on a
Hilbert-ordered node list, edge weights stored as millimetre residuals against the chord, LEB128 varints.
"""
from __future__ import annotations

import json
import struct
from typing import Any, Dict, Tuple

import numpy as np

from analysis_codec import COORD_SCALE, WEIGHT_SCALE, chord_mm, dec_varint, enc_varint, hilbert_index, unzigzag, zigzag

SNAP_SCALE = 100
POP_SCALE = 100
CELL_AREA_KM2 = 0.01


def _container(magic: bytes, header: Dict[str, Any], streams) -> bytes:
    hbytes = json.dumps(header, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    hbytes += b' ' * (-len(hbytes) % 4)
    out = [magic, struct.pack('<I', len(hbytes)), hbytes]
    for s in streams:
        out.append(struct.pack('<I', len(s)))
        out.append(s)
    return b''.join(out)


def _split(raw: bytes, magic: bytes, n_streams: int) -> Tuple[Dict[str, Any], list]:
    if raw[:4] != magic:
        raise ValueError(f'not a {magic.decode()} file')
    (hlen,) = struct.unpack_from('<I', raw, 4)
    header = json.loads(raw[8:8 + hlen].decode('utf-8'))
    off = 8 + hlen
    parts = []
    for _ in range(n_streams):
        (ln,) = struct.unpack_from('<I', raw, off)
        parts.append(raw[off + 4:off + 4 + ln])
        off += 4 + ln
    if off != len(raw):
        raise ValueError('trailing bytes')
    return header, parts


def encode_walk(lon: np.ndarray, lat: np.ndarray, eu: np.ndarray, ev: np.ndarray, ew: np.ndarray) -> Tuple[bytes, np.ndarray]:
    """Serialise an undirected graph. Returns (bytes, rank) where rank[old_node] is the stored node index."""
    n = len(lon)
    lonq = np.rint(np.asarray(lon, dtype=np.float64) * COORD_SCALE).astype(np.int64)
    latq = np.rint(np.asarray(lat, dtype=np.float64) * COORD_SCALE).astype(np.int64)
    if n:
        lo_x, hi_x, lo_y, hi_y = lonq.min(), lonq.max(), latq.min(), latq.max()
        span = max(hi_x - lo_x, hi_y - lo_y, 1)
        perm = np.argsort(hilbert_index((lonq - lo_x) * 65535 // span, (latq - lo_y) * 65535 // span), kind='stable')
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
    order = np.lexsort((wq, b, a))
    a, b, wq = a[order], b[order], wq[order]
    wres = wq - chord_mm(lonq[a], latq[a], lonq[b], latq[b])
    header = {'v': 1, 'nodes': int(n), 'edges': int(len(a)), 'coordScale': COORD_SCALE, 'weightScale': WEIGHT_SCALE,
              'bbox': [float(lonq.min() / COORD_SCALE), float(latq.min() / COORD_SCALE),
                       float(lonq.max() / COORD_SCALE), float(latq.max() / COORD_SCALE)] if n else [0, 0, 0, 0]}
    streams = [
        enc_varint(zigzag(np.diff(lonq, prepend=0))),
        enc_varint(zigzag(np.diff(latq, prepend=0))),
        enc_varint(np.diff(a, prepend=0).astype(np.uint64)),
        enc_varint(zigzag(b - a)),
        enc_varint(zigzag(wres)),
    ]
    return _container(b'TRW1', header, streams), rank


def decode_walk(raw: bytes) -> Dict[str, Any]:
    header, parts = _split(raw, b'TRW1', 5)
    n, m = header['nodes'], header['edges']
    lonq = np.cumsum(unzigzag(dec_varint(parts[0], n)))
    latq = np.cumsum(unzigzag(dec_varint(parts[1], n)))
    a = np.cumsum(dec_varint(parts[2], m).astype(np.int64))
    b = a + unzigzag(dec_varint(parts[3], m))
    wq = unzigzag(dec_varint(parts[4], m)) + chord_mm(lonq[a], latq[a], lonq[b], latq[b])
    return {'header': header, 'n': n, 'lon': lonq / COORD_SCALE, 'lat': latq / COORD_SCALE,
            'ea': a, 'eb': b, 'ew': wq / WEIGHT_SCALE}


def encode_pop(node: np.ndarray, snap_m: np.ndarray, pop: np.ndarray) -> bytes:
    """node: stored node index per cell (-1 = not snapped); cells are sorted by node here."""
    node = np.asarray(node, dtype=np.int64)
    order = np.argsort(node, kind='stable')
    cn = node[order] + 1
    snap = np.where(cn > 0, np.rint(np.asarray(snap_m, dtype=np.float64)[order] * SNAP_SCALE), 0).astype(np.int64)
    popq = np.rint(np.asarray(pop, dtype=np.float64)[order] * POP_SCALE).astype(np.int64)
    header = {'v': 1, 'cells': int(len(cn)), 'cellAreaKm2': CELL_AREA_KM2, 'snapScale': SNAP_SCALE, 'popScale': POP_SCALE,
              'totalPop': round(float(popq.sum()) / POP_SCALE, 2)}
    streams = [enc_varint(np.diff(cn, prepend=0).astype(np.uint64)), enc_varint(snap.astype(np.uint64)), enc_varint(popq.astype(np.uint64))]
    return _container(b'TRP1', header, streams)


def decode_pop(raw: bytes) -> Dict[str, Any]:
    header, parts = _split(raw, b'TRP1', 3)
    c = header['cells']
    node = np.cumsum(dec_varint(parts[0], c).astype(np.int64)) - 1
    return {'header': header, 'node': node, 'snap': dec_varint(parts[1], c).astype(np.float64) / header['snapScale'],
            'pop': dec_varint(parts[2], c).astype(np.float64) / header['popScale']}
