"""Compare the canonical export with the Atlas mirror. Run from either checkout."""
import argparse
import filecmp
import hashlib
import json
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parents[1]


def compare(left, right):
    if not filecmp.cmp(left, right, shallow=False):
        raise ValueError(f"station data differs: {left} vs {right}")


def sync(transit, atlas, update=False):
    source = transit / "public/network"
    mirror = atlas / "data/network"
    mapping = transit / "src/atlas-cities.json"
    cities = json.loads(mapping.read_text())
    atlas_ids = json.loads((atlas / "data/reach-cities.json").read_text())
    for key in ("map", "atlas"):
        if cities[key] != atlas_ids[key]:
            raise ValueError(f"shared city {key} differs")
    shared = {cities["map"].get(s, s) for s in cities["atlas"]}
    backlog = json.loads((source / "pending.json").read_text())
    if len(set(backlog)) != len(backlog) or set(backlog) - shared or "istanbul" in backlog:
        raise ValueError("invalid migration backlog")
    active = sorted(shared - set(backlog))
    print("Checking", active, "pending", backlog)
    for name in ["pending.json"] + [f"{city}.json" for city in active]:
        if update:
            shutil.copyfile(source / name, mirror / name)
        compare(source / name, mirror / name)
    for city in active:
        reach = transit / "public/reach/v2"
        dest = atlas / "data/reach/v2"
        manifest = json.loads((reach / city / "manifest.json").read_text())
        if set(manifest["files"]) != {"stations.json", "lines.json", "walk.bin", "pop.bin"}:
            raise ValueError(f"{city}: unexpected graph files")
        for name in ["index.json", f"{city}/manifest.json"] + [f"{city}/{n}" for n in manifest["files"]]:
            if update:
                (dest / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(reach / name, dest / name)
            compare(reach / name, dest / name)
        for name, meta in manifest["files"].items():
            if hashlib.sha256((reach / city / name).read_bytes()).hexdigest() != meta["sha256"]:
                raise ValueError(f"{city}: stale reach manifest for {name}")
        data = json.loads((source / f"{city}.json").read_text())
        if data["city"] != city or data["schema"] != 1:
            raise ValueError(f"{city}: invalid station export")
        rows = data["stations"]
        if not rows or [r[0] for r in rows] != list(range(len(rows))):
            raise ValueError(f"{city}: invalid station ids")
        compact = json.loads((source / f"stations/{city}.json").read_text())
        walk = json.loads((reach / city / "stations.json").read_text())["stations"]
        if rows != compact or rows != [[i,m,n,x,y,b] for i,n,m,y,x,b,_ in walk]:
            raise ValueError(f"{city}: walking stations differ from canonical rows")
        for row in rows:
            if row[1] not in list("mtcbfu") or row[5] not in (0, 1):
                raise ValueError(f"{city}: invalid station {row}")
        if city == "istanbul":
            line = next(l for l in data["lines"] if l["ref"] == "M12")
            closed = [s for s in line["stops"] if s["status"] == "not_yet_open"]
            ids = [s["id"] for s in line["stops"] if s["status"] == "open"]
            routes = json.loads((reach / city / "lines.json").read_text())["lines"]
            if (len(set(ids)) != 9 or len(ids) != 9 or
                    [s["node"] for s in closed] != [6934381215, 6934381255] or
                    any(abs(s["lat"]-r[4]) + abs(s["lon"]-r[3]) < .001 for s in closed for r in rows if r[1]=="m") or
                    sorted(l["stops"] for l in routes if l["ref"]=="M12") != sorted([ids, ids[::-1]])):
                raise ValueError("M12 service disagrees with opening-day inventory")
        for line in data["lines"]:
            for stop in line["stops"]:
                if stop["status"] == "open":
                    if rows[stop["id"]][1] != line["mode"]:
                        raise ValueError(f"{city}: wrong mode {stop}")
                elif stop["status"] != "not_yet_open" or "id" in stop:
                    raise ValueError(f"{city}: invalid status {stop}")
    print("Station data matches")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("peer", type=Path)
    parser.add_argument("--update", action="store_true", help="copy Transit Reach exports into Atlas")
    args = parser.parse_args()
    tr, na = (ROOT, args.peer) if (ROOT / "cities.json").exists() else (args.peer, ROOT)
    sync(tr, na, args.update)
