#!/usr/bin/env python3
"""Build conservative weekday station headways from explicitly dated GTFS zips.

Example: python pipeline/build_schedules.py feed.zip --city amsterdam \
  --dates 2026-12-07,2026-12-08,2026-12-09,2026-12-10,2026-12-11 \
  --name 'Operator GTFS' --url 'https://example.org/feed.zip'

Rules (all must hold for a station to be listed as frequent in a window):
  * Departures are grouped per (station, date, route, direction). A group
    qualifies when its largest gap, INCLUDING the window edges (window start to
    first departure, last departure to window end), is at most the limit.
  * stationIds (default rule): a station qualifies when at least one single
    (route, direction) group qualifies on EVERY selected date (not necessarily
    the same group every day). Routes are never pooled.
  * corridorStationIds (separate, opt-in figure): additionally pools all routes
    of the same mode leaving the station towards the same next stop (by
    normalized stop name); it is a superset of stationIds.
  * calendar.txt and calendar_dates.txt are honoured; times past 24:00:00 are
    placed on the following calendar day (trips from the previous service day).
  * Calls with pickup_type other than 0, the final stop of a trip, calls with
    no departure/arrival time, and frequency entries without exact_times=1 are
    excluded. Untimed (interpolated) stops are not interpolated.
  * Direction is direction_id when present; otherwise the trip's final stop is
    used as a conservative direction proxy.
  * Stops match stations only by mode + normalized name + <=150 m, and only
    when exactly one station of that mode matches; ambiguity is omitted.
  * Ordinary bus routes are never assumed to be BRT.
"""
import argparse
import csv
import datetime as dt
import difflib
import hashlib
import io
import json
import math
import os
import re
import sys
import tempfile
import unicodedata
import zipfile
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# Bus is deliberately excluded: ordinary GTFS buses do not establish BRT.
ROUTE_MODES = {0: 't', 1: 'm', 4: 'f', 5: 'u', 6: 'u', 7: 'u',
               900: 't', 901: 't', 902: 't', 903: 't', 904: 't', 905: 't', 906: 't',
               109: 'c', 400: 'm', 401: 'm', 402: 'm', 403: 'm', 404: 'm',
               1000: 'f', 1200: 'f', 1300: 'u', 1400: 'u'}
LOCAL_RAIL = re.compile(r'(?:Sprinter|Stoptrein|S\d+|RS\d+|RB\d+)', re.I)

# Standard window plus additional weekday windows recorded under "windows".
PRIMARY_WINDOW = (8 * 3600, 9 * 3600)
EXTRA_WINDOWS = ((7 * 3600, 9 * 3600), (9 * 3600, 16 * 3600), (16 * 3600, 19 * 3600))
HEADWAY_SECONDS = 900
LINK = '\0link'  # route slot marking pooled corridor-link groups
GENERIC_WORDS = {'station', 'stop', 'stn', 'metro', 'tram', 'halte', 'bahnhof', 'bf', 'hbf', 'estacion',
                 'estacao', 'gare', 'stazione', 'platform', 'perron', 'peron', 'rail', 'train'}


def route_mode(row, rail_commuter=False):
    """Map a routes.txt row to one of our station mode letters, or None.

    rail_commuter: True accepts every GTFS type-2 route as commuter rail (for
    feeds known to contain only local/commuter operators); a string is used
    as a regex over route_short_name; False (default) accepts only recognisable
    Dutch/local labels because generic rail also carries intercity services.
    """
    try:
        kind = int(row['route_type'])
    except (KeyError, ValueError, TypeError):
        return None
    if kind == 2:
        label = (row.get('route_short_name') or '').strip()
        if rail_commuter is True:
            return 'c'
        if isinstance(rail_commuter, str) and rail_commuter:
            return 'c' if re.fullmatch(rail_commuter, label, re.I) else None
        return 'c' if LOCAL_RAIL.fullmatch(label) else None
    return ROUTE_MODES.get(kind)


def read_table(z, name, required=True):
    try:
        member = next(n for n in z.namelist() if n.rsplit('/', 1)[-1].lower() == name)
    except StopIteration:
        if required:
            raise ValueError(f'Missing GTFS {name}')
        return iter(())
    reader = csv.DictReader(io.TextIOWrapper(z.open(member), encoding='utf-8-sig', newline=''))
    if reader.fieldnames:
        reader.fieldnames = [h.strip() for h in reader.fieldnames]  # some feeds pad headers
    return reader


def read_rows(z, name):
    """Fast tuple reader: returns (header index dict, row iterator)."""
    member = next(n for n in z.namelist() if n.rsplit('/', 1)[-1].lower() == name)
    reader = csv.reader(io.TextIOWrapper(z.open(member), encoding='utf-8-sig', newline=''))
    header = [h.strip() for h in next(reader)]
    return {h: i for i, h in enumerate(header)}, reader


def seconds(value):
    parts = value.strip().split(':')
    if len(parts) != 3:
        raise ValueError(f'Invalid GTFS time: {value}')
    h, m, s = map(int, parts)
    if h < 0 or not 0 <= m < 60 or not 0 <= s < 60:
        raise ValueError(f'Invalid GTFS time: {value}')
    return h * 3600 + m * 60 + s


def active_services(calendar, exceptions, date):
    key = date.strftime('%Y%m%d')
    weekday = date.strftime('%A').lower()
    active = {r['service_id'] for r in calendar
              if r['start_date'] <= key <= r['end_date'] and r.get(weekday) == '1'}
    for r in exceptions:
        if r['date'] == key:
            if r['exception_type'] == '1':
                active.add(r['service_id'])
            elif r['exception_type'] == '2':
                active.discard(r['service_id'])
    return active


def normalize_name(name):
    name = unicodedata.normalize('NFKD', name.casefold())
    name = ''.join(c for c in name if not unicodedata.combining(c))
    return ' '.join(re.findall(r'\w+', name))


def distance_m(lon1, lat1, lon2, lat2):
    x = math.radians(lon2 - lon1) * math.cos(math.radians((lat1 + lat2) / 2))
    y = math.radians(lat2 - lat1)
    return math.hypot(x, y) * 6371000


def _tokens(norm):
    return {t for t in norm.split() if t not in GENERIC_WORDS}


def names_compatible(a, b):
    """Looser unique-name test used only when no exact name matched nearby."""
    ta, tb = _tokens(a), _tokens(b)
    if not ta or not tb:
        return False
    if ta == tb:
        return True
    small, big = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    if small < big and any(len(t) >= 4 for t in small):
        return True
    return difflib.SequenceMatcher(None, a, b).ratio() >= 0.9


def match_stops(stations, stops, max_distance=150):
    """Match GTFS stops to stations by mode, name and distance.

    Tier 1 requires an identical normalized name (also after stripping a
    leading "Municipality," prefix). Tier 2 (only when a mode has no tier-1
    candidate) allows compatible names. For each mode exactly one candidate
    must remain; ambiguity is left unmatched.
    """
    grid = defaultdict(list)
    cell = 0.003
    for s in stations:
        grid[(int(s[3] // cell), int(s[4] // cell))].append((s, normalize_name(s[2])))
    matches = {}
    for stop in stops:
        try:
            lon, lat = float(stop['stop_lon']), float(stop['stop_lat'])
        except (KeyError, ValueError, TypeError):
            continue
        raw = stop.get('stop_name', '') or ''
        variants = {normalize_name(raw), normalize_name(raw.split(',', 1)[-1].strip())} - {''}
        cx, cy = int(lon // cell), int(lat // cell)
        near = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for s, norm in grid.get((cx + dx, cy + dy), ()):
                    if distance_m(lon, lat, s[3], s[4]) <= max_distance:
                        near.append((s, norm))
        if not near:
            continue
        exact = defaultdict(list)
        for s, norm in near:
            if norm in variants:
                exact[s[1]].append(s[0])
        loose = defaultdict(list)
        for s, norm in near:
            if s[1] not in exact and any(names_compatible(v, norm) for v in variants):
                loose[s[1]].append(s[0])
        unique = {}
        for source in (exact, loose):
            for mode, ids in source.items():
                if len(ids) == 1:
                    unique[mode] = ids[0]
                else:
                    unique.pop(mode, None)
        if unique:
            matches[stop['stop_id']] = unique
    return matches


def qualifies(times, start, end, limit):
    inside = sorted(set(t for t in times if start <= t <= end))
    if not inside:
        return False
    points = [start, *inside, end]
    return max(b - a for a, b in zip(points, points[1:])) <= limit


def format_time(value):
    return f'{value // 3600:02d}:{value % 3600 // 60:02d}'


def write_json_atomic(output, data):
    output.parent.mkdir(parents=True, exist_ok=True)
    name = None
    try:
        with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=output.parent, delete=False) as stream:
            name = stream.name
            json.dump(data, stream, ensure_ascii=False, separators=(',', ':'))
            stream.write('\n')
        os.replace(name, output)
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


def file_sha256(path):
    with Path(path).open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


class Feed:
    """A GTFS zip, loaded without stop_times (which are scanned in evaluate())."""

    def __init__(self, path, rail_commuter=False, timezone=None):
        self.path = Path(path)
        self.sha256 = file_sha256(self.path)
        self.z = zipfile.ZipFile(self.path)
        z = self.z
        info = list(read_table(z, 'feed_info.txt', False))
        self.info = info[0] if info else {}
        agency = list(read_table(z, 'agency.txt'))
        zones = {a.get('agency_timezone', '').strip() for a in agency} - {''}
        if timezone:
            if zones and timezone not in zones:
                raise ValueError(f'Configured timezone {timezone} not in feed agencies {sorted(zones)}')
            self.timezone = timezone
        elif len(zones) == 1:
            self.timezone = next(iter(zones))
        else:
            raise ValueError('Expected one explicit agency timezone')
        # Some feeds pad values with spaces; strip them so dates and ids compare correctly.
        self.calendar = [{k: (v or '').strip() for k, v in r.items() if k} for r in read_table(z, 'calendar.txt', False)]
        self.exceptions = [{k: (v or '').strip() for k, v in r.items() if k} for r in read_table(z, 'calendar_dates.txt', False)]
        if not self.calendar and not self.exceptions:
            raise ValueError('Feed has no service calendar')
        self.routes = {}
        for r in read_table(z, 'routes.txt'):
            mode = route_mode(r, rail_commuter)
            if mode:
                self.routes[r['route_id']] = mode
        self.trips = {}  # trip_id -> (route, direction or None, service, mode)
        for r in read_table(z, 'trips.txt'):
            route = r.get('route_id')
            if route in self.routes:
                direction = r.get('direction_id')
                self.trips[r['trip_id']] = (route, direction if direction in ('0', '1') else None,
                                            r.get('service_id'), self.routes[route])
        self.trips_by_service = defaultdict(int)
        for _, _, service, _ in self.trips.values():
            self.trips_by_service[service] += 1
        self.stops = list(read_table(z, 'stops.txt'))
        # Normalized place name per stop, used to identify the next stop of a link.
        self.stop_names = {s['stop_id']: normalize_name((s.get('stop_name') or '').split(',')[-1])
                           for s in self.stops}
        self.frequencies = defaultdict(list)
        for r in read_table(z, 'frequencies.txt', False):
            if r['trip_id'] in self.trips:
                self.frequencies[r['trip_id']].append(r)
        self.valid_from, self.valid_to = self._validity()

    def _validity(self):
        starts = [self.info.get('feed_start_date', '')] if self.info.get('feed_start_date') else []
        ends = [self.info.get('feed_end_date', '')] if self.info.get('feed_end_date') else []
        if not starts:
            starts = [r['start_date'] for r in self.calendar] + [r['date'] for r in self.exceptions]
        if not ends:
            ends = [r['end_date'] for r in self.calendar] + [r['date'] for r in self.exceptions]
        if not starts or not ends:
            raise ValueError('Cannot determine feed validity')
        return dt.datetime.strptime(min(starts), '%Y%m%d').date(), dt.datetime.strptime(max(ends), '%Y%m%d').date()

    def close(self):
        self.z.close()

    def day_trip_count(self, date):
        return sum(self.trips_by_service[s] for s in active_services(self.calendar, self.exceptions, date))

    def acceptable_weeks(self, today, horizon=12):
        """Mondays whose Mon-Fri fall inside the feed validity and look like ordinary service (>=85% of the median day).
        Future weeks come first (nearest first), then recent past weeks."""
        first_monday = today + dt.timedelta(days=(7 - today.weekday()) % 7 or 7)
        future = [first_monday + dt.timedelta(weeks=i) for i in range(horizon)]
        past = [first_monday - dt.timedelta(weeks=i) for i in range(1, 5)]
        weeks = []
        for monday in future + past:
            days = [monday + dt.timedelta(days=i) for i in range(5)]
            if monday < self.valid_from or days[-1] > self.valid_to:
                continue
            counts = [self.day_trip_count(d) for d in days]
            weeks.append((monday, counts))
        pool = sorted(c for _, cs in weeks for c in cs if c)
        if not pool:
            return []
        median = pool[len(pool) // 2]
        good = [m for m, cs in weeks if all(c >= 0.85 * median for c in cs)]
        return good

    def provenance(self, name, url, license_=None):
        entry = {'name': name, 'url': url, 'sha256': self.sha256,
                 'feedVersion': self.info.get('feed_version', ''),
                 'feedStartDate': self.info.get('feed_start_date', '') or self.valid_from.strftime('%Y%m%d'),
                 'feedEndDate': self.info.get('feed_end_date', '') or self.valid_to.strftime('%Y%m%d')}
        if license_:
            entry['license'] = license_
        return entry

    def evaluate(self, jobs, windows=None, limit=HEADWAY_SECONDS):
        """jobs: {key: (stations, dates)}. Returns {key: result dict}.

        windows: list of (start, end) seconds; the first is the primary one.
        The stop_times table is scanned once for all jobs.
        """
        windows = list(windows or [PRIMARY_WINDOW, *EXTRA_WINDOWS])
        lo, hi = min(w[0] for w in windows), max(w[1] for w in windows)
        job_state = {}
        all_services = set()
        for key, (stations, dates) in jobs.items():
            for d in dates:
                if d < self.valid_from or d > self.valid_to:
                    raise ValueError(f'{key}: selected dates outside feed validity')
            days = sorted(set(dates + [d - dt.timedelta(days=1) for d in dates]))
            services = {d: active_services(self.calendar, self.exceptions, d) for d in days}
            all_services |= set().union(*services.values())
            job_state[key] = (dates, services, match_stops(stations, self.stops))
        trips = {t: v for t, v in self.trips.items() if v[2] in all_services}
        wanted_stops = set()
        for _, _, matches in job_state.values():
            wanted_stops |= set(matches)
        last = {}    # trip -> (seq, stop_id)
        first = {}   # frequency trip -> (seq, time)
        calls = []   # (trip, stop_id, seq, time, call index)
        pending = {}  # trip -> call indexes still waiting for their next stop
        next_stop = {}  # call index -> stop_id of the following call in the trip
        unsorted = set()  # trips whose rows are not in stop_sequence order
        if wanted_stops:
            idx, rows = read_rows(self.z, 'stop_times.txt')
            i_trip, i_stop, i_seq = idx['trip_id'], idx['stop_id'], idx['stop_sequence']
            i_dep, i_arr, i_pick = idx.get('departure_time'), idx.get('arrival_time'), idx.get('pickup_type')
            freq = self.frequencies
            for row in rows:
                if len(row) <= i_seq:
                    continue
                trip = row[i_trip]
                if trip not in trips:
                    continue
                seq = int(row[i_seq])
                stop = row[i_stop]
                prev = last.get(trip)
                if prev is None or seq > prev[0]:
                    last[trip] = (seq, stop)
                    waiting = pending.pop(trip, None)
                    if waiting and trip not in unsorted:
                        for ci in waiting:
                            next_stop[ci] = stop
                else:
                    unsorted.add(trip)
                    pending.pop(trip, None)
                time = (row[i_dep] if i_dep is not None and i_dep < len(row) else '') or \
                       (row[i_arr] if i_arr is not None and i_arr < len(row) else '')
                if not time.strip():
                    continue
                t = seconds(time)
                if trip in freq and (trip not in first or seq < first[trip][0]):
                    first[trip] = (seq, t)
                if stop in wanted_stops:
                    pick = row[i_pick] if i_pick is not None and i_pick < len(row) else ''
                    if pick in ('', '0'):
                        pending.setdefault(trip, []).append(len(calls))
                        calls.append((trip, stop, seq, t, len(calls)))
        # Departure templates per call, independent of the job.
        templates = []
        for trip, stop, seq, t, ci in calls:
            if last[trip][0] == seq:
                continue  # final stop: nobody can board here
            route, direction, service, mode = trips[trip]
            if trip in self.frequencies:
                times = []
                for f in self.frequencies[trip]:
                    if f.get('exact_times') != '1':
                        continue
                    interval = int(f['headway_secs'])
                    if interval <= 0:
                        raise ValueError('Invalid frequency headway')
                    times.extend(base + t - first[trip][1]
                                 for base in range(seconds(f['start_time']), seconds(f['end_time']), interval))
            else:
                times = [t]
            if not times:
                continue
            link = None if trip in unsorted else self.stop_names.get(next_stop.get(ci)) or None
            templates.append((stop, route, direction if direction is not None else 'T:' + last[trip][1],
                              service, mode, times, link))
        results = {}
        for key, (dates, services, matches) in job_state.items():
            departures = defaultdict(list)
            matched = set()
            groups = set()
            for stop, route, direction, service, mode, times, link in templates:
                station = matches.get(stop, {}).get(mode)
                if station is None:
                    continue
                for date in dates:
                    for day, shift in ((date, 0), (date - dt.timedelta(days=1), -86400)):
                        if service not in services[day]:
                            continue
                        if shift == 0:
                            matched.add(station)
                        for value in times:
                            value += shift
                            if lo <= value <= hi:
                                departures[(station, date, route, direction)].append(value)
                                groups.add((route, direction))
                                if link:
                                    # All routes leaving towards the same next stop.
                                    departures[(station, date, LINK, link)].append(value)
            frequent, corridor = [], []
            for start, end in windows:
                strict_days, link_days = defaultdict(set), defaultdict(set)
                for (station, date, route, direction), times in departures.items():
                    if qualifies(times, start, end, limit):
                        (link_days if route == LINK else strict_days)[station].add(date)
                # A corridor-frequent station is also corridor-frequent when its strict group qualifies.
                for st_, days in strict_days.items():
                    link_days[st_] |= days
                frequent.append(sorted(s for s, d in strict_days.items() if len(d) == len(dates)))
                corridor.append(sorted(s for s, d in link_days.items() if len(d) == len(dates)))
            results[key] = {'frequent': frequent, 'corridor': corridor, 'matched': sorted(matched), 'routes': len(groups)}
        return results


def merge_results(results):
    """Union several per-feed results ('frequent in any feed')."""
    merged = {'frequent': [], 'corridor': [], 'matched': set(), 'routes': 0}
    for r in results:
        for name in ('frequent', 'corridor'):
            for i, f in enumerate(r.get(name, r['frequent'])):
                if i >= len(merged[name]):
                    merged[name].append(set())
                merged[name][i] |= set(f)
        merged['matched'] |= set(r['matched'])
        merged['routes'] += r['routes']
    merged['frequent'] = [sorted(s) for s in merged['frequent']]
    merged['corridor'] = [sorted(s) for s in merged['corridor']]
    merged['matched'] = sorted(merged['matched'])
    return merged


def compose_output(station_bytes, stations, merged, dates, timezone, feeds, provenance, windows=None, note=None):
    """feeds: Feed objects (for validity/version); provenance: matching list of dicts."""
    windows = list(windows or [PRIMARY_WINDOW, *EXTRA_WINDOWS])
    primary = windows[0]
    mode_of = {s[0]: s[1] for s in stations}
    out = {'version': 1, 'provenance': provenance, 'timezone': timezone,
           'dates': [d.isoformat() for d in dates], 'windowStart': format_time(primary[0]),
           'windowEnd': format_time(primary[1]), 'headwayMinutes': HEADWAY_SECONDS // 60,
           'stationFingerprint': hashlib.sha256(station_bytes).hexdigest(),
           'stationIds': merged['frequent'][0], 'matchedStationIds': merged['matched'],
           'corridorStationIds': merged['corridor'][0],
           'windows': [{'windowStart': format_time(w[0]), 'windowEnd': format_time(w[1]), 'stationIds': ids,
                        'corridorStationIds': cids}
                       for w, ids, cids in zip(windows[1:], merged['frequent'][1:], merged['corridor'][1:])],
           'rules': {'default': 'route+direction',
                     'corridor': 'same-mode routes to the same next stop, pooled'},
           'routesEvaluated': merged['routes'],
           'modes': sorted({mode_of[i] for i in merged['matched'] if i in mode_of}),
           'feedVersion': [f.info.get('feed_version', '') for f in feeds],
           'feedSha256': [f.sha256 for f in feeds],
           'feedValidFrom': max(f.valid_from for f in feeds).isoformat(),
           'feedValidTo': min(f.valid_to for f in feeds).isoformat()}
    if note:
        out['serviceNote'] = note
    return out


def build(feed, station_path, dates, start, end, limit, name, url, extra_windows=EXTRA_WINDOWS,
          rail_commuter=False, timezone=None, license_=None):
    station_bytes = Path(station_path).read_bytes()
    stations = json.loads(station_bytes)
    f = Feed(feed, rail_commuter, timezone)
    try:
        windows = [(start, end), *extra_windows]
        result = f.evaluate({'city': (stations, list(dates))}, windows, limit)['city']
        merged = merge_results([result])
        return compose_output(station_bytes, stations, merged, list(dates), f.timezone, [f],
                              [f.provenance(name, url, license_)], windows)
    finally:
        f.close()


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('feed', type=Path)
    p.add_argument('--city', required=True)
    p.add_argument('--dates', required=True, help='Comma-separated explicit Monday-Friday ISO dates')
    p.add_argument('--name', required=True)
    p.add_argument('--url', required=True)
    p.add_argument('--window-start', default='08:00')
    p.add_argument('--window-end', default='09:00')
    p.add_argument('--timezone')
    p.add_argument('--rail-commuter', action='store_true', help='Treat all GTFS rail (type 2) as commuter rail')
    p.add_argument('--station-file', type=Path, help='Use a specific station JSON instead of the public city file')
    p.add_argument('--output', type=Path)
    args = p.parse_args()
    if not re.fullmatch(r'[a-z0-9-]+', args.city):
        p.error('Invalid city id')
    try:
        dates = sorted(set(dt.date.fromisoformat(d) for d in args.dates.split(',')))
        if len(dates) != 5 or {d.weekday() for d in dates} != set(range(5)):
            raise ValueError('Provide exactly one date for each weekday')
        if any(d.isocalendar()[:2] != dates[0].isocalendar()[:2] for d in dates):
            raise ValueError('Dates must belong to the same week')
        start, end = (seconds(v + ':00') for v in (args.window_start, args.window_end))
        if not 0 <= start < end <= 86400:
            raise ValueError('Window must be within one local day')
        result = build(args.feed, args.station_file or ROOT / 'public/data/stations' / (args.city + '.json'),
                       dates, start, end, HEADWAY_SECONDS, args.name, args.url,
                       rail_commuter=args.rail_commuter, timezone=args.timezone)
        output = args.output or ROOT / 'public/data/schedules' / (args.city + '.json')
        write_json_atomic(output, result)
        print(f"Wrote {output}: {len(result['stationIds'])} frequent, {len(result['matchedStationIds'])} matched")
    except (ValueError, KeyError, OSError, zipfile.BadZipFile) as exc:
        print(f'Error: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
