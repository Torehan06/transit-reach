# Reach data: one dataset, one engine

Transit Reach and the Neighborhood Atlas both report "how many residents can walk to a station" and
"how far can you get from here in 15, 30 or 45 minutes". To make sure they never print different numbers
for the same place, both read the same versioned per-city files and run the same engine
([`packages/reach-engine`](../packages/reach-engine)).

* Dataset: `reach/v<N>/<city>/` (this document).
* Engine: `packages/reach-engine` (TypeScript, built to one dependency-free ES module plus `.d.ts`).
* Builder: [`pipeline/build_reach_data.py`](../pipeline/build_reach_data.py), run on GitHub Actions by
  [`.github/workflows/reach-data.yml`](../.github/workflows/reach-data.yml) and published as the release
  `reach-data-v<N>` (a tar of `reach/v<N>/`, `SHA256SUMS` and `index.json`).

City ids are the ids in [`cities.json`](../cities.json) (the same ids the Atlas uses where a city exists in both).

## Version policy

* A version is immutable. Any change that can change a number (new OSM extract, new GHSL release, changed
  station merging, changed walk or ride model, changed file layout) is a new version `v<N+1>` in a new
  directory and a new release tag. Old versions stay served and stay downloadable, so a link, a saved
  state or a published figure keeps meaning what it meant.
* `v1` is built from the OpenStreetMap extract of the build day (recorded in each manifest) and GHSL
  GHS-POP R2023A, epoch 2025, 100 m. Because OpenStreetMap changes daily, v1 numbers can differ slightly from
  the numbers of the older Transit Reach data release (`data-v3`) for the same city; that difference is a data
  vintage difference, not an engine difference (see "Parity with Transit Reach").
* Consumers pin a version and the sha256 of each city manifest (see "Atlas integration").

## Directory layout

```
reach/v1/
  index.json                 list of cities: id, name, bytes, manifestSha256, counts
  <city>/
    manifest.json            version, build date, sources + licences, sha256 + bytes of every file, checks
    stations.json            stable ids, names, modes, coordinates, walk connectors
    lines.json               ordered stop sequences per line and direction, ride times, headways + sources
    walk.bin                 contracted street graph (nodes, CSR adjacency, edge lengths)
    pop.bin                  GHSL 100 m cells snapped to graph nodes, with population
```

All multi-byte integers are little-endian. All files are served as-is (no content negotiation). Sizes below are
for the raw files; a gzip-capable host sends them smaller.

## `stations.json`

```json
{ "v": 1, "city": "...", "stations": [ [id, "name", "m", lat, lon, inside, [[node, metres], ...]], ... ] }
```

* `id`: integer, the station id of the Transit Reach build (index in that city's station list). It is stable
  within a dataset version and equals the id used by `public/data/stations/<city>.json` of the same build.
  A new version may renumber.
* mode: `m` metro, `t` tram / light rail, `c` commuter rail, `b` BRT, `f` ferry, `u` funicular / cable car
  (Transit Reach's six modes; one physical station served by two modes is two stations, one per mode).
* `inside`: 1 when the station is inside the city boundary, 0 when it is in the 3.5 km buffer around it
  (kept because it serves residents inside the boundary).
* connectors: the street-graph nodes the station is attached to and the walking metres from the station to
  each (platforms and entrances of a merged station give several). Distances from a station to anything are
  `min over connectors (connector metres + graph distance)`.
* lat/lon: WGS84, 6 decimals.

## `lines.json`

```json
{ "v": 1, "models": { "<mode>": { ... assumptions ... } },
  "lines": [ { "id": 0, "mode": "m", "ref": "M1", "name": "...", "osm": "r123",
               "stops": [stationId, ...], "rideSec": [secBetweenStops...],
               "headwayMin": 8,
               "src": { "stops": "osm-route-relation", "ride": "model", "headway": "model-default" } } ] }
```

One entry per directed service pattern: an OpenStreetMap route relation (one per direction in practice),
with identical stop sequences of the same mode merged. `stops` are station ids in travel order (loops repeat
the first stop). `rideSec[i]` is the time from `stops[i]` to `stops[i+1]` including the stop time at
`stops[i+1]` (running time plus `models[mode].dwellSec`); the engine adds nothing else while riding.

Every number carries its provenance in `src`; consumers must show it when they show a derived time:

| field | values | meaning |
|---|---|---|
| `src.stops` | `osm-route-relation` | order and membership from OpenStreetMap route relation members, matched to the merged station of the same mode within 200 m |
| `src.ride` | `model` | `rideSec = round(circuity x straight-line distance between the two stations / cruise speed + dwellSec)` using `models[mode]`; this is a model, not a timetable |
| `src.ride` | `gtfs` | reserved for lines whose times come from a published GTFS feed (median scheduled time between stops). **Not produced by v1** (see "Known limits") |
| `src.headway` | `osm-tag` | the relation's `interval` / `headway` tag (minutes) |
| `src.headway` | `model-default` | no data: the default of `models[mode].headwayMin`. A planning assumption for a mode, not the line's real service. |
| `src.headway` | `gtfs` | reserved, not produced by v1 |

`models[mode]` records `speedKmh`, `circuity`, `dwellSec`, `headwayMin`; the builder prints them in the manifest
so a changed assumption is visible in review.

## `walk.bin`

Street graph of the city plus a 3.5 km buffer, from OpenStreetMap, built exactly like the Transit Reach
walking network (pedestrian-accessible ways, tiny isolated components dropped, parallel edges summed like the
Transit Reach build does, edges weighted by length in metres). It is then simplified:

1. components with no populated or station-linked node, and dead-end spurs that lead nowhere that matters, are
   removed (no shortest path between kept nodes can use them);
2. every run of degree-2 nodes between two kept nodes is contracted into one edge whose weight is the exact
   sum of the run (stored to 1 mm). Kept nodes are junctions, dead ends, the snap node of every population
   cell and every station connector node.

Layout:

```
magic "TRW1" | u32 headerLen | header JSON (utf-8, space padded to a multiple of 4) | 5 streams
header: { "v":1, "nodes":N, "edges":M, "coordScale":1000000, "weightScale":1000, "bbox":[minLon,minLat,maxLon,maxLat] }
each stream: u32 byteLength + payload, LEB128 varints:
  0 lon   delta of round(lon * 1e6) in node order (nodes are sorted along a Hilbert curve)
  1 lat   delta of round(lat * 1e6)
  2 edgeA delta of the lower endpoint a (edges sorted by (a, b, w))  -> this is the CSR row structure
  3 edgeB zigzag(b - a)
  4 edgeW zigzag(round(w * 1000) - chordMm(a, b))
```

Edges are stored once (a <= b) and are undirected; the engine expands them into a symmetric CSR (row
pointers, column indices, `Float32` metres). `chordMm` is `floor(1000 * hypot(dLon * cos(latMid) * 111195,
dLat * 111195) + 0.5)` on the quantised coordinates (degrees = int / 1e6, `latMid` the mean latitude of the two
endpoints); the decoder must compute it identically. This is the same coordinate and weight scheme as the Transit
Reach analysis bundle (`TRA2`), so one codec idea serves both.

## `pop.bin`

Every GHSL GHS-POP R2023A (epoch 2025) 100 m x 100 m land cell whose centre lies inside the city boundary,
including cells with zero residents (they carry the area), snapped to the nearest node of the walk graph
within 500 m (the same snap the Transit Reach build uses). Cells beyond 500 m of any street node are kept
(`node` 0) so area and population totals match Transit Reach, but they can never be reached.
Each cell is exactly 0.01 km^2.

```
magic "TRP1" | u32 headerLen | header JSON | 3 streams
header: { "v":2, "cells":C, "cellAreaKm2":0.01, "snapScale":100, "popEncoding":"float32-byte-planes", "totalPop":P }
  0 node  delta of (node + 1), cells sorted by node; 0 = not snapped
  1 snap  snap distance in centimetres
  2 pop   residents as the float32 values GHSL publishes, as 4 little-endian byte planes of C bytes each
          (all lowest bytes, then the next bytes, ...), which compresses far better than interleaved floats
```

Population is stored losslessly. An earlier draft rounded it to 0.01 resident, which is biased: about a fifth of
the cells hold a few thousandths of a resident, and rounding them (to zero or up to 0.01) shifted a 700 000-resident
coverage count by about three residents. With the exact values the engine's sums equal the Transit Reach sums
up to the whole-resident rounding of the reference.

## `manifest.json`

```json
{ "v": 1, "dataset": "reach", "version": 1, "city": "...", "name": "...", "built": "YYYY-MM-DD",
  "counts": { "stations": 0, "lines": 0, "nodes": 0, "edges": 0, "cells": 0 },
  "totals": { "population": 0, "areaKm2": 0 },
  "sources": [ { "name": "...", "licence": "...", "url": "...", "detail": "..." } ],
  "files": { "stations.json": { "bytes": 0, "sha256": "..." }, ... },
  "check": { ...reference coverage numbers, see "Parity with Transit Reach" ... } }
```

Sources and licences recorded: OpenStreetMap contributors (ODbL 1.0, extract file name and its sha256),
GHSL GHS-POP R2023A (EC JRC, CC BY 4.0), and the line model (this repository's builder, version-stamped).

## Size

Measured sizes are in the release notes of each `reach-data-v<N>` and in `index.json` (`bytes` per city). The
budget this layout was designed against: the 29 Atlas cities must stay far below the GitHub Pages 1 GB site
limit of the Atlas site, and the whole ~258-city set must remain publishable as one Pages deployment on its own.
The table of measured sizes is kept in [reach-data-sizes.md](reach-data-sizes.md).

Serve the data once, from the Atlas site: `https://torehan06.github.io/neighborhood-atlas/reach/v1/`. Both
sites live on `torehan06.github.io`, so Transit Reach fetches it same-origin with no CORS configuration. The
base URL is a parameter everywhere (`baseUrl` of the engine's `loadCity`, `REACH_BASE_URL` in the Atlas).

## Engine contract

See [`packages/reach-engine/README.md`](../packages/reach-engine/README.md). In short:

* `walkFrom(points)` multi-source Dijkstra on the walk graph;
* `coverage(stations, metres)` residents and area within a network walk of a set of stations (800 m is the
  headline number in both products);
* `reachFrom(point, { modes, minutes: [15, 30, 45], walkSpeed })` walk + ride + transfer + walk reach;
* both accept hypothetical stations and lines for the what-if editor.

### Parity with Transit Reach

Transit Reach's published figures (`summary.json`: residents and land area within a walking distance of a
station, per set of modes) are computed in `pipeline/population.py` from the same graph, station connectors and
cell snapping that this dataset stores. Therefore `engine.coverage(modes, d)` reproduces them, and this is
checked rather than assumed:

* `manifest.check` stores, per city, the reference values produced by the Transit Reach code path
  (`process_population` curves) for every mode set and for 400, 800, 1200, 1600 and 3200 m;
* `tests/reach-parity.test.mjs` runs the TypeScript engine against a committed synthetic fixture whose
  reference values come from the same Python code, and, when `REACH_DATA_DIR` points to a built dataset, against
  every city's `manifest.check` (the `reach-data` workflow does this for every build);
* when `public/data/summary.json` is present the same test also compares it with `manifest.check` and reports every
  city whose number moved (different OpenStreetMap vintage).

Tolerance, stated exactly: weights are stored to 1 mm and snap distances to 1 cm, so a cell within 5 cm of a
distance threshold may fall on either side. The reference value must lie between the engine's value at
`distance - 5 cm` and at `distance + 5 cm` (for cells and for residents), widened for residents by
`1 + 0.015 x sqrt(cells)` to absorb the reference's rounding to whole residents and the 0.01-resident storage.
Anything else fails the build.

## Known limits (v1)

* Ride times and headways are a model unless the relation carries an `interval` tag; no GTFS is used yet.
  Time-based reach is therefore a planning estimate and must be labelled as such wherever shown. Walk-only
  numbers and 800 m coverage do not depend on it.
* OpenStreetMap route relations are incomplete in some cities: lines missing there are missing here.
  Stations still count for coverage; they just cannot be boarded in `reachFrom`.
* Population and area are counted inside the city boundary only, never in the 3.5 km buffer.
* Walking uses a flat speed (default 1.34 m/s = 4.8 km/h); no slopes, no crossing delays.

## Atlas integration (for the next worker)

1. Pin the release. In the Atlas repo add `REACH_DATA_TAG=reach-data-v1` and the expected sha256 of
   `reach-data-v1.tar` (printed in the release notes and in `SHA256SUMS`) to the deploy workflow.
2. In the Atlas build step, before uploading the Pages artifact:
   ```bash
   gh release download "$REACH_DATA_TAG" --repo Torehan06/transit-reach --pattern 'reach-data-v*.tar' --pattern SHA256SUMS --dir /tmp
   (cd /tmp && sha256sum -c SHA256SUMS)
   tar -xf /tmp/reach-data-v1.tar -C dist        # creates dist/reach/v1/...
   ```
   Keep only the cities the Atlas has (delete the other `reach/v1/<city>/` directories and drop their entries from
   `index.json`), or ship all of them if the size fits (see [reach-data-sizes.md](reach-data-sizes.md)).
3. In the browser: `import { loadCity } from './reach-engine.js'` (the single built module, copied from the
   `reach-engine` release asset or from `packages/reach-engine/dist` of the pinned Transit Reach commit) and call
   `loadCity('/neighborhood-atlas/reach/v1', cityId)` (same-origin on the Atlas, absolute URL from Transit Reach).
   Run the engine in a Web Worker; it returns plain typed arrays.
4. Replace the Atlas transit numbers by `engine.coverage(...)` / `engine.reachFrom(...)` of the same city id; label
   time-based figures with the `lines.json` provenance (`src`), and hide them for a city whose `lines` array is empty.
5. Never edit the files; to change a number, build `reach-data-v2` and move the pin.
