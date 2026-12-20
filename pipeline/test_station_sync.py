import tempfile
import unittest
from pathlib import Path
from station_sync import compare


class StationSyncTest(unittest.TestCase):
    def test_coordinate_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            a, b = Path(tmp) / 'source.json', Path(tmp) / 'atlas.json'
            a.write_text('[[0,"m","Site",29.1,41,1]]')
            b.write_bytes(a.read_bytes())
            compare(a, b)
            b.write_text('[[0,"m","Site",29.2,41,1]]')
            with self.assertRaisesRegex(ValueError, "station data differs"):
                compare(a, b)


if __name__ == "__main__":
    unittest.main()
