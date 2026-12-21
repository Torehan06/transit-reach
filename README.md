# Transit Reach

Interactive static web app showing how much of each city—and how many of its residents—are within walking distance of rail and rapid transit across **256 cities on 6 continents**.

- **Street-network walking distance** (not straight-line circles) from 0 to 2 miles (0 to 3.22 km), with instant client-side slider updates and a `mi` / `km` toggle
- **Two street modes** (simple toggle): *In reach* (the original teal-or-grey cut at the slider distance) or *Walk time*. **Streets coloured by walking time** to the nearest station (bright under 5 min, fading through 10/15/20, dark past 30), so an 850 m gap no longer looks like a 4 km desert. The slider sets the threshold for the stats; streets beyond it are dimmed so the grey population dots, not empty land, show who is unserved
- **6 toggleable transit modes**: Metro / Subway, Tram / Light Rail, Commuter / Regional Rail, BRT, Ferry, and Funicular / Cable Car (with duplicate OSM station/platform nodes merged per mode)
- **Zoom-adaptive population dot-density layer** built from GHSL GHS-POP 2025 (100 m equal-area grid), with fixed deterministic dot positions colored covered vs. uncovered and live people-per-dot scaling (`500` → `250` → `125` → `25` people/dot)
- **Side-by-side & ranked comparison** across comparable city-proper boundaries grouped into 6 continents, for any combination of distance and transit modes
- **Tap or click anywhere** inside a city to inspect walking distance to the nearest station; when zoomed in, the actual walking route is traced on the map from the street data (each street segment carries its distance to the nearest station, so following it downhill gives the shortest path) (beyond the 2-mile limit it shows an estimate: straight line × 1.3)

### Why do some cities reach people and others don't?

- **Reach curve**: share of residents covered vs walking distance from 0 to 2 mi, with up to three cities overlaid, or a per-mode view showing people reached per station. Tap the chart to set the distance.
- **Median walk**: half of the residents live within this walk of a station (also a comparison column).
- **Workplaces & campuses in reach**: share of non-residential buildings (GHSL GHS-BUILT-S NRES 2025: offices, campuses, hospitals, shops, industry) within the walking distance, next to the resident figures, plus a dashed curve on the reach chart. It is building footprint, not people or jobs, so it is labelled as buildings.
- **Diagnosis**: coverage within a 0.8 km walk vs within 3.2 km. Both high = well-built network; low near but high far = good skeleton, weak last mile; both low = no real network. Shown under the reach curve and as a sortable column in the comparison table.
- **Stations vs reach scatter** (comparison modal): coverage against stations per million residents with a logistic trend line. Cities above the line reach more people than their station count predicts.
- **Biggest gaps**: the largest clusters of people beyond the walking distance in the area on screen, with the nearest station to each.
- **Walking barriers**: people within 800 m of a station as the crow flies who have to walk at least twice as far (highways, rail lines, rivers, superblocks), marked on the map and grouped by nearby station.
- **What-if transit editor** (formerly "Sketch a line"): draw a new line (every tap is a station; tap on the line to insert one, drag to move, select + Delete to remove), drop standalone stations, pick the mode, and read before / after / change for (1) residents within an 800 m walk of any station, measured on the street network with the new stations snapped to it, and (2) residents within 30 minutes of a movable "From" point (walk + ride + transfer, the new line included). Both numbers come from the shared reach engine ([`packages/reach-engine`](packages/reach-engine)) run in a Web Worker on the shared reach dataset (`reach/v1`, served by the Neighborhood Atlas site, so the two sites print the same numbers; see [docs/reach-data.md](docs/reach-data.md)). The new line's ride times are a model, not a timetable: speed, headway, dwell and route circuity are shown and the speed and headway are editable (defaults per mode come from the dataset). The 30-minute figure is hidden for a city whose dataset has no lines with a ride-time source, and the editor is only offered for cities present in the dataset. In every other city the button reads **Sketch a line** and opens the older, simpler estimate, labelled "older estimate" on its card: tap to draw a route, pick station spacing (400 m / 800 m / 1.6 km) and see how many people it would newly reach, where the walking distance to a sketched station is straight-line distance × a detour factor measured from the city's own street network (real walking distances of nearby population dots to existing stations). That is an estimate, not a routed walk, and it only counts the population dots loaded on screen. Its sketches are stored in the URL (`sk=`) and can be shared. The state is stored in the URL (`wi=`) and can be shared; in a city of the dataset, old `sk=` links are converted into stations of a metro line; in any other city they open the older sketch. For local testing `?reach=http://localhost:<port>/reach/v1` points the editor at a local copy of the dataset (only localhost is accepted); `VITE_REACH_BASE_URL` sets it at build time.
- **Measure a circle**: drop a circle anywhere, set its radius (200 m to 5 km) and see how many people live inside it, which stations by mode fall inside it, and what share of those people are within the current walking distance of a station. Stored in the URL (`c=`).
- **City limits / Urban area**: administrative boundaries differ a lot between countries (Paris = 20 arrondissements, Istanbul = 36 districts, US = city limits). The urban-area view recomputes every statistic over the city's [GHS-UCDB](https://human-settlement.emergency.copernicus.eu/ghs_ucdb_2024.php) urban centre, one definition for every city (contiguous 1 km² cells of at least 1,500 people/km², at least 50,000 people). Dots are still only drawn inside the city limits; the urban centre is shown as a dashed outline. Cities that share one urban centre (Tokyo, Yokohama, Kawasaki) appear once in rankings.

---

## Running Locally

### Frontend
Generated city data (`public/data/`) is not committed to git; it is distributed via GitHub Releases. To run locally, either run the pipeline below or download the latest data release into `public/`:

```bash
gh release download data-v4 --pattern transit-reach-data.tar --dir /tmp
tar -xf /tmp/transit-reach-data.tar -C public
```

Then start the dev server:
```bash
npm install
npm run dev
```

Production build & preview:
```bash
npm run build
npm run preview
```

### Offline Data Pipeline
Requires Python 3.12+, `tippecanoe` / `tile-join` (v2.17+ with PMTiles support), and `osmium-tool`.

```bash
python3.12 -m venv .venv
.venv/bin/pip install -r pipeline/requirements.txt

# Build one or more cities
.venv/bin/python pipeline/build_city.py ankara istanbul new-york

# Build all 256 cities (cleaning up cached PBFs after each city)
.venv/bin/python pipeline/build_city.py --all --cleanup
```

Adding a new city requires only one config entry in [`cities.json`](cities.json) and re-running `pipeline/build_city.py <city_id>`.

### Publishing a New Data Release
Because generated `.pmtiles`, station JSONs, and `summary.json` total ~880 MB across all 256 cities, `public/data/` is gitignored and hosted as a single archive (`transit-reach-data.tar`) on a GitHub Release downloaded by [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) at build time.

To publish updated city data (for example, `data-v3`):
```bash
# 1. Pack public/data/ into a tar archive (.pmtiles are already compressed internally)
tar -cf /tmp/transit-reach-data.tar -C public data

# 2. Create a new GitHub Release and upload the archive
gh release create data-v3 /tmp/transit-reach-data.tar \
  --title "City Data v3" \
  --notes "Updated PMTiles, station lists, and coverage curves for all configured cities."

# 3. Point deploy.yml at the new tag, commit, and push to main
#    Update DATA_RELEASE_TAG: data-v3 in .github/workflows/deploy.yml
rm -f /tmp/transit-reach-data.tar
```

For routine updates, `cache/ship.sh` (local, gitignored) does the same against the rolling `data-v3` release: it checks free disk, tars `public/data` (excluding `*.tmp.pmtiles`), uploads with `gh release upload --clobber` (creating the release if missing), retitles it with the city count, and starts `deploy.yml` with `gh workflow run`. During long builds, ship at intervals rather than only at the end. GitHub Pages rejects sites over 1 GB, so the local ship loops (`tmp/auto_ship2.sh`, `tmp/auto_ship_features.sh`, `tmp/post_batch.sh`) refuse to ship when `public/data` exceeds a 950 MB safety threshold; `ship.sh` itself has no size check, so check `du -sm public/data` before running it by hand. After rebuilding bundles or schedules, run `python pipeline/feature_availability.py` first so `features.json` matches what ships.

---

## Methodology & OSM Tagging Calls

- **Walking network**: All pedestrian-accessible OpenStreetMap ways within a 3.5 km buffer of each city boundary (so stations just outside the border still serve residents inside). Walking distances are precomputed via multi-source Dijkstra per mode (`scipy.sparse.csgraph.dijkstra`) up to 3.6 km and packaged into one PMTiles file per city (`public/data/tiles/<city_id>.pmtiles`). City archives stop at zoom 12 (`TILE_MAXZOOM` in `pipeline/tiles_config.py`) and MapLibre overzooms beyond it. Streets are built in two passes: `z8–z11` thin by road class and cap tile sizes (`--drop-smallest-as-needed`), while `z12` is uncapped (every segment kept, 8192 extent, the same ground precision the former z13 tiles had). Population dots keep their exact densities: the 25 people/dot tier that used to need z13 is stored at z12 with property `t=1` and filtered client-side in `src/map.ts` (shown from zoom 13). Archives built earlier with a z13 maximum still load; `build_analysis.py --refresh-tiles` rebuilds them (see below).
- **Station deduplication**: Duplicate OSM station nodes, `stop_position` nodes, platforms, and `public_transport=stop_area` members belonging to the same station and mode are merged into a single station while preserving constituent entrances/platforms as routing access points.
- **Population & area**: Computed on GHSL GHS-POP 2025 (`GHS_POP_E2025_GLOBE_R2023A_54009_100`, 100 m × 100 m equal-area Mollweide grid). Ocean/open-water `nodata` cells (`-200`) are excluded; inland/estuary cells within OSM municipal boundaries are retained uniformly across cities. Nearly all cities match official figures within ±15%. A few cities show known GHSL R2023A allocation divergence despite exact administrative boundaries:
  - **Shanghai (`+47%`) & Beijing (`+26%`)**: GHSL distributes municipal population by built-up building volume (`GHS-BUILT-V`), concentrating extra population into high-rise central districts (especially Pudong/Puxi and inner Beijing) relative to registered census counts.
  - **Bursa (`+16.2%`), Astana (`-17.9%`), Shymkent (`+19.5%`)**: Rapid recent demographic growth relative to GHSL R2023A's 2025 projection.
  - **Mexico City (`-15.6%`)**: Modest GHSL under-allocation in dense low/mid-rise neighborhoods inside CDMX's 16 alcaldías.
- **Sparse OSM street coverage in China (Shanghai & Beijing)**: OpenStreetMap's pedestrian/compound street network in Shanghai (~190 segments/km²) and Beijing (~155 segments/km²) is noticeably sparser than in Tokyo, Seoul, or Taipei (~350–600 segments/km²), especially inside gated residential compounds (*xiaoqu*) and hutong alleys. Both cities are included with an explicit in-app notice; their walking distances and coverage figures should be read as conservative lower-bound estimates.
- **Notable OSM mode classification calls**:
  - **Ankara**: Ankaray (A1) is tagged `light_rail` in OSM and classified under Tram / Light Rail; M1–M4 are Metro; Başkentray is Commuter Rail; Yenimahalle–Şentepe Teleferik is Funicular / Cable Car.
  - **Istanbul**: İETT Metrobüs (`network=Metrobus`, 44 stations) is classified as BRT while regular İETT feeder buses mentioning Metrobüs in destination names are excluded. Marmaray is Commuter Rail; Şehir Hatları / İDO / Turyol / Dentur piers are Ferries; F1–F4 and TF1–TF2 are Funicular / Cable Car.
  - **Astana**: Astana LRT (*Tarlan Astana*, opened to passengers in May 2026, 18 Phase 1 stations from Airport to Nurly Zhol) is included under Tram / Light Rail (including an override for `construction` tags if present, excluding the unopened Phase 2 Qosshy extension). Two LRT platform/station ways in OSM (`way/1531992951` at Әуежай and `way/1531992956` at Ұлы Дала) carry `subway=yes`; these are reclassified from Metro to Tram / Light Rail since Astana has no metro.
  - **Almaty**: Almaty Metro is Metro; Kok-Tobe / Shymbulak aerialways are Funicular / Cable Car.
  - **Boston**: MBTA Silver Line (`SL1`–`SL5`) is classified as BRT; Green Line and Mattapan Trolley are Tram / Light Rail; Red/Orange/Blue are Metro.
  - **Los Angeles**: Metro G (Orange) and J (Silver) Lines are classified as BRT; B/D Lines are Metro; A/C/E/K Lines are Light Rail; Angels Flight is Funicular.
  - **New York**: MTA Select Bus Service (SBS) operates largely in curbside lanes without full grade separation and is not classified as BRT. JFK AirTrain is under Tram / Light Rail; NYC Subway + Staten Island Railway are Metro; LIRR + Metro-North are Commuter Rail; Roosevelt Island Tramway is Funicular / Cable Car.
  - **San Francisco**: Historic Muni Cable Cars are classified under Funicular / Cable Car; BART is Metro; Muni Metro and F Market streetcar are Tram / Light Rail; Caltrain is Commuter Rail.
  - **Vancouver**: SkyTrain (Expo, Millennium, Canada Lines) is classified as Metro rather than Light Rail via a city override in `cities.json`.
  - **Ottawa**: O-Train Lines 1/2/4 are Tram / Light Rail; remaining dedicated Transitway stations are classified as BRT.
  - **Seattle**: Link Light Rail, Seattle Streetcar, and Seattle Center Monorail are classified under Tram / Light Rail as tagged in OSM; RapidRide arterial buses are excluded from BRT.
  - **Mexico City**: Metrobús (7 corridors, ~247 stations) is classified as BRT; Cablebús lines are Funicular / Cable Car; Tren Ligero is Tram / Light Rail; Tren Suburbano is Commuter Rail; STC Metro is Metro.
  - **Rio de Janeiro**: MOBI-Rio BRT corridors (TransOeste, TransCarioca, TransOlímpica, TransBrasil) are classified as BRT; VLT Carioca is Tram / Light Rail; SuperVia is Commuter Rail; MetrôRio is Metro; Guanabara Bay ferries are Ferry; Sugarloaf / Santa Teresa / Corcovado aerialways & funiculars are Funicular / Cable Car.
  - **Sydney & Melbourne**: Australian state capitals have very small central-CBD municipalities (e.g. City of Sydney is only 26 km²), so contiguous inner & middle metropolitan Local Government Areas (19 LGAs in Sydney, 17 LGAs in Melbourne) are unioned to match the urban footprint of peer cities. Melbourne's suburban rail network (`Metro Trains Melbourne`) is tagged `railway=station` / commuter rail in OSM, alongside its 760+ tram stops.
  - **London / Tokyo / Osaka / Berlin / Vienna / Moscow / Seoul / Singapore / Hong Kong / Dubai**: Automated/elevated people movers and light metros (e.g., London DLR, Tokyo Yurikamome/Monorail, Osaka New Tram, Singapore LRT, Dubai Palm Monorail, Miami Metromover, Montreal REM) follow their OSM `light_rail`/`monorail` tagging under Tram / Light Rail, while heavy underground/urban metro lines are Metro and suburban/regional networks (Overground/National Rail, JR/private railways, S-Bahn, RER, MCD/Elektrichka, Cercanías, Rodalies, GO Transit, Metra, CPTM, SuperVia) are Commuter Rail.

---

## City Boundaries (All 256 Cities)

Comparable "the city itself" administrative boundaries are used across all 256 cities. In Türkiye, metropolitan municipalities span entire mostly-rural provinces, so the central urban districts (*merkez ilçeler*) are used instead; analogous urban-core district groupings are used for Shanghai, Beijing, Moscow, Athens, Baku, Santiago, Sydney, and Melbourne.

| Continent | City | Country | Boundary Chosen |
| --- | --- | --- | --- |
| Europe | Vienna | Austria | City and State of Vienna (Stadt Wien, 23 districts) |
| Europe | Brussels | Belgium | Brussels-Capital Region (19 municipalities) |
| Europe | Prague | Czechia | City of Prague (Hlavní město Praha) |
| Europe | Copenhagen | Denmark | Copenhagen and Frederiksberg municipalities (Frederiksberg enclave included) |
| Europe | Helsinki | Finland | City of Helsinki |
| Europe | Lyon | France | City of Lyon (commune, 9 arrondissements) |
| Europe | Marseille | France | City of Marseille (commune, 16 arrondissements) |
| Europe | Paris | France | City of Paris (Ville de Paris, 20 arrondissements) |
| Europe | Berlin | Germany | State of Berlin (Land Berlin) |
| Europe | Cologne | Germany | City of Cologne (kreisfreie Stadt Köln, 9 districts) |
| Europe | Düsseldorf | Germany | City of Düsseldorf (kreisfreie Stadt, 10 districts) |
| Europe | Frankfurt | Germany | City of Frankfurt am Main (Stadt Frankfurt am Main) |
| Europe | Hamburg | Germany | Free and Hanseatic City of Hamburg (mainland & Elbe, excluding offshore Neuwerk) |
| Europe | Karlsruhe | Germany | City of Karlsruhe (Stadtkreis) |
| Europe | Munich | Germany | City of Munich (Stadt München) |
| Europe | Stuttgart | Germany | City of Stuttgart (Stadtkreis, 23 districts) |
| Europe | Athens | Greece | Athens–Piraeus Urban Area (Central, North, South, West Athens & Piraeus Regional Units) |
| Europe | Budapest | Hungary | Budapest (capital city, 23 districts) |
| Europe | Dublin | Ireland | Dublin City Council area |
| Europe | Milan | Italy | Municipality of Milan (Comune di Milano) |
| Europe | Rome | Italy | Municipality of Rome (Comune di Roma / Roma Capitale) |
| Europe | Amsterdam | Netherlands | Municipality of Amsterdam (Gemeente Amsterdam) |
| Europe | Delft | Netherlands | Gemeente Delft (OSM relation 271202) |
| Europe | The Hague | Netherlands | Gemeente Den Haag (OSM relation 192736) |
| Europe | Utrecht | Netherlands | Gemeente Utrecht (OSM relation 419203) |
| Europe | Oslo | Norway | Oslo municipality |
| Europe | Warsaw | Poland | City of Warsaw (Miasto stołeczne Warszawa) |
| Europe | Lisbon | Portugal | Municipality of Lisbon (Município de Lisboa) |
| Europe | Kazan | Russia | Kazan city okrug |
| Europe | Moscow | Russia | 9 urban administrative okrugs of Old Moscow (excluding rural New Moscow and Zelenograd exclave) |
| Europe | Nizhny Novgorod | Russia | Nizhny Novgorod city okrug |
| Europe | Novosibirsk | Russia | Novosibirsk city okrug |
| Europe | Saint Petersburg | Russia | Federal city of Saint Petersburg (18 districts) |
| Europe | Samara | Russia | Samara city okrug |
| Europe | Yekaterinburg | Russia | Yekaterinburg city okrug |
| Europe | Barcelona | Spain | Municipality of Barcelona (Municipi de Barcelona) |
| Europe | Madrid | Spain | Municipality of Madrid (Municipio de Madrid) |
| Europe | Stockholm | Sweden | City of Stockholm (Stockholms kommun) |
| Europe | Zurich | Switzerland | City of Zurich (Stadt Zürich) |
| Europe | Istanbul | Türkiye | 36 urban districts of Istanbul Province (excluding outlying rural Çatalca, Silivri, and Şile) |
| Europe | Birmingham | United Kingdom | City of Birmingham (metropolitan borough) |
| Europe | Bristol | United Kingdom | City of Bristol (unitary authority) |
| Europe | Edinburgh | United Kingdom | City of Edinburgh council area |
| Europe | Glasgow | United Kingdom | Glasgow City council area |
| Europe | Leeds | United Kingdom | City of Leeds (metropolitan borough) |
| Europe | Liverpool | United Kingdom | City of Liverpool (metropolitan borough) |
| Europe | London | United Kingdom | Greater London (32 boroughs and City of London) |
| Europe | Manchester | United Kingdom | City of Manchester (metropolitan borough) |
| Asia | Baku | Azerbaijan | City of Baku urban core (excludes rural Absheron Peninsula settlements) |
| Asia | Beijing | China | 6 central urban districts (Dongcheng, Xicheng, Chaoyang, Haidian, Fengtai, Shijingshan) |
| Asia | Chengdu | China | 5 central districts (Chenghua, Jinjiang, Jinniu, Qingyang, Wuhou) |
| Asia | Guangzhou | China | 6 central districts (Baiyun, Haizhu, Huangpu, Liwan, Tianhe, Yuexiu) |
| Asia | Shanghai | China | 8 central urban districts (Huangpu, Xuhui, Changning, Jing'an, Putuo, Hongkou, Yangpu, Pudong New Area) |
| Asia | Shenzhen | China | City of Shenzhen (all districts) |
| Asia | Tbilisi | Georgia | City of Tbilisi (Tbilisi Municipality) |
| Asia | Hong Kong | Hong Kong | Hong Kong Special Administrative Region |
| Asia | Bengaluru | India | Bengaluru city (BBMP area) |
| Asia | Chennai | India | Greater Chennai Corporation |
| Asia | Delhi | India | National Capital Territory of Delhi (NCT Delhi) |
| Asia | Mumbai | India | Greater Mumbai (Mumbai City + Mumbai Suburban districts) |
| Asia | Jakarta | Indonesia | Special Region of Jakarta, mainland (excludes the Thousand Islands) |
| Asia | Tehran | Iran | City of Tehran (municipality, 22 districts) |
| Asia | Baghdad | Iraq | Baghdad city (Amanat Baghdad) |
| Asia | Tel Aviv | Israel | Tel Aviv-Yafo municipality |
| Asia | Fukuoka | Japan | City of Fukuoka (7 wards) |
| Asia | Hiroshima | Japan | City of Hiroshima (8 wards) |
| Asia | Kawasaki | Japan | City of Kawasaki (7 wards) |
| Asia | Kobe | Japan | City of Kobe (9 wards) |
| Asia | Kyoto | Japan | City of Kyoto (11 wards) |
| Asia | Nagoya | Japan | City of Nagoya (16 wards) |
| Asia | Osaka | Japan | City of Osaka (24 wards) |
| Asia | Sapporo | Japan | City of Sapporo (10 wards) |
| Asia | Sendai | Japan | City of Sendai (5 wards) |
| Asia | Tokyo | Japan | Tokyo 23 Special Wards (Tokubetsu-ku) |
| Asia | Yokohama | Japan | City of Yokohama (18 wards) |
| Asia | Almaty | Kazakhstan | City of Almaty (City of Republican Significance) |
| Asia | Astana | Kazakhstan | City of Astana (City of Republican Significance) |
| Asia | Shymkent | Kazakhstan | City of Shymkent (City of Republican Significance) |
| Asia | Kuala Lumpur | Malaysia | Federal Territory of Kuala Lumpur |
| Asia | Manila | Philippines | Metro Manila (National Capital Region, 16 cities + Pateros) |
| Asia | Doha | Qatar | Doha municipality (baladiya) |
| Asia | Riyadh | Saudi Arabia | Riyadh Governorate |
| Asia | Singapore | Singapore | Republic of Singapore |
| Asia | Seoul | South Korea | Seoul Special City |
| Asia | Taipei | Taiwan | Taipei City (12 districts) |
| Asia | Bangkok | Thailand | Bangkok Metropolitan Administration (50 districts) |
| Asia | Adana | Türkiye | 4 central urban districts (Çukurova, Sarıçam, Seyhan, Yüreğir) |
| Asia | Ankara | Türkiye | 8 central urban districts (Altındağ, Çankaya, Etimesgut, Keçiören, Mamak, Pursaklar, Sincan, Yenimahalle) |
| Asia | Antalya | Türkiye | 5 central urban districts (Aksu, Döşemealtı, Kepez, Konyaaltı, Muratpaşa) |
| Asia | Bursa | Türkiye | 3 central urban districts (Nilüfer, Osmangazi, Yıldırım) |
| Asia | Denizli | Türkiye | 2 central urban districts (Merkezefendi, Pamukkale) |
| Asia | Diyarbakır | Türkiye | 4 central urban districts (Bağlar, Kayapınar, Sur, Yenişehir) |
| Asia | Eskişehir | Türkiye | 2 central urban districts (Odunpazarı, Tepebaşı) |
| Asia | Gaziantep | Türkiye | 2 central urban districts (Şahinbey, Şehitkamil) |
| Asia | Kayseri | Türkiye | 3 central urban districts (Kocasinan, Melikgazi, Talas) |
| Asia | Kocaeli (İzmit) | Türkiye | İzmit urban area: 5 districts (Başiskele, Derince, İzmit, Kartepe, Körfez) |
| Asia | Konya | Türkiye | 3 central urban districts (Karatay, Meram, Selçuklu) |
| Asia | Mersin | Türkiye | 4 central urban districts (Akdeniz, Mezitli, Toroslar, Yenişehir) |
| Asia | Samsun | Türkiye | 4 central urban districts (Atakum, Canik, İlkadım, Tekkeköy) |
| Asia | Tekirdağ | Türkiye | Süleymanpaşa district (Tekirdağ city) |
| Asia | Trabzon | Türkiye | Ortahisar district (Trabzon city) |
| Asia | Yozgat | Türkiye | Yozgat Merkez (central) district |
| Asia | İzmir | Türkiye | 11 central urban districts (Balçova, Bayraklı, Bornova, Buca, Çiğli, Gaziemir, Güzelbahçe, Karabağlar, Karşıyaka, Konak, Narlıdere) |
| Asia | Şanlıurfa | Türkiye | 3 central urban districts (Eyyübiye, Haliliye, Karaköprü) |
| Asia | Dubai | United Arab Emirates | Emirate of Dubai (urban & coastal territory, excluding inland Hatta exclave) |
| Africa | Algiers | Algeria | Algiers Province (wilaya) |
| Africa | Luanda | Angola | Luanda Province clipped to the urban area |
| Africa | Abidjan | Côte d'Ivoire | Autonomous District of Abidjan |
| Africa | Kinshasa | DR Congo | Kinshasa province clipped to the urban west (excludes the rural east of the province) |
| Africa | Alexandria | Egypt | Alexandria Governorate |
| Africa | Cairo | Egypt | Cairo Governorate |
| Africa | Addis Ababa | Ethiopia | Addis Ababa chartered city |
| Africa | Accra | Ghana | Greater Accra Region clipped to the Accra–Tema urban area (excludes rural Ada in the east) |
| Africa | Nairobi | Kenya | Nairobi County |
| Africa | Casablanca | Morocco | Prefecture of Casablanca |
| Africa | Lagos | Nigeria | Lagos State clipped to the metropolitan area (excludes rural Epe and Ibeju-Lekki in the east) |
| Africa | Dakar | Senegal | Dakar Region (Dakar, Pikine, Guédiawaye, Rufisque, Keur Massar) |
| Africa | Cape Town | South Africa | City of Cape Town Metropolitan Municipality |
| Africa | Johannesburg | South Africa | City of Johannesburg Metropolitan Municipality |
| Africa | Dar es Salaam | Tanzania | Dar es Salaam Region |
| Africa | Tunis | Tunisia | Tunis Governorate |
| North America | Edmonton | Canada | City of Edmonton |
| North America | Montreal | Canada | Agglomeration of Montreal (Island of Montreal, including enclave municipalities) |
| North America | Ottawa | Canada | City of Ottawa |
| North America | Toronto | Canada | City of Toronto |
| North America | Vancouver | Canada | City of Vancouver |
| North America | Guadalajara | Mexico | Municipality of Guadalajara |
| North America | Mexico City | Mexico | Mexico City (Ciudad de México, 16 alcaldías) |
| North America | Monterrey | Mexico | Municipality of Monterrey |
| North America | Atlanta | United States | City of Atlanta |
| North America | Boston | United States | City of Boston |
| North America | Chicago | United States | City of Chicago |
| North America | Denver | United States | City and County of Denver |
| North America | Houston | United States | City of Houston |
| North America | Los Angeles | United States | City of Los Angeles |
| North America | Miami | United States | City of Miami |
| North America | New York | United States | New York City (5 boroughs: Manhattan, Brooklyn, Queens, The Bronx, Staten Island) |
| North America | Philadelphia | United States | City and County of Philadelphia |
| North America | San Francisco | United States | City and County of San Francisco (mainland & bay islands, excluding Farallon Islands) |
| North America | Seattle | United States | City of Seattle |
| North America | Washington DC | United States | District of Columbia |
| South America | Buenos Aires | Argentina | Autonomous City of Buenos Aires (CABA) |
| South America | Rio de Janeiro | Brazil | Municipality of Rio de Janeiro (Município do Rio de Janeiro) |
| South America | São Paulo | Brazil | Municipality of São Paulo (Município de São Paulo) |
| South America | Santiago | Chile | Greater Santiago (32 contiguous urban comunas: Provincia de Santiago excl. mountain Lo Barnechea, plus Puente Alto) |
| South America | Bogotá | Colombia | Bogotá urban area (Bogotá D.C. excluding the rural Sumapaz locality) |
| South America | Medellín | Colombia | Medellín urban perimeter (16 comunas, excludes rural corregimientos) |
| South America | Lima | Peru | Lima Province (Lima Metropolitana, 43 districts; excludes Callao) |
| Oceania | Melbourne | Australia | 17 inner & middle metropolitan LGAs of Melbourne (City of Melbourne to Darebin, Boroondara, Monash, Bayside, Brimbank & Hobsons Bay) |
| Oceania | Sydney | Australia | 19 inner & middle metropolitan LGAs of Sydney (City of Sydney to Parramatta, Ryde, Chatswood, Canterbury-Bankstown & Randwick) |
| Oceania | Auckland | New Zealand | Auckland Council area clipped to the contiguous urban area (excludes rural north/south and the Hauraki Gulf islands) |

Delft, The Hague and Utrecht take their city-limit polygons from the OSM municipality relations named in `cities.json` (`boundary.relation_ids`), extracted from Geofabrik's Zuid-Holland (Delft, The Hague) and Utrecht provincial files. Their district breakdowns (the optional analysis data) come from CBS Wijken en Buurten via PDOK, using municipality codes GM0503 (Delft), GM0518 (The Hague) and GM0344 (Utrecht) in `pipeline/build_analysis.py`. The table above lists the original set; `cities.json` is the authoritative list.

### Data notes

Population comes from GHSL GHS-POP R2023A (2025 epoch) inside each boundary. Where it differs from the official figure by more than ±15%, the coverage percentages are still internally consistent (both covered and total population come from the same grid), but the absolute numbers should be read with care:

- **Satellite grid higher than official:** Bangkok (+126%, official figure counts registered residents only), Dar es Salaam (+69%), Bengaluru (+59%, 2011 census), Johannesburg (+36%), Nairobi (+35%), Alexandria (+27%), Addis Ababa (+22%), Mumbai (+22%, 2011 census), Luanda (+20%), Riyadh (+19%), Bogotá (+18%), Gaziantep (+15%).
- **Satellite grid lower than official:** Adana (−59%; the grid counts only ~0.7M people in its four central districts), Yozgat (−38%; mostly rural district), Chengdu (−31%), Shenzhen (−27%; official figure includes a large non-hukou population), Kinshasa (−23%; no census since 1984), Mersin (−16%).
- **Little or no urban rail** (coverage close to zero by design): Baghdad, Yozgat, Şanlıurfa, Trabzon, Shymkent, Tekirdağ, Denizli.
- **Known station gap:** Bogotá's TransMilenio BRT stations are not picked up by the OSM station classifier, so Bogotá's coverage is understated.
- **Thin OSM walking-path data** (coverage likely understated): Beijing, Shanghai, Guangzhou, Shenzhen, Chengdu, Mumbai, Chennai, Manila, Jakarta, Lagos, Kinshasa, Luanda, Nairobi, Abidjan, Accra. These cities show a warning in the app.

---

## License

Code: [MITNC-1.0](LICENSE) (MIT + NO CLAUDE; SPDX `LicenseRef-MITNC-1.0`). Source-available, not OSI open source. Data sources keep their own licenses, listed below.

## Data Attribution & Licenses

- **Basemap tiles**: [OpenFreeMap](https://openfreemap.org) (based on OpenStreetMap data)
- **Streets, boundaries & transit stations**: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL), built from [BBBike](https://download.bbbike.org/osm/bbbike/) and [Geofabrik](https://download.geofabrik.de/) `.osm.pbf` extracts
- **Non-residential buildings**: Pesaresi M., Politis P. (2023): *GHS-BUILT-S R2023A - GHS built-up surface grid, derived from Sentinel2 composite and Landsat, multitemporal (1975-2030)*, NRES component, 2025 epoch. European Commission, Joint Research Centre (JRC). Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Urban centres**: European Commission, Joint Research Centre (JRC): *GHS-UCDB R2024A - GHS Urban Centre Database 2025*, V1.2. Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Population grid**: Schiavina M., Freire S., Carioli A., MacManus K. (2023): *GHS-POP R2023A - GHS population grid multitemporal (1975-2030)*. European Commission, Joint Research Centre (JRC). DOI: [10.2905/2FF68A52-5B5B-4A22-8F40-C41DA8332CFE](https://doi.org/10.2905/2FF68A52-5B5B-4A22-8F40-C41DA8332CFE). Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Dutch district boundaries**: [CBS Wijken en Buurten 2025](https://api.pdok.nl/cbs/wijken-en-buurten-2025/ogc/v1/collections/wijken), distributed by PDOK; clipped to each OSM city boundary. Differences between the two boundary sources can leave cells unassigned.

### Optional interactive analysis data

Analysis bundles are separate from the standard city map and use the fixed city-limit region. They contain the same GHSL population cells, street graph weights and station connectors used by the offline baseline. The versioned `public/data/analysis/manifest.json` lists available cities and each one's format; a city absent from the manifest has no interactive analysis data. Each bundle separately records whether district breakdowns are available, their source, and the fraction of estimated residents assigned to a district. An unassigned remainder retains all other residents.

**Bundle format v2** (`<city-id>.bin.gz`, defined in [`pipeline/analysis_codec.py`](pipeline/analysis_codec.py)): a gzip file whose payload starts with the magic `TRA2`, a length-prefixed JSON header (boundary, station fingerprint, district info, provenance, stations with their connector nodes, district polygons), then nine binary streams (node longitudes and latitudes, edge endpoints, edge weights, cell snap nodes, snap distances, cell districts and cell populations) as varints of deltas. The street graph is contracted: only degree != 2 nodes, snap nodes of populated cells and station connector nodes are stored, and a chain of degree-2 nodes becomes one edge carrying the exact sum of its weights. Coordinates are quantised to 1e-6 degrees and weights to millimetres (stored as a residual against the chord length of the quantised coordinates). Before contraction the graph is pruned losslessly (`prune_mask`): components without a populated cell or station are dropped and dead-end spurs whose tip is neither are stripped repeatedly, because no path between kept nodes can cross them, so every cell-to-station distance is unchanged. Pruned bundles carry `graphPruned: true` in the header. The older v1 format (`<city-id>.json.gz`) is still readable; `--convert-v1` migrates it.

Build a city after building its map and stations from the **same** OSM extract:

```sh
.venv/bin/python pipeline/build_city.py ankara --no-uc
.venv/bin/python pipeline/build_analysis.py ankara
# Or retry a batch without overwriting completed bundles:
.venv/bin/python pipeline/build_analysis.py --all --skip-existing --continue-on-error
```

`pipeline/build_analysis.py` flags:

| Flag | Effect |
| --- | --- |
| `cities...` / `--all` | City IDs to build, or every configured city (one of the two is required) |
| `--skip-existing` | Skip cities that already have a bundle |
| `--continue-on-error` | Record a failing city and carry on; the exit code is still non-zero |
| `--rebuild-on-mismatch` | If the freshly extracted stations differ from the published station file, run the full `build_city` build (with the urban-centre pass) for that city first, so map, stations and analysis share one OSM vintage. Without it a mismatch stops the build |
| `--refresh-tiles` | First re-run the full map build for cities whose PMTiles archive max zoom is not the current `TILE_MAXZOOM`. Combined with `--skip-existing`, the bundle is rebuilt only when the refreshed stations no longer match its station fingerprint |
| `--repack` | Prune and re-contract existing v2 bundles in place, with no OSM extraction; per-cell walking distances must not change, and each result is validated. Bundles already marked `graphPruned` are skipped |
| `--convert-v1` | Convert existing v1 bundles to v2 without OSM; the v1 file is deleted only once the v2 file validates |
| `--backup-dir DIR` | With `--convert-v1`: copy each v1 file here before deleting it |
| `--cleanup` | Delete cached PBF slices after each city (keeps those still needed by later targets) |
| `--manifest-only` | Only rewrite `manifest.json` from the bundles on disk |

A full refresh of all existing assets looks like `build_analysis.py --all --refresh-tiles --skip-existing --rebuild-on-mismatch --cleanup`.

The analysis builder checks station rows against the existing city stations file and records its SHA-256 hash (`stationFingerprint`); if OSM data has changed, it fails rather than mixing station IDs across builds (unless `--rebuild-on-mismatch` is given). Retain the matching station file, summary and map tiles alongside each bundle. Build into a separate working copy when refreshing existing assets, and validate before replacing them. Conversion and repack validate automatically. To validate by hand:

```sh
.venv/bin/python pipeline/validate_analysis.py --city ankara
.venv/bin/python pipeline/validate_analysis.py public/data/analysis/ankara.bin.gz path/to/ankara-summary-entry.json
```

The validator replays all available mode combinations against the `summary.json` population curves and requires them to match within 1 person. It also checks that district populations (including the unassigned remainder) sum to the cell total within 0.5 and that the cell total equals the summary `ghsl_pop` within 0.51. With `--compare-v1 <old.json.gz>` it checks that v2 graph distances match the v1 graph within 0.05 m.

Dutch district boundaries are fetched from the CBS PDOK 2025 Wijken endpoint and cached under `cache/districts/`; the build verifies the municipality, year and response completeness. Other configured city limits made from multiple named OSM districts use those administrative polygons. Where no district source is available, the bundle marks the district feature unavailable instead of inventing subdivisions. Existing maps do not automatically acquire bundles when the pipeline changes.

### Feature availability (`features.json`)

`python pipeline/feature_availability.py` writes `public/data/features.json`: for every city in `summary.json`, whether network analysis, district breakdowns and frequent-service schedules are really available (plus the district source, schedule modes, schedule source and notes). A bundle or schedule file counts only if it is listed in the manifest (bundles) and its `stationFingerprint` equals the SHA-256 of the city's current `stations/<id>.json`; stale or unmatched files are reported in `notes` and treated as unavailable. Regenerate it after any bundle, schedule or station change, before shipping. The app (`src/features.ts`, `src/analysis-ui.ts`) loads it with `no-cache`; where a feature is missing for a city it shows an explicit "Unavailable" message with the reason instead of a blank or partial panel, and if `features.json` itself is absent it falls back to detecting availability from the data it actually loaded.

### Rebuilding frequent-service schedules

Schedule files are conservative snapshots, not live service. "Frequent" means a 15-minute headway (`headwayMinutes: 15`) in the 08:00–09:00 weekday window (further weekday windows are recorded under `windows`). The GTFS builder (`pipeline/build_schedules.py`) groups departures per station, date, route **and direction**; a group qualifies only if its largest gap, including the window edges, is at most 15 minutes. The headline `stationIds` rule requires one single route+direction group to qualify on every selected date (not necessarily the same group each day), so routes are never pooled. It honours `calendar.txt` and `calendar_dates.txt`, places times past 24:00:00 on the following day (previous-day trips after midnight), and excludes non-pickup calls, final stops, untimed calls, and frequency entries without `exact_times=1`. Direction is `direction_id`, falling back to the trip's final stop as a conservative proxy. Stations match only with the same mode, normalized stop name, and coordinates within 150 m; ambiguous matches are omitted. Ordinary bus routes are not assumed to be BRT. Generic GTFS rail (type 2) is counted as commuter rail only for identifiable local labels: Sprinter, Stoptrein, and numbered S, RS or RB routes (or everywhere with `--rail-commuter`); unknown and intercity rail are omitted. Extended suburban rail type 109 is accepted. Each output records a SHA-256 fingerprint of its station file and is written atomically.

A second, separate and opt-in figure, `corridorStationIds`, additionally pools all routes of the same mode that leave a station towards the same next stop (matched by normalized stop name). It is a superset of `stationIds` and is shown as its own figure, never merged into the strict one.

Sources are configured in [`pipeline/gtfs_sources.json`](pipeline/gtfs_sources.json) (per city: feeds with name, URL, license and optional `file`/`rail_commuter`/`keep`, a timezone, optional explicit `dates`, and a `matched_by` note; an `_unavailable` map records cities with no usable feed and why). To build every configured city:

```sh
python pipeline/build_all_schedules.py [--cities a,b] [--skip-fresh] [--refresh]
```

It downloads each feed into `cache/gtfs/` with a `.meta.json` sidecar (URL, SHA-256, size), parses a feed shared by several cities once, and uses the first ordinary Mon–Fri week inside the feed's validity unless `dates` is set. Zips larger than `--keep-max-mb` (default 100) are deleted after the build; their SHA-256 stays in the output and the log. `--skip-fresh` skips cities whose output matches the current station file, and Ankara is delegated to the Başkentray PDF builder. Every schedule output records the feed SHA-256 (`feedSha256`), feed version and validity.

To build one Dutch city by hand, download the [OVapi national feed](https://gtfs.ovapi.nl/nl/gtfs-nl.zip) to `cache/gtfs/ovapi-nl.zip`, then run, for example:

```sh
python pipeline/build_schedules.py cache/gtfs/ovapi-nl.zip --city amsterdam \
  --dates 2026-12-07,2026-12-08,2026-12-09,2026-12-10,2026-12-11 \
  --name 'OVapi NL GTFS' --url https://gtfs.ovapi.nl/nl/gtfs-nl.zip
```

Repeat with another city ID and its station file. Both builders accept `--station-file` and `--output` to stage assets against a rebuilt station list before installing it. The checked snapshot (shipped `amsterdam.json`) uses OVapi feed version `9744`, valid 2026-12-05 through 2027-12-11, SHA-256 `a6ebcc0bf91b3a7d945f24cb418625915ca97572007a947921f14bc299db809c`, for 08:00–09:00 Europe/Amsterdam on the five dates shown. The OVapi URL always serves the latest feed, so the checksum identifies one snapshot; retain the original zip to reproduce it (the earlier snapshot, version `9722`, had SHA-256 `a855dacd886f32999e2987c6075dcea1ffa4624dc8fcde106cea38beaf4a216c`).

For Ankara, install `pdfplumber` from `pipeline/requirements.txt` and download the operator's two linked PDFs from the [Başkentray timetable page](https://www.tcddtasimacilik.gov.tr/baskentray/tr/gunluk-tren-saatleri): [Sincan–Kayaş](https://adminapi.tcddtasimacilik.gov.tr/files/public/de1c8187-5dd7-4afa-8e7b-4a8a4263d689-S%C4%B0NCAN-KAYA%C5%9E%202025.pdf) and [Kayaş–Sincan](https://adminapi.tcddtasimacilik.gov.tr/files/public/d998ed15-2ca6-48a5-9b1d-47a83803d66c-KAYA%C5%9E-S%C4%B0NCAN%202025.pdf). Then run:

```sh
python pipeline/build_baskentray_schedules.py cache/gtfs/tcdd-sincan-kayas-2025.pdf \
  cache/gtfs/tcdd-kayas-sincan-2025.pdf \
  --dates 2026-11-30,2026-12-01,2026-12-02,2026-12-03,2026-12-04
```

The operator states its timetable is effective from 15 December 2024 and describes weekday peak service. This is a representative weekday 08:00–09:00 Europe/Istanbul snapshot for Başkentray commuter rail only; the source does not provide a dated holiday or exception calendar, so the listed dates are not verified individual service days. Ankara's other modes and unmatched stations remain unknown. PDF checksums are recorded in the output. Rebuild schedules whenever station files change; stale fingerprints prevent their use.

For the November 2026 local rebuild, the retained Ankara slice has SHA-256 `09bcea70361c46747a785993272c1f4a533b45b34c430f6512c27facfda7187b`. Its source was Geofabrik's Turkey latest extract; the corresponding [2026-11-24 dated extract](https://download.geofabrik.de/europe/turkey/turkey-261124.osm.pbf) has publisher MD5 `f0ad1924d1d4e3535facb1341e633ed4`. The downloaded national file was removed before its checksum was measured, so that publisher checksum was not independently compared with it. The Dutch provincial sources were Geofabrik's [Utrecht 2026-11-24](https://download.geofabrik.de/europe/netherlands/utrecht/utrecht-261124.osm.pbf) and [Zuid-Holland 2026-11-24](https://download.geofabrik.de/europe/netherlands/zuid-holland/zuid-holland-261124.osm.pbf) extracts; their retained city-slice SHA-256 hashes are Utrecht `1abade301728f427bee8612bac20a4153211f28307fa5d5089cf6d396efb5a50`, Delft `b926f339ebee9757838df54da185650b0de568e5046f97ef06d70396a1136a18`, The Hague `7a711dd7897da3953e37d59f5565cbe37ce8a13810e1371034cd6f7be14958a6`, and Rotterdam `7f991b1720ee87aa8a33729cab4d7594d15cdac084bfa01d4c19762f8aeddcd9`.

## Compare Istanbul before and after M12

Run `python3 pipeline/compare.py` from a fresh clone of this branch on macOS or Linux
with Python 3.12+, Git, Node 22+, npm and an authenticated GitHub CLI. It caches
the pinned release, Atlas builds and two production builds in cache/compare.
Allow several GB and network access on first run. Expired Atlas artifacts are
rebuilt from the pinned source. Ctrl-C stops the four loopback servers.

| Site | Original | New |
|---|---|---|
| Transit Reach | [4180](http://localhost:4180/transit-reach/#city=istanbul) | [4181](http://localhost:4181/transit-reach/#city=istanbul) |
| Neighborhood Atlas | [4182](http://localhost:4182/istanbul/) | [4183](http://localhost:4183/istanbul/) |

[Station schema, sources and rebuild](docs/stations.md) · [Remaining migrations](MIGRATION.md)
