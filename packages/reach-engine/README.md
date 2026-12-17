# reach-engine

One dependency-free ES module (`dist/reach-engine.js`) plus type declarations (`dist/types/index.d.ts`) that
reads the per-city reach dataset ([`docs/reach-data.md`](../../docs/reach-data.md)) and answers:

| call | answers |
|---|---|
| `loadCity(baseUrl, cityId, opts?)` | fetch `manifest.json`, `stations.json`, `lines.json`, `walk.bin`, `pop.bin`, verify sha256 against the manifest (and optionally a pinned manifest hash), return a `ReachCity` |
| `parseCity({ id, stations, lines, walk, pop })` | same from bytes already in memory (tests, Node, workers) |
| `city.walkFrom(points, { maxMetres? })` | multi-source Dijkstra on the walk graph: metres from the nearest point to every node |
| `city.coverage(selector = 'all', metres = 800, hypothetical?)` | residents and land area within a network walk of the selected stations: Transit Reach's headline number |
| `city.reachFrom(point, { modes, minutes: [15, 30, 45], walkSpeed, transferPenaltyMin, waitFactor, hypothetical })` | walk + ride + transfer + walk reach: area (km2), residents and node set per threshold, plus the arrival time at every node |
| `city.snap(point)` | nearest street segment (`EdgeSnap`) or `null` when none within 400 m |

`selector` is `'all'`, `{ modes: ['m', 't'] }` or `{ ids: [stationId, ...] }`. Points are `[lon, lat]`.

```ts
import { loadCity } from './reach-engine.js';
const city = await loadCity('https://torehan06.github.io/neighborhood-atlas/reach/v1', 'amsterdam');
const c = city.coverage({ modes: ['m', 't'] }, 800);          // { population, areaKm2, populationShare, ... }
const r = city.reachFrom([4.9, 52.37], { minutes: [15, 30, 45] });
r.thresholds.map(t => [t.minutes, t.population, t.areaKm2]);
```

## What-if

`hypothetical` (accepted by `coverage` and `reachFrom`) adds stations (`{ lon, lat, mode }`), lines through
existing and/or new stations (`{ mode, stops: [{ station: id } | { hypothetical: index }], headwayMin?, speedKmh? }`,
both directions unless `bidirectional: false`) and closes existing stations (`removeStations: [id]`). A new station
is attached to the nearest street segment within 400 m (to both ends of that segment, offset along it); a station
with no street that close is ignored. Ride times of a new line use the dataset's model for the mode
(`lines.json -> models`): `round(straight-line metres x circuity / speed + dwell)`.

## Assumptions (the whole list)

* Walking: flat 1.34 m/s (4.8 km/h) on the street graph, no slopes, no crossing delays, every street the
  Transit Reach walking network allows (see the spec). The walk from the origin to the first street (at most
  400 m) is straight-line.
* Coverage: a cell counts when `snap distance + network distance <= metres`, the exact definition of the
  published Transit Reach curves. Population and area come from GHSL cells whose centre is inside the city
  boundary; cells are 0.01 km2.
* Boarding: walk to the station along its connectors, then wait `headway x waitFactor` (0.5: random arrival,
  evenly spaced service). Riding: `rideSec` per hop from `lines.json`. Getting off: walk from the station along its
  connectors. Every boarding after having ridden (and every transfer inside a station) adds
  `transferPenaltyMin` (3). The penalty cannot be dodged by walking out of a station and back in.
* The first boarding has no penalty. Boarding a line at its last stop is not considered.
* Headways and ride times are whatever `lines.json` says, with the provenance in each line's `src`
  (model unless stated). Do not present time-based reach as a timetable result.
* Deterministic: no randomness, no time of day; same files and options give bit-identical results.
* Limits: a node's arrival time is stored as `Float32` seconds (about 0.1 s precision at 45 min).

## Build and test

```
npm run build:engine                      # dist/reach-engine.js (+ .map) and dist/types/*.d.ts
node --test packages/reach-engine/tests/  # or npm test at the repository root
```

Performance: a 160,000-node grid city answers `reachFrom` (45 min) in tens of milliseconds in Node 22; the largest
real city graphs are of the same order. Run it in a Web Worker anyway, parsing included.
