"""Deterministic synthetic reach dataset used to cross-check the Python builder and the TypeScript engine.

Generate (rewrites tests/fixtures/reach/synth/):  python tests/reach_fixture.py
The expected numbers in manifest.json["check"] are computed here from the *unencoded* graph with scipy
(the same Dijkstra as the Transit Reach pipeline), so the committed files test the codec and the engine.
"""
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'pipeline'))
from analysis_codec import contract_graph  # noqa: E402
from reach_codec import encode_pop, encode_walk  # noqa: E402
from reach_lines import MODELS  # noqa: E402
from validate_analysis import mode_node_distances  # noqa: E402

OUT = HERE / 'fixtures' / 'reach' / 'synth'
DISTANCES = [400, 800, 1200, 1600, 3200]
MODES = 'mtcbfu'


def build():
    rng = np.random.default_rng(20261217)
    W = H = 30
    step, lat0 = 110.0, 52.0
    d_lat = step / 111195.0
    d_lon = step / (np.cos(np.radians(lat0)) * 111195.0)
    lon = np.array([4.3 + (i % W) * d_lon for i in range(W * H)])
    lat = np.array([lat0 + (i // W) * d_lat for i in range(W * H)])
    eu, ev = [], []
    for y in range(H):
        for x in range(W):
            i = y * W + x
            if x + 1 < W and rng.random() > 0.15:
                eu.append(i); ev.append(i + 1)
            if y + 1 < H and rng.random() > 0.15:
                eu.append(i); ev.append(i + W)
    eu, ev = np.array(eu), np.array(ev)
    ew = np.round(step * (1 + rng.random(len(eu)) * 0.4), 3)
    n = W * H

    st_modes = ['m', 'm', 't', 't', 'c', 'm']
    st_nodes = rng.choice(n, size=len(st_modes) * 2, replace=False).reshape(-1, 2)
    stations = []
    for sid, (mode, nodes) in enumerate(zip(st_modes, st_nodes)):
        conns = [[int(nodes[0]), round(float(rng.integers(3, 40)), 3)]]
        if sid % 2 == 0:
            conns.append([int(nodes[1]), round(float(rng.integers(3, 40)), 3)])
        stations.append([sid, f'Station {sid}', mode, round(float(lat[nodes[0]]), 6), round(float(lon[nodes[0]]), 6), 1 if sid != 5 else 0, conns])

    cells_node, cells_snap, cells_pop = [], [], []
    for i in range(n):
        for _ in range(int(rng.integers(0, 3))):
            if rng.random() < 0.05:
                cells_node.append(-1); cells_snap.append(0.0)
            else:
                cells_node.append(i); cells_snap.append(round(float(rng.integers(0, 12000)) / 100, 2))
            u = rng.random()
            # GHSL stores float32 residents: zeros, a long tail of a few thousandths (the case a fixed 0.01 step got wrong), and real counts
            cells_pop.append(0.0 if u < 0.15 else float(rng.random() * 0.008) if u < 0.4 else float(rng.random() * 300))
    cells_node, cells_snap = np.array(cells_node), np.array(cells_snap)
    cells_pop = np.array(cells_pop, dtype=np.float32).astype(np.float64)

    # expected numbers from the unencoded graph (float32 Dijkstra, as the pipeline does)
    g = {'n': n, 'ea': eu, 'eb': ev, 'ew': ew, 'stations': [[s[0], s[2], s[6]] for s in stations]}
    present = sorted(set(st_modes), key=MODES.index)
    node_d = {m: mode_node_distances(g, m).astype(np.float32) for m in present}
    ok = cells_node >= 0
    by_modes = {}
    for subset in range(1, 1 << len(present)):
        picked = [m for i, m in enumerate(present) if subset >> i & 1]
        best = np.full(len(cells_node), np.inf, dtype=np.float32)
        for m in picked:
            best[ok] = np.minimum(best[ok], cells_snap[ok].astype(np.float32) + node_d[m][cells_node[ok]])
        by_modes[''.join(picked)] = {'population': [round(float(cells_pop[best <= d].sum()), 9) for d in DISTANCES],
                                     'cells': [int((best <= d).sum()) for d in DISTANCES]}

    keep = np.zeros(n, dtype=bool)
    keep[cells_node[ok]] = True
    for s in stations:
        for node, _w in s[6]:
            keep[node] = True
    kept, nu, nv, nw, o2n = contract_graph(n, eu, ev, ew.astype(np.float32), keep)
    walk, rank = encode_walk(lon[kept], lat[kept], nu, nv, nw)
    for s in stations:
        s[6] = [[int(rank[o2n[node]]), w] for node, w in s[6]]
    pop = encode_pop(np.where(ok, rank[o2n[np.where(ok, cells_node, 0)]], -1), cells_snap, cells_pop)

    def ride(a, b):
        dx = (stations[a][4] - stations[b][4]) * np.cos(np.radians(lat0)) * 111195.0
        dy = (stations[a][3] - stations[b][3]) * 111195.0
        mdl = MODELS[stations[a][2]]
        return int(round(float(np.hypot(dx, dy)) * mdl['circuity'] / (mdl['speedKmh'] / 3.6) + mdl['dwellSec']))
    lines = []
    for lid, (mode, seq, head) in enumerate([('m', [0, 1, 5], 5.0), ('m', [5, 1, 0], 5.0), ('t', [2, 3], 8.0)]):
        lines.append({'id': lid, 'mode': mode, 'ref': f'L{lid}', 'name': f'Line {lid}', 'osm': f'r{lid}', 'stops': seq,
                      'rideSec': [ride(a, b) for a, b in zip(seq, seq[1:])], 'headwayMin': head,
                      'src': {'stops': 'osm-route-relation', 'ride': 'model', 'headway': 'model-default'}})
    dump = lambda v: json.dumps(v, ensure_ascii=False, separators=(',', ':')).encode()
    files = {'stations.json': dump({'v': 1, 'city': 'synth', 'stations': stations}), 'lines.json': dump({'v': 1, 'models': MODELS, 'lines': lines}),
             'walk.bin': walk, 'pop.bin': pop}
    manifest = {'v': 1, 'dataset': 'reach', 'version': 0, 'city': 'synth', 'name': 'Synthetic', 'built': '2026-12-17',
                'files': {k: {'bytes': len(b), 'sha256': hashlib.sha256(b).hexdigest()} for k, b in files.items()},
                'check': {'distancesM': DISTANCES, 'totalPopulation': round(float(cells_pop.sum()), 9), 'totalCells': int(len(cells_pop)), 'byModes': by_modes}}
    files['manifest.json'] = dump(manifest)
    return files


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    for name, data in build().items():
        (OUT / name).write_bytes(data)
    print('wrote', OUT)
