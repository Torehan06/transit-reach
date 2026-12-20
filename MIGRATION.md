# Station migration after Istanbul

Only Istanbul has migrated. The machine-readable exclusion list is [pending.json](public/network/pending.json).
Work down this table in order of increasing inventory size to exercise small networks first.
Review names, entrances, line membership, scope and passenger status before accepting any match.
Ankara needs a separate adapter for its planned lines and commute model.

Counts compare Atlas at `3a53f57` (distinct name, latitude, longitude triples across rail lines,
including planned lines, after running osm_rail.py for Ankara) with Transit Reach data-v4
(inside-boundary metro, tram and commuter rows). Delta is Transit Reach minus Atlas.
The last column includes all six modes and the routing buffer. A count difference is a
reconciliation lead, not evidence that a particular station is missing. Equal counts do not prove parity.

| Order | Transit Reach ID | Atlas | TR rail | Delta | TR all |
|---:|---|---:|---:|---:|---:|
| 1 | shymkent | 0 | 12 | +12 | 12 |
| 2 | almaty | 12 | 21 | +9 | 37 |
| 3 | adana | 13 | 21 | +8 | 23 |
| 4 | astana | 18 | 25 | +7 | 28 |
| 5 | bursa | 66 | 82 | +16 | 91 |
| 6 | washington-dc | 107 | 43 | -64 | 81 |
| 7 | ankara | 90 | 103 | +13 | 106 |
| 8 | izmir | 100 | 114 | +14 | 132 |
| 9 | los-angeles | 134 | 89 | -45 | 200 |
| 10 | boston | 175 | 137 | -38 | 258 |
| 11 | mexico-city | 209 | 185 | -24 | 478 |
| 12 | san-francisco | 207 | 194 | -13 | 227 |
| 13 | stockholm | 230 | 198 | -32 | 325 |
| 14 | barcelona | 308 | 159 | -149 | 264 |
| 15 | sydney | 343 | 180 | -163 | 258 |
| 16 | chicago | 356 | 195 | -161 | 253 |
| 17 | amsterdam | 357 | 238 | -119 | 310 |
| 18 | osaka | 401 | 252 | -149 | 391 |
| 19 | madrid | 425 | 256 | -169 | 328 |
| 20 | philadelphia | 346 | 338 | -8 | 429 |
| 21 | toronto | 474 | 421 | -53 | 441 |
| 22 | milan | 663 | 436 | -227 | 481 |
| 23 | paris | 964 | 355 | -609 | 536 |
| 24 | new-york | 1152 | 474 | -678 | 588 |
| 25 | tokyo | 1021 | 643 | -378 | 800 |
| 26 | berlin | 1025 | 807 | -218 | 1004 |
| 27 | london | 1182 | 724 | -458 | 786 |
| 28 | melbourne | 1157 | 918 | -239 | 951 |
