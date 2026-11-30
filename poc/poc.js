// Page de preuve de concept : estimation, extraction et téléchargement d'une classe BD Topo
// pour une zone, entièrement dans le navigateur. Inclut un banc de mesure sur les
// résultats de référence du CLAUDE.md.

import { Moteur, bdtopoCatalogue, adminExpressUrl, geojsonToWkt, journalHttp } from '../lib/core.js';
import { simplifiedZone, zoneToWkt, exactZoneGeometry } from '../lib/zones.js';

// Facteurs taille de sortie / octets par ligne du GeoParquet IGN, calibrés sur les
// bâtiments de Bordeaux (cf. README) : 156 o/ligne en GeoParquet, 660 o/ligne en GeoPackage.
const FACTEURS = { geoparquet: 1.1, gpkg: 4.6 };

const $ = (id) => document.getElementById(id);
const journal = [];
let moteur = null;
let catalogue = null;
const zonesCache = new Map();

const fmtN = (n) => (n == null ? '—' : Number(n).toLocaleString('fr-FR'));
const fmtO = (o) => {
  if (o == null) return '—';
  const u = ['o', 'Ko', 'Mo', 'Go'];
  let i = 0;
  let v = o;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toLocaleString('fr-FR', { maximumFractionDigits: i ? 1 : 0 })} ${u[i]}`;
};
const fmtS = (ms) => `${(ms / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} s`;

function statut(msg, erreur = false) {
  const el = $('statut');
  el.textContent = msg;
  el.className = erreur ? 'statut erreur' : 'statut';
}

// ---------------------------------------------------------------------------------------
// Mesure : durée, pic de mémoire WASM (worker DuckDB) et pic du tas JS (page).

async function mesurer(operation, contexte, fn) {
  let tasMax = 0;
  const echantillon = () => {
    if (performance.memory) tasMax = Math.max(tasMax, performance.memory.usedJSHeapSize);
  };
  echantillon();
  const timer = setInterval(echantillon, 100);
  const avant = moteur ? await moteur.sonde() : null;
  const t0 = performance.now();
  const ligne = { operation, ...contexte };
  try {
    const res = await fn();
    Object.assign(ligne, res);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    ligne.erreur = msg.length > 700 ? `${msg.slice(0, 250)} … ${msg.slice(-400)}` : msg;
  } finally {
    clearInterval(timer);
    echantillon();
    ligne.duree_ms = Math.round(performance.now() - t0);
    if (moteur) {
      const s = await moteur.sonde();
      if (s) {
        ligne.wasm_max_octets = s.wasm;
        ligne.http_requetes = s.http.requetes - (avant ? avant.http.requetes : 0);
        ligne.http_octets = s.http.octets - (avant ? avant.http.octets : 0);
        ligne.http_lectures_completes = s.http.completes - (avant ? avant.http.completes : 0);
      }
    }
    ligne.tas_js_max_octets = tasMax || null;
  }
  journal.push(ligne);
  afficherJournal();
  return ligne;
}

function afficherJournal() {
  const tbody = $('journal').querySelector('tbody');
  tbody.innerHTML = '';
  for (const l of journal) {
    const tr = document.createElement('tr');
    const cells = [
      l.operation,
      l.zone_label || '',
      `${l.classe || ''}${l.filtres_label ? ' · ' + l.filtres_label : ''}`,
      l.erreur ? `⚠ ${l.erreur}` : fmtN(l.entites ?? l.estimation),
      l.attendu != null ? fmtN(l.attendu) : '',
      fmtO(l.taille_octets ?? l.taille_estimee_octets),
      fmtS(l.duree_ms),
      l.http_requetes != null ? `${fmtN(l.http_requetes)} req. · ${fmtO(l.http_octets)}` : '',
      fmtO(l.wasm_max_octets),
      fmtO(l.tas_js_max_octets),
    ];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.appendChild(td);
    }
    if (l.erreur) tr.className = 'erreur';
    else if (l.attendu != null && l.entites != null && l.entites !== l.attendu) tr.className = 'ecart';
    tbody.appendChild(tr);
  }
  $('resultats').textContent = JSON.stringify({ navigateur: navigator.userAgent, moteur: moteur && { version: moteur.version, bundle: moteur.bundle }, edition: catalogue && catalogue.edition, journal }, null, 1);
}

// ---------------------------------------------------------------------------------------
// Préparation : moteur, catalogue, zones.

async function demarrer() {
  statut('Démarrage de DuckDB-WASM et lecture du catalogue IGN…');
  const t0 = performance.now();
  const memoryLimit = $('memoire').value;
  [moteur, catalogue] = await Promise.all([Moteur.demarrer({ memoryLimit }), bdtopoCatalogue()]);
  const sel = $('classe');
  sel.innerHTML = '';
  for (const name of Object.keys(catalogue.classes).sort()) {
    const o = document.createElement('option');
    o.value = name;
    o.textContent = name;
    if (name === 'batiment') o.selected = true;
    sel.appendChild(o);
  }
  $('moteur').textContent = `DuckDB ${moteur.version} (${moteur.bundle}), édition BD Topo ${catalogue.edition}, ${Object.keys(catalogue.classes).length} classes — prêt en ${fmtS(performance.now() - t0)}`;
  statut('Prêt.');
  document.querySelectorAll('button[data-besoin-moteur]').forEach((b) => { b.disabled = false; });
}

async function zone(kind, code) {
  if (kind === 'france') return null;
  const key = `${kind}:${code}`;
  if (!zonesCache.has(key)) {
    zonesCache.set(key, (async () => {
      const z = await simplifiedZone(kind, code);
      z.wktSimplifie = zoneToWkt(z);
      z.label = `${z.nom} (${code})`;
      return z;
    })());
  }
  return zonesCache.get(key);
}

async function zoneExacte(z) {
  if (!z || z.wktExact) return z;
  const fgb = await adminExpressUrl(z.kind);
  z.wktExact = geojsonToWkt(await exactZoneGeometry(fgb, z));
  return z;
}

function filtresDuFormulaire() {
  const out = [];
  document.querySelectorAll('.filtre').forEach((row) => {
    const champ = row.querySelector('.champ').value.trim();
    const op = row.querySelector('.op').value;
    const valeurs = row.querySelector('.valeurs').value.split(';').map((s) => s.trim()).filter(Boolean);
    if (champ && valeurs.length) out.push({ champ, op, valeurs });
  });
  return out;
}

const libelleFiltres = (filtres) => filtres.map((f) => `${f.champ} ${f.op === 'in' ? '∈' : f.op} ${f.valeurs.join(' | ')}`).join(' et ');

function requeteDuFormulaire() {
  return {
    kind: $('zone-type').value,
    code: $('zone-code').value.trim(),
    classe: $('classe').value,
    filtres: filtresDuFormulaire(),
    decouper: $('decouper').checked,
  };
}

// ---------------------------------------------------------------------------------------
// Opérations

async function opEstimer(q, attendu = null) {
  const z = await zone(q.kind, q.code);
  const url = catalogue.classes[q.classe];
  return mesurer('Estimation', ctx(q, z, attendu), async () => {
    const e = await moteur.estimer(url, z, q.filtres);
    if (e.count == null) return { estimation: null, erreur: e.raison };
    return {
      estimation: e.count,
      entites: e.count,
      octets_par_ligne_source: Math.round(e.octetsParLigne),
      taille_estimee_octets: Math.round(e.count * e.octetsParLigne * FACTEURS.gpkg),
      taille_estimee_geoparquet_octets: Math.round(e.count * e.octetsParLigne * FACTEURS.geoparquet),
      taille_estimee_gpkg_octets: Math.round(e.count * e.octetsParLigne * FACTEURS.gpkg),
    };
  });
}

async function opCompter(q, attendu = null) {
  const z = await zone(q.kind, q.code);
  const url = catalogue.classes[q.classe];
  return mesurer('Comptage exact', ctx(q, z, attendu), async () => {
    const tz = performance.now();
    await zoneExacte(z);
    const zoneMs = Math.round(performance.now() - tz);
    return { entites: await moteur.compterExact(url, z, q.filtres), lecture_zone_ms: zoneMs };
  });
}

const FORMATS = {
  'geoparquet-opfs': { label: 'GeoParquet (OPFS, en flux)', ext: 'parquet' },
  'geoparquet-memoire': { label: 'GeoParquet (mémoire)', ext: 'parquet' },
  'gpkg-sqlite': { label: 'GeoPackage (SQLite WASM)', ext: 'gpkg' },
  'gpkg-gdal': { label: 'GeoPackage (GDAL de DuckDB)', ext: 'gpkg' },
};

async function opExtraire(q, format, { telecharger = false, attendu = null } = {}) {
  const z = await zone(q.kind, q.code);
  const url = catalogue.classes[q.classe];
  let blob = null;
  const ligne = await mesurer(`Extraction ${FORMATS[format].label}`, ctx(q, z, attendu), async () => {
    await zoneExacte(z);
    const opts = { decouper: q.decouper, couche: q.classe };
    if (format === 'geoparquet-opfs') blob = await moteur.extraireGeoParquet(url, z, q.filtres, { ...opts, cible: 'opfs' });
    else if (format === 'geoparquet-memoire') blob = await moteur.extraireGeoParquet(url, z, q.filtres, { ...opts, cible: 'memoire' });
    else if (format === 'gpkg-sqlite') blob = await moteur.extraireGpkgSqlite(url, z, q.filtres, { ...opts, onProgress: (n) => statut(`GeoPackage : ${fmtN(n)} entités écrites…`) });
    else if (format === 'gpkg-gdal') blob = await moteur.extraireGpkgGdal(url, z, q.filtres, opts);
    const res = { taille_octets: blob.size, decoupe: q.decouper };
    if (format.startsWith('geoparquet')) res.entites = await compterFichier(blob);
    else res.entites = await compterGpkg(blob, q.classe);
    return res;
  });
  if (blob && telecharger) {
    const nom = `${q.classe}_${z ? z.code : 'france'}.${FORMATS[format].ext}`;
    await enregistrer(blob, nom);
  }
  return ligne;
}

/** Relit le GeoParquet produit (contrôle du nombre de lignes et de la métadonnée geo). */
async function compterFichier(blob) {
  const nom = `controle_${Date.now()}.parquet`;
  await moteur.db.registerFileHandle(nom, blob, 2 /* BROWSER_FILEREADER */, true);
  const r = await moteur.rows(`SELECT (SELECT count(*) FROM read_parquet('${nom}')) AS n,
    (SELECT count(*) FROM parquet_kv_metadata('${nom}') WHERE decode(key) = 'geo') AS geo`);
  await moteur.db.dropFile(nom);
  if (Number(r[0].geo) !== 1) throw new Error('GeoParquet sans métadonnée « geo »');
  return Number(r[0].n);
}

async function compterGpkg(blob, table) {
  const { loadSqlite } = await import('../lib/gpkg.js');
  const sqlite3 = await loadSqlite();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const db = new sqlite3.oo1.DB();
  const p = sqlite3.wasm.allocFromTypedArray(bytes);
  const rc = sqlite3.capi.sqlite3_deserialize(db.pointer, 'main', p, bytes.length, bytes.length,
    sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE);
  db.checkRc(rc);
  const t = db.selectValue("SELECT table_name FROM gpkg_contents WHERE data_type = 'features' LIMIT 1") || table;
  const n = db.selectValue(`SELECT count(*) FROM "${t.replace(/"/g, '""')}"`);
  db.close();
  return Number(n);
}

async function enregistrer(blob, nom) {
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: nom });
      const w = await h.createWritable();
      await blob.stream().pipeTo(w); // flux disque → disque, sans tout charger
      statut(`Enregistré : ${nom}`);
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nom;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

function ctx(q, z, attendu) {
  return {
    zone_label: z ? z.label : 'France entière',
    classe: q.classe,
    filtres: q.filtres,
    filtres_label: libelleFiltres(q.filtres),
    attendu,
  };
}

// ---------------------------------------------------------------------------------------
// Banc de mesure

const REFERENCES = [
  { kind: 'commune', code: '68277', classe: 'batiment', filtres: [{ champ: 'usage_1', op: '=', valeurs: ['Résidentiel'] }, { champ: 'hauteur', op: '>=', valeurs: ['8'] }], attendu: 229 },
  { kind: 'commune', code: '68277', classe: 'batiment', filtres: [], attendu: 1382 },
  { kind: 'commune', code: '33063', classe: 'batiment', filtres: [], attendu: 91794 },
  { kind: 'departement', code: '33', classe: 'plan_d_eau', filtres: [{ champ: 'nature', op: 'in', valeurs: ['Lac', 'Retenue'] }], attendu: 481 },
  { kind: 'france', code: '', classe: 'plan_d_eau', filtres: [{ champ: 'nature', op: '=', valeurs: ['Lac'] }], attendu: 1887 },
  { kind: 'commune', code: '33063', classe: 'batiment', filtres: [{ champ: 'nature', op: '=', valeurs: ['Château'] }], attendu: 1 },
];

async function banc() {
  for (const ref of REFERENCES) {
    const q = { ...ref, decouper: false };
    statut(`Référence : ${q.classe} ${q.code || 'France'}…`);
    await opEstimer(q, ref.attendu);
    await opCompter(q, ref.attendu);
  }
  // Extractions : petit volume (Riquewihr) et volume moyen (Bordeaux).
  for (const ref of [REFERENCES[1], REFERENCES[2]]) {
    for (const format of Object.keys(FORMATS)) {
      statut(`Extraction ${FORMATS[format].label} : ${ref.classe} ${ref.code}…`);
      await opExtraire({ ...ref, decouper: false }, format, { attendu: ref.attendu });
    }
  }
  // Coût du découpage aux limites (comme gpd.clip dans la version Streamlit).
  await opExtraire({ ...REFERENCES[2], decouper: true }, 'geoparquet-opfs', { attendu: REFERENCES[2].attendu });
  statut('Banc terminé.');
}

async function grosVolume() {
  const q = { kind: 'departement', code: '33', classe: 'batiment', filtres: [], decouper: false };
  await opEstimer(q);
  await opExtraire(q, 'geoparquet-opfs');
  await opExtraire(q, 'gpkg-sqlite');
  statut('Test gros volume terminé.');
}

// ---------------------------------------------------------------------------------------
// Branchements

function ajouterFiltre(champ = '', op = '=', valeurs = '') {
  const row = document.createElement('div');
  row.className = 'filtre';
  row.innerHTML = `
    <input class="champ" placeholder="champ (ex. hauteur)" value="${champ}">
    <select class="op"><option value="=">=</option><option value="in">∈ (liste)</option><option value="&gt;=">≥</option><option value="&lt;=">≤</option></select>
    <input class="valeurs" placeholder="valeur(s), séparées par ;" value="${valeurs}">
    <button type="button" class="fr-btn--tertiary retirer" title="Retirer ce filtre">✕</button>`;
  row.querySelector('.op').value = op;
  row.querySelector('.retirer').onclick = () => row.remove();
  $('filtres').appendChild(row);
}

async function garde(fn) {
  document.querySelectorAll('button[data-besoin-moteur]').forEach((b) => { b.disabled = true; });
  try {
    await fn();
  } catch (e) {
    statut(String(e.message || e), true);
    console.error(e);
  } finally {
    document.querySelectorAll('button[data-besoin-moteur]').forEach((b) => { b.disabled = false; });
  }
}

$('ajouter-filtre').onclick = () => ajouterFiltre();
$('demarrer').onclick = () => garde(demarrer);
$('estimer').onclick = () => garde(async () => { await opEstimer(requeteDuFormulaire()); statut('Estimation terminée.'); });
$('compter').onclick = () => garde(async () => { await opCompter(requeteDuFormulaire()); statut('Comptage terminé.'); });
document.querySelectorAll('button[data-format]').forEach((b) => {
  b.onclick = () => garde(async () => { await opExtraire(requeteDuFormulaire(), b.dataset.format, { telecharger: true }); statut('Extraction terminée.'); });
});
$('banc').onclick = () => garde(banc);
$('gros-volume').onclick = () => garde(grosVolume);
$('copier').onclick = () => navigator.clipboard.writeText($('resultats').textContent);

ajouterFiltre('usage_1', '=', 'Résidentiel');
ajouterFiltre('hauteur', '>=', '8');
window.__poc = { journal, journalHttp, banc, grosVolume, opEstimer, opCompter, opExtraire, REFERENCES, get moteur() { return moteur; } };
