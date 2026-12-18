# Links to and from the Neighborhood Atlas

Every feature has one home. Neighbourhood-first work lives in the Neighborhood Atlas; station- and line-first work lives here. Each side shows at most one number about the other and a link. The two are not merged into one interface.

## Atlas to Transit Reach

`#city=<id>&at=<lon>,<lat>&bb=<w>,<s>,<e>,<n>&nm=<name>&nb=<atlas unit id>&lang=<xx>&mode=<m>&from=atlas`

The map frames `bb` (or centres on `at`), marks the point, and shows a pill with the neighbourhood name and a link back. `city`, `d`, `modes` and the other parameters keep working as before and can be combined with these. `at`, `bb`, `nm`, `nb` and `from` stay in the address while that city is open and are dropped when another city is picked.

## Transit Reach to Atlas

The card that opens when you click a station (or any street point) has "Neighborhood profile in the Atlas": `https://torehan06.github.io/neighborhood-atlas/<slug>/?at=<lon>,<lat>&lang=<xx>&mode=<m>`. The Atlas selects the neighbourhood whose polygon contains the station. The link exists only for cities the Atlas has. This side shows no number in that link: the Atlas shows the neighbourhood's figures.

## Language and mode

Transit Reach is English only. `lang` and `mode` (the Atlas's Discover or Advanced mode) are validated, kept in the address and added to every link back, so a round trip returns to the visitor's language and mode.

## City ids

`src/atlas-cities.json` is a copy of `data/reach-cities.json` in the Atlas repository, the one source of truth: `map` (Atlas slug to Transit Reach id where they differ, such as `newyork` to `new-york`) and `atlas` (cities that have an Atlas page). `tests/deeplink.test.mjs` fails when the copy differs from the Atlas's main branch, and checks that both sides read each other's links.
