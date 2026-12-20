"""Hold the street graph, population and other transit fixed across both runs."""
from build_city import CACHE_DIR, load_cities_config
from population import BUCKET_STEP_M, process_population
from routing import compute_walking_distances
from osm_extract import extract_city_osm



def main():
    city = next(c for c in load_cities_config() if c["id"] == "istanbul")
    results = []
    for active in (False, True):
        osm = extract_city_osm(city, CACHE_DIR, include_m12=active)
        print("stations", len(osm.stations))
        route = compute_walking_distances(osm.node_xy, osm.edge_u, osm.edge_v, osm.edge_len, osm.stations)
        result = process_population(osm.boundary_wgs84, osm.utm_crs, route, CACHE_DIR / "ghsl", None)
        results.append(result)
    for distance in (800, 1609):
        i, remainder = divmod(distance, BUCKET_STEP_M)
        for metric, scale in [("area_curves", .01), ("pop_curves", 1)]:
            values = []
            for result in results:
                curve = getattr(result, metric)[str(result.available_modes_mask)]
                values.append(scale * (curve[i] + (curve[i+1] - curve[i]) * remainder / BUCKET_STEP_M))
            print(distance, metric, *values, "gain", values[1] - values[0])


if __name__ == "__main__":
    main()
