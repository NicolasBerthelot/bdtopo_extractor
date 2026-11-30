// Application : parcours du prototype IGN « BD France » (page Accès aux données).
// 1. zone (app/zone.js), 2. données (app/donnees.js), 3. format, puis récapitulatif avec
// l'estimation et l'extraction, entièrement dans le navigateur (lib/).
//
// Estimation progressive : l'index embarqué (lib/index.js) donne tout de suite le nombre
// d'entités de chaque classe dans la zone ; avec des filtres, ce nombre est une borne,
// affinée ensuite par une requête en direct sur le GeoParquet de l'IGN.

import { Moteur, bdtopoCatalogue, journalHttp } from '../lib/core.js';
import { loadSqlite, GpkgWriter } from '../lib/gpkg.js';
import { CRS } from '../lib/crs.js';
import { zoneDeSelection, zoneExacte, libelleSelection } from '../lib/selection.js';
import { chargerIndex, estimerDepuisIndex } from '../lib/index.js';
import { monterChoixZone } from './zone.js';
import { monterChoixDonnees } from './donnees.js';

// Taille du fichier produit / octets par ligne du GeoParquet IGN (calibrage du README de
// la preuve de concept, bâtiments de Bordeaux).
// GeoParquet et GeoPackage calibrés ; FlatGeobuf, GeoJSON et CSV provisoires.
const FACTEURS = { geoparquet: 1.1, gpkg: 4.6, fgb: 3.2, geojsonl: 4.5, csv: 2.8 };
const FORMAT_COURT = {
  geoparquet: 'GeoParquet (un fichier par classe)',
  fgb: 'FlatGeobuf (un fichier par classe)',
  gpkg: 'GeoPackage (un seul fichier)',
  geojsonl: 'GeoJSON, une entité par ligne (un fichier par classe)',
  csv: 'CSV avec géométrie WKT (un fichier par classe)',
};
const EXT = { geoparquet: 'parquet', fgb: 'fgb', geojsonl: 'geojsonl', csv: 'csv' };
// Formats écrits en flux sur le disque (taille non bornée par la mémoire de l'onglet).
const EN_FLUX = new Set(['geoparquet', 'fgb', 'geojsonl', 'csv']);
const CRS_COURT = { '': 'WGS 84', 'EPSG:2154': 'Lambert-93', 'EPSG:3857': 'Web Mercator' };
// Le GeoPackage se construit dans la mémoire de l'onglet : au-delà, on conseille le GeoParquet.
const SEUIL_GPKG_OCTETS = 600 * 1024 ** 2;
// Classe entière sur la France au-delà de cette taille : lien direct vers le fichier IGN.
const SEUIL_LIEN_DIRECT = 500 * 1024 ** 2;
// Aperçu cartographique : échantillon par classe et total, pour rester léger.
const APERCU_CLASSE = 300;
const APERCU_TOTAL = 3000;
const COULEURS = ['#000091', '#e1000f', '#18753c', '#b34000', '#6a6af4', '#a558a0', '#009081', '#716043', '#c08c65', '#3a3a3a'];

const $ = (id) => document.getElementById(id);
const fmtN = (n) => Number(n).toLocaleString('fr-FR');
const fmtO = (o) => {
  const u = ['o', 'Ko', 'Mo', 'Go'];
  let i = 0;
  let v = o;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toLocaleString('fr-FR', { maximumFractionDigits: i > 1 ? 1 : 0 })} ${u[i]}`;
};
const dateFr = (d) => new Date(d).toLocaleDateString('fr-FR', { timeZone: 'UTC' });
const fmtDuree = (ms) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')}`;
};
const pluriel = (n, un, plusieurs) => `${fmtN(n)} ${n > 1 ? plusieurs : un}`;

function el(tag, attrs = {}, ...enfants) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of enfants.flat()) if (c != null) e.append(c);
  return e;
}

const etat = {
  moteur: null,
  catalogue: null,
  index: null,
  zoneSel: { picked: [], validated: false },
  donnees: [], // [{ classe, nom, theme, filtres }]
  zone: undefined, // undefined : pas encore calculée ; null : toute la France
  zoneCle: null,
  estimations: new Map(), // classe -> { count, borne, octetsParLigne, lignesClasse, url, enCours, erreur, source }
  essai: false, // « Lancer l'extraction » cliqué avec une sélection incomplète
  occupe: false,
  resultats: null, // { signature, fichiers: [{ nom, blob }], liens: [{ classe, url }], erreurs: [] }
};
let jeton = 0; // invalide les estimations devenues obsolètes
let donnees = null;

const format = () => $('format').value;
// GeoJSON (RFC 7946) : toujours en WGS 84.
const crs = () => (format() === 'geojsonl' ? '' : $('crs').value);
const cleZone = () => JSON.stringify(etat.zoneSel.picked.map((p) => p.key + (p.bb ? JSON.stringify(p.bb) : '')));
const signature = () => JSON.stringify([cleZone(), etat.zoneSel.validated, etat.donnees, format(), crs(), $('decouper').checked]);
const zoneOk = () => etat.zoneSel.validated && etat.zoneSel.picked.length > 0;
const selectionComplete = () => zoneOk() && etat.donnees.length > 0;
const france = () => etat.zoneSel.picked.some((p) => p.type === 'france');

// ---------------------------------------------------------------------------------------
// Démarrage : moteur DuckDB-WASM et catalogue IGN en arrière-plan ; l'index, la
// documentation et les champs des classes, embarqués, arrivent tout de suite.

const pret = (async () => {
  const t0 = performance.now();
  const [moteur, catalogue] = await Promise.all([Moteur.demarrer({ memoryLimit: '1GB' }), bdtopoCatalogue()]);
  etat.moteur = moteur;
  etat.catalogue = catalogue;
  $('moteur-etat').textContent = `BD TOPO® édition du ${dateFr(catalogue.edition)}, ${Object.keys(catalogue.classes).length} classes. Moteur d'extraction prêt en ${fmtDuree(performance.now() - t0)}.`;
  rendre();
})();
pret.catch((e) => {
  $('moteur-etat').textContent = `Le moteur d'extraction n'a pas pu démarrer : ${e.message || e}`;
  $('moteur-etat').classList.add('erreur');
});

const json = (chemin) => fetch(new URL(chemin, import.meta.url)).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));

(async () => {
  const [index, docs, champs] = await Promise.all([chargerIndex(), json('../data/classes/docs.json'), json('../data/classes/champs.json')]);
  etat.index = index;
  const classes = index ? Object.keys(index.classes) : Object.keys((await pret.then(() => etat.catalogue).catch(() => ({ classes: {} }))).classes);
  $('donnees-chargement').remove();
  donnees = monterChoixDonnees({
    racine: $('ex-donnees-corps'),
    classes,
    docs,
    champs,
    onChange(sel) {
      etat.donnees = sel;
      changement();
    },
  });
  rendre();
})();

// ---------------------------------------------------------------------------------------
// Étape 1

monterChoixZone({
  donnees: new URL('../data/zones/', import.meta.url),
  onChange(v) {
    etat.zoneSel = v;
    changement();
  },
});

['format', 'crs', 'decouper'].forEach((id) => $(id).addEventListener('change', () => changement(false)));
// Le GeoJSON est toujours en WGS 84 : le choix du système n'a alors pas de sens.
function majCrs() {
  const gj = $('format').value === 'geojsonl';
  $('crs').disabled = gj;
  $('crs-note').hidden = !gj;
}
$('format').addEventListener('change', majCrs);

// Préchargement : dès qu'une classe est cochée, le moteur lit en arrière-plan le pied de
// son fichier IGN (lent au premier accès, puis en cache). L'estimation filtrée et
// l'extraction démarrent ensuite sans cette attente.
const prechargees = new Set();
let filePrechargement = Promise.resolve();
function precharger() {
  if (etat.donnees.length > 10) return; // thème entier : on n'encombre pas le moteur
  for (const d of etat.donnees) {
    if (prechargees.has(d.classe)) continue;
    prechargees.add(d.classe);
    filePrechargement = filePrechargement.then(async () => {
      await pret;
      const url = etat.catalogue.classes[d.classe];
      if (url && !etat.occupe && etat.donnees.some((x) => x.classe === d.classe)) await etat.moteur.layout(url);
    }).catch(() => {});
  }
}

let attente = null;
/** Toute modification de la sélection : estimation (si utile) et rendu. */
function changement(reestimer = true) {
  if (etat.resultats && etat.resultats.signature !== signature()) etat.resultats = null;
  if (reestimer) {
    precharger();
    clearTimeout(attente);
    // Les requêtes en direct partent après une courte pause, pas à chaque clic.
    estimerIndex().then((ok) => { if (ok) attente = setTimeout(estimerDirect, 400); });
  }
  rendre();
}

// ---------------------------------------------------------------------------------------
// Estimation

async function zoneCourante() {
  const cle = cleZone();
  if (etat.zoneCle !== cle) {
    etat.zone = await zoneDeSelection(etat.zoneSel.picked, etat.moteur);
    etat.zoneCle = cle;
  }
  return etat.zone;
}

/** 1. Index embarqué : instantané. Renvoie false si une estimation plus récente a pris le relais. */
async function estimerIndex() {
  const j = ++jeton;
  const nouvelles = new Map();
  if (zoneOk()) {
    for (const d of etat.donnees) {
      const r = await estimerDepuisIndex(d.classe, etat.zoneSel.picked).catch(() => null);
      if (j !== jeton) return false;
      if (!r) nouvelles.set(d.classe, { enCours: true });
      else if (d.filtres.length) nouvelles.set(d.classe, { ...r, borne: r.count, count: null, enCours: true, source: 'index' });
      else nouvelles.set(d.classe, { ...r, source: 'index' });
    }
  }
  etat.estimations = nouvelles;
  rendre();
  return true;
}

/** 2. Requêtes en direct pour ce que l'index ne sait pas compter (filtres, rectangle). */
async function estimerDirect() {
  const j = jeton;
  const aFaire = etat.donnees.filter((d) => {
    const e = etat.estimations.get(d.classe);
    return e && e.enCours;
  });
  if (!aFaire.length) return;
  try {
    await pret;
    if (j !== jeton) return;
    const zone = await zoneCourante();
    for (const d of aFaire) {
      if (j !== jeton) return;
      const url = etat.catalogue.classes[d.classe];
      const avant = etat.estimations.get(d.classe) || {};
      try {
        if (!url) throw new Error('classe absente du catalogue IGN');
        const L = await etat.moteur.layout(url);
        const e = zone === null && !d.filtres.length
          ? { count: L.lignes }
          : await etat.moteur.estimer(url, zone, d.filtres);
        if (j !== jeton) return;
        etat.estimations.set(d.classe, {
          ...avant, count: e.count, erreur: e.count == null ? e.raison : null, enCours: false, source: 'direct',
          url, octetsParLigne: L.octetsParLigne, lignesClasse: L.lignes, france: zone === null,
        });
      } catch (err) {
        if (j !== jeton) return;
        etat.estimations.set(d.classe, { ...avant, enCours: false, erreur: err.message || String(err) });
      }
      rendre();
    }
  } catch (err) {
    if (j !== jeton) return;
    for (const d of aFaire) etat.estimations.set(d.classe, { ...etat.estimations.get(d.classe), enCours: false, erreur: err.message || String(err) });
    rendre();
  }
}

/** Classe entière, toute la France, trop grosse pour être retraitée : lien direct IGN. */
function lienDirect(d) {
  const e = etat.estimations.get(d.classe);
  return france() && !d.filtres.length && !!e && e.lignesClasse * e.octetsParLigne > SEUIL_LIEN_DIRECT;
}

// ---------------------------------------------------------------------------------------
// Extraction

async function extraire() {
  if (etat.occupe) return;
  if (!selectionComplete()) {
    etat.essai = true;
    rendre();
    $('manque').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  etat.essai = false;
  etat.occupe = true;
  const sig = signature();
  const f = format();
  const systeme = crs() || null;
  const decouper = $('decouper').checked;
  const res = { signature: sig, fichiers: [], liens: [], erreurs: [], apercu: [] };
  etat.resultats = null;
  rendre();

  const prog = $('progression');
  prog.hidden = false;
  prog.classList.remove('erreur');
  const t0 = performance.now();
  const http0 = journalHttp.length;
  let etape = etat.moteur ? 'Préparation' : 'Démarrage du moteur d\'extraction';
  let ecrites = null;
  const tic = () => {
    const lus = journalHttp.slice(http0).reduce((s, r) => s + (r.octets || 0), 0);
    prog.textContent = `${etape} : ${fmtDuree(performance.now() - t0)}`
      + (lus ? `, ${fmtO(lus)} lus chez l'IGN` : '')
      + (ecrites != null ? `, ${pluriel(ecrites, 'entité écrite', 'entités écrites')}` : '') + '…';
  };
  tic();
  const timer = setInterval(tic, 1000);
  try {
    await pret;
    etape = 'Préparation de la zone';
    const zone = await zoneExacte(await zoneCourante(), etat.moteur);
    const aExtraire = [];
    for (const d of etat.donnees) {
      if (lienDirect(d)) res.liens.push({ classe: d.classe, url: etat.catalogue.classes[d.classe] || etat.estimations.get(d.classe).url });
      else aExtraire.push(d);
    }
    const writer = f === 'gpkg' && aExtraire.length ? new GpkgWriter(await loadSqlite(), { srs: systeme && CRS[systeme] }) : null;
    let total = 0;
    for (const [i, d] of aExtraire.entries()) {
      etape = `Extraction de « ${d.nom} » (${i + 1} sur ${aExtraire.length})`;
      ecrites = f === 'gpkg' ? 0 : null;
      tic();
      const url = etat.catalogue.classes[d.classe];
      try {
        if (!url) throw new Error('classe absente du catalogue IGN');
        if (f === 'geoparquet') {
          const cible = navigator.storage && navigator.storage.getDirectory ? 'opfs' : 'memoire';
          const blob = await etat.moteur.extraireGeoParquet(url, zone, d.filtres, { cible, decouper, crs: systeme, nom: `${d.classe}.parquet` });
          res.fichiers.push({ nom: `${d.classe}_${nomZone()}.parquet`, blob });
        } else if (f !== 'gpkg') {
          const cible = navigator.storage && navigator.storage.getDirectory ? 'opfs' : 'memoire';
          const blob = await etat.moteur.extraireFlux(url, zone, d.filtres, { format: f, cible, decouper, crs: systeme, nom: `${d.classe}.${EXT[f]}` });
          res.fichiers.push({ nom: `${d.classe}_${nomZone()}.${EXT[f]}`, blob });
        } else {
          total += await etat.moteur.extraireGpkgSqlite(url, zone, d.filtres, {
            decouper, crs: systeme, couche: d.classe, writer, onProgress: (n) => { ecrites = n; },
          });
        }
        // Aperçu : quelques centaines d'entités, relues dans les blocs déjà en cache.
        const budget = APERCU_TOTAL - res.apercu.reduce((n, a) => n + a.features.length, 0);
        if (budget > 0) {
          const features = await etat.moteur.apercu(url, zone, d.filtres, { decouper, limite: Math.min(APERCU_CLASSE, budget) }).catch(() => []);
          if (features.length) res.apercu.push({ nom: d.nom, features });
        }
      } catch (err) {
        res.erreurs.push({ nom: d.nom, message: err.message || String(err) });
      }
    }
    if (writer) {
      etape = 'Finalisation du GeoPackage';
      ecrites = null;
      tic();
      const bytes = writer.finish();
      if (writer.tables.length) {
        res.fichiers.push({ nom: `bdtopo_${nomZone()}.gpkg`, blob: new Blob([bytes], { type: 'application/geopackage+sqlite3' }), entites: total });
      }
    }
    if (signature() === sig) etat.resultats = res;
    prog.textContent = res.fichiers.length || res.liens.length ? `Terminé en ${fmtDuree(performance.now() - t0)}.` : 'Aucun fichier produit.';
  } catch (err) {
    prog.textContent = `L'extraction a échoué : ${err.message || err}`;
    prog.classList.add('erreur');
  } finally {
    clearInterval(timer);
    etat.occupe = false;
    rendre();
  }
}

function nomZone() {
  const p = etat.zoneSel.picked;
  if (p.some((x) => x.type === 'france')) return 'france';
  if (p.length === 1) return p[0].type === 'rect' ? 'rectangle' : p[0].code;
  return 'selection';
}

// Enregistrement sur un clic dédié : showSaveFilePicker exige un geste récent de
// l'utilisateur, qui a expiré pendant une longue extraction.
async function enregistrer({ blob, nom }) {
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: nom });
      await blob.stream().pipeTo(await h.createWritable());
      return true;
    } catch (err) {
      if (err.name === 'AbortError') return false;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nom;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return true;
}

async function toutEnregistrer(fichiers) {
  try {
    const dossier = await window.showDirectoryPicker({ mode: 'readwrite' });
    for (const f of fichiers) {
      const h = await dossier.getFileHandle(f.nom, { create: true });
      await f.blob.stream().pipeTo(await h.createWritable());
    }
    $('progression').textContent = `${pluriel(fichiers.length, 'fichier enregistré', 'fichiers enregistrés')} dans « ${dossier.name} ».`;
  } catch (err) {
    if (err.name !== 'AbortError') $('progression').textContent = `Enregistrement impossible : ${err.message || err}`;
  }
}

$('extraire').addEventListener('click', extraire);
$('annuler').addEventListener('click', () => {
  etat.resultats = null;
  $('progression').hidden = true;
  rendre();
  $('ex-donnees').scrollIntoView({ behavior: 'smooth' });
});

// ---------------------------------------------------------------------------------------
// Rendu du récapitulatif

function rendre() {
  const zOk = zoneOk();
  const dOk = etat.donnees.length > 0;
  $('donnees-dot').textContent = dOk ? '✓' : '2';
  $('donnees-dot').classList.toggle('ok', dOk);

  const picked = etat.zoneSel.picked;
  $('recap-zone').textContent = picked.length ? libelleSelection(picked) + (zOk ? '' : ' (à valider)') : 'Aucune zone choisie';
  $('recap-zone').classList.toggle('mute', !zOk);
  const nF = etat.donnees.reduce((s, d) => s + new Set(d.filtres.map((f) => f.champ)).size, 0);
  const nT = new Set(etat.donnees.map((d) => d.theme)).size;
  $('recap-donnees').textContent = dOk
    ? `${pluriel(etat.donnees.length, 'classe', 'classes')} dans ${pluriel(nT, 'thème', 'thèmes')}${nF ? `, ${pluriel(nF, 'filtre', 'filtres')}` : ''}`
    : 'Aucune classe choisie';
  $('recap-donnees').classList.toggle('mute', !dOk);
  majCrs();
  $('recap-fichier').textContent = `${FORMAT_COURT[format()]} · ${CRS_COURT[crs()]}${$('decouper').checked ? ' · découpé aux limites de la zone' : ''}`;

  rendreEstimation(zOk && dOk);

  // « Il manque encore » après une tentative, comme le prototype.
  const manque = $('manque');
  const items = [];
  if (etat.essai && !zOk) items.push(['#ex-zone', picked.length ? 'Étape 1 : valider la zone sélectionnée' : 'Étape 1 : sélectionner puis valider une zone']);
  if (etat.essai && !dOk) items.push(['#ex-donnees', 'Étape 2 : au moins une classe de données']);
  manque.hidden = !items.length;
  manque.innerHTML = '';
  if (items.length) manque.append(el('p', { text: 'Il manque encore :' }), el('ul', {}, items.map(([h, t]) => el('li', {}, el('a', { href: h, text: t })))));
  $('ex-zone').classList.toggle('highlight', etat.essai && !zOk);
  $('ex-donnees').classList.toggle('highlight', etat.essai && !dOk);

  const res = etat.resultats;
  $('extraire').hidden = !!res;
  $('extraire').disabled = etat.occupe;
  $('extraire').textContent = etat.occupe ? 'Extraction en cours…' : 'Lancer l\'extraction';
  $('annuler').hidden = !res;
  rendreResultats(res);
}

function rendreEstimation(visible) {
  const box = $('estimation');
  box.innerHTML = '';
  if (!visible) return;
  const f = format();
  let total = 0;
  let totalTaille = 0;
  let complet = true;
  const lignes = etat.donnees.map((d) => {
    const e = etat.estimations.get(d.classe) || { enCours: true };
    let ent;
    let taille = '';
    if (e.erreur) {
      ent = el('span', { class: 'erreur', title: e.erreur, text: e.borne != null ? `au plus ${fmtN(e.borne)} (calcul précis impossible)` : 'inconnu' });
      complet = false;
    } else if (lienDirect(d)) {
      ent = fmtN(e.lignesClasse);
      taille = `fichier IGN ~ ${fmtO(e.lignesClasse * e.octetsParLigne)}`;
    } else if (e.count != null) {
      ent = `${e.source === 'index' && !france() ? '≈ ' : ''}${fmtN(e.count)}`;
      const o = e.count * e.octetsParLigne * FACTEURS[f];
      taille = `~ ${fmtO(o)}`;
      total += e.count;
      totalTaille += o;
    } else if (e.borne != null) {
      ent = el('span', { class: 'en-cours', text: `au plus ${fmtN(e.borne)}, calcul en cours…` });
      complet = false;
    } else {
      ent = el('span', { class: 'en-cours', text: 'calcul en cours…' });
      complet = false;
    }
    return el('tr', {}, el('th', { scope: 'row', text: d.nom }), el('td', {}, ent), el('td', { text: taille }));
  });
  const table = el('table', { class: 'estim' },
    el('caption', { class: 'sr', text: 'Estimation par classe' }),
    el('thead', {}, el('tr', {}, el('th', { scope: 'col', text: 'Classe' }), el('th', { scope: 'col', text: 'Entités' }), el('th', { scope: 'col', text: 'Taille estimée' }))),
    el('tbody', {}, lignes));
  if (etat.donnees.length > 1) {
    table.append(el('tfoot', {}, el('tr', {}, el('th', { scope: 'row', text: 'Total' }),
      el('td', { text: `${complet ? '' : 'au moins '}${fmtN(total)}` }), el('td', { text: totalTaille ? `~ ${fmtO(totalTaille)}` : '' }))));
  }
  box.append(table);
  const alerte = (texte, info = false) => box.append(el('p', { class: info ? 'alerte info' : 'alerte', text: texte }));
  const liens = etat.donnees.filter(lienDirect);
  if (liens.length) alerte(`${liens.map((d) => d.nom).join(', ')} : classe entière sur toute la France, trop volumineuse pour être retraitée dans le navigateur. L'extraction vous donnera le lien direct vers le fichier de l'IGN.`, true);
  recommander(box, f, totalTaille, total);
  const ests = etat.donnees.map((d) => etat.estimations.get(d.classe)).filter(Boolean);
  if (ests.some((e) => e.enCours && !e.erreur)) {
    alerte('Avec des filtres, l\'estimation demande une lecture chez l\'IGN : la première peut prendre jusqu\'à une minute.', true);
  }
  if (ests.some((e) => e.source === 'index' && !e.france)) {
    const edition = etat.index && etat.index.edition;
    const decalage = edition && etat.catalogue && etat.catalogue.edition !== edition;
    alerte(`≈ : estimation d'après les contours simplifiés des communes${decalage ? ` (index de l'édition du ${dateFr(edition)})` : ''} ; le nombre réel peut différer de quelques pour cent.`, true);
  }
}

// Conseil de format selon le volume estimé (cf. l'onglet « Comment ça marche »).
function recommander(box, f, taille, n) {
  if (!n) return;
  const conseil = (texte, cible, grave) => {
    const p = el('div', { class: grave ? 'alerte conseil' : 'alerte info conseil' }, el('p', { text: texte }));
    if (cible && cible !== f) {
      p.append(el('button', {
        type: 'button', class: 'btn-t', text: `Passer en ${cible === 'geoparquet' ? 'GeoParquet' : 'FlatGeobuf'}`,
        onclick: () => { $('format').value = cible; changement(false); },
      }));
    }
    box.append(p);
  };
  const lien = ' Détails dans « Comment ça marche ».';
  if (f === 'gpkg' && taille > SEUIL_GPKG_OCTETS) {
    conseil(`Gros volume (~ ${fmtO(taille)}) : le GeoPackage se construit dans la mémoire de l'onglet et risque d'échouer. Je recommande le GeoParquet, écrit en flux sur le disque, pour QGIS 3.36 et plus, ArcGIS Pro 3.2 et plus, Python ou DuckDB ; ou le FlatGeobuf pour une version plus ancienne de QGIS.${lien}`, 'geoparquet', true);
  } else if ((f === 'geojsonl' || f === 'csv') && taille > 500 * 1024 ** 2) {
    conseil(`Gros volume (~ ${fmtO(taille)}) en format texte : le fichier est 3 à 4 fois plus lourd qu'en GeoParquet et lent à ouvrir. Pour l'analyse et les SIG récents, je recommande le GeoParquet ; pour une version ancienne de QGIS, le FlatGeobuf.${lien}`, 'geoparquet', true);
  } else if (f === 'gpkg' && taille > 200 * 1024 ** 2) {
    conseil(`Volume moyen (~ ${fmtO(taille)}) : le GeoPackage reste possible mais occupe la mémoire de l'onglet. Le GeoParquet serait plus sûr.${lien}`, 'geoparquet', false);
  }
  if (taille > 2 * 1024 ** 3) {
    conseil(`Très gros volume (~ ${fmtO(taille)}) : comptez plusieurs dizaines de minutes, selon le débit du serveur de l'IGN, et vérifiez l'espace disque.${window.showSaveFilePicker ? '' : ' Avec Chrome ou Edge, le fichier s\'enregistre directement sur le disque, sans copie.'}`, null, false);
  }
}

function rendreResultats(res) {
  const box = $('resultats');
  // Ne reconstruit que si le résultat a changé (garde la carte et les « Enregistré ✓ »).
  if (box.resultat === res) return;
  box.resultat = res;
  box.innerHTML = '';
  box.hidden = !res;
  if (!res) return;
  for (const e of res.erreurs) box.append(el('p', { class: 'alerte', text: `${e.nom} : ${e.message}` }));
  if (res.fichiers.length || res.liens.length) {
    box.append(el('div', { class: 'alert-success', role: 'status' },
      el('p', { class: 'strong', text: 'Votre extraction est prête' }),
      el('p', { text: `${$('recap-donnees').textContent} · ${$('recap-zone').textContent}.` })));
  }
  const ul = el('ul', { class: 'fichiers' });
  for (const fi of res.fichiers) {
    const b = el('button', { type: 'button', class: 'btn-p', text: 'Enregistrer' });
    b.addEventListener('click', async () => { if (await enregistrer(fi)) b.textContent = 'Enregistré ✓'; });
    ul.append(el('li', {}, el('span', { class: 'fichier-nom', text: fi.nom }), el('span', { class: 'ex-hint', text: fmtO(fi.blob.size) }), b));
  }
  for (const l of res.liens) {
    ul.append(el('li', {}, el('span', { class: 'fichier-nom', text: `${l.classe}.parquet (fichier IGN, France entière)` }),
      el('a', { class: 'btn-s', href: l.url, text: 'Télécharger chez l\'IGN' })));
  }
  box.append(ul);
  if (res.fichiers.length > 1 && window.showDirectoryPicker) {
    box.append(el('button', { type: 'button', class: 'btn-s', text: 'Tout enregistrer dans un dossier', onclick: () => toutEnregistrer(res.fichiers) }));
  }
  if (!res.fichiers.length && !res.liens.length && !res.erreurs.length) box.append(el('p', { class: 'alerte', text: 'Aucune donnée extraite pour cette sélection.' }));
  if (res.apercu && res.apercu.length) rendreApercu(box, res.apercu);
}

/* global L */
function rendreApercu(box, apercu) {
  const n = apercu.reduce((s, a) => s + a.features.length, 0);
  const carte = el('div', { class: 'apercu-carte', role: 'img', 'aria-label': 'Aperçu cartographique de l\'extraction' });
  box.append(
    el('h3', { class: 'apercu-titre', text: 'Aperçu cartographique' }),
    el('p', { class: 'ex-hint', text: `Échantillon de ${pluriel(n, 'entité', 'entités')} au plus ${APERCU_CLASSE} par classe, géométries simplifiées. Le fichier contient toutes les entités.` }),
    carte,
  );
  if (!window.L) return;
  const map = L.map(carte, { preferCanvas: true });
  L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}', {
    maxZoom: 19, attribution: 'Plan IGN © IGN',
  }).addTo(map);
  const groupe = L.featureGroup().addTo(map);
  const legende = {};
  apercu.forEach((a, i) => {
    const c = COULEURS[i % COULEURS.length];
    const couche = L.geoJSON({ type: 'FeatureCollection', features: a.features.map((g) => ({ type: 'Feature', geometry: g, properties: {} })) }, {
      style: { color: c, weight: 1.5, fillColor: c, fillOpacity: 0.25 },
      pointToLayer: (_, ll) => L.circleMarker(ll, { radius: 4, color: c, weight: 1, fillColor: c, fillOpacity: 0.8 }),
    });
    couche.addTo(groupe);
    legende[`<span class="leg" style="background:${c}"></span> ${a.nom.replace(/[<&]/g, ' ')} (${a.features.length})`] = couche;
  });
  L.control.layers(null, legende, { collapsed: false }).addTo(map);
  const b = groupe.getBounds();
  if (b.isValid()) map.fitBounds(b, { padding: [20, 20], maxZoom: 16 });
  else map.setView([46.6, 2.4], 5);
}

rendre();

// ---------------------------------------------------------------------------------------
// Onglets : « Extraire des données » et « Comment ça marche » (#comment).

function onglet() {
  const aide = location.hash === '#comment';
  $('comment').hidden = !aide;
  document.querySelector('main.page').hidden = aide;
  $('onglet-comment').toggleAttribute('aria-current', aide);
  $('onglet-extraire').toggleAttribute('aria-current', !aide);
  if (aide) $('onglet-comment').setAttribute('aria-current', 'page');
  else $('onglet-extraire').setAttribute('aria-current', 'page');
  if (aide) window.scrollTo(0, 0);
  // Les cartes Leaflet recalculent leur taille au retour sur l'onglet.
  else window.dispatchEvent(new Event('resize'));
}
window.addEventListener('hashchange', onglet);
onglet();

// Accès pour les tests depuis la console.
window.__app = { etat, extraire, pret, get donnees() { return donnees; } };
