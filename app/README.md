# Application

Page d'accueil du site (`../index.html`). Elle reprend le parcours du prototype IGN « BD France » (page Accès aux données), étape par étape.

| Fichier | Rôle |
|---|---|
| `zone.js`, `zone.css` | Étape 1 « Choisir la zone », portée de `zone_picker` (version Streamlit) : clic région / département / commune selon le zoom, rectangle, recherche tolérante aux fautes, « Toute la France », validation. Le protocole des composants Streamlit est remplacé par le rappel `onChange({ picked, validated })`. |
| `donnees.js`, `themes.js`, `icons/` | Étape 2 « Choisir les données » : les 7 thèmes du prototype en accordéons (pictogrammes repris), recherche, sélection d'un thème entier, filtres (min / max pour les champs numériques, pastilles ou recherche pour les modalités), panier. Documentation et champs des classes : instantanés `../data/classes/` repris de la version Streamlit. |
| `app.js`, `app.css` | Étape 3 « Format du fichier » (GeoParquet ou GeoPackage, WGS 84, Lambert-93 ou Web Mercator, découpage) et récapitulatif : estimation par classe, « Il manque encore », extraction de toutes les classes, enregistrement. |

Le moteur partagé avec la preuve de concept est dans `../lib/` : `core.js` (DuckDB-WASM), `gpkg.js` (GeoPackage), `zones.js` (contours) et `selection.js` (zone d'extraction construite depuis la sélection : union des contours simplifiés pour l'estimation, puis des géométries exactes Admin Express pour l'extraction ; toute la France = pas de filtre spatial).

## Estimation instantanée

L'estimation sans filtre ne lit rien chez l'IGN : elle additionne les comptes par commune, département ou région de l'index embarqué `../data/index/` (`lib/index.js`). Cet index applique la méthode habituelle (centre de la bbox dans le contour simplifié). Il est recalculé chaque lundi par le workflow « Index d'estimation » (`scripts/build_index.py`), qui le commite s'il a changé ; on peut aussi le lancer à la main depuis l'onglet Actions. La requête en direct sur le GeoParquet ne sert plus qu'aux sélections avec un rectangle et aux classes absentes de l'index.

## État

- Étapes 1 à 3 et récapitulatif portés.
- Estimation progressive : sans filtre, l'index donne le résultat tout de suite ; avec des filtres, il donne une borne (« au plus N »), affinée par une requête en direct.
- Formats écrits en flux sur le disque (OPFS), un fichier par classe : GeoParquet (recommandé), FlatGeobuf (pilote GDAL de DuckDB, sans index spatial), GeoJSON une entité par ligne (toujours en WGS 84), CSV avec colonne WKT. « Tout enregistrer dans un dossier » sous Chromium. GeoPackage : un seul fichier, une table par classe, construit en mémoire.
- Conseil de format dans le récapitulatif selon la taille estimée ; onglet « Comment ça marche » (#comment) qui explique lectures partielles, index, débit IGN, formats et usages.
- Préchargement du pied des fichiers IGN des classes cochées (10 au plus) ; aperçu cartographique après l'extraction (Plan IGN).
- Classe entière sur toute la France au-delà de 500 Mo : lien direct vers le fichier IGN.
- Facteurs de taille FlatGeobuf, GeoJSON et CSV encore provisoires (à calibrer).

## Vérifié dans le navigateur (30/11/2026)

| Sélection | Classe et filtres | Estimation | Résultat |
|---|---|---|---|
| Riquewihr, par la recherche « riquewir » | `batiment` | 1 375 | GeoParquet de 197 Ko, 1 382 entités |
| Gironde + Bordeaux (zones imbriquées) | `plan_d_eau`, `nature` ∈ {Lac, Retenue} | 478 | comptage exact 481 |
| Île-de-France + rectangle en Haute-Savoie | `plan_d_eau`, `nature` = Lac | 18 | comptage exact 19 |
| Toute la France | `batiment` | 51 484 368 | lien direct vers le fichier IGN |
