/**
 * Which "new line" tool a city gets.
 *  - 'whatif': the what-if editor, only for cities of the shared reach dataset (index.json).
 *  - 'sketch': the older Sketch-a-line estimate (straight line x local detour), for every other city.
 * `available` is null while the dataset index is still loading.
 */
export type ScenarioKind = 'whatif' | 'sketch';

export function scenarioKind(available: ReadonlySet<string> | null, cityId: string): ScenarioKind {
  return available && available.has(cityId) ? 'whatif' : 'sketch';
}

export interface ScenarioLinks {
  wi: string | null;
  sk: string | null;
}

/** What a shared link should open in a city: 'whatif' (wi=, or an old sk= converted), 'sketch' (sk=) or nothing. */
export function linkTarget(kind: ScenarioKind, links: ScenarioLinks): 'whatif' | 'sketch' | null {
  if (kind === 'whatif') return links.wi || links.sk ? 'whatif' : null;
  return links.sk ? 'sketch' : null;
}
