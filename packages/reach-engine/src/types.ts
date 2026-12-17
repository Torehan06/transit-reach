/** Public types of the reach engine. Coordinates are always [lon, lat] in WGS84 degrees. */

/** Transit Reach's six modes: metro, tram/light rail, commuter rail, BRT, ferry, funicular/cable car. */
export type ModeCode = 'm' | 't' | 'c' | 'b' | 'f' | 'u';
export type Point = [number, number];

export interface Station {
  /** Stable id within the dataset version (the Transit Reach station id). */
  id: number;
  name: string;
  mode: ModeCode;
  lon: number;
  lat: number;
  /** True when inside the city boundary (false: in the 3.5 km buffer). */
  inside: boolean;
  /** Walk-graph connectors: [node, metres from the station to that node]. */
  connectors: [number, number][];
}

export interface LineModel {
  speedKmh: number;
  circuity: number;
  dwellSec: number;
  headwayMin: number;
}

export interface Line {
  id: number;
  mode: ModeCode;
  ref: string;
  name: string;
  /** Station ids in travel order. */
  stops: number[];
  /** Seconds from doors-open at stops[i] to doors-open at stops[i+1] (dwell included). */
  rideSec: number[];
  headwayMin: number;
  src: { stops: string; ride: string; headway: string };
}

export interface StationsFile {
  v: 1;
  city: string;
  stations: [number, string, ModeCode, number, number, 0 | 1, [number, number][]][];
}
export interface LinesFile {
  v: 1;
  models: Partial<Record<ModeCode, LineModel>>;
  lines: (Omit<Line, 'stops' | 'rideSec'> & { stops: number[]; rideSec: number[]; osm?: string })[];
}

/** A station that does not exist (yet), for what-if scenarios. */
export interface HypotheticalStation {
  lon: number;
  lat: number;
  mode: ModeCode;
  name?: string;
}
/** A line through existing stations (by id) and/or hypothetical stations (by index into `stations`). */
export interface HypotheticalLine {
  mode: ModeCode;
  stops: ({ station: number } | { hypothetical: number })[];
  headwayMin?: number;
  /** Cruise speed override in km/h; default is the dataset's model for the mode. */
  speedKmh?: number;
  /** Add the reverse direction as a second line (default true). */
  bidirectional?: boolean;
}
export interface Hypothetical {
  stations?: HypotheticalStation[];
  lines?: HypotheticalLine[];
  /** Ids of existing stations to treat as closed (no coverage, no boarding or alighting). */
  removeStations?: number[];
}

export interface CoverageResult {
  /** Residents whose cell is within `metres` of a selected station along the walk network. */
  population: number;
  /** Land area of those cells, km2 (cells x 0.01). */
  areaKm2: number;
  cells: number;
  totalPopulation: number;
  totalAreaKm2: number;
  /** population / totalPopulation (0 when the city has no residents). */
  populationShare: number;
  areaShare: number;
}

export interface ReachThreshold {
  minutes: number;
  population: number;
  areaKm2: number;
  cells: number;
  /** Walk-graph nodes reached within the time (indices into the city's node arrays). */
  nodes: Uint32Array;
}
export interface ReachResult {
  origin: { lon: number; lat: number; snapOffsetM: number };
  thresholds: ReachThreshold[];
  /** Earliest arrival in seconds per walk-graph node (Infinity when beyond the largest threshold). */
  seconds: Float32Array;
}

export interface ReachOptions {
  /** Modes that may be ridden. Default: every mode with at least one line. Empty: walking only. */
  modes?: ModeCode[];
  /** Default [15, 30, 45]. */
  minutes?: number[];
  /** Metres per second, default 1.34 (4.8 km/h). */
  walkSpeed?: number;
  /** Minutes added when changing vehicle (not for the first boarding). Default 3. */
  transferPenaltyMin?: number;
  /** Expected wait = headway x this. Default 0.5 (random arrival, even service). */
  waitFactor?: number;
  hypothetical?: Hypothetical;
}

export interface WalkOptions {
  /** Stop expanding beyond this many metres (default Infinity). */
  maxMetres?: number;
}
export type StationSelector = 'all' | { modes: ModeCode[] } | { ids: number[] };

export const DEFAULT_WALK_SPEED = 1.34;
export const DEFAULT_TRANSFER_PENALTY_MIN = 3;
export const DEFAULT_WAIT_FACTOR = 0.5;
export const DEFAULT_MINUTES = [15, 30, 45];
export const SNAP_MAX_M = 400;
