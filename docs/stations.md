# Station catalog, schema 1

Transit Reach owns the inventory for every ID in cities.json. The base is the
data-v4 release, SHA-256 pinned in pipeline/compare.py. Each data/stations/ID.json
is a JSON array of active rows. A versioned public/network/ID.json export takes
precedence for a migrated city. This lets a city ship without mutating a release
or changing either deployment. The first export is Istanbul.

Each row is [id, mode, name, longitude, latitude, inside]. Coordinates are WGS84
decimal degrees. IDs are zero-based array offsets in this build only. Modes m,
t, c, b, f, u represent metro, tram/light rail, commuter, BRT, ferry and
cable/funicular. Inside is 1 for a city station or 0 for a buffer station.
A complex has one row per mode, possibly with several walking connections.
The export object has schema (1), city (Transit Reach ID), stations (these rows),
and lines (additional display layers). Each line has ref, name, mode, geometry
(segments of [latitude, longitude]), and stops in route order. An open stop
has status "open", id and OSM node. Optional transfer is a display label.
A "not_yet_open" stop has node, name, lat and lon, never an active id.
Only active rows contribute to tiles, routing, counts and analysis.
public/network/stations/ID.json is the identical compact array for the analysis
fingerprint. The other active route memberships and graph connectors are in
public/reach/v2/ID, using the existing [reach schema](reach-data.md).

## Istanbul build

© [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), ODbL,
[Geofabrik Turkey](https://download.geofabrik.de/europe/turkey.html), 19 Dec 2026.
M12 uses relations 23131333/23131334 and the eleven OSM nodes in pipeline/m12.py.
Metro İstanbul [lists the nine operating stations and two exceptions](https://www.metro.istanbul/Hatlarimiz/HatDetay?hat=M12).
Yenisahra and Çarşı share metro rows with M4 and M5. Each shared row stays on
its original M4 or M5 station node, and the M12 platforms join it as walking
access points. Tütüncü Mehmet Efendi has a separate Marmaray connection. Walking uses GHSL GHS-POP 2025 and the existing
OSM street graph. See README for the toolchain.

From an empty output directory in a clean checkout, put turkey-261219.osm.pbf
in cache/pbf as turkey-latest.osm.pbf. Use the same input for every stage.

    osmium extract -b 28.20,40.75,29.58,41.40 cache/pbf/turkey-latest.osm.pbf -o cache/pbf/city_istanbul.osm.pbf
    python pipeline/build_city.py istanbul
    python pipeline/build_city.py --nres-only istanbul
    python pipeline/build_analysis.py istanbul
    python pipeline/validate_analysis.py --city istanbul
    python pipeline/build_reach_data.py --out public --version 2 istanbul
    python pipeline/build_reach_data.py --out public --version 2 --index
    python pipeline/m12.py
    python pipeline/m12_coverage.py
    cp public/data/summary*.json public/network/
    cp public/data/tiles/istanbul.pmtiles public/network/tiles/
    cp public/data/analysis/istanbul.bin.gz public/network/analysis/
    cp public/data/stations/istanbul.json public/network/stations/
    git add -f public/network/tiles/istanbul.pmtiles
    python pipeline/station_sync.py ../neighborhood-atlas --update

The controlled baseline removes M12 metro station/platform candidates within
250 m of its station nodes before merging, retaining candidates closer to the
original M4/M5 stations. Both runs keep the same street graph, entrances and
population. The UI interpolates 100 m buckets at 1,609 m. The release comparison
also includes unrelated changes in OSM since data-v4, so it is a different delta.

## Stations under construction

A station or stop tagged with a lifecycle prefix (construction:railway=station,
railway=construction with construction=station, construction=yes) is never a
row. Untagged rail stop positions and platforms within 250 m of such a node with
the same name are dropped with it unless an active route relation serves them or
an open railway=station node joins them. In Istanbul this removes metro rows at
Beşiktaş and Kabataş on the M7 extension ([Metro İstanbul](https://www.metro.istanbul/Hatlarimiz/HatDetay?hat=M7)
operates Yıldız–Mahmutbey) and at Terminal 2 on M11, whose station node is also
under construction.

## Migration

See [MIGRATION.md](../MIGRATION.md). The shared set comes from src/atlas-cities.json.
Remove a Transit Reach ID from public/network/pending.json to require its export
and graph in both repositories. Stage the matching Atlas PR under the same branch
name. Run the Atlas measurement and build steps in its docs/stations.md. Both
workflows compare against the matching branch on PRs, main otherwise, and run
daily. The mismatch test is python3 pipeline/test_station_sync.py.

### Istanbul coverage audit

These figures are all modes, city limits. Area counts 100 m land cells, including
unpopulated cells. Estimated residents are rounded after interpolation.

| Walk | Same graph without M12 | Opening day | M12 gain |
|---|---:|---:|---:|
| 800 m | 260.94 km² · 5,224,168 | 267.32 km² · 5,360,586 | 6.38 km² · 136,418 |
| 1,609 m | 560.18 km² · 10,036,335 | 569.27 km² · 10,197,032 | 9.08 km² · 160,697 |

The original data-v4 site at 1,609 m covers 561.58 km² and about 10,043,863 people.
The two site snapshots therefore differ by 7.69 km² and about 153,169 people.
