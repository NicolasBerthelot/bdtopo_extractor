# Application

Page d'accueil du site (`../index.html`). Elle reprend le parcours du prototype IGN « BD France » (page Accès aux données), étape par étape.

| Fichier | Rôle |
|---|---|
| `zone.js`, `zone.css` | Étape 1 « Choisir la zone », portée de `zone_picker` (version Streamlit) : clic région / département / commune selon le zoom, rectangle, recherche tolérante aux fautes, « Toute la France », validation. Le protocole des composants Streamlit est remplacé par le rappel `onChange({ picked, validated })`. |
| `app.js`, `app.css` | Branche la sélection sur le moteur (`../lib/`) : estimation dès la validation de la zone, extraction, enregistrement. |

Le moteur partagé avec la preuve de concept est dans `../lib/` : `core.js` (DuckDB-WASM), `gpkg.js` (GeoPackage), `zones.js` (contours) et `selection.js` (zone d'extraction construite depuis la sélection : union des contours simplifiés pour l'estimation, puis des géométries exactes Admin Express pour l'extraction ; toute la France = pas de filtre spatial).

## Estimation instantanée

L'estimation sans filtre ne lit rien chez l'IGN : elle additionne les comptes par commune, département ou région de l'index embarqué `../data/index/` (`lib/index.js`). Cet index applique la méthode habituelle (centre de la bbox dans le contour simplifié). Il est recalculé chaque lundi par le workflow « Index d'estimation » (`scripts/build_index.py`), qui le commite s'il a changé ; on peut aussi le lancer à la main depuis l'onglet Actions. La requête en direct sur le GeoParquet ne sert plus qu'aux sélections avec un rectangle et aux classes absentes de l'index.

## État

- Étape 1 : complète.
- Étape 2 « Données et téléchargement » : **provisoire** (une classe, sans filtre, GeoParquet en flux ou GeoPackage). Classe entière sur toute la France au-delà de 500 Mo : lien direct vers le fichier IGN. GeoPackage au-delà de ~600 Mo estimés : avertissement.
- À porter ensuite : thèmes en accordéons, filtres, panier, format et système de coordonnées, récapitulatif (cf. `app.py` de la version Streamlit).

## Vérifié dans le navigateur (30/11/2026)

| Sélection | Classe et filtres | Estimation | Résultat |
|---|---|---|---|
| Riquewihr, par la recherche « riquewir » | `batiment` | 1 375 | GeoParquet de 197 Ko, 1 382 entités |
| Gironde + Bordeaux (zones imbriquées) | `plan_d_eau`, `nature` ∈ {Lac, Retenue} | 478 | comptage exact 481 |
| Île-de-France + rectangle en Haute-Savoie | `plan_d_eau`, `nature` = Lac | 18 | comptage exact 19 |
| Toute la France | `batiment` | 51 484 368 | lien direct vers le fichier IGN |
