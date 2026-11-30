// Index embarqué (data/index/, généré par scripts/build_index.py) : comptes d'entités par
// commune, département et région pour chaque classe. Il donne l'estimation d'une
// sélection sans lire quoi que ce soit chez l'IGN, donc instantanément.

const BASE = new URL('../data/index/', import.meta.url);
let metaPromise = null;
const comptesCache = new Map();

async function json(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Index introuvable : ${url}`);
  return r.json();
}

/** Métadonnées de l'index, ou null s'il n'a pas encore été généré. */
export function chargerIndex() {
  if (!metaPromise) metaPromise = json(new URL('meta.json', BASE)).catch(() => null);
  return metaPromise;
}

async function comptes(classe) {
  if (!comptesCache.has(classe)) {
    comptesCache.set(classe, json(new URL(`comptes/${encodeURIComponent(classe)}.json`, BASE)));
  }
  try {
    return await comptesCache.get(classe);
  } catch (e) {
    comptesCache.delete(classe);
    throw e;
  }
}

/**
 * Estimation d'une sélection depuis l'index, ou null si l'index ne permet pas de répondre
 * (rectangle dans la sélection, classe absente). Les zones imbriquées ne comptent qu'une
 * fois : une commune dont le département est choisi est ignorée, et ainsi de suite.
 * @returns {Promise<null | { count, lignesClasse, octetsParLigne, url, edition, france }>}
 */
export async function estimerDepuisIndex(classe, picked) {
  const meta = await chargerIndex();
  const info = meta && meta.classes[classe];
  if (!info) return null;
  const base = { lignesClasse: info.lignes, octetsParLigne: info.octetsParLigne, url: info.url, edition: meta.edition };
  if (picked.some((p) => p.type === 'france')) return { ...base, count: info.lignes, france: true };
  if (!info.comptes || picked.some((p) => p.type === 'rect')) return null;
  const c = await comptes(classe);
  const regionDe = meta.regionDuDepartement || {};
  const regions = new Set(picked.filter((p) => p.type === 'region').map((p) => p.code));
  const deps = new Set(picked.filter((p) => p.type === 'departement' && !regions.has(regionDe[p.code])).map((p) => p.code));
  let n = 0;
  for (const r of regions) n += c.r[r] || 0;
  for (const d of deps) n += c.d[d] || 0;
  for (const p of picked) {
    if (p.type !== 'commune') continue;
    if (p.dep && (deps.has(p.dep) || regions.has(regionDe[p.dep]))) continue;
    n += c.c[p.code] || 0;
  }
  return { ...base, count: n, france: false };
}
