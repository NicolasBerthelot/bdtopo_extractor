// Regroupement des classes BD Topo en thèmes, repris du prototype IGN « BD France »
// (via themes.py de la version Streamlit), avec ses pictogrammes (app/icons/*.svg).
// [identifiant, libellé, classes], dans l'ordre d'affichage du prototype.

export const THEMES = [
    ['transport', 'Transport et réseau', [
        'aerodrome', 'canalisation', 'equipement_de_transport', 'ligne_electrique', 'non_communication',
        'piste_d_aerodrome', 'point_d_acces', 'point_de_repere', 'point_du_reseau', 'poste_de_transformation',
        'route_numerotee_ou_nommee', 'section_de_points_de_repere', 'transport_par_cable', 'troncon_de_route',
        'troncon_de_voie_ferree', 'voie_ferree_nommee', 'voie_nommee',
    ]],
    ['hydro', 'Hydrographie', [
        'bassin_versant_topographique', 'cours_d_eau', 'detail_hydrographique', 'limite_terre_mer',
        'noeud_hydrographique', 'plan_d_eau', 'surface_hydrographique', 'troncon_hydrographique', 'zone_d_estran',
    ]],
    ['admin', 'Limites administratives et réglementaires', [
        'arrondissement', 'arrondissement_municipal', 'canton', 'collectivite_territoriale', 'commune',
        'commune_associee_ou_deleguee', 'condominium', 'departement', 'epci', 'foret_publique', 'parc_ou_reserve',
        'region',
    ]],
    ['bati', 'Bâtiments, services et activités', [
        'adresse_ban', 'batiment', 'batiment_rnb_lien_bdtopo', 'cimetiere', 'construction_lineaire', 'construction_ponctuelle',
        'construction_surfacique', 'erp', 'lien_adresse_vers_bdtopo', 'pylone', 'reservoir', 'terrain_de_sport',
        'zone_d_activite_ou_d_interet', 'zone_d_habitation',
    ]],
    ['veget', 'Végétation', ['haie', 'zone_de_vegetation']],
    ['tourisme', 'Tourisme', ['itineraire_autre', 'toponymie']],
    ['relief', 'Relief', ['detail_orographique', 'lieu_dit_non_habite', 'ligne_orographique']],
]

// Une nouvelle édition peut ajouter des classes absentes de ce regroupement : elles
// restent proposées, dans ce thème de repli.
export const REPLI = ['autres', 'Autres classes'];

export function grouper(noms) {
  const dispo = new Set(noms);
  const connus = new Set(THEMES.flatMap((t) => t[2]));
  const out = THEMES.map(([id, label, cls]) => [id, label, cls.filter((c) => dispo.has(c))]);
  const autres = [...dispo].filter((c) => !connus.has(c)).sort();
  if (autres.length) out.push([REPLI[0], REPLI[1], autres]);
  return out.filter((t) => t[2].length);
}
