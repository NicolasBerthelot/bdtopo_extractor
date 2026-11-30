// Application : étape « Choisir la zone » (portée de zone_picker) branchée sur l'estimation
// et l'extraction de lib/core.js. L'étape « Données et téléchargement » est provisoire :
// une classe, sans filtre, en attendant le portage des étapes 2 à 4 du prototype IGN.

import { Moteur, bdtopoCatalogue, journalHttp } from '../lib/core.js';
import { zoneDeSelection, zoneExacte } from '../lib/selection.js';
import { chargerIndex, estimerDepuisIndex } from '../lib/index.js';
import { monterChoixZone } from './zone.js';

// Taille du fichier produit / octets par ligne du GeoParquet IGN (calibrage du README de
// la preuve de concept, bâtiments de Bordeaux).
const FACTEURS = { geoparquet: 1.1, gpkg: 4.6 };
const EXT = { geoparquet: 'parquet', gpkg: 'gpkg' };
// Le GeoPackage se construit dans la mémoire de l'onglet : au-delà, on conseille le GeoParquet.
const SEUIL_GPKG_OCTETS = 600 * 1024 ** 2;
// Classe entière sur la France au-delà de cette taille : lien direct vers le fichier IGN.
const SEUIL_LIEN_DIRECT = 500 * 1024 ** 2;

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

const etat = {
  moteur: null,
  catalogue: null,
  selection: { picked: [], validated: false },
  zone: undefined, // undefined : pas encore calculée ; null : toute la France
  zoneCle: null,
  estimation: null, // { count, octetsParLigne, lignesClasse, classe, cle }
  fichier: null, // { blob, nom }
  occupe: false,
};
let jeton = 0; // invalide les estimations devenues obsolètes

const format = () => document.querySelector('input[name="format"]:checked').value;
const cleSelection = () => JSON.stringify(etat.selection.picked.map((p) => p.key + (p.bb ? JSON.stringify(p.bb) : '')));

// ---------------------------------------------------------------------------------------
// Démarrage : moteur DuckDB-WASM et catalogue IGN en parallèle de l'étape zone.

const pret = (async () => {
  const t0 = performance.now();
  const [moteur, catalogue] = await Promise.all([Moteur.demarrer({ memoryLimit: '1GB' }), bdtopoCatalogue()]);
  etat.moteur = moteur;
  etat.catalogue = catalogue;
  remplirClasses(Object.keys(catalogue.classes));
  rendre();
  $('moteur-etat').textContent = `BD TOPO® édition du ${dateFr(catalogue.edition)}, ${Object.keys(catalogue.classes).length} classes. Moteur prêt en ${fmtDuree(performance.now() - t0)}.`;
})();
pret.catch((e) => {
  $('moteur-etat').textContent = `Le moteur d'extraction n'a pas pu démarrer : ${e.message || e}`;
  $('moteur-etat').classList.add('erreur');
});

// Liste des classes : tout de suite depuis l'index embarqué, complétée par le catalogue.
function remplirClasses(noms) {
  const sel = $('classe');
  const actuelle = sel.disabled ? 'batiment' : sel.value;
  const tous = new Set([...[...sel.options].map((o) => o.value).filter(Boolean), ...noms]);
  sel.innerHTML = '';
  for (const nom of [...tous].sort()) {
    const o = document.createElement('option');
    o.value = nom;
    o.textContent = nom;
    if (nom === actuelle) o.selected = true;
    sel.appendChild(o);
  }
  sel.disabled = etat.occupe;
}
chargerIndex().then((meta) => {
  etat.index = meta;
  if (meta) remplirClasses(Object.keys(meta.classes));
  rendre();
});

// ---------------------------------------------------------------------------------------
// Étape 1

monterChoixZone({
  donnees: new URL('../data/zones/', import.meta.url),
  onChange(v) {
    etat.selection = v;
    invalider();
    if (v.validated) estimer();
  },
});

function invalider() {
  jeton++;
  etat.estimation = null;
  etat.fichier = null;
  $('enregistrer').hidden = true;
  $('progression').hidden = true;
  rendre();
}

// ---------------------------------------------------------------------------------------
// Estimation

async function zoneCourante() {
  const cle = cleSelection();
  if (etat.zoneCle !== cle) {
    etat.zone = await zoneDeSelection(etat.selection.picked, etat.moteur);
    etat.zoneCle = cle;
  }
  return etat.zone;
}

async function estimer() {
  const j = ++jeton;
  const classe = $('classe').value;
  etat.estimation = { enCours: true };
  rendre();
  const lent = setTimeout(() => {
    if (j === jeton && etat.estimation && etat.estimation.enCours) {
      etat.estimation = { enCours: true, lent: true };
      rendre();
    }
  }, 4000);
  try {
    // 1. Index embarqué : instantané, sans moteur ni lecture chez l'IGN.
    const rapide = await estimerDepuisIndex(classe, etat.selection.picked).catch(() => null);
    if (j !== jeton) return;
    if (rapide) {
      etat.estimation = { ...rapide, classe, source: 'index', octetsClasse: rapide.lignesClasse * rapide.octetsParLigne };
      return;
    }
    // 2. Sinon (rectangle, classe absente de l'index) : requête en direct sur le GeoParquet.
    await pret;
    if (j !== jeton) return;
    const url = etat.catalogue.classes[classe];
    const debut = performance.now();
    const zone = await zoneCourante();
    const L = await etat.moteur.layout(url);
    const e = zone === null
      ? { count: L.lignes, octetsParLigne: L.octetsParLigne }
      : await etat.moteur.estimer(url, zone, []);
    if (j !== jeton) return;
    etat.estimation = { ...e, classe, source: 'direct', edition: etat.catalogue.edition, url, lignesClasse: L.lignes, octetsClasse: L.lignes * L.octetsParLigne, france: zone === null, ms: performance.now() - debut };
  } catch (err) {
    if (j !== jeton) return;
    etat.estimation = { erreur: err.message || String(err), classe };
  } finally {
    clearTimeout(lent);
    if (j === jeton) rendre();
  }
}

// ---------------------------------------------------------------------------------------
// Extraction

async function extraire() {
  const e = etat.estimation;
  if (!e || e.count == null || etat.occupe) return;
  const f = format();
  const classe = e.classe;
  const j = jeton;
  etat.occupe = true;
  etat.fichier = null;
  rendre();
  const t0 = performance.now();
  const http0 = journalHttp.length;
  let ecrites = null;
  const prog = $('progression');
  prog.hidden = false;
  prog.classList.remove('erreur');
  const tic = () => {
    const lus = journalHttp.slice(http0).reduce((s, r) => s + (r.octets || 0), 0);
    prog.textContent = !etat.moteur ? `Démarrage du moteur d'extraction : ${fmtDuree(performance.now() - t0)}…` : `Extraction en cours : ${fmtDuree(performance.now() - t0)}, ${fmtO(lus)} lus chez l'IGN`
      + (ecrites != null ? `, ${fmtN(ecrites)} entités écrites` : '') + '…';
  };
  tic();
  const timer = setInterval(tic, 1000);
  try {
    await pret;
    const url = etat.catalogue.classes[classe] || e.url;
    const zone = await zoneExacte(await zoneCourante(), etat.moteur);
    const opts = { decouper: $('decouper').checked, couche: classe };
    let blob;
    if (f === 'geoparquet') {
      const cible = navigator.storage && navigator.storage.getDirectory ? 'opfs' : 'memoire';
      blob = await etat.moteur.extraireGeoParquet(url, zone, [], { ...opts, cible });
    } else {
      blob = await etat.moteur.extraireGpkgSqlite(url, zone, [], { ...opts, onProgress: (n) => { ecrites = n; } });
    }
    if (j !== jeton) return;
    etat.fichier = { blob, nom: `${classe}_${nomZone()}.${EXT[f]}` };
    prog.textContent = `Fichier prêt : ${fmtO(blob.size)}${ecrites != null ? `, ${fmtN(ecrites)} entités` : ''}, en ${fmtDuree(performance.now() - t0)}.`;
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
  const p = etat.selection.picked;
  if (p.some((x) => x.type === 'france')) return 'france';
  if (p.length === 1) return p[0].type === 'rect' ? 'rectangle' : p[0].code;
  return 'selection';
}

// Enregistrement sur un clic dédié : showSaveFilePicker exige un geste récent de
// l'utilisateur, qui a expiré pendant une longue extraction.
async function enregistrer() {
  const { blob, nom } = etat.fichier;
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName: nom });
      await blob.stream().pipeTo(await h.createWritable());
      $('progression').textContent = `Enregistré : ${h.name}`;
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nom;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

// ---------------------------------------------------------------------------------------
// Rendu de l'étape 2

function rendre() {
  const v = etat.selection.validated;
  $('ex-donnees').classList.toggle('inactive', !v);
  const box = $('estimation');
  const e = etat.estimation;
  const lien = $('lien-direct');
  lien.hidden = true;
  let extractible = false;

  if (!v) {
    box.innerHTML = '<p class="ex-hint">Validez une zone pour obtenir l\'estimation.</p>';
  } else if (!e || e.enCours) {
    box.innerHTML = `<p class="ex-hint">Estimation en cours…${e && e.lent ? ' La première lecture d\'une classe peut prendre jusqu\'à une minute, le temps de lire l\'index du fichier chez l\'IGN.' : ''}</p>`;
  } else if (e.erreur || e.count == null) {
    box.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'erreur';
    p.textContent = `Estimation impossible : ${e.erreur || e.raison}`;
    box.appendChild(p);
  } else {
    const f = format();
    const taille = e.count * e.octetsParLigne * FACTEURS[f];
    box.innerHTML = '';
    const dl = document.createElement('dl');
    dl.className = 'chiffres';
    const item = (t, d) => {
      const div = document.createElement('div');
      div.innerHTML = '<dt></dt><dd></dd>';
      div.children[0].textContent = t;
      div.children[1].textContent = d;
      dl.appendChild(div);
    };
    item(e.france ? 'Entités' : 'Entités (estimation)', fmtN(e.count));
    const lienDirect = e.france && e.octetsClasse > SEUIL_LIEN_DIRECT;
    if (lienDirect) item('Taille du fichier IGN (environ)', `~ ${fmtO(e.octetsClasse)}`);
    else item(`Taille ${f === 'gpkg' ? 'GeoPackage' : 'GeoParquet'} (estimation)`, `~ ${fmtO(taille)}`);
    box.appendChild(dl);
    extractible = e.count > 0;
    const alerte = (texte, info = false) => {
      const p = document.createElement('p');
      p.className = info ? 'alerte info' : 'alerte';
      p.textContent = texte;
      box.appendChild(p);
    };
    if (e.count === 0) alerte('Aucune entité de cette classe dans la zone.', true);
    if (lienDirect) {
      extractible = false;
      lien.hidden = false;
      lien.innerHTML = 'La classe entière sur toute la France se télécharge directement chez l\'IGN, sans traitement : <a></a>';
      const a = lien.querySelector('a');
      a.href = (etat.catalogue && etat.catalogue.classes[e.classe]) || e.url;
      a.textContent = `${e.classe}.parquet`;
    } else if (f === 'gpkg' && taille > SEUIL_GPKG_OCTETS) {
      alerte('Le GeoPackage se construit dans la mémoire de l\'onglet : à ce volume, l\'extraction risque d\'échouer. Le GeoParquet s\'écrit en flux sur le disque et convient aux gros volumes.');
    } else if (!e.france && e.count > 0) {
      alerte('Estimation d\'après les contours simplifiés : le nombre réel peut différer de quelques pour cent.', true);
    }
    if (e.source === 'index' && etat.catalogue && etat.catalogue.edition !== e.edition) {
      alerte(`Estimation tirée de l'index de l'édition du ${dateFr(e.edition)} ; l'extraction lira l'édition du ${dateFr(etat.catalogue.edition)}. L'écart est en général faible.`, true);
    }
  }
  $('extraire').disabled = !extractible || etat.occupe;
  $('extraire').textContent = etat.occupe ? 'Extraction en cours…' : 'Extraire';
  $('enregistrer').hidden = !etat.fichier || etat.occupe;
  $('classe').disabled = !(etat.catalogue || etat.index) || etat.occupe;
}

$('classe').addEventListener('change', () => { invalider(); if (etat.selection.validated) estimer(); });
document.querySelectorAll('input[name="format"]').forEach((r) => r.addEventListener('change', () => {
  etat.fichier = null;
  $('progression').hidden = true;
  rendre();
}));
$('decouper').addEventListener('change', () => { etat.fichier = null; rendre(); });
$('extraire').addEventListener('click', extraire);
$('enregistrer').addEventListener('click', enregistrer);

rendre();

// Accès pour les tests depuis la console.
window.__app = { etat, estimer, extraire, pret };
