"""Population dots written for z12-max archives: the z13 tier is stored at z12 and flagged t=1."""
import json
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path

import numpy as np
import pyproj
from shapely.geometry import box

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pipeline'))

from population import MOLLWEIDE_CRS, _write_tiered_dots  # noqa: E402
from tiles_config import TILE_MAXZOOM  # noqa: E402


class TileTierTest(unittest.TestCase):
    def test_dot_tiers_fit_max_zoom(self):
        to_wgs = pyproj.Transformer.from_crs(MOLLWEIDE_CRS, 'EPSG:4326', always_xy=True)
        n = 40
        cell_mx = np.arange(n, dtype=float) * 100.0 + 2_800_000.0
        cell_my = np.full(n, 4_900_000.0)
        pop = np.full(n, 500.0)  # 20 dots per cell -> every slot of the 20-slot cycle is used
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / 'dots.geojsonseq'
            total = _write_tiered_dots(cell_mx, cell_my, pop, np.arange(n), {'m': np.full(n, 300.0)}, ['m'],
                                       box(0, 0, 1, 1), to_wgs, out)
            feats = [json.loads(line) for line in out.read_text().splitlines()]
        self.assertEqual(len(feats), total)
        self.assertTrue(all(f['tippecanoe']['maxzoom'] == TILE_MAXZOOM for f in feats))
        self.assertTrue(all(f['tippecanoe']['minzoom'] <= TILE_MAXZOOM for f in feats))
        tiers = Counter((f['tippecanoe']['minzoom'], f['properties'].get('t')) for f in feats)
        # Per 20 dots: 1 at z8, 1 at z11, 2 at z12, 16 hidden until zoom 13 (t=1).
        self.assertEqual(tiers[(8, None)] * 20, total)
        self.assertEqual(tiers[(11, None)] * 20, total)
        self.assertEqual(tiers[(12, None)] * 10, total)
        self.assertEqual(tiers[(12, 1)] * 20, total * 16)
        self.assertTrue(all(f['properties']['dm'] == 300 for f in feats))


if __name__ == '__main__':
    unittest.main()
