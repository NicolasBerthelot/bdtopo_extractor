// Cœur de l'extraction : DuckDB-WASM sur les GeoParquet de la BD Topo, portage en JS de
// la logique de extract.py (version Streamlit).

import * as duckdb from 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.33.1-dev65.0/+esm';
import { loadSqlite, GpkgWriter } from './gpkg.js';
import { CRS } from './crs.js';

const CATALOGUE = 'https://telecharger.geoplateforme.fr';

// ---------------------------------------------------------------------------------------
// Catalogue : rien n'est codé en dur, on lit les pages de diffusion de l'IGN (CORS ouvert).

async function hrefs(path, suffix) {
  const html = await (await fetch(`${CATALOGUE}/${path}`)).text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return [...doc.querySelectorAll('a[href]')]
    .map((a) => new URL(a.getAttribute('href'), `${CATALOGUE}/${path}`).href)
    .filter((h) => h.endsWith(suffix));
}

const editionDate = (url) => (url.match(/(\d{4}-\d{2}-\d{2})/g) || ['']).pop();
const latestFirst = (a, b) => editionDate(b).localeCompare(editionDate(a));

/** { classe: url GeoParquet } pour l'édition la plus récente de la BD Topo. */
export async function bdtopoCatalogue() {
  const urls = (await hrefs('topo/BDTOPO/', '.parquet')).sort(latestFirst);
  const out = {};
  const edition = editionDate(urls[0] || '');
  for (const url of urls) {
    if (editionDate(url) !== edition) continue;
    const name = url.split('/').pop().replace(/\.parquet$/, '');
    out[name] ??= url;
  }
  return { edition, classes: out };
}

/** URL du FlatGeobuf Admin Express (non zippé) d'une couche : commune, departement, region. */
export async function adminExpressUrl(layer) {
  const urls = (await hrefs('admin/ADMIN-EXPRESS-COG/', `/${layer}.fgb`)).sort(latestFirst);
  if (!urls.length) throw new Error(`Couche Admin Express « ${layer} » introuvable`);
  return urls[0];
}

// ---------------------------------------------------------------------------------------
// DuckDB-WASM

const DUCKDB_BUNDLES = duckdb.getJsDelivrBundles();

// Sonde injectée dans le worker DuckDB : elle retient la mémoire WebAssembly créée par le
// module. Une mémoire WASM ne rétrécit jamais, donc sa taille après une opération est le
// pic atteint depuis le démarrage.
const MEMORY_PROBE = `
const __mems = [];
const __Mem = WebAssembly.Memory;
WebAssembly.Memory = function (d) { const m = new __Mem(d); __mems.push(m); return m; };
WebAssembly.Memory.prototype = __Mem.prototype;
const __grab = (r) => { const i = r && (r.instance || r); if (i && i.exports) for (const v of Object.values(i.exports)) if (v instanceof __Mem) __mems.push(v); return r; };
const __inst = WebAssembly.instantiate;
WebAssembly.instantiate = function (...a) { return __inst.apply(this, a).then(__grab); };
if (WebAssembly.instantiateStreaming) { const __s = WebAssembly.instantiateStreaming; WebAssembly.instantiateStreaming = function (...a) { return __s.apply(this, a).then(__grab); }; }
// Compteur des requêtes HTTP du worker (DuckDB lit les fichiers distants par XHR
// synchrones, avec un en-tête Range) : nombre de requêtes et octets reçus.
const __http = { requetes: 0, octets: 0, completes: 0, reprises: 0 };
const __open = XMLHttpRequest.prototype.open;
const __send = XMLHttpRequest.prototype.send;
const __setH = XMLHttpRequest.prototype.setRequestHeader;
XMLHttpRequest.prototype.open = function (m, u, ...r) {
  this.__m = m; this.__u = u; this.__async = r.length ? r[0] : true; this.__range = null; this.__h = [];
  return __open.call(this, m, u, ...r);
};
XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
  this.__h.push([k, v]);
  if (String(k).toLowerCase() === 'range') this.__range = v;
  return __setH.call(this, k, v);
};
const __bc = new BroadcastChannel('sonde-http');
// Les XHR synchrones de DuckDB n'ont pas de délai d'expiration : un serveur IGN qui ne
// répond plus bloque l'onglet indéfiniment (observé : plus de 2 min sur une requête).
// On impose un délai et on réessaie quelques fois les lectures partielles.
const __DELAI_MS = 30000;
const __ESSAIS = 4;
XMLHttpRequest.prototype.send = function (...a) {
  const partiel = this.__async === false && this.__m === 'GET' && this.__range;
  const responseType = this.responseType;
  const t0 = performance.now();
  __bc.postMessage({ debut: true, m: this.__m, range: this.__range });
  let out;
  for (let essai = 1; ; essai++) {
    try {
      if (partiel) this.timeout = __DELAI_MS;
      out = __send.apply(this, a);
      if (!partiel || this.status < 500 || essai >= __ESSAIS) break;
    } catch (e) {
      if (!partiel || essai >= __ESSAIS) throw e;
    }
    __http.reprises++;
    __bc.postMessage({ reprise: essai, m: this.__m, range: this.__range });
    __open.call(this, this.__m, this.__u, false);
    for (const [k, v] of this.__h) __setH.call(this, k, v);
    this.responseType = responseType;
  }
  // data.geopf.fr répond 200 (et non 206) à un HEAD portant « Range: bytes=0- », alors
  // que ses GET partiels répondent bien 206 (vérifié avant chaque fichier par
  // verifierLecturePartielle). DuckDB-WASM exige ce 206 pour lire le fichier par
  // morceaux : on le lui présente, la taille venant du Content-Length du HEAD.
  if (this.__m === 'HEAD' && this.__range === 'bytes=0-' && this.status === 200 && this.getResponseHeader('Content-Length')) {
    Object.defineProperty(this, 'status', { get: () => 206 });
  }
  const r0 = this.response;
  __bc.postMessage({ m: this.__m, range: this.__range, status: this.status, octets: r0 && r0.byteLength ? r0.byteLength : 0, ms: Math.round(performance.now() - t0) });
  if (this.__m === 'GET') {
    __http.requetes++;
    if (!this.__range) __http.completes++;
    __http.octets += r0 && r0.byteLength ? r0.byteLength : 0;
  }
  return out;
};
self.addEventListener('message', (e) => {
  if (e.data && e.data.__sonde) {
    e.stopImmediatePropagation();
    e.ports[0].postMessage({ wasm: __mems.reduce((s, m) => Math.max(s, m.buffer.byteLength), 0), http: { ...__http } });
  }
});
`;

// Journal en direct des requêtes HTTP du worker (lisible même quand le worker est occupé).
export const journalHttp = [];
new BroadcastChannel('sonde-http').onmessage = (e) => {
  journalHttp.push({ t: Math.round(performance.now()), ...e.data });
  if (journalHttp.length > 2000) journalHttp.splice(0, 1000);
};

export class Moteur {
  static async demarrer({ memoryLimit = '1GB', log = () => {} } = {}) {
    const bundle = await duckdb.selectBundle(DUCKDB_BUNDLES);
    const src = `${MEMORY_PROBE}\nimportScripts(${JSON.stringify(bundle.mainWorker)});`;
    const workerUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const worker = new Worker(workerUrl);
    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
    await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
    URL.revokeObjectURL(workerUrl);
    // Lecture partielle seulement : jamais de repli sur un GET complet (jusqu'à 9 Go).
    // C'est le client HTTP du worker DuckDB-WASM qui lit les fichiers, aidé par la sonde
    // ci-dessus. forceFullHTTPReads doit être explicitement à false : sans cela, on a
    // observé un GET complet du fichier.
    await db.open({ filesystem: { reliableHeadRequests: true, allowFullHTTPReads: false, forceFullHTTPReads: false } });
    const conn = await db.connect();
    const m = new Moteur(db, conn, worker, log);
    m.version = (await m.rows('SELECT version() AS v'))[0].v;
    await conn.query('LOAD spatial');
    await conn.query('SET autoload_known_extensions = false'); // pas d'httpfs implicite
    await conn.query('LOAD parquet');
    // Les GeoParquet IGN de septembre 2026 (écrits par DuckDB 1.5.5) portent le type
    // logique Parquet GEOMETRY (CRS en PROJJSON) en plus de la métadonnée « geo ». En WASM
    // (DuckDB 1.5.4 et 1.5.6), l'interprétation de « geo » échoue (« stoi: no
    // conversion »). Sans elle, la colonne est quand même lue en GEOMETRY('EPSG:4326')
    // grâce au type logique ; en écriture, on pose « geo » nous-mêmes (KV_METADATA).
    await conn.query('SET enable_geoparquet_conversion = false');
    await conn.query(`SET memory_limit = '${memoryLimit}'`);
    await conn.query('SET preserve_insertion_order = false');
    // Le pied d'un GeoParquet IGN se lit une fois par session, pas à chaque requête : sans
    // ces caches, l'estimation relisait le pied (plusieurs Mo, lent à froid chez l'IGN)
    // pour chaque requête de structure puis de comptage. Les fichiers d'une édition ne
    // changent pas, d'où l'absence de revalidation.
    for (const reglage of [
      'SET parquet_metadata_cache = true',
      'SET enable_http_metadata_cache = true',
      "SET validate_external_file_cache = 'NO_VALIDATION'",
    ]) {
      await conn.query(reglage).catch((e) => log(`Réglage ignoré (${reglage}) : ${e.message}`));
    }
    m.bundle = bundle.mainModule.split('/').pop();
    return m;
  }

  constructor(db, conn, worker, log) {
    this.db = db;
    this.conn = conn;
    this.worker = worker;
    this.log = log;
    this.cacheLayout = new Map();
  }

  /** { wasm: pic de mémoire WebAssembly du worker, http: { requetes, octets, completes } } */
  sonde() {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (e) => resolve(e.data);
      this.worker.postMessage({ __sonde: true }, [ch.port2]);
      setTimeout(() => resolve(null), 2000);
    });
  }

  async rows(sql) {
    const t = await this.conn.query(sql);
    return t.toArray().map((r) => r.toJSON());
  }

  /** Union de plusieurs géométries WKT (zones qui se chevauchent ou se touchent). */
  async unionWkt(wkts) {
    if (wkts.length === 1) return wkts[0];
    const values = wkts.map((w) => `(${lit(w)})`).join(', ');
    const r = await this.rows(`SELECT ST_AsText(ST_Union_Agg(ST_GeomFromText(w))) AS wkt FROM (VALUES ${values}) t(w)`);
    return r[0].wkt;
  }

  // -------------------------------------------------------------------------------------
  // Structure du fichier (métadonnée GeoParquet « geo »), comme _geoparquet_layout.

  async layout(url) {
    if (this.cacheLayout.has(url)) return this.cacheLayout.get(url);
    await verifierLecturePartielle(url);
    const u = lit(url);
    const kv = await this.rows(`SELECT decode(value) AS v FROM parquet_kv_metadata(${u}) WHERE decode(key) = 'geo'`);
    const cols = await this.rows(`SELECT column_name AS name, column_type AS type FROM (DESCRIBE SELECT * FROM read_parquet(${u}))`);
    let geometry = null;
    let encoding = null;
    let bbox = null;
    if (kv.length) {
      const geo = JSON.parse(kv[0].v);
      geometry = geo.primary_column;
      const meta = geo.columns[geometry];
      encoding = meta.encoding || 'WKB';
      const cov = meta.covering && meta.covering.bbox;
      if (cov && ['xmin', 'ymin', 'xmax', 'ymax'].every((k) => k in cov)) {
        bbox = Object.fromEntries(Object.entries(cov).map(([k, path]) => [k, path.map(ident).join('.')]));
      }
    }
    const meta = await this.rows(`
      SELECT sum(total_compressed_size)::DOUBLE AS octets,
             (SELECT sum(n) FROM (SELECT DISTINCT row_group_id, row_group_num_rows AS n FROM parquet_metadata(${u}))) AS lignes,
             count(DISTINCT row_group_id) AS blocs
      FROM parquet_metadata(${u})`);
    const out = {
      url,
      geometry,
      encoding,
      bbox,
      bboxColumn: kv.length && bbox ? JSON.parse(kv[0].v).columns[geometry].covering.bbox.xmin[0] : null,
      columns: cols,
      geometryType: geometry ? (cols.find((c) => c.name === geometry) || {}).type : null,
      lignes: Number(meta[0].lignes),
      blocs: Number(meta[0].blocs),
      octetsParLigne: Number(meta[0].octets) / Number(meta[0].lignes),
    };
    this.cacheLayout.set(url, out);
    return out;
  }

  whereSql(layout, bbox, filtres, extra = []) {
    const clauses = [];
    if (bbox && layout.bbox) {
      const [xmin, ymin, xmax, ymax] = bbox;
      const c = layout.bbox;
      clauses.push(`${c.xmin} <= ${xmax} AND ${c.xmax} >= ${xmin} AND ${c.ymin} <= ${ymax} AND ${c.ymax} >= ${ymin}`);
    }
    const types = Object.fromEntries(layout.columns.map((c) => [c.name, c.type]));
    for (const f of filtres) {
      if (!(f.champ in types)) continue; // champ absent de cette édition : ignoré
      const numeric = /INT|DOUBLE|FLOAT|DECIMAL|REAL/i.test(types[f.champ]);
      const v = (x) => (numeric ? num(x) : lit(x));
      const col = ident(f.champ);
      if (f.op === '>=') clauses.push(`${col} >= ${v(f.valeurs[0])}`);
      else if (f.op === '<=') clauses.push(`${col} <= ${v(f.valeurs[0])}`);
      else if (f.op === '=') clauses.push(`${col} = ${v(f.valeurs[0])}`);
      else if (f.op === 'in') clauses.push(`${col} IN (${f.valeurs.map(v).join(', ')})`);
    }
    clauses.push(...extra);
    return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  }

  /**
   * Estimation sans lire les géométries : entités (filtres compris) dont le centre de la
   * bbox tombe dans le contour simplifié de la zone.
   */
  async estimer(url, zone, filtres) {
    const L = await this.layout(url);
    if (!L.bbox && zone) return { count: null, raison: 'pas de colonne bbox de couverture' };
    const extra = [];
    if (zone) {
      const c = L.bbox;
      extra.push(`ST_Intersects(ST_GeomFromText(${lit(zone.wktSimplifie)}), ST_Point((${c.xmin} + ${c.xmax}) / 2, (${c.ymin} + ${c.ymax}) / 2))`);
    }
    const where = this.whereSql(L, zone && zone.bbox, filtres, extra);
    const r = await this.rows(`SELECT count(*) AS n FROM read_parquet(${lit(url)}) ${where}`);
    const count = Number(r[0].n);
    return { count, octetsParLigne: L.octetsParLigne };
  }

  geomExpr(L) {
    const g = ident(L.geometry);
    if (/^GEOMETRY/i.test(L.geometryType)) return g;
    if (L.encoding.toUpperCase() === 'WKB') return `ST_GeomFromWKB(${g})`;
    throw new Error(`Encodage GeoParquet non géré dans la preuve de concept : ${L.encoding}`);
  }

  /** Requête d'extraction (sélection des colonnes à la charge de l'appelant). */
  fromWhere(L, zone, filtres) {
    const geom = this.geomExpr(L);
    const extra = zone ? [`ST_Intersects(${geom}, ST_GeomFromText(${lit(zone.wktExact)}))`] : [];
    return `FROM read_parquet(${lit(L.url)}) ${this.whereSql(L, zone && zone.bbox, filtres, extra)}`;
  }

  attributs(L) {
    return L.columns.filter((c) => c.name !== L.geometry && c.name !== L.bboxColumn);
  }

  /** Géométrie de sortie, découpée et reprojetée si demandé (crs : 'EPSG:2154'…). */
  geomFinale(L, zone, decouper, crs) {
    const g = this.geomSortie(L, zone, decouper);
    return crs && crs !== 'EPSG:4326' ? `ST_Transform(${g}, 'EPSG:4326', ${lit(crs)}, always_xy := true)` : g;
  }

  geomSortie(L, zone, decouper) {
    const geom = this.geomExpr(L);
    return decouper && zone ? `ST_Intersection(${geom}, ST_GeomFromText(${lit(zone.wktExact)}))` : geom;
  }

  /**
   * Échantillon léger pour l'aperçu cartographique, en WGS 84 et simplifié. Lancé juste
   * après l'extraction, il relit des blocs déjà en cache.
   */
  async apercu(url, zone, filtres, { decouper = false, limite = 300 } = {}) {
    const L = await this.layout(url);
    const g = this.geomSortie(L, zone, decouper);
    const r = await this.rows(`SELECT ST_AsGeoJSON(ST_SimplifyPreserveTopology(${g}, 0.00002)) AS g ${this.fromWhere(L, zone, filtres)} LIMIT ${Number(limite)}`);
    return r.map((x) => (x.g ? JSON.parse(x.g) : null)).filter(Boolean);
  }

  async compterExact(url, zone, filtres) {
    const L = await this.layout(url);
    const r = await this.rows(`SELECT count(*) AS n ${this.fromWhere(L, zone, filtres)}`);
    return Number(r[0].n);
  }

  /**
   * GeoParquet écrit par DuckDB. cible = 'opfs' (écriture en flux sur le disque, via
   * l'Origin Private File System) ou 'memoire' (fichier virtuel dans la mémoire WASM).
   * Renvoie un Blob (adossé au disque pour OPFS).
   */
  async extraireGeoParquet(url, zone, filtres, { cible = 'opfs', decouper = false, crs = null, nom: nomFichier = null } = {}) {
    const L = await this.layout(url);
    const cols = this.attributs(L).map((c) => ident(c.name)).join(', ');
    // GeoParquet 1.1 : géométrie en WKB, bbox de couverture, métadonnée « geo » posée à
    // la main (cf. enable_geoparquet_conversion plus haut). CRS omis = OGC:CRS84.
    const select = `
      WITH t AS (SELECT ${cols}${cols ? ', ' : ''}${this.geomFinale(L, zone, decouper, crs)} AS __g ${this.fromWhere(L, zone, filtres)})
      SELECT * EXCLUDE (__g), ST_AsWKB(__g) AS geom,
             struct_pack(xmin := ST_XMin(__g), ymin := ST_YMin(__g), xmax := ST_XMax(__g), ymax := ST_YMax(__g)) AS bbox
      FROM t`;
    const geo = JSON.stringify({
      version: '1.1.0',
      primary_column: 'geom',
      columns: {
        geom: {
          encoding: 'WKB',
          geometry_types: [],
          covering: { bbox: { xmin: ['bbox', 'xmin'], ymin: ['bbox', 'ymin'], xmax: ['bbox', 'xmax'], ymax: ['bbox', 'ymax'] } },
          ...(crs && CRS[crs] ? { crs: CRS[crs].projjson } : {}),
        },
      },
    });
    const opts = `(FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 100000, KV_METADATA {geo: ${lit(geo)}})`;
    if (cible === 'opfs') {
      const nom = nomFichier || 'extraction.parquet';
      const root = await navigator.storage.getDirectory();
      await this.db.dropFile(`opfs://${nom}`).catch(() => {});
      await root.removeEntry(nom).catch(() => {});
      await this.db.registerOPFSFileName(`opfs://${nom}`);
      await this.conn.query(`COPY (${select}) TO 'opfs://${nom}' ${opts}`);
      await this.db.dropFile(`opfs://${nom}`);
      const file = await (await root.getFileHandle(nom)).getFile();
      return file;
    }
    const nom = 'extraction_memoire.parquet';
    await this.conn.query(`COPY (${select}) TO '${nom}' ${opts}`);
    const buf = await this.db.copyFileToBuffer(nom);
    await this.db.dropFile(nom);
    return new Blob([buf], { type: 'application/vnd.apache.parquet' });
  }

  /**
   * Écrit le résultat d'une requête dans un fichier : sur le disque en flux (OPFS) ou dans
   * la mémoire WASM. Renvoie un File (OPFS) ou un Blob.
   */
  async copierVers(select, opts, nom, cible, type) {
    if (cible === 'opfs') {
      const root = await navigator.storage.getDirectory();
      await this.db.dropFile(`opfs://${nom}`).catch(() => {});
      await root.removeEntry(nom).catch(() => {});
      await this.db.registerOPFSFileName(`opfs://${nom}`);
      try {
        await this.conn.query(`COPY (${select}) TO 'opfs://${nom}' ${opts}`);
      } finally {
        await this.db.dropFile(`opfs://${nom}`).catch(() => {});
      }
      return (await root.getFileHandle(nom)).getFile();
    }
    await this.db.dropFile(nom).catch(() => {});
    await this.conn.query(`COPY (${select}) TO '${nom}' ${opts}`);
    const buf = await this.db.copyFileToBuffer(nom);
    await this.db.dropFile(nom);
    return new Blob([buf], { type });
  }

  /**
   * Formats texte et FlatGeobuf, écrits en flux comme le GeoParquet :
   * - csv : attributs et géométrie en WKT (colonne « WKT », reconnue par QGIS et GDAL) ;
   * - geojsonl : GeoJSON, une entité par ligne (GeoJSONSeq, lu par QGIS et GDAL) ;
   * - fgb : FlatGeobuf via le pilote GDAL de DuckDB, sans index spatial (qui demanderait
   *   de tout garder en mémoire).
   */
  async extraireFlux(url, zone, filtres, { format, cible = 'opfs', decouper = false, crs = null, nom }) {
    const L = await this.layout(url);
    const attrs = this.attributs(L);
    const g = this.geomFinale(L, zone, decouper, crs);
    const from = this.fromWhere(L, zone, filtres);
    const cols = attrs.map((c) => ident(c.name));
    if (format === 'csv') {
      const select = `SELECT ${cols.join(', ')}${cols.length ? ', ' : ''}ST_AsText(${g}) AS WKT ${from}`;
      return this.copierVers(select, '(FORMAT csv, HEADER true)', nom, cible, 'text/csv');
    }
    if (format === 'geojsonl') {
      // GeoJSON (RFC 7946) : toujours en WGS 84, quel que soit le système demandé.
      const g84 = this.geomSortie(L, zone, decouper);
      const props = cols.length ? `struct_pack(${cols.map((c) => `${c} := ${c}`).join(', ')})` : 'NULL';
      const select = `SELECT 'Feature' AS type, ST_AsGeoJSON(${g84}) AS geometry, ${props} AS properties ${from}`;
      return this.copierVers(select, '(FORMAT json)', nom, cible, 'application/geo+json-seq');
    }
    if (format === 'fgb') {
      const select = `SELECT ${cols.join(', ')}${cols.length ? ', ' : ''}${g} AS geom ${from}`;
      const opts = `(FORMAT GDAL, DRIVER 'FlatGeobuf', SRS ${lit(crs || 'EPSG:4326')}, LAYER_CREATION_OPTIONS 'SPATIAL_INDEX=NO')`;
      try {
        return await this.copierVers(select, opts, nom, cible, 'application/flatgeobuf');
      } catch (e) {
        if (cible !== 'opfs') throw e;
        // GDAL n'écrit peut-être pas dans l'OPFS : repli en mémoire.
        return this.copierVers(select, opts, nom, 'memoire', 'application/flatgeobuf');
      }
    }
    throw new Error(`Format inconnu : ${format}`);
  }

  /** GeoPackage via le pilote GDAL de l'extension spatial de DuckDB (à valider en WASM). */
  async extraireGpkgGdal(url, zone, filtres, { decouper = false, couche = 'extraction' } = {}) {
    const L = await this.layout(url);
    const cols = this.attributs(L).map((c) => ident(c.name)).join(', ');
    const select = `SELECT ${cols}${cols ? ', ' : ''}${this.geomSortie(L, zone, decouper)} AS geom ${this.fromWhere(L, zone, filtres)}`;
    const nom = 'extraction_gdal.gpkg';
    await this.db.dropFile(nom).catch(() => {});
    await this.conn.query(`COPY (${select}) TO '${nom}' WITH (FORMAT GDAL, DRIVER 'GPKG', LAYER_NAME ${lit(couche)}, SRS 'EPSG:4326')`);
    const buf = await this.db.copyFileToBuffer(nom);
    await this.db.dropFile(nom);
    return new Blob([buf], { type: 'application/geopackage+sqlite3' });
  }

  /**
   * GeoPackage écrit en JS avec SQLite WASM, alimenté par lots Arrow depuis DuckDB :
   * DuckDB ne garde qu'un lot à la fois, le GeoPackage grossit en mémoire.
   */
  /**
   * writer : GpkgWriter partagé pour écrire plusieurs classes dans un même fichier ; la
   * méthode y ajoute alors une table et renvoie son nombre de lignes, sans finir le fichier.
   */
  async extraireGpkgSqlite(url, zone, filtres, { decouper = false, couche = 'extraction', crs = null, writer = null, onProgress = () => {} } = {}) {
    const L = await this.layout(url);
    const attrs = this.attributs(L);
    const sel = [];
    const columns = [];
    for (const c of attrs) {
      const [expr, type] = gpkgColumn(c);
      sel.push(`${expr} AS ${ident(c.name)}`);
      columns.push({ name: c.name, type });
    }
    const g = this.geomFinale(L, zone, decouper, crs);
    const sql = `
      WITH t AS (SELECT ${sel.join(', ')}${sel.length ? ', ' : ''}${g} AS __g ${this.fromWhere(L, zone, filtres)})
      SELECT * EXCLUDE (__g), ST_AsWKB(__g) AS __wkb,
             ST_XMin(__g) AS __xmin, ST_XMax(__g) AS __xmax, ST_YMin(__g) AS __ymin, ST_YMax(__g) AS __ymax
      FROM t`;
    let w = writer;
    if (w) w.beginTable(couche, columns);
    else w = new GpkgWriter(await loadSqlite(), { table: couche, columns, srs: crs && CRS[crs] });
    const reader = await this.conn.send(sql);
    const n = columns.length;
    for await (const batch of reader) {
      const vecs = [];
      for (let i = 0; i < n; i++) vecs.push(batch.getChildAt(i));
      const wkb = batch.getChildAt(n);
      const ex = [n + 1, n + 2, n + 3, n + 4].map((i) => batch.getChildAt(i));
      const values = new Array(n);
      for (let r = 0; r < batch.numRows; r++) {
        for (let i = 0; i < n; i++) {
          const v = vecs[i].get(r);
          values[i] = v === undefined ? null : v;
        }
        const geom = wkb.get(r);
        w.addRow(values, geom, geom ? [ex[0].get(r), ex[1].get(r), ex[2].get(r), ex[3].get(r)] : null);
      }
      onProgress(w.count);
    }
    if (writer) return writer.endTable();
    const bytes = w.finish();
    return new Blob([bytes], { type: 'application/geopackage+sqlite3' });
  }
}

/** Refuse un fichier dont le serveur ne sert pas les lectures partielles (206). */
async function verifierLecturePartielle(url) {
  const r = await fetch(url, { headers: { Range: 'bytes=0-0' } });
  await r.arrayBuffer();
  if (r.status !== 206) throw new Error(`Le serveur ne permet pas la lecture partielle de ${url} (HTTP ${r.status})`);
}

// ---------------------------------------------------------------------------------------
// Utilitaires SQL

/** Littéral SQL échappé (pas de paramètres liés : ils désactivent l'élagage par bloc). */
export function lit(v) {
  return "'" + String(v).replace(/'/g, "''") + "'";
}

function num(v) {
  const x = Number(String(v).replace(',', '.'));
  if (!Number.isFinite(x)) throw new Error(`Valeur numérique invalide : ${v}`);
  return String(x);
}

export function ident(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** Expression DuckDB et type GeoPackage d'une colonne attributaire. */
function gpkgColumn(c) {
  const col = ident(c.name);
  const t = c.type.toUpperCase();
  if (/^(TINYINT|SMALLINT|INTEGER|BIGINT|UTINYINT|USMALLINT|UINTEGER|HUGEINT|UBIGINT)$/.test(t)) return [`CAST(${col} AS BIGINT)`, 'INTEGER'];
  if (/^(FLOAT|DOUBLE|REAL)$/.test(t) || t.startsWith('DECIMAL')) return [`CAST(${col} AS DOUBLE)`, 'REAL'];
  if (t === 'BOOLEAN') return [`CAST(${col} AS INTEGER)`, 'BOOLEAN'];
  if (t === 'DATE') return [`strftime(${col}, '%Y-%m-%d')`, 'DATE'];
  if (t.startsWith('TIMESTAMP')) return [`strftime(${col}, '%Y-%m-%dT%H:%M:%S.%gZ')`, 'DATETIME'];
  if (t === 'VARCHAR') return [col, 'TEXT'];
  return [`CAST(${col} AS VARCHAR)`, 'TEXT'];
}

/** GeoJSON Polygon / MultiPolygon → WKT 2D (coordonnées arrondies à 1e-7°, ~1 cm). */
export function geojsonToWkt(g) {
  const pt = (p) => `${+p[0].toFixed(7)} ${+p[1].toFixed(7)}`;
  const ring = (r) => '(' + r.map(pt).join(', ') + ')';
  const poly = (p) => '(' + p.map(ring).join(', ') + ')';
  if (g.type === 'Polygon') return 'POLYGON ' + poly(g.coordinates);
  if (g.type === 'MultiPolygon') return 'MULTIPOLYGON (' + g.coordinates.map(poly).join(', ') + ')';
  throw new Error(`Type de géométrie de zone inattendu : ${g.type}`);
}
