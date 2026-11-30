// Étape « Choisir les données » : thèmes en accordéons, classes à cocher, filtres
// attributaires et panier. Portage de l'étape 2 de app.py (version Streamlit), elle-même
// reprise du prototype IGN « BD France ».

import { grouper } from './themes.js';

// Au-delà, une liste de pastilles devient illisible (ex. 646 gestionnaires de routes) :
// on passe à un champ de recherche.
const MAX_PASTILLES = 40;
const DESC_MAX = 190;

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[-’']/g, ' ');
const pluriel = (n, un, plusieurs) => `${n} ${n > 1 ? plusieurs : un}`;
const court = (t) => {
  t = (t || '').trim();
  return t.length <= DESC_MAX ? t : t.slice(0, DESC_MAX).replace(/\s+\S*$/, '').replace(/[ ,;:.]+$/, '') + '…';
};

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

/**
 * @param {object} o
 * @param {HTMLElement} o.racine conteneur de l'étape (#ex-donnees-corps)
 * @param {string[]} o.classes classes disponibles
 * @param {object} o.docs { classe: { display_name, description, url } }
 * @param {object} o.champs { classe: [{ field, display_name, kind, values }] }
 * @param {(sel: {classe, nom, theme, filtres}[]) => void} o.onChange
 */
export function monterChoixDonnees({ racine, classes, docs, champs, onChange = () => {} }) {
  const CL = {};
  const groupes = grouper(classes);
  for (const [tid, , ids] of groupes) {
    for (const cid of ids) {
      const d = docs[cid] || {};
      CL[cid] = {
        n: d.display_name || cid,
        d: d.description || '',
        u: d.url || `https://bdtopoexplorer.ign.fr/${cid}`,
        t: tid,
        fl: (champs[cid] || []).filter((f) => f.kind === 'numeric' || (f.values && f.values.length)),
      };
    }
    ids.sort((a, b) => fold(CL[a].n).localeCompare(fold(CL[b].n)));
  }
  const ORDRE = groupes.flatMap((g) => g[2]);

  // État : classes cochées, filtres par classe, accordéons et boîtes de filtres ouverts.
  const choisies = new Set();
  const filtres = {}; // cid -> { champ: { min, max } | { valeurs: Set } }
  const ouverts = new Set();
  const filtresOuverts = new Set();
  let requete = '';

  function selection() {
    return ORDRE.filter((c) => choisies.has(c)).map((c) => ({ classe: c, nom: CL[c].n, theme: CL[c].t, filtres: filtresSql(c) }));
  }

  function filtresSql(cid) {
    const out = [];
    for (const f of CL[cid].fl) {
      const v = filtres[cid] && filtres[cid][f.field];
      if (!v) continue;
      if (f.kind === 'numeric') {
        if (v.min != null) out.push({ champ: f.field, op: '>=', valeurs: [String(v.min)], libelle: f.display_name });
        if (v.max != null) out.push({ champ: f.field, op: '<=', valeurs: [String(v.max)], libelle: f.display_name });
      } else if (v.valeurs && v.valeurs.size) {
        out.push({ champ: f.field, op: 'in', valeurs: [...v.valeurs], libelle: f.display_name });
      }
    }
    return out;
  }
  const nbFiltres = (cid) => CL[cid].fl.filter((f) => {
    const v = filtres[cid] && filtres[cid][f.field];
    return v && (f.kind === 'numeric' ? v.min != null || v.max != null : v.valeurs && v.valeurs.size);
  }).length;

  function changer() {
    rendre();
    onChange(selection());
  }

  // Changement d'un filtre : on ne reconstruit pas la liste (le champ garde le focus).
  function changerFiltre(cid) {
    const b = liste.querySelector(`[data-cle="${CSS.escape(cid)}"] .flt-toggle`);
    if (b) b.textContent = libelleFiltres(cid, true);
    rendrePanier();
    onChange(selection());
  }
  const libelleFiltres = (cid, ouvert) => {
    const n = nbFiltres(cid);
    return (n ? `Filtres (${pluriel(n, 'actif', 'actifs')})` : 'Affiner avec des filtres') + (ouvert ? ' ▴' : ' ▾');
  };

  // -------------------------------------------------------------------------------------
  // Rendu

  const recherche = el('input', {
    type: 'search', class: 'ex-input', id: 'class-query', autocomplete: 'off',
    placeholder: 'Rechercher une classe (ex. : bâtiment, cours d’eau, haie…)',
    'aria-label': 'Rechercher une classe',
    oninput: (e) => { requete = fold(e.target.value).trim(); rendre(); },
  });
  const liste = el('div', { class: 'themes' });
  const panier = el('div', { class: 'panier', 'aria-live': 'polite' });
  racine.append(
    el('p', { class: 'step-lead', text: 'Sélectionnez un thème entier ou seulement les classes utiles. Vous pouvez ensuite affiner une classe avec des filtres.' }),
    el('div', { class: 'search-row' }, recherche),
    liste,
    panier,
  );

  function filtreBox(cid) {
    const box = el('div', { class: 'flt-box', id: `flt-${cid}` });
    for (const f of CL[cid].fl) {
      const etat = (filtres[cid] ||= {});
      if (f.kind === 'numeric') {
        const v = (etat[f.field] ||= { min: null, max: null });
        const num = (cle, label) => el('label', { class: 'flt-num' }, el('span', { text: label }), el('input', {
          type: 'number', class: 'ex-input', step: 'any', value: v[cle] ?? '',
          onchange: (e) => {
            const x = e.target.value.trim();
            v[cle] = x === '' || !Number.isFinite(Number(x)) ? null : Number(x);
            changerFiltre(cid);
          },
        }));
        box.append(el('fieldset', { class: 'flt' }, el('legend', { text: f.display_name }),
          el('div', { class: 'flt-nums' }, num('min', 'Minimum'), num('max', 'Maximum'))));
      } else {
        const v = (etat[f.field] ||= { valeurs: new Set() });
        const fs = el('fieldset', { class: 'flt flt-cat' }, el('legend', { text: f.display_name }));
        const pastille = (val) => el('button', {
          type: 'button', class: 'pill', 'aria-pressed': v.valeurs.has(val) ? 'true' : 'false', text: val,
          onclick: (e) => {
            v.valeurs.has(val) ? v.valeurs.delete(val) : v.valeurs.add(val);
            if (f.values.length <= MAX_PASTILLES) {
              e.currentTarget.setAttribute('aria-pressed', v.valeurs.has(val) ? 'true' : 'false');
              changerFiltre(cid);
            } else changer();
          },
        });
        if (f.values.length <= MAX_PASTILLES) {
          fs.append(el('div', { class: 'pills' }, f.values.map(pastille)));
        } else {
          // Longue liste : recherche puis pastilles des valeurs retenues.
          const id = `dl-${cid}-${f.field}`;
          const input = el('input', {
            class: 'ex-input', list: id, autocomplete: 'off',
            placeholder: `${f.values.length} valeurs possibles — tapez pour chercher`,
            onchange: (e) => {
              const x = e.target.value;
              if (f.values.includes(x)) { v.valeurs.add(x); changer(); }
            },
          });
          fs.append(input, el('datalist', { id }, f.values.map((x) => el('option', { value: x }))));
          if (v.valeurs.size) fs.append(el('div', { class: 'pills' }, [...v.valeurs].map(pastille)));
        }
        box.append(fs);
      }
    }
    box.append(el('p', { class: 'ex-hint flt-cat', text: 'Sans filtre, toute la classe est extraite.' }));
    return box;
  }

  function ligneClasse(cid) {
    const c = CL[cid];
    const coche = choisies.has(cid);
    const row = el('div', { class: 'cls-row' });
    row.append(el('label', { class: 'case cls-name' }, el('input', {
      type: 'checkbox', checked: coche,
      onchange: (e) => { e.target.checked ? choisies.add(cid) : choisies.delete(cid); changer(); },
    }), ' ', c.n));
    row.append(el('p', { class: 'cls-desc' }, court(c.d) + ' ',
      el('a', { href: c.u, target: '_blank', rel: 'noopener' }, 'Documentation', el('span', { class: 'sr', text: ` de la classe ${c.n} (nouvelle fenêtre)` }))));
    if (coche && c.fl.length) {
      const ouvert = filtresOuverts.has(cid);
      row.append(el('button', {
        type: 'button', class: 'btn-t flt-toggle', 'aria-expanded': ouvert ? 'true' : 'false', 'aria-controls': `flt-${cid}`,
        text: libelleFiltres(cid, ouvert),
        onclick: () => { ouvert ? filtresOuverts.delete(cid) : filtresOuverts.add(cid); rendre(); },
      }));
      if (ouvert) row.append(filtreBox(cid));
    }
    return row;
  }

  function rendre() {
    // Garde le focus et le défilement quand on reconstruit la liste.
    const actif = document.activeElement;
    const cleFocus = actif && liste.contains(actif) ? actif.closest('.cls-row, .theme')?.dataset.cle : null;
    liste.innerHTML = '';
    let visibles = 0;
    for (const [tid, label, ids] of groupes) {
      const vis = ids.filter((c) => !requete || fold(CL[c].n).includes(requete) || fold(label).includes(requete) || fold(CL[c].d).includes(requete));
      if (!vis.length) continue;
      visibles++;
      const nSel = vis.filter((c) => choisies.has(c)).length;
      const det = el('details', { class: `theme theme-${tid}`, open: requete || ouverts.has(tid) });
      det.dataset.cle = tid;
      det.addEventListener('toggle', () => { det.open ? ouverts.add(tid) : ouverts.delete(tid); });
      det.append(el('summary', {},
        el('img', { src: new URL(`./icons/${tid === 'autres' ? 'admin' : tid}.svg`, import.meta.url).href, alt: '', width: 28, height: 28 }),
        el('span', { class: 'theme-label', text: label }),
        el('span', { class: nSel ? 'badge on' : 'badge', text: nSel ? `${nSel} / ${vis.length}` : pluriel(vis.length, 'classe', 'classes') })));
      const tous = nSel === vis.length;
      const corps = el('div', { class: 'theme-body' });
      corps.append(el('button', {
        type: 'button', class: 'btn-t',
        text: tous ? 'Désélectionner tout le thème' : `Sélectionner tout le thème (${pluriel(vis.length, 'classe', 'classes')})`,
        onclick: () => { for (const c of vis) tous ? choisies.delete(c) : choisies.add(c); changer(); },
      }));
      for (const c of vis) {
        const r = ligneClasse(c);
        r.dataset.cle = c;
        corps.append(r);
      }
      det.append(corps);
      liste.append(det);
    }
    if (!visibles) liste.append(el('p', { class: 'ex-hint', text: `Aucune classe ne correspond à « ${recherche.value} ».` }));
    if (cleFocus) {
      const cible = liste.querySelector(`[data-cle="${CSS.escape(cleFocus)}"]`);
      const focusable = cible && (cible.querySelector('input:not([type=number]), button.flt-toggle') || cible.querySelector('summary'));
      if (focusable) focusable.focus({ preventScroll: true });
    }

    rendrePanier();
  }

  function rendrePanier() {
    const sel = selection();
    panier.innerHTML = '';
    const tete = el('div', { class: 'panier-head' },
      el('p', { class: 'panier-count', text: sel.length ? `Votre sélection : ${pluriel(sel.length, 'classe', 'classes')}` : 'Aucune classe sélectionnée' }));
    if (sel.length) tete.append(el('button', { type: 'button', class: 'btn-t', text: 'Tout retirer', onclick: () => { choisies.clear(); changer(); } }));
    panier.append(tete);
    if (sel.length) {
      panier.append(el('ul', { class: 'chips' }, sel.map((s) => el('li', {},
        CL[s.classe].n + (nbFiltres(s.classe) ? ` · ${pluriel(nbFiltres(s.classe), 'filtre', 'filtres')}` : ''),
        el('button', {
          type: 'button', class: 'tag-x', 'aria-label': `Retirer ${CL[s.classe].n}`,
          onclick: () => { choisies.delete(s.classe); changer(); },
        }, '×')))));
    } else {
      panier.append(el('p', { class: 'ex-hint', text: 'Ouvrez un thème ci-dessus pour choisir des classes.' }));
    }
  }

  rendre();
  return {
    selection,
    /** Sélection initiale (classes cochées), sans déclencher onChange. */
    cocher(ids) { for (const c of ids) if (CL[c]) choisies.add(c); rendre(); },
    nom: (cid) => (CL[cid] ? CL[cid].n : cid),
  };
}
