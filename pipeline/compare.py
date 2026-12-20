"""Run from a clean Transit Reach checkout. No changes to either working tree."""
import hashlib
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tarfile
import tempfile
import time
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CACHE = Path(os.environ.get("M12_CACHE", ROOT / "cache/compare")).resolve()
BASE_TR = "d76696c67db3c268ae745ed62dcefaaab21528da"
BASE_ATLAS = "3a53f572d4260f06c08f7245a95bb3d5daa0f4bf"
NEW_ATLAS = "e45a23df425a7ebf3ca67422c8ff564d9b77ec3c"
OWNER = "Torehan06"
DIGEST = "4b663943e7acc38cb5b7e176ced299fc45d6b96dbb6eeae1f1ecb3e8a45b02e1"


def run(cwd, *args, **kwargs):
    sp.run(args, cwd=cwd, check=True, **kwargs)


def source(repo, sha, path):
    path.mkdir()
    if repo == "transit-reach" and sp.run(["git", "cat-file", "-e", sha], cwd=ROOT).returncode == 0:
        with sp.Popen(["git", "archive", sha], cwd=ROOT, stdout=sp.PIPE) as proc:
            with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
                tar.extractall(path, filter="data")
            if proc.wait():
                raise RuntimeError("git archive failed")
    else:
        run(path, "git", "init", "-q")
        run(path, "git", "fetch", "--depth=1", f"https://github.com/{OWNER}/{repo}.git", sha)
        run(path, "git", "checkout", "--detach", sha)


def release():
    dest = CACHE / "data-v4"
    if (dest / "complete").is_file():
        return dest / "data"
    archive = CACHE / "transit-reach-data.tar"
    if not archive.exists():
        run(CACHE, "gh", "release", "download", "data-v4", "-R", OWNER + "/transit-reach",
            "-p", archive.name, "-O", archive.with_suffix(".part"), "--clobber")
        archive.with_suffix(".part").replace(archive)
    with archive.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != DIGEST:
            raise RuntimeError(f"Unexpected data-v4 hash in {archive}")
    with tarfile.open(archive) as tar:
        tar.extractall(dest, members=(m for m in tar if m.name.startswith("data/") and m.isfile()), filter="data")
    (dest / "complete").touch()
    return dest / "data"


def atlas(sha):
    dest = CACHE / ("atlas-" + sha)
    if (dest / "istanbul/index.html").is_file():
        return dest
    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        work = Path(tmp)
        # Expired Actions artifacts fall back to the original source build.
        api = f"repos/{OWNER}/neighborhood-atlas/actions/artifacts"
        result = sp.run(["gh", "api", api + "?name=site-dist&per_page=100"], capture_output=True)
        artifacts = json.loads(result.stdout)["artifacts"] if result.returncode == 0 else []
        artifact = next((a for a in artifacts if not a["expired"] and
                         (a.get("workflow_run") or {}).get("head_sha") == sha), None)
        if artifact:
            with (work / "site.zip").open("wb") as out:
                run(work, "gh", "api", f"{api}/{artifact['id']}/zip", stdout=out)
            with zipfile.ZipFile(work / "site.zip") as z:
                z.extractall(work / "dist")
        else:
            source("neighborhood-atlas", sha, work / "src")
            work /= "src"
            run(work, sys.executable, "-m", "venv", ".venv")
            py = work / ".venv/bin/python"
            run(work, py, "-m", "pip", "install", "-r", "pipeline/requirements.txt")
            run(work, "bash", "pipeline/fetch_sources.sh")
            for step in ("01_base", "osm_rail", "osm_levels", "02_features", "04_details", "03_build", "world/w_build", "fetch_reach"):
                run(work / "pipeline", py, step + ".py")
        rail = json.loads((work / "dist/istanbul/rail-q.json").read_text())
        if any(l.get("ref") == "M12" for l in rail["lines"]) != (sha == NEW_ATLAS):
            raise RuntimeError("Atlas comparison revision mismatch")
        (work / "dist").rename(dest)
    return dest


def transit(sha, data, atlas_path):
    site = CACHE / ("tr-" + sha)
    if not (site / "complete").exists():
        with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
            work = Path(tmp) / "src"
            source("transit-reach", sha, work)
            run(work, "npm", "ci", "--no-audit", "--no-fund")
            run(work, "npm", "run", "build", env={**os.environ, "VITE_REACH_BASE_URL": "/transit-reach/reach/v1"})
            (work / "dist/data").symlink_to(data, target_is_directory=True)
            (work / "dist/reach").mkdir(exist_ok=True)
            (work / "dist/reach/v1").symlink_to(atlas_path / "reach/v1", target_is_directory=True)
            (work / "complete").touch()
            work.rename(site)
    return site


def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    head = sp.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    data = release()
    children = []
    try:
        for i, (tr, na) in enumerate(((BASE_TR, BASE_ATLAS), (head, NEW_ATLAS))):
            a = atlas(na)
            t = transit(tr, data, a)
            children.append(sp.Popen([sys.executable, "-m", "http.server", str(4182+i), "--bind", "127.0.0.1"], cwd=a))
            children.append(sp.Popen(["node", "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1",
                                      "--port", str(4180+i), "--strictPort"], cwd=t))
        for url in ["http://localhost:4180/transit-reach/#city=istanbul",
                    "http://localhost:4181/transit-reach/#city=istanbul",
                    "http://localhost:4182/istanbul/", "http://localhost:4183/istanbul/"]:
            for _ in range(60):
                if any(p.poll() is not None for p in children):
                    raise RuntimeError("One comparison server exited")
                try:
                    with urllib.request.urlopen(url, timeout=2) as r:
                        if r.status == 200:
                            break
                except OSError:
                    time.sleep(.25)
            else:
                raise RuntimeError("Failed to serve " + url)
            print(url, flush=True)
        while all(p.poll() is None for p in children):
            time.sleep(1)
        raise RuntimeError("Comparison server stopped")
    except KeyboardInterrupt:
        pass
    finally:
        for p in children:
            p.terminate()
            p.wait()


if __name__ == "__main__":
    main()
