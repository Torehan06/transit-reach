import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pipeline'))
try:
    import build_baskentray_schedules as basken
except ModuleNotFoundError as exc:
    if exc.name != 'pdfplumber':
        raise
    basken = None


@unittest.skipIf(basken is None, 'pdfplumber is required for PDF timetable tests')
class BaskentrayTests(unittest.TestCase):
    def test_morning_columns_and_terminal_arrivals(self):
        times = [f'{m // 60:02d}:{m % 60:02d}' for m in list(range(360, 541, 12)) + list(range(555, 676, 15))]
        self.assertEqual(len(times), 25)
        text = '\n'.join(f'{name} ' + ' '.join(times) for name in basken.NAMES)
        class Page:
            def extract_text(self): return text
        class PDF:
            pages = [Page()]
            def __enter__(self): return self
            def __exit__(self, *args): pass
        with patch.object(basken.pdfplumber, 'open', return_value=PDF()):
            result = basken.read_direction(Path('synthetic.pdf'), basken.NAMES)
        self.assertEqual(len(result), 23)
        self.assertNotIn('Kayaş', result)
        self.assertEqual(len(result['Sincan']), 16)
        self.assertEqual(result['Sincan'][-1], 9 * 3600)


if __name__ == '__main__':
    unittest.main()
