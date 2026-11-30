// Zones administratives : contour simplifié embarqué (pour l'emprise et l'estimation),
// puis géométrie exacte lue dans le FlatGeobuf Admin Express de l'IGN (pour l'extraction).
//
// Format des contours embarqués (cf. scripts/build_zone_data.py de la version Streamlit) :
// [code, nom, "P" | "M", anneaux] ; chaque anneau est [x0, y0, dx1, dy1, ...] en entiers
// (coordonnées × 10 000), chaque point étant l'écart au précédent.

import { deserialize } from 'https://cdn.jsdelivr.net/npm/flatgeobuf@4.6.1/dist/esm/geojson.js/+esm';

const SCALE = 10_000;
const DATA = new URL('../data/zones/', import.meta.url);
const cache = new Map();

async function rows(name) {
  if (!cache.has(name)) {
    cache.set(name, fetch(new URL(name, DATA)).then((r) => {
      if (!r.ok) throw new Error(`Contours introuvables : ${name}`);
      return r.json();
    }).then((list) => new Map(list.map((row) => [row[0], row]))));
  }
  return cache.get(name);
}

function decodeRing(ring) {
  const pts = [];
  let x = 0;
  let y = 0;
  for (let i = 0; i < ring.length; i += 2) {
    x += ring[i];
    y += ring[i + 1];
    pts.push([x / SCALE, y / SCALE]);
  }
  return pts;
}

/** Zone simplifiée : { kind, code, nom, polygons: [[anneau extérieur, trous...], ...], bbox } */
export async function simplifiedZone(kind, code) {
  let row;
  if (kind === 'commune') {
    const entry = (await rows('communes_index.json')).get(code);
    if (!entry) throw new Error(`Commune ${code} inconnue`);
    row = (await rows(`communes/${entry[2]}.json`)).get(code);
  } else if (kind === 'departement' || kind === 'region') {
    row = (await rows(`${kind}s.json`)).get(code);
  }
  if (!row) throw new Error(`${kind} ${code} inconnu(e)`);
  const polys = row[2] === 'P' ? [row[3]] : row[3];
  const polygons = polys.map((rings) => rings.map(decodeRing));
  let [xmin, ymin, xmax, ymax] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const poly of polygons) for (const ring of poly) for (const [x, y] of ring) {
    if (x < xmin) xmin = x;
    if (y < ymin) ymin = y;
    if (x > xmax) xmax = x;
    if (y > ymax) ymax = y;
  }
  return { kind, code, nom: row[1], polygons, bbox: [xmin, ymin, xmax, ymax] };
}

const fmt = (v) => Number(v.toFixed(5));

export function zoneToWkt(zone) {
  const ring = (r) => '(' + r.map(([x, y]) => `${fmt(x)} ${fmt(y)}`).join(', ') + ')';
  const poly = (p) => '(' + p.map(ring).join(', ') + ')';
  return zone.polygons.length === 1
    ? 'POLYGON ' + poly(zone.polygons[0])
    : 'MULTIPOLYGON (' + zone.polygons.map(poly).join(', ') + ')';
}

/**
 * Géométrie exacte (GeoJSON) d'une commune ou d'un département, lue dans le FlatGeobuf
 * Admin Express distant : l'index spatial limite la lecture aux entités voisines de
 * l'emprise, puis on garde celle dont le code INSEE correspond.
 */
export async function exactZoneGeometry(fgbUrl, zone) {
  const pad = 0.01;
  const [xmin, ymin, xmax, ymax] = zone.bbox;
  const rect = { minX: xmin - pad, minY: ymin - pad, maxX: xmax + pad, maxY: ymax + pad };
  for await (const feature of deserialize(fgbUrl, { rect })) {
    if (String(feature.properties.code_insee) === zone.code) return feature.geometry;
  }
  throw new Error(`${zone.kind} ${zone.code} introuvable dans Admin Express`);
}
