"""Opening-day station nodes in route order. © OpenStreetMap contributors, ODbL.
Passenger service: https://www.metro.istanbul/Hatlarimiz/HatDetay?hat=M12
"""
import json
import subprocess
import tempfile
import osmium
from pathlib import Path
from pyproj import Transformer

NODES = [6934381106, 7806323907, 6934381130, 7806323908, 8080458913,
         7806323909, 6934381205, 6934381215, 7806323910, 6934381255, 6934393201]
CLOSED = {6934381215, 6934381255}
TRANSFERS = {7806323907: "Marmaray", 7806323908: "M4", 7806323910: "M5"}
# Pre-existing M4 Yenisahra and M5 Çarşı station nodes. Each shared row stays
# here; the M12 platforms join it as access points instead of moving it.
SHARED = [(29.0904257, 40.9845938), (29.097392, 41.0259405)]


def read_nodes(pbf):
    nodes = {}
    for node in osmium.FileProcessor(str(pbf), osmium.osm.NODE).with_filter(osmium.filter.IdFilter(NODES)):
        name = {6934381106: "60. Yıl Parkı", 6934381255: "SBÜ Ümraniye Eğitim ve Araştırma Hastanesi"}.get(node.id, node.tags["name"])
        nodes[node.id] = dict(node=node.id, name=name, lon=node.location.lon, lat=node.location.lat)
    return [nodes[i] for i in NODES]


def without_m12(candidates, crs, pbf):
    # Remove platform and station points before mode merging. Retain the
    # pre-existing M4 and M5 platforms at both shared metro complexes.
    project = Transformer.from_crs(4326, crs, always_xy=True).transform
    old = [project(*p) for p in SHARED]
    new = [project(n["lon"], n["lat"]) for n in read_nodes(pbf)]
    def keep(c):
        d = lambda points: min((x-c.x)**2 + (y-c.y)**2 for x,y in points)
        return d(new) > min(250**2, d(old))
    return [c for c in candidates if keep(c)]


def pin_shared(stations, crs):
    """Keep each shared M4/M5 metro row at its original station node."""
    project = Transformer.from_crs(4326, crs, always_xy=True).transform
    for lon, lat in SHARED:
        x, y = project(lon, lat)
        row = min((s for s in stations if s.mode == "m"), key=lambda s: (s.x-x)**2 + (s.y-y)**2)
        if (row.x-x)**2 + (row.y-y)**2 > 250**2:
            raise ValueError(f"No metro row near shared station {lon},{lat}")
        centroid = (row.x, row.y)
        row.access_xy = [p for p in row.access_xy if p != centroid] + [(x, y)]
        row.x, row.y, row.lon, row.lat = x, y, round(lon, 6), round(lat, 6)
    return stations


def export(root):
    """Extend compact active rows with route references and display-only stations."""
    reach = root / "public/reach/v2/istanbul"
    rows = json.loads((root / "public/data/stations/istanbul.json").read_text())
    lines = json.loads((reach / "lines.json").read_text())["lines"]
    ids = next(l["stops"] for l in lines if l["osm"] == "r23131333")
    stops = []
    active = iter(ids)
    for node in read_nodes(root / "cache/pbf/city_istanbul.osm.pbf"):
        nid = node["node"]
        if nid in CLOSED:
            stops.append(dict(node, status="not_yet_open"))
            continue
        i = next(active)
        _, mode, name, lon, lat, inside = rows[i]
        if mode != "m" or not inside or name.replace(" ", "") != node["name"].replace(" ", ""):
            raise ValueError(f"M12 station mismatch at {node}")
        stop = dict(id=i, node=nid, status="open")
        if nid in TRANSFERS:
            stop["transfer"] = TRANSFERS[nid]
        stops.append(stop)
    if len(ids) != 9 or len(set(ids)) != 9:
        raise ValueError("Unexpected service pattern, review opening-day exceptions")
    with tempfile.TemporaryDirectory() as temp:
        route = Path(temp) / "route.osm.pbf"
        subprocess.run(["osmium", "getid", "-r", root / "cache/pbf/city_istanbul.osm.pbf",
                        "r23131333", "-o", route], check=True)
        geometry = [[[n.lat, n.lon] for n in w.nodes]
                    for w in osmium.FileProcessor(str(route)).with_locations() if w.is_way()]
    line = dict(geometry=geometry, ref="M12", mode="m", name="60. Yıl Parkı – Kazım Karabekir", stops=stops)
    data = dict(schema=1, city="istanbul", stations=rows, lines=[line])
    (root / "public/network/istanbul.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    export(Path(__file__).resolve().parents[1])
