# Reach data sizes

Measured on `reach-data-v1` (29 Atlas cities, release assets `reach-data-v1.tar`, `reach-engine.js`, `SHA256SUMS`, `MANIFEST-SHA256SUMS`, `index.json`; spec in [reach-data.md](reach-data.md)).

"Raw" is what GitHub Pages stores and counts against its 1 GB limit; "gzip" is the size after gzip -9 of each file; GitHub Pages compresses text and JSON responses, but it is not guaranteed to compress `.bin` files, so plan for the raw figure for `walk.bin` and `pop.bin` unless a measurement on the live site shows otherwise.

* all 29 cities: **89.1 MB raw, 60.2 MB gzip** (the release tar is 89.2 MB)
* per city: mean 3.07 MB raw / 2.08 MB gzip, median 2.57 MB raw, largest new-york 6.3 MB, smallest san-francisco 1.0 MB
* one city is fetched on demand (stations + lines + walk + pop); a large city is 4-6 MB raw (3-4 MB if compressed)

## By file

| file | raw MB | gzip MB | share of raw |
| --- | ---: | ---: | ---: |
| walk.bin | 68.0 | 49.0 | 76 % |
| pop.bin | 17.8 | 10.2 | 20 % |
| stations.json | 2.3 | 0.9 | 3 % |
| lines.json | 0.8 | 0.1 | 1 % |

`walk.bin` (street graph after contracting degree-2 nodes) dominates. `pop.bin` stores GHSL residents at float32 precision, about 4 bytes per cell before gzip.

## Per city

| city | nodes | cells | raw kB | gzip kB |
| --- | ---: | ---: | ---: | ---: |
| new-york | 572,467 | 111,642 | 6,331 | 4,298 |
| tokyo | 562,762 | 69,853 | 5,924 | 4,162 |
| london | 478,950 | 159,289 | 5,667 | 4,023 |
| istanbul | 404,759 | 267,490 | 5,562 | 3,733 |
| melbourne | 496,202 | 93,057 | 5,378 | 3,804 |
| chicago | 503,544 | 60,586 | 5,322 | 3,555 |
| los-angeles | 466,393 | 131,658 | 5,201 | 3,672 |
| berlin | 410,972 | 88,949 | 4,658 | 3,239 |
| mexico-city | 313,315 | 150,213 | 4,043 | 2,760 |
| ankara | 203,344 | 263,079 | 3,639 | 2,052 |
| toronto | 296,738 | 66,621 | 3,293 | 2,353 |
| madrid | 291,964 | 60,494 | 3,183 | 2,222 |
| sydney | 231,571 | 62,951 | 2,602 | 1,898 |
| paris | 257,511 | 10,515 | 2,572 | 1,791 |
| osaka | 243,606 | 26,824 | 2,572 | 1,793 |
| adana | 101,549 | 239,916 | 2,552 | 1,212 |
| philadelphia | 184,154 | 36,957 | 2,055 | 1,438 |
| washington-dc | 189,288 | 17,746 | 1,910 | 1,347 |
| izmir | 128,595 | 98,940 | 1,860 | 1,209 |
| bursa | 104,234 | 128,110 | 1,827 | 1,057 |
| stockholm | 154,126 | 21,503 | 1,704 | 1,216 |
| milan | 150,377 | 18,190 | 1,624 | 1,123 |
| almaty | 117,193 | 70,419 | 1,537 | 1,063 |
| boston | 143,189 | 23,076 | 1,533 | 1,045 |
| barcelona | 150,184 | 10,142 | 1,504 | 1,061 |
| amsterdam | 132,742 | 24,318 | 1,481 | 1,030 |
| shymkent | 60,773 | 117,055 | 1,332 | 748 |
| astana | 73,514 | 79,650 | 1,221 | 720 |
| san-francisco | 81,415 | 23,883 | 963 | 618 |

## Projection for all 258 cities

Not measured: only the 29 Atlas cities are built in v1 (they are the large metros, so their mean is an upper bound for the rest). If the other 229 cities average between half of and equal to the Atlas mean, all 258 would be roughly **390-790 MB raw** (270-530 MB gzip).
That does not fit next to a Pages site that is already large, which is why v1 ships only the cities the Atlas shows, served once from the Atlas site (`/reach/v1/`, 89 MB raw) and read by Transit Reach from there. Extending to more cities means a new dataset version whose index lists them; serve a subset, or split by region, so that the site stays well under 1 GB.
