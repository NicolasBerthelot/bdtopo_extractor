// Zone d'extraction construite à partir de la sélection de l'étape « Choisir la zone » :
// plusieurs régions, départements, communes et un rectangle, ou toute la France.
//
// Forme attendue par le moteur (lib/core.js) : { label, bbox, wktSimplifie, wktExact }.
// - wktSimplifie : union des contours simplifiés embarqués, pour l'estimation ;
// - wktExact : union des géométries exactes Admin Express, lue seulement au moment de
//   l'extraction (zoneExacte), car elle demande des lectures distantes.
// Toute la France : null, c'est-à-dire aucun filtre spatial.

import { adminExpressUrl, geojsonToWkt } from './core.js';
import { simplifiedZone, zoneToWkt, exactZoneGeometry } from './zones.js';

const ADMIN = { region: 'region', departement: 'departement', commune: 'commune' };

const rectWkt = ({ xmin, ymin, xmax, ymax }) =>
  `POLYGON ((${xmin} ${ymin}, ${xmax} ${ymin}, ${xmax} ${ymax}, ${xmin} ${ymax}, ${xmin} ${ymin}))`;

export function libelleSelection(picked) {
  return picked.map((p) => {
    if (p.type === 'france') return 'Toute la France';
    if (p.type === 'rect') return 'Rectangle';
    return `${p.nom} (${p.code})`;
  }).join(', ');
}

/**
 * @param {object[]} picked éléments de la sélection ({type, code, nom} ou {type: 'rect', bb})
 * @param {import('./core.js').Moteur} moteur pour l'union des géométries
 */
export async function zoneDeSelection(picked, moteur) {
  if (!picked.length) throw new Error('Aucune zone sélectionnée');
  if (picked.some((p) => p.type === 'france')) return null;
  const parties = await Promise.all(picked.map(async (p) => {
    if (p.type === 'rect') {
      const { xmin, ymin, xmax, ymax } = p.bb;
      return { kind: 'rect', bbox: [xmin, ymin, xmax, ymax], wkt: rectWkt(p.bb), wktExact: rectWkt(p.bb) };
    }
    const z = await simplifiedZone(p.type, p.code);
    return { ...z, wkt: zoneToWkt(z) };
  }));
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { bbox: b } of parties) {
    bbox[0] = Math.min(bbox[0], b[0]);
    bbox[1] = Math.min(bbox[1], b[1]);
    bbox[2] = Math.max(bbox[2], b[2]);
    bbox[3] = Math.max(bbox[3], b[3]);
  }
  return {
    label: libelleSelection(picked),
    bbox,
    parties,
    wktSimplifie: await moteur.unionWkt(parties.map((z) => z.wkt)),
    wktExact: null,
  };
}

/** Complète la zone avec la géométrie exacte (Admin Express), une seule fois. */
export async function zoneExacte(zone, moteur) {
  if (!zone || zone.wktExact) return zone;
  const exactes = await Promise.all(zone.parties.map(async (z) => {
    if (z.wktExact) return z.wktExact;
    const fgb = await adminExpressUrl(ADMIN[z.kind]);
    return geojsonToWkt(await exactZoneGeometry(fgb, z));
  }));
  zone.wktExact = await moteur.unionWkt(exactes);
  return zone;
}
