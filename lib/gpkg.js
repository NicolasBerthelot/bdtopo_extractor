// Écriture d'un GeoPackage (SQLite) dans le navigateur, avec la build WASM officielle
// de SQLite. Le GeoPackage est construit en mémoire puis exporté en octets : sa taille
// est donc bornée par la mémoire de l'onglet (cf. README de la preuve de concept).
//
// Spécification : https://www.geopackage.org/spec140/ (tables gpkg_*, en-tête binaire
// « GP » devant le WKB, index spatial R*Tree facultatif).

const SQLITE_URL = 'https://cdn.jsdelivr.net/npm/@sqlite.org/sqlite-wasm@3.54.1-build1/dist/index.mjs';

let sqlitePromise = null;

export function loadSqlite(url = SQLITE_URL) {
  if (!sqlitePromise) {
    sqlitePromise = import(url).then((m) => m.default({ print: () => {}, printErr: () => {} }));
  }
  return sqlitePromise;
}

const WGS84_WKT =
  'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,' +
  'AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0,' +
  'AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],' +
  'AXIS["Latitude",NORTH],AXIS["Longitude",EAST],AUTHORITY["EPSG","4326"]]';

const quote = (name) => '"' + String(name).replace(/"/g, '""') + '"';

/**
 * GeoPackage d'une ou plusieurs tables (une par classe).
 * columns : [{ name, type }] où type ∈ INTEGER, REAL, TEXT, BOOLEAN, DATE, DATETIME, BLOB.
 * addRow(values (même ordre que columns), wkb: Uint8Array, env: [xmin, xmax, ymin, ymax]).
 * srs : { srsId, nom, wkt1 } pour un système autre que WGS 84 (cf. lib/crs.js).
 */
export class GpkgWriter {
  constructor(sqlite3, { table = null, columns = [], srsId = 4326, srs = null, hasZ = true } = {}) {
    this.sqlite3 = sqlite3;
    this.srsId = srs ? srs.srsId : srsId;
    this.tables = [];
    this.table = null;
    this.db = new sqlite3.oo1.DB(':memory:', 'c');
    const db = this.db;
    db.exec([
      'PRAGMA application_id = 1196444487', // « GPKG »
      'PRAGMA user_version = 10400',
      'PRAGMA journal_mode = OFF',
      'PRAGMA synchronous = OFF',
      `CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT NOT NULL, srs_id INTEGER PRIMARY KEY,
        organization TEXT NOT NULL, organization_coordsys_id INTEGER NOT NULL,
        definition TEXT NOT NULL, description TEXT)`,
      `CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL,
        identifier TEXT UNIQUE, description TEXT DEFAULT '',
        last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER,
        CONSTRAINT fk_gc_r_srs_id FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id))`,
      `CREATE TABLE gpkg_geometry_columns (table_name TEXT NOT NULL, column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL,
        CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
        CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
        CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys (srs_id))`,
      `CREATE TABLE gpkg_extensions (table_name TEXT, column_name TEXT, extension_name TEXT NOT NULL,
        definition TEXT NOT NULL, scope TEXT NOT NULL,
        CONSTRAINT ge_tce UNIQUE (table_name, column_name, extension_name))`,
    ].join(';\n'));
    db.exec({
      sql: 'INSERT INTO gpkg_spatial_ref_sys VALUES (?,?,?,?,?,?)',
      bind: ['Undefined cartesian SRS', -1, 'NONE', -1, 'undefined', 'undefined cartesian coordinate reference system'],
    });
    db.exec({
      sql: 'INSERT INTO gpkg_spatial_ref_sys VALUES (?,?,?,?,?,?)',
      bind: ['Undefined geographic SRS', 0, 'NONE', 0, 'undefined', 'undefined geographic coordinate reference system'],
    });
    db.exec({
      sql: 'INSERT INTO gpkg_spatial_ref_sys VALUES (?,?,?,?,?,?)',
      bind: ['WGS 84 geodetic', 4326, 'EPSG', 4326, WGS84_WKT, 'longitude/latitude coordinates in decimal degrees on the WGS 84 spheroid'],
    });
    if (srs && srs.srsId !== 4326) {
      db.exec({
        sql: 'INSERT INTO gpkg_spatial_ref_sys VALUES (?,?,?,?,?,?)',
        bind: [srs.nom, srs.srsId, 'EPSG', srs.srsId, srs.wkt1, srs.nom],
      });
    }
    if (table) this.beginTable(table, columns, { hasZ });
  }

  /** Ouvre une nouvelle table (la précédente est terminée). */
  beginTable(table, columns, { hasZ = true } = {}) {
    if (this.table) this.endTable();
    const db = this.db;
    const srsId = this.srsId;
    this.table = table;
    this.columns = columns;
    this.count = 0;
    this.extent = [Infinity, Infinity, -Infinity, -Infinity];
    const cols = columns.map((c) => `${quote(c.name)} ${c.type}`).join(', ');
    // La BD Topo a déjà une colonne « fid » : la clé primaire GeoPackage prend un autre
    // nom si besoin (GDAL et QGIS la détectent comme clé quel que soit son nom).
    const existants = new Set(columns.map((c) => c.name.toLowerCase()));
    this.pk = ['fid', 'gpkg_fid', 'gpkg_fid_'].find((n) => !existants.has(n));
    db.exec(`CREATE TABLE ${quote(table)} (${quote(this.pk)} INTEGER PRIMARY KEY AUTOINCREMENT, geom GEOMETRY${cols ? ', ' + cols : ''})`);
    db.exec({
      sql: 'INSERT INTO gpkg_contents (table_name, data_type, identifier, srs_id) VALUES (?, ?, ?, ?)',
      bind: [table, 'features', table, srsId],
    });
    db.exec({
      sql: 'INSERT INTO gpkg_geometry_columns VALUES (?, ?, ?, ?, ?, ?)',
      bind: [table, 'geom', 'GEOMETRY', srsId, hasZ ? 2 : 0, 0],
    });
    const placeholders = ['?'].concat(columns.map(() => '?')).join(', ');
    const names = ['geom'].concat(columns.map((c) => quote(c.name))).join(', ');
    if (!this.tables.length) db.exec('BEGIN');
    this.stmt = db.prepare(`INSERT INTO ${quote(table)} (${names}) VALUES (${placeholders})`);
  }

  /** En-tête GeoPackage (8 octets + enveloppe xy de 32 octets) suivi du WKB. */
  geometryBlob(wkb, env) {
    const out = new Uint8Array(40 + wkb.length);
    const dv = new DataView(out.buffer);
    out[0] = 0x47; // G
    out[1] = 0x50; // P
    out[2] = 0; // version
    out[3] = 0b0000_0011; // petit-boutiste, enveloppe [minx, maxx, miny, maxy]
    dv.setInt32(4, this.srsId, true);
    dv.setFloat64(8, env[0], true);
    dv.setFloat64(16, env[1], true);
    dv.setFloat64(24, env[2], true);
    dv.setFloat64(32, env[3], true);
    out.set(wkb, 40);
    return out;
  }

  addRow(values, wkb, env) {
    const stmt = this.stmt;
    stmt.bind(1, wkb ? this.geometryBlob(wkb, env) : null);
    for (let i = 0; i < values.length; i++) stmt.bind(i + 2, values[i]);
    stmt.step();
    stmt.reset(true);
    this.count++;
    if (wkb) {
      const e = this.extent;
      if (env[0] < e[0]) e[0] = env[0];
      if (env[2] < e[1]) e[1] = env[2];
      if (env[1] > e[2]) e[2] = env[1];
      if (env[3] > e[3]) e[3] = env[3];
    }
  }

  /** Index spatial R*Tree (extension gpkg_rtree_index), créé après coup comme le fait GDAL. */
  createSpatialIndex() {
    const t = this.table;
    const rt = `rtree_${t}_geom`;
    const db = this.db;
    db.exec(`CREATE VIRTUAL TABLE ${quote(rt)} USING rtree(id, minx, maxx, miny, maxy)`);
    // Enveloppe relue dans l'en-tête GeoPackage (octets 9 à 40).
    const rows = db.prepare(`SELECT ${quote(this.pk)}, geom FROM ${quote(t)} WHERE geom IS NOT NULL`);
    const ins = db.prepare(`INSERT INTO ${quote(rt)} VALUES (?, ?, ?, ?, ?)`);
    while (rows.step()) {
      const fid = rows.get(0);
      const blob = rows.get(1);
      const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
      ins.bind([fid, dv.getFloat64(8, true), dv.getFloat64(16, true), dv.getFloat64(24, true), dv.getFloat64(32, true)]);
      ins.step();
      ins.reset(true);
    }
    rows.finalize();
    ins.finalize();
    db.exec({
      sql: 'INSERT INTO gpkg_extensions VALUES (?, ?, ?, ?, ?)',
      bind: [t, 'geom', 'gpkg_rtree_index', 'http://www.geopackage.org/spec120/#extension_rtree', 'write-only'],
    });
    // Déclencheurs de la spécification : ils maintiennent l'index si le fichier est
    // modifié ensuite dans un SIG. Ils ne s'exécutent pas ici.
    const T = quote(t);
    const F = quote(this.pk);
    const R = quote(rt);
    const trig = (suffix) => quote(`${rt}_${suffix}`);
    db.exec(`
CREATE TRIGGER ${trig('insert')} AFTER INSERT ON ${T} WHEN (NEW.geom NOT NULL AND NOT ST_IsEmpty(NEW.geom))
BEGIN INSERT OR REPLACE INTO ${R} VALUES (NEW.${F}, ST_MinX(NEW.geom), ST_MaxX(NEW.geom), ST_MinY(NEW.geom), ST_MaxY(NEW.geom)); END;
CREATE TRIGGER ${trig('update1')} AFTER UPDATE OF geom ON ${T} WHEN OLD.${F} = NEW.${F} AND (NEW.geom NOTNULL AND NOT ST_IsEmpty(NEW.geom))
BEGIN INSERT OR REPLACE INTO ${R} VALUES (NEW.${F}, ST_MinX(NEW.geom), ST_MaxX(NEW.geom), ST_MinY(NEW.geom), ST_MaxY(NEW.geom)); END;
CREATE TRIGGER ${trig('update2')} AFTER UPDATE OF geom ON ${T} WHEN OLD.${F} = NEW.${F} AND (NEW.geom ISNULL OR ST_IsEmpty(NEW.geom))
BEGIN DELETE FROM ${R} WHERE id = OLD.${F}; END;
CREATE TRIGGER ${trig('update3')} AFTER UPDATE ON ${T} WHEN OLD.${F} != NEW.${F} AND (NEW.geom NOTNULL AND NOT ST_IsEmpty(NEW.geom))
BEGIN DELETE FROM ${R} WHERE id = OLD.${F}; INSERT OR REPLACE INTO ${R} VALUES (NEW.${F}, ST_MinX(NEW.geom), ST_MaxX(NEW.geom), ST_MinY(NEW.geom), ST_MaxY(NEW.geom)); END;
CREATE TRIGGER ${trig('update4')} AFTER UPDATE ON ${T} WHEN OLD.${F} != NEW.${F} AND (NEW.geom ISNULL OR ST_IsEmpty(NEW.geom))
BEGIN DELETE FROM ${R} WHERE id IN (OLD.${F}, NEW.${F}); END;
CREATE TRIGGER ${trig('delete')} AFTER DELETE ON ${T} WHEN OLD.geom NOT NULL
BEGIN DELETE FROM ${R} WHERE id = OLD.${F}; END;`);
  }

  /** Termine la table en cours : emprise et index spatial. Renvoie son nombre de lignes. */
  endTable({ spatialIndex = true } = {}) {
    if (!this.table) return 0;
    this.stmt.finalize();
    const db = this.db;
    if (this.count > 0) {
      const e = this.extent;
      db.exec({
        sql: 'UPDATE gpkg_contents SET min_x = ?, min_y = ?, max_x = ?, max_y = ? WHERE table_name = ?',
        bind: [e[0], e[1], e[2], e[3], this.table],
      });
    }
    if (spatialIndex) this.createSpatialIndex();
    this.tables.push({ table: this.table, count: this.count });
    const n = this.count;
    this.table = null;
    return n;
  }

  /** Termine l'écriture et renvoie le fichier GeoPackage en octets. */
  finish({ spatialIndex = true } = {}) {
    this.endTable({ spatialIndex });
    const db = this.db;
    db.exec('COMMIT');
    const bytes = this.sqlite3.capi.sqlite3_js_db_export(db.pointer);
    db.close();
    return bytes;
  }
}
