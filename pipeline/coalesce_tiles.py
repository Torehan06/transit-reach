"""Lossless size reduction for city PMTiles: merge features with identical tags.

Within every tile and layer (except the boundary polygon), features that carry
exactly the same tag set and geometry type are merged into one MultiPoint /
MultiLineString feature. Every coordinate and every property survives, so the
map renders identically and all client-side expressions keep working; the tags
are just stored once per group instead of once per dot / street segment.
Saves roughly 6-12% per archive (more for dense cities).

Usage:
    .venv/bin/python pipeline/coalesce_tiles.py public/data/tiles/*.pmtiles [-j 4]

Already-processed archives (metadata "coalesced": true) are skipped.
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import sys
from collections import OrderedDict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Iterator, List, Optional, Tuple

from pmtiles.reader import MmapSource, Reader, all_tiles
from pmtiles.tile import Compression, zxy_to_tileid
from pmtiles.writer import Writer

SKIP_LAYERS = {"boundary"}


# ---------- minimal protobuf / MVT helpers ----------

def _varint(b, i: int) -> Tuple[int, int]:
    r = s = 0
    while True:
        x = b[i]
        i += 1
        r |= (x & 0x7F) << s
        s += 7
        if x < 0x80:
            return r, i


def _fields(b) -> Iterator[Tuple[int, int, object]]:
    i = 0
    n = len(b)
    while i < n:
        k, i = _varint(b, i)
        f, t = k >> 3, k & 7
        if t == 2:
            ln, i = _varint(b, i)
            yield f, t, b[i:i + ln]
            i += ln
        elif t == 0:
            v, i = _varint(b, i)
            yield f, t, v
        elif t == 5:
            yield f, t, b[i:i + 4]
            i += 4
        elif t == 1:
            yield f, t, b[i:i + 8]
            i += 8
        else:
            raise ValueError(f"unsupported wire type {t}")


def _packed(b) -> List[int]:
    out = []
    i = 0
    while i < len(b):
        v, i = _varint(b, i)
        out.append(v)
    return out


def _ev(v: int) -> bytes:
    o = bytearray()
    while True:
        x = v & 0x7F
        v >>= 7
        if v:
            o.append(x | 0x80)
        else:
            o.append(x)
            return bytes(o)


def _key(f: int, t: int) -> bytes:
    return _ev((f << 3) | t)


def _ld(f: int, b: bytes) -> bytes:
    return _key(f, 2) + _ev(len(b)) + b


def _zz(n: int) -> int:
    return (n << 1) ^ (n >> 63)


def _unzz(n: int) -> int:
    return (n >> 1) ^ -(n & 1)


def _decode_geom(cmds: List[int]) -> List[List[Tuple[int, int]]]:
    """Absolute-coordinate parts (one per MoveTo)."""
    parts: List[List[Tuple[int, int]]] = []
    cur: Optional[List[Tuple[int, int]]] = None
    i = x = y = 0
    while i < len(cmds):
        c = cmds[i]
        i += 1
        cid, cnt = c & 7, c >> 3
        if cid == 1:
            for _ in range(cnt):
                x += _unzz(cmds[i])
                y += _unzz(cmds[i + 1])
                i += 2
                cur = [(x, y)]
                parts.append(cur)
        elif cid == 2:
            for _ in range(cnt):
                x += _unzz(cmds[i])
                y += _unzz(cmds[i + 1])
                i += 2
                cur.append((x, y))
        elif cid == 7:
            raise ValueError("ClosePath outside polygon layer")
    return parts


def _encode_geom(parts: List[List[Tuple[int, int]]], gtype: int) -> bytes:
    out: List[int] = []
    cx = cy = 0
    if gtype == 1:  # (Multi)Point: one MoveTo with N points
        out.append((len(parts) << 3) | 1)
        for p in parts:
            x, y = p[0]
            out += [_zz(x - cx), _zz(y - cy)]
            cx, cy = x, y
    else:  # (Multi)LineString
        for p in parts:
            x, y = p[0]
            out += [(1 << 3) | 1, _zz(x - cx), _zz(y - cy)]
            cx, cy = x, y
            out.append(((len(p) - 1) << 3) | 2)
            for x, y in p[1:]:
                out += [_zz(x - cx), _zz(y - cy)]
                cx, cy = x, y
    return b"".join(_ev(c) for c in out)


def _coalesce_layer(layer) -> bytes:
    name = None
    feats = []
    for f, _t, v in _fields(layer):
        if f == 1:
            name = bytes(v).decode()
        elif f == 2:
            feats.append(v)
    if name in SKIP_LAYERS:
        return bytes(layer)

    groups: "OrderedDict[Tuple[bytes, int], List]" = OrderedDict()
    for fb in feats:
        tags = b""
        gtype = 0
        geom = None
        for ff, _tt, vv in _fields(fb):
            if ff == 2:
                tags = bytes(vv)
            elif ff == 3:
                gtype = vv
            elif ff == 4:
                geom = _packed(vv)
        if gtype not in (1, 2) or geom is None:
            return bytes(layer)  # polygons / unknown: leave the layer untouched
        groups.setdefault((tags, gtype), []).extend(_decode_geom(geom))

    out = bytearray()
    for f, t, v in _fields(layer):
        if f == 2:
            continue
        out += _ld(f, bytes(v)) if t == 2 else _key(f, 0) + _ev(v)
    for (tags, gtype), parts in groups.items():
        fb = bytearray()
        if tags:
            fb += _ld(2, tags)
        fb += _key(3, 0) + _ev(gtype)
        fb += _ld(4, _encode_geom(parts, gtype))
        out += _ld(2, bytes(fb))
    return bytes(out)


def coalesce_tile(data: bytes) -> bytes:
    out = bytearray()
    for f, t, v in _fields(data):
        if f == 3:
            out += _ld(3, _coalesce_layer(v))
        elif t == 2:
            out += _ld(f, bytes(v))
        else:
            out += _key(f, 0) + _ev(v)
    return bytes(out)


# ---------- archive rewrite ----------

def coalesce_pmtiles(path: Path) -> Tuple[int, int]:
    """Rewrite one archive in place. Returns (bytes_before, bytes_after)."""
    path = Path(path)
    before = path.stat().st_size
    with open(path, "rb") as fh:
        reader = Reader(MmapSource(fh))
        header = reader.header()
        metadata = reader.metadata()
        if metadata.get("coalesced"):
            return before, before
        if header["tile_compression"] != Compression.GZIP:
            raise RuntimeError(f"{path.name}: expected gzip tiles")
        tiles = sorted(
            ((zxy_to_tileid(z, x, y), data) for (z, x, y), data in all_tiles(reader.get_bytes)),
            key=lambda t: t[0],
        )
    tmp = path.with_name(path.stem + ".coalesce.tmp")
    with open(tmp, "wb") as out:
        writer = Writer(out)
        for tid, data in tiles:
            raw = gzip.decompress(data)
            writer.write_tile(tid, gzip.compress(coalesce_tile(raw), 9, mtime=0))
        metadata = dict(metadata)
        metadata["coalesced"] = True
        writer.finalize(header, metadata)
    after = tmp.stat().st_size
    os.replace(tmp, path)
    return before, after


def _job(p: str) -> Tuple[str, int, int]:
    b, a = coalesce_pmtiles(Path(p))
    return p, b, a


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("files", nargs="+")
    ap.add_argument("-j", "--jobs", type=int, default=1)
    args = ap.parse_args()
    files = [f for f in args.files if not f.endswith(".tmp.pmtiles")]
    tb = ta = 0
    with ProcessPoolExecutor(max_workers=max(1, args.jobs)) as ex:
        for p, b, a in ex.map(_job, files):
            tb += b
            ta += a
            print(f"{Path(p).name}: {b / 1e6:.2f} -> {a / 1e6:.2f} MB", flush=True)
    print(f"TOTAL {tb / 1e6:.1f} -> {ta / 1e6:.1f} MB ({100 * (1 - ta / max(tb, 1)):.1f}% smaller)")


if __name__ == "__main__":
    sys.exit(main())
