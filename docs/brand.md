# Shared product strip and city picker

The header strip (family mark, product switcher "Neighborhoods | Transit") and the city picker come from one small module shared with the Neighborhood Atlas. Its source and the reasoning are in `docs/brand.md` of the Atlas repository; the module is published at `https://torehan06.github.io/neighborhood-atlas/shared/brand/v1/`.

Here `src/shared/brand/brand.js` and `brand.css` are byte-identical copies, bundled by Vite. `tests/brand.test.mjs` fetches the published `v1` files from the Atlas's main branch and fails when they differ, so a change is made in the Atlas first and copied here. `src/brand.ts` connects the module to this app's data: the picker lists every city in `summary.json` (grouped by continent, then country), and the switch to the Atlas appears only for cities the Atlas has (`src/atlas-cities.json`), carrying the map position (or the neighbourhood the Atlas sent us from), language and mode.

Layout: the strip sits above `#app`; `#app` is the containing block of every fixed panel (`contain: layout`), so the existing panel offsets are measured from under the strip. The old city selects stay in the DOM, hidden, because the rest of the app reads them.
