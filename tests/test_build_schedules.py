import datetime as dt
import hashlib
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from pipeline.build_schedules import (Feed, active_services, build, match_stops, merge_results, qualifies,
                                      route_mode, seconds)

CAL = 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\ns,1,1,1,1,1,0,0,20261201,20261231\n'
AGENCY = 'agency_name,agency_url,agency_timezone\nA,https://example.com,Europe/Amsterdam\n'
WEEK = [dt.date(2026, 12, d) for d in range(7, 12)]
H = 3600


def hms(sec):
    return f'{sec // 3600:02d}:{sec % 3600 // 60:02d}:{sec % 60:02d}'


def make_feed(tmp, trips, stop_times, extra=None, calendar=CAL, routes='route_id,route_type\nr,1\nr2,1\n'):
    """trips: [(trip_id, route, direction or '')]; stop_times: [(trip, stop, seq, time, pickup)]."""
    tables = {
        'agency.txt': AGENCY, 'calendar.txt': calendar, 'routes.txt': routes,
        'trips.txt': 'route_id,service_id,trip_id,direction_id\n' + ''.join(f'{r},s,{t},{d}\n' for t, r, d in trips),
        'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\na,Central,52,4\nb,Other,52,4.01\nc,Third,52,4.02\n',
        'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type\n' +
                          ''.join(f'{t},{hms(s)},{hms(s)},{stop},{seq},{p}\n' for t, stop, seq, s, p in stop_times),
    }
    tables.update(extra or {})
    feed = Path(tmp) / 'feed.zip'
    with zipfile.ZipFile(feed, 'w') as z:
        for name, data in tables.items():
            z.writestr(name, data)
    return feed


def run(tmp, trips, stop_times, dates=WEEK, **kw):
    stations = Path(tmp) / 'stations.json'
    stations.write_text(json.dumps([[7, 'm', 'Central', 4, 52, 1], [8, 'm', 'Other', 4.01, 52, 1], [9, 'm', 'Third', 4.02, 52, 1]]))
    feed = make_feed(tmp, trips, stop_times, **kw)
    return build(feed, stations, dates, 8 * H, 9 * H, 900, 'Feed', 'https://example.com')


def line(trip_prefix, route, direction, first, last_, step, stops=('a', 'b')):
    """Departures at stop a every `step` seconds, then the next stop 60 s later."""
    trips, times = [], []
    t = first
    n = 0
    while t <= last_:
        tid = f'{trip_prefix}{n}'
        trips.append((tid, route, direction))
        for seq, stop in enumerate(stops, 1):
            times.append((tid, stop, seq, t + 60 * (seq - 1), 0))
        t += step
        n += 1
    return trips, times


class SchedulesTests(unittest.TestCase):
    def test_rail_route_classification(self):
        self.assertEqual(route_mode({'route_type': '2', 'route_short_name': 'Sprinter'}), 'c')
        self.assertEqual(route_mode({'route_type': '2', 'route_short_name': 'RS31'}), 'c')
        self.assertIsNone(route_mode({'route_type': '2', 'route_short_name': 'Intercity'}))
        self.assertIsNone(route_mode({'route_type': '2', 'route_short_name': ''}))
        self.assertEqual(route_mode({'route_type': '109'}), 'c')
        self.assertIsNone(route_mode({'route_type': '3'}))  # buses are never assumed to be BRT
        self.assertEqual(route_mode({'route_type': '2', 'route_short_name': 'Regional'}, True), 'c')
        self.assertEqual(route_mode({'route_type': '2', 'route_short_name': 'M1'}, r'M\d'), 'c')
        self.assertIsNone(route_mode({'route_type': '2', 'route_short_name': 'X1'}, r'M\d'))

    def test_calendar_and_exceptions(self):
        day = dt.date(2026, 12, 7)
        calendar = [{'service_id': 'regular', 'start_date': '20261201', 'end_date': '20261231', 'monday': '1'}]
        changes = [{'service_id': 'regular', 'date': '20261207', 'exception_type': '2'},
                   {'service_id': 'added', 'date': '20261207', 'exception_type': '1'}]
        self.assertEqual(active_services(calendar, changes, day), {'added'})
        self.assertEqual(active_services(calendar, [], day), {'regular'})
        self.assertEqual(active_services(calendar, [], dt.date(2026, 12, 8)), set())
        self.assertEqual(active_services(calendar, [], dt.date(2027, 1, 4)), set())

    def test_gaps_and_extended_time(self):
        self.assertEqual(seconds('25:05:00'), 90300)
        self.assertTrue(qualifies([8*3600, 8*3600+900, 8*3600+1800, 8*3600+2700, 9*3600], 8*3600, 9*3600, 900))
        self.assertFalse(qualifies([8*3600+901, 8*3600+1800, 8*3600+2700], 8*3600, 9*3600, 900))
        self.assertFalse(qualifies([8*3600, 8*3600+900, 8*3600+2700, 9*3600], 8*3600, 9*3600, 900))
        self.assertFalse(qualifies([], 8*3600, 9*3600, 900))

    def test_window_edges_count(self):
        # First departure 14 minutes after the window start and last 16 minutes before its end.
        self.assertTrue(qualifies([8*H+840, 8*H+1740, 8*H+2640, 8*H+3540 - 60], 8*H, 9*H, 900))
        self.assertFalse(qualifies([8*H + 960, 8*H + 1800, 8*H + 2700, 9*H - 60], 8*H, 9*H, 900))  # late start
        self.assertFalse(qualifies([8*H, 8*H + 900, 8*H + 1800, 8*H + 2600], 8*H, 9*H, 900))        # early finish

    def test_matching_ambiguous_distant_and_mode(self):
        stops = [{'stop_id': 's', 'stop_name': 'Central', 'stop_lon': '4', 'stop_lat': '52'}]
        stations = [[1, 'm', 'Central', 4, 52, 1], [2, 't', 'Central', 4, 52, 1],
                    [3, 'm', 'Central', 4.0001, 52, 1], [4, 'c', 'Central', 5, 52, 1]]
        self.assertEqual(match_stops(stations, stops), {'s': {'t': 2}})
        self.assertEqual(match_stops([[1, 'm', 'Central', 4, 52, 1]],
                                     [dict(stops[0], stop_name='Amsterdam, Central')]), {'s': {'m': 1}})

    def test_matching_unique_compatible_names_only(self):
        stop = {'stop_id': 's', 'stop_name': 'Utrecht, Centraal Station', 'stop_lon': '5.11', 'stop_lat': '52.09'}
        self.assertEqual(match_stops([[1, 'c', 'Utrecht Centraal', 5.11, 52.09, 1]], [stop]), {'s': {'c': 1}})
        # Two compatible stations of one mode: ambiguous, omitted.
        both = [[1, 'c', 'Utrecht Centraal', 5.11, 52.09, 1], [2, 'c', 'Centraal', 5.1101, 52.09, 1]]
        self.assertEqual(match_stops(both, [stop]), {})
        # Different name at the same spot is never guessed.
        self.assertEqual(match_stops([[1, 'c', 'Maliebaan', 5.11, 52.09, 1]], [stop]), {})

    def test_full_feed_direction_frequency_and_pickup(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            station_path = tmp / 'stations.json'
            station_path.write_text(json.dumps([[7, 'm', 'Central', 4, 52, 1], [8, 'm', 'Other', 4.001, 52, 1]]))
            feed = tmp / 'feed.zip'
            stop_times = ''.join(f'{t},{hms(s)},{hms(s)},{stop},{seq},{p}\n' for t, stop, seq, s, p in [
                ('exact', 'a', 1, 8*H, 0), ('exact', 'b', 2, 8*H + 60, 0),
                ('inexact', 'b', 1, 8*H, 0), ('inexact', 'a', 2, 8*H + 60, 0),
                ('nopick', 'b', 1, 8*H, 1), ('nopick', 'a', 2, 8*H + 60, 0),
                ('split1', 'b', 1, 8*H, 0), ('split1', 'a', 2, 8*H + 60, 0),
                ('split2', 'b', 1, 8*H + 900, 0), ('split2', 'c', 2, 8*H + 960, 0)])
            tables = {
                'agency.txt': AGENCY, 'calendar.txt': CAL, 'routes.txt': 'route_id,route_type\nr,1\n',
                'trips.txt': 'route_id,service_id,trip_id,direction_id\nr,s,exact,0\nr,s,inexact,1\nr,s,nopick,0\nr,s,split1,0\nr,s,split2,1\n',
                'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\na,Central,52,4\nb,Other,52,4.001\nc,Far,52,4.5\n',
                'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type\n' + stop_times,
                'frequencies.txt': 'trip_id,start_time,end_time,headway_secs,exact_times\nexact,08:00:00,09:01:00,900,1\ninexact,08:00:00,09:01:00,300,0\nnopick,08:00:00,09:01:00,300,1\nsplit1,08:00:00,09:01:00,1800,1\nsplit2,08:15:00,09:01:00,1800,1\n',
            }
            with zipfile.ZipFile(feed, 'w') as z:
                for name, data in tables.items():
                    z.writestr(name, data)
            data = build(feed, station_path, WEEK, 8*H, 9*H, 900, 'Feed', 'https://example.com')
            self.assertEqual(data['stationIds'], [7])
            self.assertEqual(data['matchedStationIds'], [7, 8])
            self.assertEqual(data['stationFingerprint'], hashlib.sha256(station_path.read_bytes()).hexdigest())
            self.assertEqual(data['modes'], ['m'])

    def test_directions_and_routes_are_not_pooled(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Two routes call at 'a' towards DIFFERENT next stops, each every 30 minutes, offset by 15.
            t1, s1 = line('x', 'r', '0', 8*H, 9*H, 1800, ('a', 'b'))
            t2, s2 = line('y', 'r2', '0', 8*H + 900, 9*H, 1800, ('a', 'c'))
            data = run(tmp, t1 + t2, s1 + s2)
            self.assertNotIn(7, data['stationIds'])
            self.assertNotIn(7, data['corridorStationIds'])  # different next stops: never pooled
            self.assertIn(7, data['matchedStationIds'])

    def test_corridor_link_pools_routes_to_same_next_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            t1, s1 = line('x', 'r', '0', 8*H, 9*H, 1800, ('a', 'b'))
            t2, s2 = line('y', 'r2', '0', 8*H + 900, 9*H, 1800, ('a', 'b'))
            data = run(tmp, t1 + t2, s1 + s2)
            self.assertNotIn(7, data['stationIds'])      # strict default: 30-min routes do not pool
            self.assertIn(7, data['corridorStationIds'])  # corridor rule pools them
            self.assertEqual(data['rules']['default'], 'route+direction')

    def test_opposite_directions_are_not_pooled(self):
        with tempfile.TemporaryDirectory() as tmp:
            t1, s1 = line('x', 'r', '0', 8*H, 9*H, 1800, ('a', 'b'))
            t2, s2 = line('y', 'r', '1', 8*H + 900, 9*H, 1800, ('a', 'c'))
            data = run(tmp, t1 + t2, s1 + s2)
            self.assertNotIn(7, data['stationIds'])

    def test_window_start_edge_excludes_late_first_departure(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips, times = line('x', 'r', '0', 8*H + 960, 9*H, 900)  # first at 08:16
            self.assertNotIn(7, run(tmp, trips, times)['stationIds'])

    def test_every_date_must_qualify_and_exceptions_apply(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips, times = line('x', 'r', '0', 8*H, 9*H, 900)
            exc = {'calendar_dates.txt': 'service_id,date,exception_type\ns,20261209,2\n'}
            data = run(tmp, trips, times, extra=exc)
            self.assertEqual(data['stationIds'], [])
            self.assertEqual(data['matchedStationIds'], [7])  # still known to have service on other days

    def test_calendar_dates_only_feed(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips, times = line('x', 'r', '0', 8*H, 9*H, 900)
            rows = ''.join(f's,202612{d:02d},1\n' for d in range(7, 12))
            data = run(tmp, trips, times, calendar='', extra={'calendar_dates.txt': 'service_id,date,exception_type\n' + rows,
                                                               'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'})
            self.assertIn(7, data['stationIds'])

    def test_previous_day_times_past_midnight(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Trips of the previous service day run at 32:00-33:00 (= 08:00-09:00 next day).
            trips, times = line('x', 'r', '0', 32 * H, 33 * H, 900)
            every_day = CAL.replace('s,1,1,1,1,1,0,0', 's,1,1,1,1,1,1,1')
            data = run(tmp, trips, times, calendar=every_day)
            self.assertIn(7, data['stationIds'])
            # With weekday-only service, Monday's previous day is Sunday: no trips, so Monday fails.
            self.assertNotIn(7, run(tmp, trips, times)['stationIds'])

    def test_monday_after_inactive_sunday_fails_midnight_service(self):
        with tempfile.TemporaryDirectory() as tmp:
            cal = CAL.replace('s,1,1,1,1,1,0,0', 's,0,1,1,1,1,0,0')  # no Monday service; Monday trips absent
            trips, times = line('x', 'r', '0', 32 * H, 33 * H, 900)
            stations = Path(tmp) / 'stations.json'
            stations.write_text(json.dumps([[7, 'm', 'Central', 4, 52, 1]]))
            feed = make_feed(tmp, trips, times, calendar=cal)
            data = build(feed, stations, WEEK, 8 * H, 9 * H, 900, 'F', 'u')
            self.assertEqual(data['stationIds'], [])  # Tuesday depends on Monday's service day

    def test_final_stop_and_non_pickup_excluded(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Every 15 minutes arrive at 'b' as FINAL stop: nobody boards there.
            trips, times = line('x', 'r', '0', 8*H, 9*H, 900, ('a', 'b'))
            data = run(tmp, trips, times)
            self.assertIn(7, data['stationIds'])
            self.assertNotIn(8, data['stationIds'])
            self.assertNotIn(8, data['matchedStationIds'])
            # pickup_type=1 at the origin removes boarding there.
            nopick = [(t, s, q, tm, 1 if (s == 'a') else p) for t, s, q, tm, p in times]
            self.assertNotIn(7, run(tmp, trips, nopick)['stationIds'])

    def test_missing_direction_uses_final_stop_proxy(self):
        with tempfile.TemporaryDirectory() as tmp:
            t1, s1 = line('x', 'r', '', 8*H, 9*H, 1800, ('a', 'b'))
            t2, s2 = line('y', 'r', '', 8*H + 900, 9*H, 1800, ('a', 'c'))
            self.assertNotIn(7, run(tmp, t1 + t2, s1 + s2)['stationIds'])  # different terminals: not pooled
            t3, s3 = line('z', 'r', '', 8*H, 9*H, 900, ('a', 'b'))
            self.assertIn(7, run(tmp, t3, s3)['stationIds'])

    def test_extra_windows_and_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips, times = line('x', 'r', '0', 7 * H, 9 * H, 900)
            data = run(tmp, trips, times)
            self.assertIn(7, data['stationIds'])
            self.assertEqual([(w['windowStart'], w['windowEnd']) for w in data['windows']],
                             [('07:00', '09:00'), ('09:00', '16:00'), ('16:00', '19:00')])
            self.assertIn(7, data['windows'][0]['stationIds'])
            self.assertIn(7, data['windows'][0]['corridorStationIds'])
            self.assertIn(7, data['corridorStationIds'])
            self.assertEqual(data['windows'][1]['stationIds'], [])
            self.assertEqual(data['feedValidFrom'], '2026-12-01')
            self.assertEqual(data['feedValidTo'], '2026-12-31')
            self.assertEqual(len(data['feedSha256'][0]), 64)
            self.assertGreater(data['routesEvaluated'], 0)

    def test_dates_outside_validity_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips, times = line('x', 'r', '0', 8*H, 9*H, 900)
            late = [dt.date(2027, 1, d) for d in range(4, 9)]
            with self.assertRaises(ValueError):
                run(tmp, trips, times, dates=late)

    def test_auto_week_selection_skips_holiday_week(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips, times = line('x', 'r', '0', 8*H, 9*H, 900)
            exc = {'calendar_dates.txt': 'service_id,date,exception_type\n' +
                   ''.join(f's,202612{d:02d},2\n' for d in range(7, 12))}
            feed = Feed(make_feed(tmp, trips, times, extra=exc))
            weeks = feed.acceptable_weeks(dt.date(2026, 12, 5))
            self.assertNotIn(dt.date(2026, 12, 7), weeks)
            self.assertIn(dt.date(2026, 12, 14), weeks)
            feed.close()

    def test_merge_is_union_across_feeds(self):
        a = {'frequent': [[1], [1]], 'corridor': [[1, 2], [1]], 'matched': [1, 2], 'routes': 2}
        b = {'frequent': [[3], []], 'corridor': [[3], []], 'matched': [3], 'routes': 1}
        merged = merge_results([a, b])
        self.assertEqual(merged['frequent'], [[1, 3], [1]])
        self.assertEqual(merged['corridor'], [[1, 2, 3], [1]])
        self.assertEqual(merged['matched'], [1, 2, 3])
        self.assertEqual(merged['routes'], 3)


if __name__ == '__main__':
    unittest.main()
