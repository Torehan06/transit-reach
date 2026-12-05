#!/usr/bin/env python3
"""Build a representative weekday 08:00-09:00 Başkentray schedule from operator PDFs.

Requires pdfplumber. Uses only the first, morning page of each direction; the
operator describes weekday 06:00-09:00 terminal departures as the peak service.
The source does not provide a dated holiday/exception calendar. `dates` are a
representative weekday week, not verified dated service.
"""
import argparse
import datetime as dt
import hashlib
import json
import re
from pathlib import Path

import pdfplumber
from build_schedules import ROOT, normalize_name, qualifies, seconds, write_json_atomic

NAMES = ('Sincan', 'Lale', 'Elvankent', 'Eryaman YHT', 'Özgüneş', 'Etimesgut',
         'Havadurağı', 'Yıldırım', 'Behiçbey', 'Motor Durağı', 'Gazi', 'Gazi Mahallesi',
         'Hipodrom', 'Ankara', 'Yenişehir', 'Kurtuluş', 'Cebeci', 'Demirlibahçe',
         'Saimekadın', 'Mamak', 'Bağderesi', 'Üreğil', 'Köstence', 'Kayaş')
PAGE_URL = 'https://www.tcddtasimacilik.gov.tr/baskentray/tr/gunluk-tren-saatleri'
PDF_URLS = (
    'https://adminapi.tcddtasimacilik.gov.tr/files/public/de1c8187-5dd7-4afa-8e7b-4a8a4263d689-SİNCAN-KAYAŞ%202025.pdf',
    'https://adminapi.tcddtasimacilik.gov.tr/files/public/d998ed15-2ca6-48a5-9b1d-47a83803d66c-KAYAŞ-SİNCAN%202025.pdf',
)


def key(name):
    return normalize_name(name).replace(' ', '').replace('ı', 'i')


def read_direction(path, expected):
    with pdfplumber.open(path) as pdf:
        text = pdf.pages[0].extract_text()
    records = {}
    for line in text.splitlines():
        times = re.findall(r'\b\d\d:\d\d\b', line)
        if not times:
            continue
        prefix = line[:line.index(times[0])].strip()
        candidates = [name for name in NAMES if key(prefix).endswith(key(name))]
        if len(candidates) != 1:
            # A longer exact name such as Gazi Mahallesi may end with another name.
            candidates = sorted(candidates, key=len, reverse=True)
            if not candidates or (len(candidates) > 1 and len(candidates[0]) == len(candidates[1])):
                raise ValueError(f'Unrecognized station row: {prefix}')
        if len(times) != 25:
            raise ValueError(f'Expected 25 morning columns for {prefix}')
        name = candidates[0]
        if name in records:
            raise ValueError(f'Duplicate station {name}')
        records[name] = [seconds(t + ':00') for t in times]
    if list(records) != list(expected):
        raise ValueError('Unexpected station order or missing row in PDF')
    # Each column is one train; use only the 06:00–09:00 terminal
    # departures explicitly described as weekday peak by the operator.
    terminal_times = records[expected[0]]
    columns = [i for i, t in enumerate(terminal_times) if 6 * 3600 <= t <= 9 * 3600]
    if len(columns) != 16 or terminal_times[:16] != list(range(21600, 32401, 720)):
        raise ValueError('Morning terminal timetable differs from documented 12-minute peak')
    return {name: [times[i] for i in columns] for name, times in records.items() if name != expected[-1]}


def build(paths, station_path, dates):
    if len(dates) != 5 or {d.weekday() for d in dates} != set(range(5)):
        raise ValueError('Supply five representative Monday-Friday dates')
    if any(d.isocalendar()[:2] != dates[0].isocalendar()[:2] for d in dates):
        raise ValueError('Dates must belong to the same week')
    if dates[0] < dt.date(2024, 12, 15):
        raise ValueError('Dates precede the published effective date')
    station_bytes = station_path.read_bytes()
    stations = json.loads(station_bytes)
    by_name = {}
    for row in stations:
        if row[1] == 'c':
            by_name.setdefault(key(row[2]), []).append(row)
    directions = [read_direction(paths[0], NAMES), read_direction(paths[1], tuple(reversed(NAMES)))]
    matched, frequent = set(), set()
    for name in NAMES:
        candidates = by_name.get(key(name), [])
        # Approximate geographic bounds of this operator line; no PDF coordinates.
        if len(candidates) != 1 or not (32.55 <= candidates[0][3] <= 33 and 39.89 <= candidates[0][4] <= 39.98):
            continue
        station = candidates[0][0]
        times = [direction[name] for direction in directions if name in direction]
        if times:
            matched.add(station)
        if any(qualifies(t, 28800, 32400, 900) for t in times):
            frequent.add(station)
    provenance = [{'name': 'TCDD Taşımacılık Başkentray weekday timetable (effective 15 Dec 2024)', 'url': PAGE_URL}]
    for path, url in zip(paths, PDF_URLS):
        provenance.append({'name': 'TCDD Başkentray direction timetable', 'url': url,
                           'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    return {'version': 1, 'provenance': provenance, 'timezone': 'Europe/Istanbul',
            'dates': [d.isoformat() for d in dates], 'windowStart': '08:00', 'windowEnd': '09:00',
            'headwayMinutes': 15, 'stationFingerprint': hashlib.sha256(station_bytes).hexdigest(),
            'serviceNote': 'Başkentray commuter rail only. Representative weekday timetable; holidays and date-specific exceptions are not verified.',
            'stationIds': sorted(frequent), 'matchedStationIds': sorted(matched)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sincan_kayas', type=Path)
    parser.add_argument('kayas_sincan', type=Path)
    parser.add_argument('--dates', required=True, help='Five representative ISO weekday dates')
    parser.add_argument('--station-file', type=Path, default=ROOT / 'public/data/stations/ankara.json')
    parser.add_argument('--output', type=Path, default=ROOT / 'public/data/schedules/ankara.json')
    args = parser.parse_args()
    dates = sorted({dt.date.fromisoformat(x) for x in args.dates.split(',')})
    data = build([args.sincan_kayas, args.kayas_sincan], args.station_file, dates)
    write_json_atomic(args.output, data)
    print(f"Wrote {args.output}: {len(data['stationIds'])} frequent, {len(data['matchedStationIds'])} matched")


if __name__ == '__main__':
    main()
