"""Index embarqué pour l'estimation instantanée.

Pour chaque classe de l'édition courante de la BD Topo (GeoParquet sur data.geopf.fr),
compte les entités dont le centre de la bbox tombe dans chaque commune, en utilisant les
mêmes contours simplifiés que le site (data/zones). C'est exactement la méthode de
l'estimation en direct (cf. CLAUDE.md), calculée une fois pour toutes : le navigateur
additionne ensuite les communes, départements ou régions choisis, sans rien lire chez
l'IGN.

Sorties (data/index/) :
- meta.json : édition, date de génération, région de chaque département et, par classe,
  URL, nombre de lignes et octets par ligne (pour la taille estimée) ;
- comptes/<classe>.json : {"c": {commune: n}, "d": {département: n}, "r": {région: n}}.

Usage : python scripts/build_index.py [--classes batiment,plan_d_eau] [--limite-lignes N]
Lancé chaque semaine par .github/workflows/index.yml.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import time
import urllib.request
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin

import duckdb

RACINE = Path(__file__).resolve().parent.parent
ZONES = RACINE / "data" / "zones"
SORTIE = RACINE / "data" / "index"
CATALOGUE = "https://telecharger.geoplateforme.fr/topo/BDTOPO/"
SCALE = 10_000


# ---------------------------------------------------------------------------------------
# Catalogue IGN (même logique que bdtopoCatalogue dans lib/core.js)


class _Liens(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hrefs: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = dict(attrs).get("href")
            if href:
                self.hrefs.append(href)


def _date_edition(url: str) -> str:
    dates = re.findall(r"\d{4}-\d{2}-\d{2}", url)
    return dates[-1] if dates else ""


def catalogue() -> tuple[str, dict[str, str]]:
    with urllib.request.urlopen(CATALOGUE, timeout=120) as r:
        html = r.read().decode("utf-8", "replace")
    p = _Liens()
    p.feed(html)
    urls = [urljoin(CATALOGUE, h) for h in p.hrefs if h.endswith(".parquet")]
    urls.sort(key=_date_edition, reverse=True)
    if not urls:
        raise SystemExit("Aucun GeoParquet dans le catalogue IGN")
    edition = _date_edition(urls[0])
    classes: dict[str, str] = {}
    for u in urls:
        if _date_edition(u) == edition:
            classes.setdefault(u.rsplit("/", 1)[-1].removesuffix(".parquet"), u)
    return edition, classes


# ---------------------------------------------------------------------------------------
# Contours simplifiés embarqués → WKT


def _anneau(r: list[int]) -> str:
    x = y = 0
    pts = []
    for i in range(0, len(r), 2):
        x += r[i]
        y += r[i + 1]
        pts.append(f"{x / SCALE} {y / SCALE}")
    return "(" + ", ".join(pts) + ")"


def _wkt(row) -> str:
    polys = [row[3]] if row[2] == "P" else row[3]
    corps = ["(" + ", ".join(_anneau(a) for a in p) + ")" for p in polys]
    return "MULTIPOLYGON (" + ", ".join(corps) + ")"


def charger_zones(con: duckdb.DuckDBPyConnection) -> None:
    index = json.loads((ZONES / "communes_index.json").read_text())
    dep_de = {r[0]: r[2] for r in index}
    communes = []
    for f in sorted((ZONES / "communes").glob("*.json")):
        for row in json.loads(f.read_text()):
            communes.append((row[0], dep_de.get(row[0], f.stem), _wkt(row)))
    deps = [(r[0], _wkt(r)) for r in json.loads((ZONES / "departements.json").read_text())]
    regs = [(r[0], _wkt(r)) for r in json.loads((ZONES / "regions.json").read_text())]
    con.execute("CREATE TABLE communes_wkt (code VARCHAR, dep VARCHAR, wkt VARCHAR)")
    con.executemany("INSERT INTO communes_wkt VALUES (?, ?, ?)", communes)
    con.execute("CREATE TABLE communes AS SELECT code, dep, ST_GeomFromText(wkt) AS geom FROM communes_wkt")
    con.execute("CREATE TABLE deps_wkt (code VARCHAR, wkt VARCHAR)")
    con.executemany("INSERT INTO deps_wkt VALUES (?, ?)", deps)
    con.execute("CREATE TABLE regs_wkt (code VARCHAR, wkt VARCHAR)")
    con.executemany("INSERT INTO regs_wkt VALUES (?, ?)", regs)
    print(f"{len(communes)} communes, {len(deps)} départements, {len(regs)} régions", flush=True)


def region_des_departements(con) -> dict[str, str]:
    rows = con.execute("""
        SELECT d.code, r.code
        FROM deps_wkt d, regs_wkt r
        WHERE ST_Contains(ST_GeomFromText(r.wkt), ST_PointOnSurface(ST_GeomFromText(d.wkt)))
    """).fetchall()
    return dict(sorted(rows))


# ---------------------------------------------------------------------------------------
# Classes


def _q(v: str) -> str:
    return "'" + v.replace("'", "''") + "'"


def _ident(v: str) -> str:
    return '"' + v.replace('"', '""') + '"'


def structure(con, url: str) -> dict:
    """Nombre de lignes, octets par ligne et expression du centre de chaque entité."""
    u = _q(url)
    kv = con.execute(
        f"SELECT decode(value) FROM parquet_kv_metadata({u}) WHERE decode(key) = 'geo'"
    ).fetchall()
    lignes, octets = con.execute(f"""
        SELECT (SELECT sum(n) FROM (SELECT DISTINCT row_group_id, row_group_num_rows AS n
                                    FROM parquet_metadata({u}))),
               sum(total_compressed_size)::DOUBLE
        FROM parquet_metadata({u})
    """).fetchone()
    centre = None
    if kv:
        geo = json.loads(kv[0][0])
        meta = geo["columns"][geo["primary_column"]]
        cov = (meta.get("covering") or {}).get("bbox")
        if cov and all(k in cov for k in ("xmin", "ymin", "xmax", "ymax")):
            c = {k: ".".join(_ident(p) for p in v) for k, v in cov.items()}
            centre = (f"({c['xmin']} + {c['xmax']}) / 2", f"({c['ymin']} + {c['ymax']}) / 2")
        else:
            g = _ident(geo["primary_column"])
            centre = (f"(ST_XMin({g}) + ST_XMax({g})) / 2", f"(ST_YMin({g}) + ST_YMax({g})) / 2")
    else:
        # Pas de métadonnée « geo » (ex. batiment_rnb_lien_bdtopo) : première colonne
        # géométrique, si DuckDB en voit une.
        cols = con.execute(f"DESCRIBE SELECT * FROM read_parquet({u})").fetchall()
        geoms = [c[0] for c in cols if str(c[1]).upper().startswith("GEOMETRY")]
        if geoms:
            g = _ident(geoms[0])
            centre = (f"(ST_XMin({g}) + ST_XMax({g})) / 2", f"(ST_YMin({g}) + ST_YMax({g})) / 2")
    lignes = int(lignes or 0)
    return {
        "lignes": lignes,
        "octetsParLigne": round(octets / lignes, 2) if lignes else 0,
        "centre": centre,
    }


def comptes(con, url: str, centre: tuple[str, str], limite: int | None) -> dict[str, int]:
    x, y = centre
    lim = f"LIMIT {int(limite)}" if limite else ""
    rows = con.execute(f"""
        WITH p AS (SELECT {x} AS x, {y} AS y FROM read_parquet({_q(url)}) {lim})
        SELECT c.code, count(*)::BIGINT
        FROM p JOIN communes c ON ST_Intersects(c.geom, ST_Point(p.x, p.y))
        GROUP BY c.code
    """).fetchall()
    return {code: int(n) for code, n in rows}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--classes", help="liste de classes séparées par des virgules (défaut : toutes)")
    ap.add_argument("--limite-lignes", type=int, help="tests : ne lit que N lignes par classe")
    ap.add_argument("--memoire", default="10GB")
    args = ap.parse_args()

    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs")
    con.execute(f"SET memory_limit = '{args.memoire}'")
    con.execute("SET preserve_insertion_order = false")
    con.execute("SET http_timeout = 300000")
    con.execute("SET http_retries = 8")
    con.execute("SET parquet_metadata_cache = true")

    edition, classes = catalogue()
    print(f"Édition {edition}, {len(classes)} classes", flush=True)
    if args.classes:
        voulues = [c.strip() for c in args.classes.split(",") if c.strip()]
        classes = {k: v for k, v in classes.items() if k in voulues}

    charger_zones(con)
    dep_region = region_des_departements(con)
    dep_de = dict(con.execute("SELECT code, dep FROM communes").fetchall())

    meta_path = SORTIE / "meta.json"
    ancien = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    meta = {
        "edition": edition,
        "genere": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "methode": "entités dont le centre de la bbox tombe dans le contour simplifié de la commune",
        "regionDuDepartement": dep_region,
        "classes": {},
    }
    # Classes non recalculées (option --classes) : on garde l'existant de la même édition.
    if ancien.get("edition") == edition:
        meta["classes"].update(ancien.get("classes", {}))
    (SORTIE / "comptes").mkdir(parents=True, exist_ok=True)

    echecs = 0
    modifies = 0
    for nom, url in sorted(classes.items()):
        t0 = time.time()
        try:
            s = structure(con, url)
            info = {"url": url, "lignes": s["lignes"], "octetsParLigne": s["octetsParLigne"]}
            if s["centre"] is None:
                info["comptes"] = False
                print(f"{nom} : pas de géométrie lisible, pas de comptes", flush=True)
            else:
                c = comptes(con, url, s["centre"], args.limite_lignes)
                d: dict[str, int] = {}
                r: dict[str, int] = {}
                for code, n in c.items():
                    dep = dep_de.get(code)
                    d[dep] = d.get(dep, 0) + n
                    reg = dep_region.get(dep)
                    if reg:
                        r[reg] = r.get(reg, 0) + n
                out = {"c": dict(sorted(c.items())), "d": dict(sorted(d.items())), "r": dict(sorted(r.items()))}
                f = SORTIE / "comptes" / f"{nom}.json"
                texte = json.dumps(out, separators=(",", ":"))
                if not f.exists() or f.read_text() != texte:
                    f.write_text(texte)
                    modifies += 1
                info["comptes"] = True
                info["dansLesCommunes"] = sum(c.values())
            meta["classes"][nom] = info
            print(f"{nom} : {s['lignes']:,} lignes, {info.get('dansLesCommunes', 0):,} placées, {time.time() - t0:.0f} s", flush=True)
        except Exception as e:  # une classe en échec ne bloque pas les autres
            echecs += 1
            print(f"{nom} : ÉCHEC {type(e).__name__}: {str(e)[:500]}", file=sys.stderr, flush=True)

    meta["classes"] = dict(sorted(meta["classes"].items()))
    # Rien de changé : on garde la date de génération, pour ne pas commiter pour rien.
    sans_date = lambda m: {k: v for k, v in m.items() if k != "genere"}
    if not modifies and ancien and sans_date(ancien) == sans_date(meta):
        meta["genere"] = ancien["genere"]
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=1))
    print(f"Terminé : {len(classes) - echecs} classes, {echecs} échec(s)", flush=True)
    return 1 if echecs == len(classes) else 0


if __name__ == "__main__":
    sys.exit(main())
