#!/usr/bin/env python3
"""Write public/data/features.json: which optional features each city really has.

    .venv/bin/python pipeline/feature_availability.py

A bundle/schedule only counts when its stationFingerprint equals sha256(public/data/stations/<id>.json),
i.e. it was built from the station data currently shipped for that city.

features.json: {"version":1,"generated":iso,"cities":{id:{analysis,districts,districtSource,schedules,
scheduleModes,scheduleSource,notes}}}
"""
from __future__ import annotations

import datetime
import gzip
import hashlib
import json
import sys
from pathlib import Path
from typing import Any, Dict, Optional

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / 'public' / 'data'
sys.path.insert(0, str(Path(__file__).resolve().parent))


def _bundle_header(path: Path) -> Optional[Dict[str, Any]]:
    if path.name.endswith('.bin.gz'):
        import struct
        with gzip.open(path, 'rb') as f:
            head = f.read(8)
            if head[:4] != b'TRA2':
                return None
            return json.loads(f.read(struct.unpack('<I', head[4:8])[0]).decode('utf-8'))
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        return json.load(f)


def city_features(cid: str, data_dir: Path = DATA) -> Dict[str, Any]:
    notes = []
    stations_path = data_dir / 'stations' / f'{cid}.json'
    fingerprint = hashlib.sha256(stations_path.read_bytes()).hexdigest() if stations_path.exists() else None
    out: Dict[str, Any] = {'analysis': False, 'districts': False, 'districtSource': None, 'schedules': False,
                           'scheduleModes': [], 'scheduleSource': None, 'notes': notes}
    if fingerprint is None:
        notes.append('station data missing')
        return out
    # analysis bundle (v2 preferred)
    manifest_path = data_dir / 'analysis' / 'manifest.json'
    listed = set(json.loads(manifest_path.read_text()).get('cities', [])) if manifest_path.exists() else set()
    bundle = next((p for p in (data_dir / 'analysis' / f'{cid}.bin.gz', data_dir / 'analysis' / f'{cid}.json.gz') if p.exists()), None)
    if bundle is not None:
        header = _bundle_header(bundle)
        if cid not in listed:
            notes.append('analysis bundle exists but is not listed in the manifest')
        elif not header or header.get('stationFingerprint') != fingerprint:
            notes.append('analysis bundle is stale (station fingerprint mismatch)')
        else:
            out['analysis'] = True
            if header.get('districtsAvailable'):
                out['districts'] = True
                out['districtSource'] = header.get('districtSource')
            elif header.get('districtUnavailableReason'):
                notes.append('districts unavailable: ' + header['districtUnavailableReason'])
    # schedules
    sched_path = data_dir / 'schedules' / f'{cid}.json'
    if sched_path.exists():
        sched = json.loads(sched_path.read_text())
        if sched.get('stationFingerprint') != fingerprint:
            notes.append('schedule file is stale (station fingerprint mismatch)')
        else:
            rows = json.loads(stations_path.read_text())
            mode_of = {int(r[0]): r[1] for r in rows}
            matched = sched.get('matchedStationIds', [])
            modes = sorted({mode_of[int(i)] for i in matched if int(i) in mode_of})
            if modes:
                out['schedules'] = True
                out['scheduleModes'] = modes
                out['scheduleSource'] = '; '.join(dict.fromkeys(p['name'] for p in sched.get('provenance', []) if p.get('name'))) or None
            else:
                notes.append('schedule file matches no stations')
    return out


def build_features(data_dir: Path = DATA) -> Dict[str, Any]:
    summary = json.loads((data_dir / 'summary.json').read_text())
    return {'version': 1, 'generated': datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z'),
            'cities': {cid: city_features(cid, data_dir) for cid in summary['cities']}}


def main() -> None:
    features = build_features()
    path = DATA / 'features.json'
    tmp = path.with_suffix('.json.tmp')
    tmp.write_text(json.dumps(features, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    tmp.replace(path)
    cities = features['cities'].values()
    print(f"features.json: {len(features['cities'])} cities, {sum(c['analysis'] for c in cities)} analysis, "
          f"{sum(c['districts'] for c in cities)} districts, {sum(c['schedules'] for c in cities)} schedules")


if __name__ == '__main__':
    main()
