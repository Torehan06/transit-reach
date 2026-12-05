#!/usr/bin/env python3
"""Download configured GTFS feeds and build frequent-service schedules per city.

Reads pipeline/gtfs_sources.json:
  { "<city-id>": { "feeds": [{"name", "url", "license"?, "file"?, "rail_commuter"?, "keep"?}],
                   "timezone": "Europe/Amsterdam", "dates": [5 ISO weekdays]?, "matched_by": "..." },
    "_unavailable": { "<city-id>": "reason" } }
Without "dates", the first ordinary Mon-Fri week inside every feed's validity
(on or after the next Monday) is used and recorded in the output.

Feeds are cached in cache/gtfs/<file>.zip with a <file>.meta.json sidecar
(url, sha256, size). Zips larger than --keep-max-mb are deleted after the build
unless the feed sets "keep": true. A feed shared by several cities is parsed
once. A station matches a stop per feed; a station is frequent if it is
frequent in any of the city's feeds. Ankara uses the Baskentray PDF builder
and is only rebuilt when its output fingerprint is stale.

Usage: python pipeline/build_all_schedules.py [--cities a,b] [--skip-fresh]
"""
import argparse
import datetime as dt
import hashlib
import json
import re
import subprocess
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_schedules as bs  # noqa: E402

ROOT = bs.ROOT
SOURCES = ROOT / 'pipeline/gtfs_sources.json'
CACHE = ROOT / 'cache/gtfs'
STATIONS = ROOT / 'public/data/stations'
OUT = ROOT / 'public/data/schedules'
UA = 'transit-reach-schedule-builder/1.0 (+open GTFS research)'


def slug(text):
    return re.sub(r'[^a-z0-9]+', '-', text.lower()).strip('-')[:60]


def feed_file(feed):
    return feed.get('file') or f"{slug(feed['name'])}-{hashlib.sha256(feed['url'].encode()).hexdigest()[:8]}.zip"


def head_size(url):
    try:
        req = urllib.request.Request(url, method='HEAD', headers={'User-Agent': UA})
        with urllib.request.urlopen(req, timeout=30) as r:
            return int(r.headers.get('Content-Length') or 0)
    except Exception:
        return 0


def download(feed, refresh, state):
    """Return (path, meta). Retries; verifies length and zip structure."""
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / feed_file(feed)
    meta_path = path.with_suffix('.meta.json')
    if path.exists() and not refresh:
        meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}
        sha = bs.file_sha256(path)
        if meta.get('sha256') != sha:
            meta = {'url': feed['url'], 'sha256': sha, 'size': path.stat().st_size,
                    'fetched': dt.datetime.fromtimestamp(path.stat().st_mtime).isoformat()}
            meta_path.write_text(json.dumps(meta, indent=1))
        return path, meta
    size = head_size(feed['url'])
    if size and size > state['max_feed_bytes']:
        raise RuntimeError(f'feed is {size / 1e6:.0f} MB, above --max-feed-mb')
    if state['downloaded'] + size > state['budget_bytes']:
        raise RuntimeError('download budget exhausted')
    last = None
    for attempt in range(3):
        tmp = path.with_suffix('.part')
        try:
            req = urllib.request.Request(feed['url'], headers={'User-Agent': UA})
            h = hashlib.sha256()
            total = 0
            with urllib.request.urlopen(req, timeout=120) as r, tmp.open('wb') as out:
                expected = int(r.headers.get('Content-Length') or 0)
                while chunk := r.read(1 << 20):
                    out.write(chunk)
                    h.update(chunk)
                    total += len(chunk)
                    if total > state['max_feed_bytes']:
                        raise RuntimeError('download exceeded --max-feed-mb')
            if expected and total != expected:
                raise IOError(f'truncated download {total}/{expected}')
            with zipfile.ZipFile(tmp) as z:
                names = {n.rsplit('/', 1)[-1].lower() for n in z.namelist()}
                if 'stops.txt' not in names or 'stop_times.txt' not in names:
                    raise ValueError('not a GTFS zip (missing stops/stop_times)')
            tmp.replace(path)
            state['downloaded'] += total
            meta = {'url': feed['url'], 'sha256': h.hexdigest(), 'size': total,
                    'fetched': dt.datetime.now().isoformat(timespec='seconds')}
            meta_path.write_text(json.dumps(meta, indent=1))
            return path, meta
        except Exception as exc:  # noqa: BLE001 - retry any transient failure
            last = exc
            tmp.unlink(missing_ok=True)
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f'download failed: {last}')


def is_fresh(city, station_bytes, today):
    out = OUT / f'{city}.json'
    if not out.exists():
        return False
    try:
        data = json.loads(out.read_text())
    except ValueError:
        return False
    if data.get('stationFingerprint') != hashlib.sha256(station_bytes).hexdigest():
        return False
    valid_to = data.get('feedValidTo')
    return not (valid_to and dt.date.fromisoformat(valid_to) < today)


def run_baskentray(city, station_bytes):
    out = OUT / f'{city}.json'
    pdfs = [CACHE / 'tcdd-sincan-kayas-2025.pdf', CACHE / 'tcdd-kayas-sincan-2025.pdf']
    old = json.loads(out.read_text()) if out.exists() else {}
    dates = old.get('dates')
    if not dates or not all(p.exists() for p in pdfs):
        return 'stale: Baskentray PDFs or dates missing'
    cmd = [sys.executable, str(ROOT / 'pipeline/build_baskentray_schedules.py'), *map(str, pdfs),
           '--dates', ','.join(dates), '--station-file', str(STATIONS / f'{city}.json'), '--output', str(out)]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode:
        return 'stale: Baskentray rebuild failed: ' + (res.stderr.strip().splitlines() or ['?'])[-1]
    return 'rebuilt'


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--cities', help='Comma-separated city ids (default: all configured)')
    p.add_argument('--skip-fresh', action='store_true', help='Skip cities whose output matches the current station file')
    p.add_argument('--refresh', action='store_true', help='Re-download cached feeds')
    p.add_argument('--today', help='Override today (ISO) for date selection')
    p.add_argument('--keep-max-mb', type=int, default=100)
    p.add_argument('--max-feed-mb', type=int, default=1500)
    p.add_argument('--budget-gb', type=float, default=6.0)
    p.add_argument('--sources', type=Path, default=SOURCES)
    args = p.parse_args()
    today = dt.date.fromisoformat(args.today) if args.today else dt.date.today()
    config = json.loads(args.sources.read_text())
    cities = {k: v for k, v in config.items() if not k.startswith('_')}
    wanted = [c.strip() for c in args.cities.split(',')] if args.cities else list(cities)
    state = {'downloaded': 0, 'budget_bytes': int(args.budget_gb * 1e9), 'max_feed_bytes': args.max_feed_mb * 10 ** 6}
    rows = []

    todo = []
    for city in wanted:
        if city not in cities:
            rows.append((city, 'not configured', '', '', '', ''))
            continue
        station_path = STATIONS / f'{city}.json'
        if not station_path.exists():
            rows.append((city, 'no station file', '', '', '', ''))
            continue
        station_bytes = station_path.read_bytes()
        cfg = cities[city]
        if cfg.get('builder') == 'baskentray':
            if is_fresh(city, station_bytes, today):
                data = json.loads((OUT / f'{city}.json').read_text())
                rows.append((city, 'fresh (baskentray)', len(data['matchedStationIds']), len(data['stationIds']), 'c', 'TCDD PDF'))
            else:
                status = run_baskentray(city, station_bytes)
                data = json.loads((OUT / f'{city}.json').read_text()) if (OUT / f'{city}.json').exists() else {}
                rows.append((city, status, len(data.get('matchedStationIds', [])), len(data.get('stationIds', [])), 'c', 'TCDD PDF'))
            continue
        if args.skip_fresh and is_fresh(city, station_bytes, today):
            data = json.loads((OUT / f'{city}.json').read_text())
            rows.append((city, 'fresh (skipped)', len(data['matchedStationIds']), len(data['stationIds']),
                         ''.join(data.get('modes', [])), ', '.join(p['name'] for p in data['provenance'])[:40]))
            continue
        todo.append((city, cfg, station_bytes))

    # Download and load each needed feed once.
    needed = {}
    for city, cfg, _ in todo:
        for f in cfg['feeds']:
            needed.setdefault(feed_file(f), f)
    loaded, errors, paths, metas = {}, {}, {}, {}
    for key, f in needed.items():
        users = [c for c, cfg, _ in todo if any(feed_file(x) == key for x in cfg['feeds'])]
        try:
            paths[key], metas[key] = download(f, args.refresh, state)
            tz = next(cfg.get('timezone') for c, cfg, _ in todo if c in users)  # None: single agency zone
            loaded[key] = bs.Feed(paths[key], f.get('rail_commuter', False), tz)
            print(f'loaded {key}: valid {loaded[key].valid_from}..{loaded[key].valid_to} ({len(loaded[key].trips)} trips)', flush=True)
        except Exception as exc:  # noqa: BLE001
            errors[key] = str(exc)
            print(f'feed {key} failed: {exc}', file=sys.stderr, flush=True)

    # Choose dates per city, then evaluate each feed once for all its cities.
    plans = {}
    for city, cfg, station_bytes in todo:
        keys = [feed_file(f) for f in cfg['feeds']]
        bad = [k for k in keys if k in errors]
        if bad:
            rows.append((city, 'feed error: ' + errors[bad[0]][:60], '', '', '', ''))
            continue
        if cfg.get('dates'):
            dates = sorted(dt.date.fromisoformat(d) for d in cfg['dates'])
            if len(dates) != 5 or {d.weekday() for d in dates} != set(range(5)):
                rows.append((city, 'bad configured dates', '', '', '', ''))
                continue
        else:
            common = None
            for k in keys:
                weeks = loaded[k].acceptable_weeks(today)
                common = set(weeks) if common is None else common & set(weeks)
            if not common:
                rows.append((city, 'no valid ordinary week in feed validity', '', '', '', ''))
                continue
            monday = min(common, key=lambda d: (d < today, abs((d - today).days)))
            dates = [monday + dt.timedelta(days=i) for i in range(5)]
        plans[city] = (cfg, station_bytes, json.loads(station_bytes), dates)

    results = {}
    for key, feed in loaded.items():
        jobs = {c: (plan[2], plan[3]) for c, plan in plans.items()
                if any(feed_file(x) == key for x in plan[0]['feeds'])}
        if not jobs:
            continue
        t0 = time.time()
        try:
            for c, r in feed.evaluate(jobs).items():
                results[(c, key)] = r
        except Exception as exc:  # noqa: BLE001
            for c in jobs:
                results[(c, key)] = exc
            print(f'evaluate {key} failed: {exc}', file=sys.stderr)
        print(f'evaluated {key} for {len(jobs)} cities in {time.time() - t0:.0f}s', flush=True)

    for city, (cfg, station_bytes, stations, dates) in plans.items():
        keys = [feed_file(f) for f in cfg['feeds']]
        failed = [k for k in keys if isinstance(results.get((city, k)), Exception)]
        if failed:
            rows.append((city, f'evaluate error: {results[(city, failed[0])]}'[:70], '', '', '', ''))
            continue
        merged = bs.merge_results([results[(city, k)] for k in keys])
        feeds = [loaded[k] for k in keys]
        prov = []
        for f, k, fc in zip(feeds, keys, cfg['feeds']):
            entry = f.provenance(fc['name'], fc['url'], fc.get('license'))
            entry['sha256'] = metas[k].get('sha256', entry['sha256'])
            prov.append(entry)
        data = bs.compose_output(station_bytes, stations, merged, dates, cfg.get('timezone') or feeds[0].timezone, feeds, prov,
                                 note=cfg.get('serviceNote'))
        bs.write_json_atomic(OUT / f'{city}.json', data)
        rows.append((city, 'built', len(data['matchedStationIds']), len(data['stationIds']),
                     ''.join(data['modes']), ', '.join(f['name'] for f in cfg['feeds'])[:40]))

    for key, feed in loaded.items():
        feed.close()
        path = paths[key]
        fcfg = needed[key]
        if path.stat().st_size > args.keep_max_mb * 10 ** 6 and not fcfg.get('keep'):
            path.unlink()
            print(f'deleted {path.name} ({metas[key]["size"] / 1e6:.0f} MB > {args.keep_max_mb} MB); sha256 {metas[key]["sha256"]}')

    width = max([len(r[0]) for r in rows] + [4])
    print(f"\n{'city':<{width}}  {'status':<34} {'matched':>7} {'frequent':>8}  {'modes':<6} feeds")
    for city, status, matched, frequent, modes, feeds in rows:
        print(f'{city:<{width}}  {status:<34} {matched!s:>7} {frequent!s:>8}  {modes:<6} {feeds}')
    print(f"\nDownloaded {state['downloaded'] / 1e6:.0f} MB this run")
    return 0


if __name__ == '__main__':
    sys.exit(main())
