import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./ts-loader.mjs', import.meta.url);
const C = await import('../src/scenario-choice.ts');
const M = await import('../src/whatif-model.ts');

const reach = new Set(['amsterdam', 'ankara']);

test('reach cities get the what-if editor, every other city the older sketch', () => {
  assert.equal(C.scenarioKind(reach, 'amsterdam'), 'whatif');
  assert.equal(C.scenarioKind(reach, 'delft'), 'sketch');
  assert.equal(C.scenarioKind(reach, 'kirklareli'), 'sketch');
});

test('no dataset index (offline or still loading): the sketch is the fallback', () => {
  assert.equal(C.scenarioKind(null, 'amsterdam'), 'sketch');
  assert.equal(C.scenarioKind(new Set(), 'amsterdam'), 'sketch');
});

test('links open the tool of the city they are in', () => {
  const sk = 'sk', wi = 'wi';
  assert.equal(C.linkTarget('whatif', { wi, sk: null }), 'whatif');
  assert.equal(C.linkTarget('whatif', { wi: null, sk }), 'whatif', 'old sk= link in a reach city is converted into the editor');
  assert.equal(C.linkTarget('sketch', { wi: null, sk }), 'sketch', 'old sk= link in another city opens the sketch');
  assert.equal(C.linkTarget('sketch', { wi, sk: null }), null, 'a wi= link cannot open without reach data');
  assert.equal(C.linkTarget('sketch', { wi: null, sk: null }), null);
});

test('the example sk= link of a non-reach city still decodes', () => {
  const d = M.decodeSketch('800_xn4.b58g.b4.5k');
  assert.ok(d && d.spacing === 800 && d.vertices.length === 2);
  assert.ok(d.vertices.every(([lon, lat]) => lon > 3 && lon < 6 && lat > 51 && lat < 53));
});
