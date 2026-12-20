"""Stations still under construction stay out of the inventory, and shared M12 rows keep their position."""
import sys
import unittest
from pathlib import Path

import pyproj
from shapely.geometry import box

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'pipeline'))
from osm_extract import RawCandidate, _construction_station, _merge_mode_stations  # noqa: E402
from routing import MergedStation  # noqa: E402

CRS = 'EPSG:32635'
TO_WGS = pyproj.Transformer.from_crs(CRS, 'EPSG:4326', always_xy=True)
TO_UTM = pyproj.Transformer.from_crs('EPSG:4326', CRS, always_xy=True)
X0, Y0 = TO_UTM.transform(29.0, 41.0)
BOUNDARY = box(X0 - 5000, Y0 - 5000, X0 + 5000, Y0 + 5000)


def cand(dx, name, priority, routed=False, mode='m'):
    lon, lat = TO_WGS.transform(X0 + dx, Y0)
    return RawCandidate(mode=mode, x=X0 + dx, y=Y0, lon=lon, lat=lat, name=name,
                        stop_area_id=None, priority=priority, routed=routed)


def merge(candidates, sites, mode='m'):
    return _merge_mode_stations(candidates, mode, [], BOUNDARY, TO_WGS, 0, construction_sites=sites)


class ConstructionTest(unittest.TestCase):
    def test_lifecycle_tags(self):
        self.assertTrue(_construction_station({'construction:railway': 'station', 'name': 'Beşiktaş'}))
        self.assertTrue(_construction_station({'railway': 'construction', 'construction': 'station'}))
        self.assertTrue(_construction_station({'railway': 'station', 'construction': 'yes'}))
        self.assertFalse(_construction_station({'railway': 'construction', 'construction': 'subway'}))
        self.assertFalse(_construction_station({'railway': 'station', 'station': 'subway'}))

    def test_unrouted_stops_at_a_construction_site_are_dropped(self):
        stops = [cand(0, 'Beşiktaş', 2), cand(30, 'Beşiktaş', 2)]
        site = [(X0 + 10, Y0, 'Beşiktaş')]
        self.assertEqual(merge(stops, site), [])
        self.assertEqual(len(merge(stops, [])), 1)

    def test_open_evidence_keeps_the_station(self):
        site = [(X0 + 10, Y0, 'Kabataş')]
        self.assertEqual(len(merge([cand(0, 'Kabataş', 2, routed=True)], site)), 1)
        self.assertEqual(len(merge([cand(0, 'Kabataş', 3)], site)), 1)

    def test_other_names_and_far_sites_are_kept(self):
        self.assertEqual(len(merge([cand(0, 'Yıldız', 2)], [(X0 + 10, Y0, 'Beşiktaş')])), 1)
        self.assertEqual(len(merge([cand(0, 'Beşiktaş', 2)], [(X0 + 400, Y0, 'Beşiktaş')])), 1)

    def test_non_rail_modes_ignore_sites(self):
        self.assertEqual(len(merge([cand(0, 'Beşiktaş', 2, mode='b')], [(X0, Y0, 'Beşiktaş')], mode='b')), 1)


class SharedRowTest(unittest.TestCase):
    def test_shared_rows_keep_original_station_position(self):
        from m12 import SHARED, pin_shared
        crs = 'EPSG:32635'
        project = pyproj.Transformer.from_crs(4326, crs, always_xy=True).transform
        rows = []
        for i, (lon, lat) in enumerate(SHARED):
            x, y = project(lon, lat)
            cx, cy = x + 120, y + 30  # centroid pulled toward the new platforms
            rows.append(MergedStation(i, 'm', 'shared', 0, 0, cx, cy, [(x, y), (x + 240, y + 60), (cx, cy)], True))
        pin_shared(rows, crs)
        for row, (lon, lat) in zip(rows, SHARED):
            self.assertEqual((row.lon, row.lat), (round(lon, 6), round(lat, 6)))
            self.assertNotIn((row.x + 120, row.y + 30), row.access_xy)
            self.assertIn((row.x + 240, row.y + 60), row.access_xy)


if __name__ == '__main__':
    unittest.main()
