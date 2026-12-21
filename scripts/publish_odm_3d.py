#!/usr/bin/env python3
"""Publish one 3D build as a God's Eye View 3D layer.

ODM build (OpenDroneMap):
    publish_odm_3d.py --source S4:/srv/odm/data/<build-uuid> \
        --id odm-3d-9be42b4f --name "Example Ranch shop area 3D (2026-10-31)"

Gaussian splat, already exported as a 3D Tiles directory:
    publish_odm_3d.py --splat S4:/srv/splats/<name>/tileset \
        --ground-m 112.4 --id odm-3d-9be42b4f --name "Example Ranch splat"

Runs on any host that can ssh to the source host and to S1 (the map store).
The build's tile folder is streamed to S1 (no local copy), every file is
checked against a SHA256 list taken at the source, and only then is the layer
added to hires/m2/overlays.json (atomic write, backup kept). The GEV server
picks the new layer up from the manifest on its own; no restart.

What it does, in order (any failure stops and leaves the manifest untouched):
  1. check the arguments and the source (tileset.json, size; for ODM a DTM)
  2. stream the tileset to S1 staging, verify every SHA256, check that every
     tile file the tileset names exists
  3. read the bare-ground height (median of the ODM DTM, via the gdal python
     on S1; a splat has no DTM and needs an explicit --ground-m) and the
     footprint (from the georeferenced tileset)
  4. move the folder into hires/odm3d/<id>/, add the manifest entry
  5. fetch tileset.json back over HTTP from the S1 origin and compare

A splat tileset is already Z-up: the ODM bounding-box correction is not
applied to it (the file is published unchanged). --phone-splat publishes a
lower-detail phone variant next to it and records phone_archive, which the
GEV relay and the panel already understand.

Nothing in the source data is changed or deleted. Re-running with an existing
id is refused (use a new id for a new build). --dry-run does steps 1 and 3
only and prints the manifest entry.

Logging: every line goes to stdout and to syslog (tag gev-publish-odm3d,
priority = level), which the Fleet journald integration ships to
Elasticsearch (logs-journald.generic: host.name, process name, priority,
message). Nothing secret is ever logged; ssh needs no password.
Set GEV_PUBLISH_NO_SYSLOG=1 to skip the syslog line (stdout/stderr unchanged); the
GEV test suites do, so their negative cases do not look like production failures.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shlex
import socket
import subprocess
import sys
import time

S1 = "S1"
STORE = "/srv/gev-basemap/hires"
MANIFEST = f"{STORE}/m2/overlays.json"
# The address the tile server answers on is private. The code carries an example address; the real one comes from
# GEV_ODM_ORIGIN in the environment or in ~/.config/gev/publish_odm_3d.env (KEY=VALUE lines, never committed).
def _origin() -> str:
    value = os.environ.get("GEV_ODM_ORIGIN", "").strip()
    if not value:
        try:
            with open(os.path.expanduser("~/.config/gev/publish_odm_3d.env"), encoding="utf-8") as fh:
                for line in fh:
                    key, _, rest = line.strip().partition("=")
                    if key == "GEV_ODM_ORIGIN":
                        value = rest.strip().strip("\"'")
        except OSError:
            pass
    return value.rstrip("/") if re.fullmatch(r"https?://[A-Za-z0-9._:\[\]-]+(/[A-Za-z0-9._/-]*)?/?", value) else ""


ORIGIN = _origin() or "http://10.250.0.101:8480/hires"
ORIGIN_CONFIGURED = bool(_origin())
GDAL_PY = "/opt/gev-basemap/gdalenv/bin/python3"
# The GEV relay (overlaysProxy.js ODM3D_FILE_ROUTE) serves only these file names.
TILE_URI_RE = re.compile(r"^(?:[A-Za-z0-9_-]{1,64}/){0,2}[A-Za-z0-9_-]{1,96}\.(?:json|b3dm|glb|i3dm|pnts|cmpt|jpg|png)$")
ID_RE = re.compile(r"^odm-[a-z0-9][a-z0-9-]{0,26}$")
# overlaysProxy.js ID: the phone variant's id is `<id>-phone`, and the relay
# refuses anything longer than 32 characters.
RELAY_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
NAME_RE = re.compile(r"^[A-Za-z0-9 /&+().,'-]{1,80}$")
CREDIT_RE = NAME_RE
FINISHED_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}([+-]\d{2}:\d{2}|Z)$")
SRC_RE = re.compile(r"^(?:(?P<host>[A-Za-z0-9._-]+):)?(?P<path>/[A-Za-z0-9._/-]+)$")
BUILD_RE = re.compile(r"^[0-9a-f][0-9a-f-]{7,39}$")
# Host names that may appear in logs, errors and the manifest. Anything else
# (a typo, or a secret pasted where a host belongs) is shown as <host>.
SHOWN_HOST_RE = re.compile(r"^(?:[Ss]\d{1,2}|server\d{1,2}|localhost|(?:\d{1,3}\.){3}\d{1,3})$")
TAG = "gev-publish-odm3d"
PRIORITY = {"info": "user.info", "warn": "user.warning", "error": "user.err"}
FT = 0.3048


def shown_host(host: str | None) -> str:
    """A host name safe to log: fleet names and plain IPv4 only."""
    if not host:
        return "local"
    return host if SHOWN_HOST_RE.fullmatch(host) else "<host>"


class Fail(Exception):
    pass


class QuietParser(argparse.ArgumentParser):
    """argparse echoes the offending value in its messages; a value can be a
    token, so say only that the command line was not accepted."""

    def error(self, message):
        self.exit(2, "ERROR bad command line: a value is missing, unknown or out of range (run with --help)\n")


def finite(lo, hi):
    def parse(text):
        try:
            value = float(text)
        except ValueError:
            raise argparse.ArgumentTypeError("must be a number") from None
        if not (math.isfinite(value) and lo <= value <= hi):
            raise argparse.ArgumentTypeError(f"must be a finite number from {lo} to {hi}")
        return value

    return parse


def log(level: str, message: str) -> None:
    line = f"{level.upper()} {message}"
    print(line, flush=True, file=sys.stderr if level == "error" else sys.stdout)
    if os.environ.get("GEV_PUBLISH_NO_SYSLOG") == "1":
        return  # test suites set this so their deliberate negative cases never reach the production journal tag
    try:
        subprocess.run(
            ["logger", "-t", TAG, "-p", PRIORITY[level], "--", message],
            check=False,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        pass  # stdout still has it; never fail a publish over logging


def run(cmd, *, check=True, input=None, timeout=3600, capture=True):
    result = subprocess.run(
        cmd,
        input=input,
        text=True,
        capture_output=capture,
        timeout=timeout,
        check=False,
    )
    if check and result.returncode != 0:
        # Size only: a child's stderr can repeat the paths, hosts or tokens it
        # was given. Re-run the failing step by hand to read it.
        size = len(result.stderr or "") + len(result.stdout or "")
        raise Fail(f"command failed (exit {result.returncode}): {cmd[0]}, {size} bytes of output not shown")
    return result


def sh(host: str | None, command: str, **kw):
    """Run a shell command locally (host None) or over ssh."""
    if host:
        return run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, command], **kw)
    return run(["bash", "-c", command], **kw)


def remote_test(host: str | None, command: str) -> bool:
    """The answer to a remote `test` command, or raise if there is no answer.

    `test` has exactly two honest exit codes: 0 (true) and 1 (false). ssh
    losing the connection (255), a remote shell/fork error (2) or a timeout say
    nothing about the path. Treating those as "absent" is how a dropped link
    turns into a published layer, so they raise instead.
    """
    result = sh(host, command, check=False)
    if result.returncode == 0:
        return True
    if result.returncode == 1:
        return False
    raise Fail(
        f"could not read {shown_host(host)} state (exit {result.returncode}); "
        "no manifest entry was added"
    )


def staging_token() -> str:
    """A token unique to this run across every host that shares the S1 store.

    pid + nanosecond clock is unique within one machine but not across machines:
    two hosts can hand out the same pid at the same clock tick. The hostname
    separates hosts, and the random suffix covers a reused hostname or a
    simultaneous start. Staging folders must never be shared, because a run
    removes its own staging path on failure.
    """
    host = re.sub(r"[^A-Za-z0-9_-]", "_", socket.gethostname())[:40] or "host"
    return f"{host}-{os.getpid()}-{time.time_ns()}-{os.urandom(8).hex()}"


# ---- geometry: georeferenced tileset -> lon/lat footprint ------------------
A = 6378137.0
F = 1 / 298.257223563
E2 = F * (2 - F)


def ecef_to_geodetic(x, y, z):
    lon = math.atan2(y, x)
    p = math.hypot(x, y)
    lat = math.atan2(z, p * (1 - E2))
    h = 0.0
    for _ in range(8):
        n = A / math.sqrt(1 - E2 * math.sin(lat) ** 2)
        h = p / math.cos(lat) - n
        lat = math.atan2(z, p * (1 - E2 * n / (n + h)))
    return math.degrees(lon), math.degrees(lat), h


def _swap_boxes(node: dict) -> None:
    """Rewrite every bounding box from ODM's Y-up convention to Z-up, in place.

    ODM/obj2tiles writes the tile meshes with x east, y north, z up (heights
    are absolute, the root transform puts the origin on the ellipsoid) but
    declares the bounding boxes as if the mesh were glTF Y-up:
    (x, y, z) = (east, -up, north). Cesium then culls and refines by boxes
    that do not enclose the mesh. Mapping the boxes to (east, north, up)
    and declaring gltfUpAxis Z makes them describe what is drawn. Only
    tileset.json changes; no tile file is touched.
    """
    box = (node.get("boundingVolume") or {}).get("box")
    if isinstance(box, list) and len(box) == 12:
        cx, cy, cz = box[0:3]
        hx, hy, hz = abs(box[3]), abs(box[7]), abs(box[11])
        node["boundingVolume"]["box"] = [cx, cz, -cy, hx, 0, 0, 0, hz, 0, 0, 0, hy]
    for child in node.get("children", []) or []:
        _swap_boxes(child)


def fix_tileset(tileset: dict) -> dict:
    fixed = json.loads(json.dumps(tileset))
    root = fixed["root"]
    if (fixed.get("asset") or {}).get("gltfUpAxis") not in (None, "Y"):
        raise Fail("tileset already declares an up axis other than Y: not the ODM export this script knows")
    _swap_boxes(root)
    fixed.setdefault("asset", {})["gltfUpAxis"] = "Z"
    fixed.setdefault("extras", {})["byrdit"] = "bounding boxes mapped from ODM Y-up to Z-up by publish_odm_3d.py; tile files untouched"
    return fixed


def _boxes(node: dict, out: list) -> None:
    box = (node.get("boundingVolume") or {}).get("box")
    if isinstance(box, list) and len(box) == 12:
        out.append(box)
    for child in node.get("children", []) or []:
        _boxes(child, out)


def footprint(tileset: dict) -> tuple[list[float], float, tuple[float, float]]:
    """([w, s, e, n], origin height, (lowest, highest) local z) of a FIXED tileset.

    Union of the child boxes in the tileset's local ENU frame (x east,
    y north, z up), moved to the earth by root.transform.
    """
    root = tileset["root"]
    m = root.get("transform")
    if not (isinstance(m, list) and len(m) == 16):
        raise Fail("tileset.json root has no transform: not an ODM georeferenced tileset")
    boxes: list = []
    _boxes(root, boxes)
    if not boxes:
        raise Fail("tileset.json has no bounding boxes")
    xs, ys, zs = [], [], []
    for box in boxes:
        cx, cy, cz = box[0:3]
        hx = abs(box[3]) + abs(box[6]) + abs(box[9])
        hy = abs(box[4]) + abs(box[7]) + abs(box[10])
        hz = abs(box[5]) + abs(box[8]) + abs(box[11])
        xs += [cx - hx, cx + hx]
        ys += [cy - hy, cy + hy]
        zs += [cz - hz, cz + hz]
    lons, lats = [], []
    for lx in (min(xs), max(xs)):
        for ly in (min(ys), max(ys)):
            ex = m[0] * lx + m[4] * ly + m[12]
            ey = m[1] * lx + m[5] * ly + m[13]
            ez = m[2] * lx + m[6] * ly + m[14]
            lon, lat, _ = ecef_to_geodetic(ex, ey, ez)
            lons.append(lon)
            lats.append(lat)
    origin_h = ecef_to_geodetic(m[12], m[13], m[14])[2]
    bounds = [round(min(lons), 6), round(min(lats), 6), round(max(lons), 6), round(max(lats), 6)]
    return bounds, origin_h, (min(zs), max(zs))


def tile_uris(node: dict, out: set[str]) -> None:
    content = node.get("content") or {}
    uri = content.get("uri") or content.get("url")
    if uri:
        out.add(uri)
    for child in node.get("children", []) or []:
        tile_uris(child, out)


# ---- steps ------------------------------------------------------------------
def safe_source(host, path) -> str:
    """host:<build folder> for logs and the manifest; anything not shaped like a
    build id (a uuid) is shown as <custom> so a stray token in a path is never logged."""
    name = path.rstrip("/").rsplit("/", 1)[-1]
    shown = name if BUILD_RE.fullmatch(name) else "<custom>"
    return f"{shown_host(host)}:{shown}"


def safe_id(value) -> str:
    return value if isinstance(value, str) and ID_RE.fullmatch(value) else "<invalid>"


def parse_source(value: str):
    m = SRC_RE.fullmatch(value)
    if not m:
        raise Fail("--source must be [host:]/absolute/path with plain characters")
    return m.group("host"), m.group("path").rstrip("/")


def check_args(args) -> None:
    if not ORIGIN_CONFIGURED and not args.dry_run:
        raise Fail("GEV_ODM_ORIGIN is not set (or is not a http(s) address): set it in the environment or in ~/.config/gev/publish_odm_3d.env before publishing; nothing was copied")
    if not ID_RE.fullmatch(args.id):
        raise Fail("--id must look like odm-3d-<8 hex>: lower case, starts with odm- (that prefix files it under Ranch builds)")
    if not NAME_RE.fullmatch(args.name):
        raise Fail("--name: 1-80 chars of letters, digits, space and / & + ( ) . , ' - (no colon)")
    if not CREDIT_RE.fullmatch(args.credit):
        raise Fail("--credit has characters the GEV manifest check refuses")
    if args.canopy_default_ft not in ("none", "90", "120"):
        raise Fail("--canopy-default-ft must be none, 90 or 120")
    finished_at = getattr(args, "finished_at", None)
    if finished_at is not None and not FINISHED_RE.fullmatch(finished_at):
        raise Fail("--finished-at must be an ISO timestamp like 2026-11-29T02:27:46-06:00")
    source = getattr(args, "source", None)
    splat = getattr(args, "splat", None)
    phone_splat = getattr(args, "phone_splat", None)
    if bool(source) == bool(splat):
        raise Fail("give exactly one source: --source (an ODM build folder) or --splat (a 3D Tiles directory)")
    if splat and args.ground_m is None:
        raise Fail("--splat requires an explicit --ground-m: a splat tileset has no ODM DTM to read the ground height from")
    if phone_splat:
        if not splat:
            raise Fail("--phone-splat is the phone variant of --splat; it cannot be used with --source")
        phone_id = f"{args.id}-phone"
        if not RELAY_ID_RE.fullmatch(phone_id):
            raise Fail("--id is too long for a phone variant: '<id>-phone' must fit the GEV relay id (32 chars)")


def read_tileset(host, model):
    """tileset.json, byte size and file count of a tile folder (ODM or splat)."""
    out = sh(host, f"cat {shlex.quote(model)}/tileset.json").stdout
    try:
        tileset = json.loads(out)
    except ValueError as error:
        raise Fail(f"tileset.json is not JSON: {error}") from None
    size = int(sh(host, f"du -sb {shlex.quote(model)} | cut -f1").stdout.strip())
    count = int(sh(host, f"find {shlex.quote(model)} -type f | wc -l").stdout.strip())
    return tileset, size, count


def read_source(host, path):
    model = f"{path}/3d_tiles/model"
    tileset, size, count = read_tileset(host, model)
    sh(host, f"test -f {shlex.quote(path)}/odm_dem/dtm.tif")
    return model, tileset, size, count


def read_splat(host, path):
    """--splat names the tileset directory itself; there is no ODM DTM."""
    tileset, size, count = read_tileset(host, path)
    return path, tileset, size, count


def source_hashes(host, model) -> dict[str, str]:
    out = sh(
        host,
        f"cd {shlex.quote(model)} && find . -type f -print0 | sort -z | xargs -0 sha256sum",
        timeout=7200,
    ).stdout
    hashes = {}
    for line in out.splitlines():
        digest, _, name = line.partition("  ")
        hashes[name[2:] if name.startswith("./") else name] = digest
    return hashes


def stream(host, model, stage) -> None:
    """tar | tar over ssh: source -> S1 staging, no local copy."""
    src = (
        f"tar -C {shlex.quote(model)} -cf - ."
    )
    dst = f"mkdir -p {shlex.quote(stage)} && tar -C {shlex.quote(stage)} -xf -"
    left = ["ssh", "-o", "BatchMode=yes", host, src] if host else ["bash", "-c", src]
    right = ["ssh", "-o", "BatchMode=yes", S1, dst]
    p1 = subprocess.Popen(left, stdout=subprocess.PIPE)
    p2 = subprocess.Popen(right, stdin=p1.stdout)
    p1.stdout.close()
    r2 = p2.wait()
    r1 = p1.wait()
    if r1 or r2:
        raise Fail(f"stream failed (source rc={r1}, S1 rc={r2})")


def verify_stage(stage, hashes) -> None:
    out = sh(
        S1,
        f"cd {shlex.quote(stage)} && find . -type f -print0 | sort -z | xargs -0 sha256sum",
        timeout=7200,
    ).stdout
    got = {}
    for line in out.splitlines():
        digest, _, name = line.partition("  ")
        got[name[2:] if name.startswith("./") else name] = digest
    missing = sorted(set(hashes) - set(got))
    extra = sorted(set(got) - set(hashes))
    bad = sorted(n for n in hashes if n in got and got[n] != hashes[n])
    if missing or extra or bad:
        raise Fail(f"checksum mismatch: {len(missing)} missing, {len(extra)} extra, {len(bad)} differ")


GROUND_SCRIPT = r"""
import sys, numpy as np
from osgeo import gdal
gdal.DontUseExceptions()  # the MrSID plugin on S1 is missing a library; exceptions would trip on it
ds = gdal.Open(sys.argv[1])
if ds is None: sys.exit('cannot open DTM')
b = ds.GetRasterBand(1); nd = b.GetNoDataValue()
a = b.ReadAsArray(buf_xsize=min(ds.RasterXSize, 2000), buf_ysize=min(ds.RasterYSize, 2000)).astype("float64")
a = a[np.isfinite(a)]
if nd is not None: a = a[a != nd]
if a.size < 1000: sys.exit("DTM has too few valid cells")
p = np.percentile(a, [5, 50, 95])
print("%.2f %.2f %.2f" % tuple(p))
"""


def ground_height(host, path) -> tuple[float, float, float]:
    dtm = f"{path}/odm_dem/dtm.tif"
    stage_tmp = sh(S1, "mktemp /tmp/odm3d-dtm.XXXXXXXX").stdout.strip()
    if not re.match(r"^/tmp/odm3d-dtm\.[A-Za-z0-9]{8}$", stage_tmp):
        raise Fail("could not make a temp file on S1")
    cmd = f"cat {shlex.quote(dtm)}"
    left = ["ssh", "-o", "BatchMode=yes", host, cmd] if host else ["bash", "-c", cmd]
    right = ["ssh", "-o", "BatchMode=yes", S1, f"cat > {shlex.quote(stage_tmp)}"]
    p1 = subprocess.Popen(left, stdout=subprocess.PIPE)
    p2 = subprocess.Popen(right, stdin=p1.stdout)
    p1.stdout.close()
    if p2.wait() or p1.wait():
        sh(S1, f"rm -f {shlex.quote(stage_tmp)}", check=False)
        raise Fail("could not copy dtm.tif to S1 for the ground height")
    try:
        out = run(
            ["ssh", "-o", "BatchMode=yes", S1, f"{GDAL_PY} - {shlex.quote(stage_tmp)} 2>/dev/null"],
            input=GROUND_SCRIPT,
        ).stdout.split()
    finally:
        sh(S1, f"rm -f {shlex.quote(stage_tmp)}", check=False)
    try:
        lo, mid, hi = (float(v) for v in out[-3:])
    except ValueError:
        raise Fail("ground height step printed nothing usable") from None
    return lo, mid, hi


def manifest_lacks(layer_id: str) -> bool | None:
    """Whether the S1 manifest was read and does not list the id.

    True / False are real answers. None means the manifest could not be read
    (ssh lost, remote error, unparseable output): the caller must treat that
    as "unknown" and delete nothing.
    """
    program = (
        "import json,sys; d=json.load(open(sys.argv[1])); "
        "print('LACKS' if not any(l.get('id')==sys.argv[2] for l in d['layers']) else 'LISTED')"
    )
    result = run(
        ["ssh", "-o", "BatchMode=yes", S1, f"python3 -c {shlex.quote(program)} {shlex.quote(MANIFEST)} {shlex.quote(layer_id)}"],
        check=False,
    )
    if result.returncode != 0:
        return None
    answer = result.stdout.strip()
    if answer == "LACKS":
        return True
    if answer == "LISTED":
        return False
    return None


def add_manifest_entry(entry: dict) -> None:
    """Atomic add on S1: backup, id must be new, write tmp, rename."""
    program = r"""
import fcntl, json, math, os, sys, time, shutil
entry = json.loads(sys.stdin.read()); M = sys.argv[1]
# one writer at a time (the other publish scripts do not lock; this one does not race itself)
lock = open(M + ".lock", "w"); fcntl.flock(lock, fcntl.LOCK_EX)
d = json.load(open(M))
if any(l.get("id") == entry["id"] for l in d["layers"]): sys.exit("id exists in manifest")
bak = M + ".bak-odm3d-" + time.strftime("%Y%m%d-%H%M%S"); shutil.copy2(M, bak)
d["layers"].append(entry)
d["generated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
d["note"] = d.get("note", "") + " | publish_odm_3d: +3d layer " + entry["id"]
text = json.dumps(d, indent=1, allow_nan=False)   # NaN / Infinity are not JSON: refuse, never write
tmp = "%s.tmp.%d" % (M, os.getpid())
with open(tmp, "w") as f:
    f.write(text); f.flush(); os.fsync(f.fileno())
shutil.copystat(M, tmp)                            # same mode and times as the manifest it replaces
os.replace(tmp, M)
print("backup", bak, "layers", len(d["layers"]))
"""
    out = run(
        ["ssh", "-o", "BatchMode=yes", S1, f"python3 -c {shlex.quote(program)} {shlex.quote(MANIFEST)}"],
        input=json.dumps(entry),
    ).stdout.strip()
    log("info", f"manifest updated: {out}")


def publish_folder(host, model, final, stage, count, tileset, fixed_text=None):
    """Copy one tile folder to S1 staging, verify it, and move it into place.

    fixed_text is the corrected ODM tileset.json; None publishes the source
    tileset unchanged (a splat export). Returns (published hashes, digest).
    The caller's existence check is only a fast exit: the no-clobber move at
    the end is the race-safe decision, and it fails closed when final is taken.
    """
    # The staging name is unique to this run (see staging_token), so finding it
    # already present means a collision or tampering, not a leftover of ours.
    # Never rm it: that could destroy another host's verified copy.
    if remote_test(S1, f"test -e {shlex.quote(stage)}"):
        raise Fail("staging path already exists; refusing to reuse another run's folder")
    try:
        hashes = source_hashes(host, model)
        if len(hashes) != count:
            raise Fail("source changed while reading it (file count differs); stop the build first")
        log("info", f"copying {count} files to S1 staging")
        stream(host, model, stage)
        verify_stage(stage, hashes)
        log("info", f"all {len(hashes)} SHA256 match the source")
        names = set()
        tile_uris(tileset["root"], names)
        if fixed_text is not None:
            run(
                ["ssh", "-o", "BatchMode=yes", S1, f"cd {shlex.quote(stage)} && mv tileset.json tileset.original.json && cat > tileset.json"],
                input=fixed_text,
            )
        missing = sorted(n for n in names if n not in hashes)
        if missing:
            raise Fail(f"tileset names {len(missing)} files that are not in the build")
        unservable = sorted(n for n in names if not TILE_URI_RE.fullmatch(n))
        if unservable:
            raise Fail(f"{len(unservable)} tile file names are not ones the GEV server will serve (folders and names of letters, digits, - and _ only)")
        published = dict(hashes)
        if fixed_text is not None:
            published["tileset.original.json"] = hashes["tileset.json"]
            published["tileset.json"] = hashlib.sha256(fixed_text.encode()).hexdigest()
        sums = "".join(f"{published[n]}  {n}\n" for n in sorted(published))
        digest = hashlib.sha256(sums.encode()).hexdigest()
        run(
            ["ssh", "-o", "BatchMode=yes", S1, f"cat > {shlex.quote(stage)}/SHA256SUMS.txt"],
            input=sums,
        )
        # The check in main() is only a fast exit: another publisher can create
        # final at any time after it. -T renames the staging folder itself
        # (plain `mv` would move it *inside* an existing directory, nesting one
        # build in another) and -n refuses to replace whatever is already there.
        #
        # A nonzero mv exit is NEVER success: `-n` declining (coreutils exits 1
        # here), a rename error, and ssh dropping the link (255) can all leave
        # the folder somewhere unknown. Fail closed and never remove final --
        # another publisher may own it. If the move did happen but the link
        # died, our folder is left in place for a human to inspect rather than
        # being deleted or claimed in the manifest.
        moved = sh(S1, f"mv -T -n -- {shlex.quote(stage)} {shlex.quote(final)}", check=False)
        if moved.returncode != 0:
            raise Fail(
                f"could not confirm moving the verified folder into {final} "
                f"(exit {moved.returncode}); another publisher may own it, "
                "so it was left untouched and nothing was added to the manifest"
            )
        # mv reported success; require positive evidence that the rename
        # carried the staging folder and put it at final. `remote_test` raises
        # when the link lost the answer instead of reading that as "absent".
        if remote_test(S1, f"test -e {shlex.quote(stage)}"):
            raise Fail(f"the move reported success but {stage} is still present; not publishing")
        if not remote_test(S1, f"test -e {shlex.quote(final)}"):
            raise Fail(f"the move reported success but {final} is missing; not publishing")
    except BaseException:
        sh(S1, f"rm -rf {shlex.quote(stage)}", check=False)
        raise
    return published, digest


def main(argv=None) -> int:
    ap = QuietParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--source", help="[host:]/path of the ODM build folder")
    ap.add_argument("--splat", help="[host:]/path of a 3D Tiles directory exported from a Gaussian splat")
    ap.add_argument("--phone-splat", "--splat-phone", "--phone-tileset", dest="phone_splat", help="[host:]/path of the phone variant of --splat")
    ap.add_argument("--id", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--credit", default="Byrd-IT ODM drone survey")
    ap.add_argument("--canopy-default-ft", default="none", help="none, 90 or 120 (small shop-area builds: 90)")
    ap.add_argument("--ground-m", type=finite(-500, 9000), help="override the DTM-derived ground height (m)")
    ap.add_argument("--height-offset-m", type=finite(-300, 300), default=0.0, help="manual lift on top of the automatic terrain alignment (m, within 300)")
    ap.add_argument("--max-gb", type=finite(0.001, 1000), default=3.0, help="refuse bigger models unless --allow-large")
    ap.add_argument("--allow-large", action="store_true", help="owner has approved a model above --max-gb")
    ap.add_argument("--finished-at", default=None, help="ISO time the build finished; recorded in the manifest entry")
    ap.add_argument("--test", action="store_true", help="mark the layer as a test build (entry 'test': true)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    started = time.time()
    try:
        check_args(args)
        is_splat = bool(args.splat)
        host, path = parse_source(args.splat if is_splat else args.source)
        log(
            "info",
            f"start id={args.id} source={safe_source(host, path)} kind={'splat' if is_splat else 'odm'}",
        )
        if is_splat:
            model, tileset, size, count = read_splat(host, path)
        else:
            model, tileset, size, count = read_source(host, path)
        gb = size / 1e9
        log("info", f"source tileset: {count} files, {gb:.2f} GB")
        if gb > args.max_gb and not args.allow_large:
            raise Fail(f"model is {gb:.1f} GB, above --max-gb {args.max_gb}: get the owner's OK, then add --allow-large")

        phone = None
        if args.phone_splat:
            phone_host, phone_path = parse_source(args.phone_splat)
            phone_model, phone_tileset, phone_size, phone_count = read_splat(phone_host, phone_path)
            phone_gb = phone_size / 1e9
            log("info", f"phone tileset: {phone_count} files, {phone_gb:.2f} GB")
            if phone_gb > args.max_gb and not args.allow_large:
                raise Fail(f"phone model is {phone_gb:.1f} GB, above --max-gb {args.max_gb}: get the owner's OK, then add --allow-large")
            phone = {
                "host": phone_host,
                "model": phone_model,
                "tileset": phone_tileset,
                "count": phone_count,
            }

        # A splat export is already Z-up; only the ODM mesh has bad boxes.
        fixed = tileset if is_splat else fix_tileset(tileset)
        bounds, origin_h, (zlo, zhi) = footprint(fixed)
        if abs(origin_h) > 1.0:
            raise Fail(f"tileset origin is {origin_h:.1f} m above the ellipsoid; the cut maths assumes 0 (not a georeferenced tileset?)")
        if not (-180 < bounds[0] < bounds[2] < 180 and -90 < bounds[1] < bounds[3] < 90):
            raise Fail(f"footprint {bounds} is not a valid lon/lat box")
        if args.ground_m is not None:
            lo, mid, hi = (args.ground_m,) * 3
        else:
            lo, mid, hi = ground_height(host, path)
        log("info", f"footprint {bounds}; ground height median {mid:.1f} m (5%-95%: {lo:.1f}-{hi:.1f} m)")
        if not (zlo - 5 <= mid <= zhi + 5):
            raise Fail(f"ground height {mid:.1f} m is outside the model's heights {zlo:.1f}-{zhi:.1f} m: ground height and tileset do not match")
        default_ft = None if args.canopy_default_ft == "none" else int(args.canopy_default_ft)
        entry = {
            "id": args.id,
            "name": args.name,
            "kind": "overlay-3d",
            "group": "ranch",
            "year": time.strftime("%Y"),
            "resolution": "Gaussian splat 3D tiles" if is_splat else "ODM textured 3D mesh",
            "format": "3dtiles",
            "archive": f"odm3d/{args.id}",
            "file": f"hires/odm3d/{args.id}/tileset.json",
            "bytes": size,
            "files": count,
            "bounds": bounds,
            "ground_m": round(mid, 2),
            "ground_5_95_m": [round(lo, 2), round(hi, 2)],
            "height_offset_m": args.height_offset_m,
            "canopy_options_ft": [90, 120],
            "canopy_default_ft": default_ft,
            "default_opacity": 1.0,
            "status": "live-data",
            "credit": args.credit,
            "source": safe_source(host, path),
            # A splat row hides the canopy and opacity controls in the panel;
            # the flag is what tells it to.
            **({"splat": True} if is_splat else {}),
        }
        # Only when the caller knows them: without these two flags the entry is
        # byte-identical to what this publisher wrote before they existed.
        if args.finished_at:
            entry["finished_at"] = args.finished_at
        if args.test:
            entry["test"] = True

        if phone:
            entry["phone_archive"] = f"odm3d/{args.id}-phone"
            entry["phone_bytes"] = phone_size
            entry["phone_files"] = phone["count"]
        if args.dry_run:
            log("info", "dry run: nothing copied")
            print(json.dumps(entry, indent=1))
            return 0

        final = f"{STORE}/odm3d/{args.id}"
        # One staging folder per run: two publishers of the same id must not
        # overwrite (or rm -rf) each other's copy, and the post-move check in
        # publish_folder must see only this run's staging path. The token names
        # the host too, so publishers on different machines cannot collide.
        run_token = staging_token()
        stage = f"{STORE}/odm3d/.staging-{args.id}.{run_token}"
        phone_final = f"{STORE}/odm3d/{args.id}-phone" if phone else None
        phone_stage = f"{STORE}/odm3d/.staging-{args.id}-phone.{run_token}" if phone else None
        # Fast, non-authoritative exit. Another publisher can create either name
        # after this check; publish_folder's no-clobber move is what decides.
        # A check that cannot be answered (ssh dropped, remote error) is not a
        # "no": remote_test raises and the run stops before touching anything.
        for target in [final, phone_final]:
            if target and remote_test(S1, f"test -e {shlex.quote(target)}"):
                raise Fail(f"{target} already exists on S1; use a new --id")
        fixed_text = None if is_splat else json.dumps(fixed, indent=1)
        # Only folders this run actually placed may be taken back. A failure
        # before a publish_folder returns (or in the phone step) must never
        # delete a folder another publisher owns.
        placed = []
        try:
            published, digest = publish_folder(
                host, model, final, stage, count, fixed, fixed_text
            )
            placed.append(final)
            entry["sha256"] = digest
            if phone:
                phone_published, phone_digest = publish_folder(
                    phone["host"],
                    phone["model"],
                    phone_final,
                    phone_stage,
                    phone["count"],
                    phone["tileset"],
                )
                placed.append(phone_final)
                entry["phone_sha256"] = phone_digest
            add_manifest_entry(entry)
        except BaseException:
            # Each folder in `placed` was created by this run (it did not exist
            # before and the no-clobber move succeeded). Take those back out so
            # the same id can be tried again, but ONLY when the manifest does not
            # list the id: a write that succeeded before the error (a dropped ssh)
            # means the build is live and its files must stay. If the manifest
            # cannot be read, nothing is deleted. Source data is never touched.
            if placed:
                lacks = manifest_lacks(args.id)
                if lacks is True:
                    for target in placed:
                        removed = sh(S1, f"rm -rf {shlex.quote(target)}", check=False)
                        if removed.returncode != 0:
                            log(
                                "error",
                                f"could not remove {target} during rollback (exit {removed.returncode}); remove it by hand",
                            )
                elif lacks is False:
                    log("error", "the manifest already lists the layer: the folder on S1 was left in place")
                else:
                    log(
                        "error",
                        "manifest state unknown: no folder was deleted; inspect S1 before retrying",
                    )
            raise

        got = run(["curl", "-sf", "--max-time", "60", f"{ORIGIN}/odm3d/{args.id}/tileset.json"]).stdout
        if hashlib.sha256(got.encode()).hexdigest() != published["tileset.json"]:
            raise Fail("tileset.json served by the S1 origin differs from what was published (manifest already updated: check by hand)")
        if phone:
            got_phone = run(["curl", "-sf", "--max-time", "60", f"{ORIGIN}/odm3d/{args.id}-phone/tileset.json"]).stdout
            if hashlib.sha256(got_phone.encode()).hexdigest() != phone_published["tileset.json"]:
                raise Fail("phone tileset.json served by the S1 origin differs from what was published (manifest already updated: check by hand)")
        log("info", f"published {args.id}: {count} files, {gb:.2f} GB, served and verified in {time.time() - started:.0f}s")
        return 0
    except Fail as error:
        log("error", f"publish failed id={safe_id(getattr(args, 'id', None))}: {error}")
        return 2
    except subprocess.TimeoutExpired as error:
        log("error", f"publish failed id={safe_id(args.id)}: timed out ({error.timeout}s)")
        return 3
    except KeyError:
        log("error", f"publish failed id={safe_id(args.id)}: tileset.json is missing a required field")
        return 2
    except Exception:  # fixed text only: an exception can carry paths, hosts or tokens
        log("error", f"publish failed id={safe_id(args.id)}: unexpected error; nothing was added to the manifest unless the last step says so")
        return 2


if __name__ == "__main__":
    sys.exit(main())
