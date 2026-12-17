"""Tests for the reach dataset codec, line extraction and the coverage replay that guards every build."""
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'pipeline'))
from analysis_codec import contract_graph  # noqa: E402
from reach_codec import decode_pop, decode_walk, encode_pop, encode_walk  # noqa: E402
from reach_lines import (MODELS, StationMatcher, build_lines, extract_routes, parse_interval_minutes,  # noqa: E402
                         resolve_points, stop_members)

try:
    import osmium
except ImportError:  # pragma: no cover
    osmium = None


def grid(w, h, step=100.0, lat=50.0):
    lon, la, eu, ev = [], [], [], []
    d_lat = step / 111195.0
    d_lon = step / (np.cos(np.radians(lat)) * 111195.0)
    for y in range(h):
        for x in range(w):
            lon.append(10 + x * d_lon); la.append(lat + y * d_lat)
    for y in range(h):
        for x in range(w):
            i = y * w + x
            if x + 1 < w:
                eu.append(i); ev.append(i + 1)
            if y + 1 < h:
                eu.append(i); ev.append(i + w)
    return np.array(lon), np.array(la), np.array(eu), np.array(ev), np.full(len(eu), step)


class CodecTest(unittest.TestCase):
    def test_walk_and_pop_round_trip_after_contraction(self):
        lon, lat, eu, ev, ew = grid(12, 9)
        n = len(lon)
        keep = np.zeros(n, dtype=bool)
        keep[[0, 5, 50, 107]] = True
        kept, nu, nv, nw, o2n = contract_graph(n, eu, ev, ew.astype(np.float32), keep)
        raw, rank = encode_walk(lon[kept], lat[kept], nu, nv, nw)
        d = decode_walk(raw)
        self.assertEqual(d['n'], len(kept))
        # every kept pair of nodes keeps its exact network distance (to 1 mm)
        def dist_from(src_new, a, b, w, count):
            g = csr_matrix((np.concatenate([w, w]), (np.concatenate([a, b]), np.concatenate([b, a]))), shape=(count, count))
            return dijkstra(g, directed=False, indices=src_new)
        full = dijkstra(csr_matrix((np.tile(ew, 2), (np.concatenate([eu, ev]), np.concatenate([ev, eu]))), shape=(n, n)), directed=False, indices=[0, 50])
        stored = dist_from([rank[o2n[0]], rank[o2n[50]]], d['ea'], d['eb'], d['ew'], d['n'])
        for row, src in enumerate((0, 50)):
            for k in (0, 5, 50, 107):
                self.assertAlmostEqual(full[row][k], stored[row][rank[o2n[k]]], places=3)
        node = np.array([rank[o2n[0]], -1, rank[o2n[5]], rank[o2n[0]]])
        pop = encode_pop(node, np.array([12.34, 0, 5.0, 1.0]), np.array([10.5, 3.0, 0.0, 7.25]))
        p = decode_pop(pop)
        self.assertEqual(p['header']['cells'], 4)
        self.assertAlmostEqual(p['header']['totalPop'], 20.75)
        self.assertAlmostEqual(float(p['pop'].sum()), 20.75)
        self.assertEqual(int((p['node'] < 0).sum()), 1)
        self.assertLess(len(raw), 40 * (len(nu) + len(kept)))

    def test_coordinates_survive_quantisation(self):
        lon, lat, eu, ev, ew = grid(4, 4)
        raw, rank = encode_walk(lon, lat, eu, ev, ew)
        d = decode_walk(raw)
        self.assertTrue(np.allclose(d['lon'][rank], lon, atol=6e-7))
        self.assertTrue(np.allclose(d['lat'][rank], lat, atol=6e-7))


class IntervalTest(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(parse_interval_minutes({'interval': '10'}), 10.0)
        self.assertEqual(parse_interval_minutes({'interval': '00:07:30'}), 7.5)
        self.assertEqual(parse_interval_minutes({'headway': '12'}), 12.0)
        self.assertIsNone(parse_interval_minutes({'interval': 'every day'}))
        self.assertIsNone(parse_interval_minutes({'interval': '0'}))
        self.assertIsNone(parse_interval_minutes({'interval': '5000'}))
        self.assertIsNone(parse_interval_minutes({}))

    def test_stop_members_prefer_stop_positions(self):
        members = [('n', 1, 'stop'), ('w', 2, 'platform'), ('n', 3, 'stop_exit_only'), ('n', 4, '')]
        self.assertEqual(stop_members(members), [('n', 1), ('n', 3)])
        self.assertEqual(stop_members([('w', 2, 'platform'), ('n', 4, '')]), [('w', 2)])
        self.assertEqual(stop_members([('n', 4, '')]), [])


@unittest.skipIf(osmium is None, 'pyosmium required')
class LinesTest(unittest.TestCase):
    def test_route_relations_become_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            pbf = Path(tmp) / 'x.osm.pbf'
            w = osmium.SimpleWriter(str(pbf))
            # three stops about 1 km apart on a metro line, a platform way, and a bus route that must be ignored
            for i, (nid, lon) in enumerate([(1, 10.000), (2, 10.014), (3, 10.028), (4, 10.5)]):
                w.add_node(osmium.osm.mutable.Node(id=nid, location=(lon, 50.0), tags={'public_transport': 'stop_position'}))
            w.add_way(osmium.osm.mutable.Way(id=10, nodes=[1, 2], tags={'public_transport': 'platform'}))
            w.add_relation(osmium.osm.mutable.Relation(id=100, tags={'type': 'route', 'route': 'subway', 'ref': 'M9', 'name': 'M9 A to C', 'interval': '6'},
                                                       members=[('n', 1, 'stop'), ('n', 2, 'stop'), ('w', 10, 'platform'), ('n', 3, 'stop'), ('n', 4, 'stop')]))
            w.add_relation(osmium.osm.mutable.Relation(id=101, tags={'type': 'route', 'route': 'subway', 'ref': 'M9'},
                                                       members=[('n', 3, 'stop'), ('n', 2, 'stop'), ('n', 1, 'stop')]))
            w.add_relation(osmium.osm.mutable.Relation(id=102, tags={'type': 'route', 'route': 'bus', 'ref': '5'}, members=[('n', 1, 'stop'), ('n', 3, 'stop')]))
            # a duplicate of 100 without an interval, and a relation with only one resolvable stop
            w.add_relation(osmium.osm.mutable.Relation(id=103, tags={'type': 'route', 'route': 'subway', 'ref': 'M9'},
                                                       members=[('n', 1, 'stop'), ('n', 2, 'stop'), ('n', 3, 'stop'), ('n', 4, 'stop')]))
            w.add_relation(osmium.osm.mutable.Relation(id=104, tags={'type': 'route', 'route': 'subway', 'ref': 'X'}, members=[('n', 1, 'stop'), ('n', 4, 'stop')]))
            w.add_relation(osmium.osm.mutable.Relation(id=105, tags={'type': 'route', 'route': 'subway', 'ref': 'P'}, members=[('w', 10, 'platform')]))
            w.close()
            from osm_extract import _classify_route_relation
            routes = extract_routes(pbf, {}, _classify_route_relation)
            self.assertEqual(sorted(r.rel_id for r in routes), [100, 101, 103, 104, 105])
            points = resolve_points(pbf, routes)
            self.assertEqual(points[('n', 2)], (10.014, 50.0))
            self.assertAlmostEqual(points[('w', 10)][0], 10.007)
            # stations of mode m at the first three stops only; projection: metres east of lon 10
            k = 111195.0 * np.cos(np.radians(50.0))
            proj = lambda lon, lat: ((lon - 10) * k, (lat - 50) * 111195.0)
            sts = [SimpleNamespace(station_id=7 + i, mode='m', x=proj(lon, 50.0)[0], y=0.0, access_xy=[]) for i, lon in enumerate((10.000, 10.014, 10.028))]
            lines = build_lines(routes, points, StationMatcher(sts, proj), {s.station_id: (s.x, s.y) for s in sts})
            by_stops = {tuple(l['stops']): l for l in lines}
            self.assertEqual(set(by_stops), {(7, 8, 9), (9, 8, 7)})
            fwd = by_stops[(7, 8, 9)]
            self.assertEqual(fwd['headwayMin'], 6.0)  # the duplicate without a tag did not hide the tagged one
            self.assertEqual(fwd['src'], {'stops': 'osm-route-relation', 'ride': 'model', 'headway': 'osm-tag'})
            m = MODELS['m']
            expected = round(1000 * 1.15 / (m['speedKmh'] / 3.6) + m['dwellSec'])
            self.assertTrue(all(abs(r - expected) <= 5 for r in fwd['rideSec']), fwd['rideSec'])
            back = by_stops[(9, 8, 7)]
            self.assertEqual(back['headwayMin'], m['headwayMin'])
            self.assertEqual(back['src']['headway'], 'model-default')
            self.assertEqual([l['id'] for l in lines], [0, 1])


class ReplayTest(unittest.TestCase):
    def test_replay_matches_reference_and_catches_corruption(self):
        from build_reach_data import compare_check, replay_coverage
        lon, lat, eu, ev, ew = grid(15, 15)
        n = len(lon)
        stations = [[0, 'A', 'm', lat[0], lon[0], 1, [[0, 5.0]]], [1, 'B', 't', lat[7 * 15 + 7], lon[7 * 15 + 7], 1, [[7 * 15 + 7, 5.0]]]]
        keep = np.zeros(n, dtype=bool); keep[:] = True
        kept, nu, nv, nw, o2n = contract_graph(n, eu, ev, ew.astype(np.float32), keep)
        raw, rank = encode_walk(lon[kept], lat[kept], nu, nv, nw)
        for s in stations:
            s[6] = [[int(rank[o2n[node]]), w] for node, w in s[6]]
        cell_node = np.arange(n)
        pop = encode_pop(rank[o2n[cell_node]], np.full(n, 20.0), np.full(n, 4.0))
        walk, p = decode_walk(raw), decode_pop(pop)
        replay = replay_coverage(walk, p, stations)
        # reference: brute force Manhattan
        def ref(sts):
            pops, cells = [], []
            for d in (400, 800, 1200, 1600, 3200):
                c = 0
                for i in range(n):
                    x, y = i % 15, i // 15
                    if min(5 + 100 * (abs(x - sx) + abs(y - sy)) for sx, sy in sts) + 20 <= d:
                        c += 1
                pops.append(c * 4); cells.append(c)
            return {'population': pops, 'cells': cells}
        check = {'distancesM': [400, 800, 1200, 1600, 3200], 'byModes': {'m': ref([(0, 0)]), 't': ref([(7, 7)]), 'mt': ref([(0, 0), (7, 7)])}}
        self.assertLess(compare_check(check, replay), 1e-9)
        check['byModes']['m']['cells'][1] += 40
        with self.assertRaises(AssertionError):
            compare_check(check, replay)


class FixtureTest(unittest.TestCase):
    def test_committed_fixture_is_consistent(self):
        import hashlib
        import json
        from build_reach_data import compare_check, replay_coverage
        d = Path(__file__).resolve().parent / 'fixtures' / 'reach' / 'synth'
        manifest = json.loads((d / 'manifest.json').read_text())
        for name, meta in manifest['files'].items():
            b = (d / name).read_bytes()
            self.assertEqual(len(b), meta['bytes'], name)
            self.assertEqual(hashlib.sha256(b).hexdigest(), meta['sha256'], name)
        stations = json.loads((d / 'stations.json').read_text())['stations']
        replay = replay_coverage(decode_walk((d / 'walk.bin').read_bytes()), decode_pop((d / 'pop.bin').read_bytes()), stations)
        self.assertLess(compare_check(manifest['check'], replay), 1e-6)


if __name__ == '__main__':
    unittest.main()
