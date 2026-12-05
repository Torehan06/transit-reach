"""Tests for the analysis v2 codec, chain contraction and generic district selection.

Run:  .venv/bin/python -m unittest tests.test_analysis_v2   (or: .venv/bin/python -m unittest discover tests)
"""
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra
from shapely.geometry import box

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'pipeline'))
from analysis_codec import contract_graph, decode_v2, dec_varint, enc_varint, encode_v2, zigzag, unzigzag, simplify_geometry  # noqa: E402


def dist(n, u, v, w, sources):
    """Shortest paths with parallel edges resolved to the minimum (what the app's Dijkstra does)."""
    best = {}
    for a, b, x in zip(u, v, w):
        k = (min(a, b), max(a, b))
        best[k] = min(best.get(k, np.inf), float(x))
    ks = list(best)
    ua = np.array([k[0] for k in ks]); ub = np.array([k[1] for k in ks]); ww = np.array([best[k] for k in ks], dtype=np.float32)
    g = csr_matrix((np.concatenate([ww, ww]), (np.concatenate([ua, ub]), np.concatenate([ub, ua]))), shape=(n, n))
    return dijkstra(g, directed=False, indices=sources, min_only=True)


class ContractionTest(unittest.TestCase):
    def test_synthetic_chains_match_scipy(self):
        # square 0-1-2-3 with a chain 0-a-b-1, a dead-end spur 2-s-t, a loop 3-l1-l2-l3-3, a detached ring.
        edges = [(0, 4, 3.5), (4, 5, 2.25), (5, 1, 7.0), (1, 2, 10.0), (2, 3, 4.0), (3, 0, 12.5),
                 (2, 6, 1.5), (6, 7, 1.5), (3, 8, 2.0), (8, 9, 2.0), (9, 10, 2.0), (10, 3, 2.0),
                 (11, 12, 1.0), (12, 13, 1.0), (13, 11, 1.0)]
        u = np.array([e[0] for e in edges]); v = np.array([e[1] for e in edges]); w = np.array([e[2] for e in edges], dtype=np.float32)
        keep = np.zeros(14, dtype=bool); keep[0] = True
        kept, nu, nv, nw, old_to_new = contract_graph(14, u, v, w, keep, prune=False)
        # chain nodes 4,5 and spur middle 6 are gone; ring 11-13 is dropped; loop gets one midpoint
        self.assertNotIn(4, kept); self.assertNotIn(5, kept); self.assertNotIn(6, kept)
        self.assertTrue(all(x not in kept for x in (11, 12, 13)))
        self.assertEqual(int((kept == 8).sum() + (kept == 9).sum() + (kept == 10).sum()), 1)
        full = dist(14, u, v, w, [0])
        small = dist(len(kept), nu, nv, nw, [int(old_to_new[0])])
        np.testing.assert_allclose(small, full[kept], atol=1e-4)
        pair = {old_to_new[0], old_to_new[2]}
        chain = [x for a, b, x in zip(nu, nv, nw) if {a, b} == pair]
        self.assertAlmostEqual(min(chain), 22.75, places=4)

    def test_pruning_keeps_kept_to_kept_distances(self):
        rng = np.random.default_rng(11)
        for _ in range(40):
            n = 300
            u = rng.integers(0, n, 420); v = rng.integers(0, n, 420)
            w = rng.uniform(1, 100, 420).astype(np.float32)
            keep = np.zeros(n, dtype=bool); keep[rng.choice(n, 30, replace=False)] = True
            ks = np.flatnonzero(keep)
            kept, nu, nv, nw, o2n = contract_graph(n, u, v, w, keep)
            full = np.array([dist(n, u, v, w, [k])[ks] for k in ks])
            small = np.array([dist(len(kept), nu, nv, nw, [int(o2n[k])])[o2n[ks]] for k in ks])
            np.testing.assert_allclose(np.where(np.isinf(small), -1, small), np.where(np.isinf(full), -1, full), atol=1e-4)
            self.assertLessEqual(len(nu), len(contract_graph(n, u, v, w, keep, prune=False)[1]))

    def test_spur_and_keepless_component_are_pruned(self):
        # path 0-1-2 (0 and 2 kept), spur 1-3-4, separate keep-less triangle 5-6-7
        u = np.array([0, 1, 1, 3, 5, 6, 7]); v = np.array([1, 2, 3, 4, 6, 7, 5])
        w = np.ones(7, dtype=np.float32)
        keep = np.zeros(8, dtype=bool); keep[[0, 2]] = True
        kept, nu, nv, nw, _ = contract_graph(8, u, v, w, keep)
        self.assertEqual(sorted(kept.tolist()), [0, 2])
        self.assertEqual(nw.tolist(), [2.0])

    def test_random_graphs_match_scipy(self):
        rng = np.random.default_rng(7)
        for _ in range(60):
            n = int(rng.integers(6, 40))
            pairs = set()
            while len(pairs) < int(n * 1.25):
                a, b = sorted(rng.integers(0, n, 2).tolist())
                if a != b:
                    pairs.add((a, b))
            pairs = sorted(pairs)
            u = np.array([p[0] for p in pairs]); v = np.array([p[1] for p in pairs]); w = rng.uniform(0.5, 60, len(u)).astype(np.float32)
            keep = np.zeros(n, dtype=bool); keep[rng.integers(0, n, 3)] = True
            kept, nu, nv, nw, o2n = contract_graph(n, u, v, w, keep)
            src = int(np.flatnonzero(keep)[0])
            a = dist(n, u, v, w, [src])[kept]
            b = dist(len(kept), nu, nv, nw, [int(o2n[src])])
            same = np.isfinite(a) == np.isfinite(b)
            self.assertTrue(same.all())
            np.testing.assert_allclose(a[np.isfinite(a)], b[np.isfinite(b)], atol=1e-3)


class CodecTest(unittest.TestCase):
    def test_varint_roundtrip(self):
        vals = np.array([0, 1, 127, 128, 300, 16383, 16384, 2**31, 2**40 + 5], dtype=np.uint64)
        np.testing.assert_array_equal(dec_varint(enc_varint(vals), len(vals)), vals)
        signed = np.array([0, -1, 1, -300, 2**33, -2**33], dtype=np.int64)
        np.testing.assert_array_equal(unzigzag(zigzag(signed)), signed)

    def test_bundle_roundtrip(self):
        rng = np.random.default_rng(3)
        n = 200
        lon = 4.3 + rng.random(n) * 0.05; lat = 52.0 + rng.random(n) * 0.04
        eu = np.arange(n - 1); ev = np.arange(1, n)
        ew = rng.uniform(5, 400, n - 1)
        cell_node = np.concatenate([rng.integers(0, n, 30), [-1, -1]])
        cell_snap = np.where(cell_node >= 0, rng.uniform(0, 100, 32), 0.0)
        cell_pop = rng.uniform(1, 3000, 32).astype(np.float32)
        cell_district = rng.integers(0, 3, 32)
        stations = [[7, 'm', [[5, 12.5], [9, 80.0]]], [8, 't', [[199, 3.0]]]]
        districts = [{'name': 'A', 'geometry': None}, {'name': 'Unassigned', 'geometry': None}]
        raw = encode_v2({'boundary': 'x', 'stationFingerprint': 'f', 'districtsAvailable': False}, lon, lat, eu, ev, ew,
                        cell_node, cell_snap, cell_pop, cell_district, stations, districts)
        d = decode_v2(raw)
        h = d['header']
        self.assertEqual(h['counts'], {'nodes': n, 'edges': n - 1, 'cells': 32})
        # coordinates survive to 1e-6 deg: compare as a set after Hilbert reordering
        got = sorted(zip(np.round(d['lon'] * 1e6).astype(int), np.round(d['lat'] * 1e6).astype(int)))
        want = sorted(zip(np.round(lon * 1e6).astype(int), np.round(lat * 1e6).astype(int)))
        self.assertEqual(got, want)
        self.assertAlmostEqual(float(d['edge_w'].sum()), float(ew.sum()), delta=0.001 * (n - 1))
        self.assertTrue(np.all(d['edge_a'] < d['edge_b']))
        self.assertAlmostEqual(float(d['cell_pop'].sum()), float(cell_pop.astype(np.float64).sum()), places=3)
        self.assertEqual(int((d['cell_node'] < 0).sum()), 2)
        self.assertEqual(sorted(d['cell_district'].tolist()), sorted(cell_district.tolist()))
        # station connector nodes keep pointing at the same physical node
        node_xy = {(round(a * 1e6), round(b * 1e6)): i for i, (a, b) in enumerate(zip(d['lon'], d['lat']))}
        for sid, mode, conns in h['stations']:
            if sid == 7:
                want_nodes = sorted(node_xy[(round(lon[i] * 1e6), round(lat[i] * 1e6))] for i in (5, 9))
                self.assertEqual(sorted(c[0] for c in conns), want_nodes)

    def test_simplify_geometry(self):
        poly = box(4.0, 52.0, 4.01, 52.01)
        g = simplify_geometry(poly)
        self.assertEqual(g['type'], 'Polygon')
        self.assertTrue(all(len(str(c).split('.')[-1]) <= 7 for ring in g['coordinates'] for c in ring[0]))


class GenericDistrictTest(unittest.TestCase):
    def setUp(self):
        import build_analysis  # noqa: F401  (imports heavy optional deps; skip if unavailable)
        self.ba = build_analysis

    def candidates(self):
        city = box(0, 0, 10, 10)
        # level 6: two halves (only 2 units); level 8: 4 quadrants covering all; level 9: 3 tiles covering 60%
        c = [(4, 'Whole', city), (6, 'West', box(0, 0, 5, 10)), (6, 'East', box(5, 0, 10, 10))]
        c += [(8, f'Q{i}', box(5 * (i % 2), 5 * (i // 2), 5 * (i % 2) + 5, 5 * (i // 2) + 5)) for i in range(4)]
        c += [(9, f'T{i}', box(2 * i, 0, 2 * i + 2, 10)) for i in range(3)]
        return city, c

    def test_picks_shallowest_qualifying_level(self):
        city, c = self.candidates()
        rng = np.random.default_rng(1)
        lon, lat = rng.random(500) * 10, rng.random(500) * 10
        r = self.ba.select_generic_districts(c, city, lon, lat, own_level=4)
        self.assertEqual(r['level'], 8)
        self.assertEqual(len(r['units']), 4)
        self.assertGreaterEqual(r['coverage'], 0.9)

    def test_none_qualify_gives_reason(self):
        city, c = self.candidates()
        rng = np.random.default_rng(1)
        lon, lat = rng.random(500) * 10, rng.random(500) * 10
        r = self.ba.select_generic_districts(c, city, lon, lat, own_level=8)
        self.assertIsNone(r['level'])
        self.assertIn('level 9', r['reason'])  # tiles cover only ~60% of cells
        r2 = self.ba.select_generic_districts(c, city, lon, lat, own_level=9)
        self.assertIsNone(r2['level'])
        self.assertIn('no OpenStreetMap administrative subdivisions', r2['reason'])

    def test_assignment_leaves_remainder_unassigned(self):
        geoms = [box(0, 0, 5, 10)]
        idx = self.ba.assign_districts(geoms, np.array([1.0, 7.0]), np.array([1.0, 1.0]))
        self.assertEqual(idx.tolist(), [0, 1])


if __name__ == '__main__':
    unittest.main()
