# Feature availability and missing sources

Generated from `public/data/features.json` (256 cities).

| Feature | Cities with data | Cities without |
|---|---|---|
| Network analysis (proposals, catchments, closures, shortcuts, CSV) | 255 | 1 |
| District coverage | 202 | 54 |
| Frequent service (15-min headway) | 56 | 200 |

## Network analysis unavailable

- **dallas**: bundle missing (see build log)

## District coverage unavailable

No usable administrative subdivision in OpenStreetMap (need one admin level with ≥3 units covering ≥90% of populated cells), and no official alternative configured:

abidjan, alexandria, atlanta, baku, birmingham, boston, bristol, cairo, cleveland, copenhagen, dallas, denver, dhaka, doha, dubai, edinburgh, eskisehir, fort-lauderdale, glasgow, guadalajara, guayaquil, honolulu, houston, kitchener-waterloo, kolkata, kuala-lumpur, leeds, liverpool, ljubljana, los-angeles, luanda, manchester, miami, monterrey, montevideo, nizhny-novgorod, orlando, pune, quito, riyadh, sacramento, salvador, san-diego, san-francisco, san-jose, santo-domingo, seattle, sofia, tampa, tekirdag, tel-aviv, trabzon, wellington, yozgat

## Frequent service available

- adelaide: modes c,t — Adelaide Metro
- amsterdam: modes c,f,m,t — OVapi NL GTFS
- ankara: modes c — TCDD Taşımacılık Başkentray weekday timetable (effective 15 Dec 2024); TCDD Başkentray direction timetable
- baltimore: modes m,t — Maryland Transit Administration - Light Rail; Maryland Transit Administration Metro Subway - Metro SubwayLink
- barcelona: modes c,m,t,u — Railways of the Generalitat of Catalonia (Ferrocarrils de la Generalitat de Catalunya); TRAM Barcelona (Tranvía Metropolitano Barcelona); TRAM Barcelona Besós (Tranvía Metropolitano Barcelona)
- bengaluru: modes m — Namma Metro
- berlin: modes c,f,m,t — Verkehrsverbund Berlin-Brandenburg (VBB)
- bilbao: modes m — Metro Bilbao - Metro Bilbao
- boston: modes c,f,m,t — Massachusetts Bay Transportation Authority (MBTA)
- brussels: modes m,t — Société des Transports Intercommunaux de Bruxelles/Maatschappij voor het Intercommunaal Vervoer te Brussel (STIB / MIVB)
- budapest: modes c,f,m,t — Budapesti Közlekedési Központ (BKK)
- calgary: modes t — Calgary Transit
- chicago: modes m — Chicago Transit Authority (CTA)
- cleveland: modes m,t — Greater Cleveland Regional Transit Authority
- cologne: modes c,t — Verkehrsverbund Rhein-Sieg (VRS)
- copenhagen: modes c,f,m,t — Rejseplanen - Denmark Aggregate
- delft: modes c,m,t — OVapi NL GTFS
- edmonton: modes t — Edmonton Transit System
- hamburg: modes c,f,m — Hamburger Verkehrsverbund GmbH (HVV)
- helsinki: modes c,f,m,t — Helsingin seudun liikenne (HSL)
- houston: modes t — METRO Houston
- izmir: modes m,t — TRAM İZMİR; METRO İZMİR
- karlsruhe: modes c,t — Karlsruher Verkehrsverbund
- krakow: modes t — Zarząd Transportu Publicznego w Krakowie (ZTP Kraków) - Tram
- lisbon: modes m — Metro de Lisboa (Metro)
- los-angeles: modes m,t — Los Angeles County Metropolitan Transportation Authority (LA Metro) - Rail
- lyon: modes f,m,t,u — SYTRAL Mobilités - Réseau urbain TCL
- madrid: modes c,t — CRTM - Metros Ligeros de Madrid; CRTM - Cercanías Madrid
- manchester: modes t — Transport for Greater Manchester Arriva in the North West, Atlantic Travel, Bestway Travel, Belle Vue Coaches, Blackburn
- miami: modes t — Miami-Dade Transit
- milan: modes m,t — Azienda Trasporti MIlanesi (ATM) - Accessible to European users only
- munich: modes m,t — Münchner Verkehrsgesellschaft (MVG) - Münchner Verkehrsgesellschaft
- new-york: modes m — Metropolitan Transit Authority (MTA) - NYC Subway
- oslo: modes m,t — Entur - Norway Aggregated
- paris: modes c,m,t,u — Île-de-France Mobilités - Réseaux urbains et interurbains d'Île-de-France Mobilités (IDFM)
- perth: modes c — Transperth
- philadelphia: modes c,m,t — Southeastern Pennsylvania Transportation Authority (SEPTA) - Rail; Southeastern Pennsylvania Transportation Authority (SEPTA) - Bus
- portland: modes c,t,u — TriMet, Portland Streetcar
- prague: modes c,f,m,t,u — Prazska integrovana doprava (PID)
- riga: modes t — Rīgas Satiksme
- rome: modes m,t — Roma Servizi per la Mobilità
- rotterdam: modes c,f,m,t — OVapi NL GTFS
- san-jose: modes t — Santa Clara Valley Transportation Authority (VTA)
- santiago: modes m — Red Metropolitana de Movilida, EFE Trenes de Chile, Bus de Acercamiento Aeropuerto, Metro de Santiago - Dirección de Tra
- seattle: modes c,t — Sound Transit
- sofia: modes m,t — Urban Mobility Center - Sofia Traffic
- the-hague: modes c,m,t — OVapi NL GTFS
- tokyo: modes m,t — Tokyo Metropolitan Bureau of Transportation - Toei Train
- toronto: modes m,t — Toronto Transit Commission (TTC)
- toulouse: modes m,t,u — Toulouse métropole - Réseau urbain Tisséo
- utrecht: modes c,t — OVapi NL GTFS
- valencia: modes m,t — MetroValencia
- vancouver: modes c,f,m — TransLink Vancouver
- warsaw: modes c,m,t — Warszawski Transport Publiczny (ZTM Warszawa)
- wellington: modes c,f,u — Metlink
- zagreb: modes t — Zagrebački Električni Tramvaj

## Frequent service unavailable

200 cities have no configured, verifiable GTFS/timetable source with station matching; their frequent-service panel shows Unavailable.

abidjan, accra, adana, addis-ababa, ahmedabad, alexandria, algiers, almaty, antalya, antwerp, astana, athens, atlanta, auckland, baghdad, baku, bangkok, basel, beijing, belgrade, belo-horizonte, birmingham, bogota, bologna, bordeaux, brasilia, bratislava, brisbane, bristol, bucharest, buenos-aires, bursa, busan, cairo, cape-town, caracas, casablanca, chengdu, chennai, chongqing, colombo, daegu, dakar, dallas, dar-es-salaam, delhi, denizli, denver, dhaka, diyarbakir, doha, dresden, dubai, dublin, durban, dusseldorf, edinburgh, edirne, eskisehir, fort-lauderdale, fortaleza, frankfurt, fukuoka, gaziantep, gdansk, geneva, glasgow, gold-coast, gothenburg, guadalajara, guangzhou, guatemala-city, guayaquil, hangzhou, hanoi, hanover, havana, hiroshima, ho-chi-minh-city, hong-kong, honolulu, hyderabad, incheon, istanbul, jakarta, jeddah, johannesburg, kampala, kaohsiung, karachi, kawasaki, kayseri, kazan, kinshasa, kirklareli, kitchener-waterloo, kobe, kocaeli, kolkata, konya, kuala-lumpur, kyiv, kyoto, la-paz, lagos, lahore, leeds, leipzig, lille, lima, liverpool, ljubljana, london, luanda, lucknow, manila, marrakesh, marseille, medellin, melbourne, mersin, mexico-city, minneapolis, minsk, monterrey, montevideo, montreal, moscow, mumbai, nagoya, nairobi, nanjing, naples, nizhny-novgorod, novosibirsk, nuremberg, orlando, osaka, ottawa, panama-city, phoenix, pittsburgh, porto, porto-alegre, pune, quebec-city, quito, rabat, recife, rio-de-janeiro, riyadh, sacramento, saint-petersburg, salt-lake-city, salvador, samara, samsun, san-diego, san-francisco, sanliurfa, santo-domingo, sao-paulo, sapporo, sendai, seoul, seville, shanghai, shenzhen, shymkent, singapore, st-louis, stockholm, strasbourg, stuttgart, sydney, taichung, taipei, tallinn, tampa, tashkent, tbilisi, tehran, tekirdag, tel-aviv, thessaloniki, trabzon, tunis, turin, vienna, vilnius, washington-dc, winnipeg, wroclaw, wuhan, xian, yangon, yekaterinburg, yokohama, yozgat, zurich

## Frequent service: modes present in the city but missing from its timetable source

- ankara: no schedule data for metro, tram/light rail, funicular/other
- baltimore: no schedule data for commuter rail, ferry
- barcelona: no schedule data for ferry
- bengaluru: no schedule data for commuter rail, ferry
- berlin: no schedule data for funicular/other
- bilbao: no schedule data for tram/light rail, commuter rail, ferry, funicular/other
- boston: no schedule data for BRT
- brussels: no schedule data for commuter rail, ferry
- budapest: no schedule data for funicular/other
- calgary: no schedule data for commuter rail, ferry, funicular/other
- chicago: no schedule data for tram/light rail, commuter rail, ferry
- cleveland: no schedule data for commuter rail, ferry
- cologne: no schedule data for metro, ferry, funicular/other
- delft: no schedule data for ferry
- edmonton: no schedule data for commuter rail
- hamburg: no schedule data for tram/light rail
- houston: no schedule data for commuter rail, ferry
- izmir: no schedule data for commuter rail, ferry, funicular/other
- karlsruhe: no schedule data for ferry
- krakow: no schedule data for commuter rail, ferry
- lisbon: no schedule data for tram/light rail, commuter rail, ferry, funicular/other
- los-angeles: no schedule data for commuter rail, BRT, ferry, funicular/other
- lyon: no schedule data for commuter rail
- madrid: no schedule data for metro, funicular/other
- manchester: no schedule data for commuter rail, ferry
- miami: no schedule data for metro, commuter rail, ferry
- milan: no schedule data for commuter rail, ferry
- munich: no schedule data for commuter rail
- new-york: no schedule data for tram/light rail, commuter rail, ferry, funicular/other
- oslo: no schedule data for commuter rail, ferry
- paris: no schedule data for ferry
- perth: no schedule data for metro, tram/light rail, ferry
- philadelphia: no schedule data for ferry
- riga: no schedule data for commuter rail, ferry
- rome: no schedule data for commuter rail, ferry
- san-jose: no schedule data for metro, commuter rail, funicular/other
- santiago: no schedule data for tram/light rail, commuter rail, funicular/other
- seattle: no schedule data for ferry
- sofia: no schedule data for commuter rail, funicular/other
- the-hague: no schedule data for ferry
- tokyo: no schedule data for commuter rail, ferry, funicular/other
- toronto: no schedule data for commuter rail, ferry, funicular/other
- toulouse: no schedule data for commuter rail
- utrecht: no schedule data for ferry
- valencia: no schedule data for commuter rail, ferry
- warsaw: no schedule data for ferry
- zagreb: no schedule data for commuter rail, funicular/other
