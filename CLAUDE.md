# bdtopo_extractor — contexte pour les sessions Claude

Outil **public** d'extraction de la BD Topo® (IGN) à la demande : l'utilisateur choisit une zone, des classes (couches) et des filtres, et récupère uniquement ce dont il a besoin, sans télécharger la base France entière.

Ce dépôt est la **version 100 % navigateur**, hébergée sur GitHub Pages. Elle succède à une version Streamlit qui fonctionne et sert de référence : dépôt public [`NicolasBerthelot/test_bdtopo_extractor`](https://github.com/NicolasBerthelot/test_bdtopo_extractor), déployée sur `test-bdtopo-extractor.streamlit.app`. **Ne pas modifier ce dépôt-là sans demande explicite** : il sert de démo.

## Décisions déjà prises (ne pas les rediscuter)

- **Public, sans authentification.** L'API d'extraction de l'IGN (`data.geopf.fr/extraction`, OAuth2) a été étudiée puis écartée pour cette raison.
- **Ni serveur ni étape sur un poste local.** Tout le traitement se fait dans le navigateur du visiteur. GitHub Pages sert le site, GitHub Actions déploie et rafraîchit les données embarquées.
- **Interface reprise du prototype IGN « BD France »**, page Accès aux données : <https://ignf.github.io/prototype_BDFrance/#Carte-Acces>. L'utilisateur juge le parcours de sélection de zone et l'intégration des filtres excellents ; les reprendre fidèlement. La version Streamlit l'a déjà porté, voir plus bas.
- **Habillage DSFR** (police Marianne, bleu France `#000091`), mais **sans le bloc-marque officiel** (logo Marianne + « RÉPUBLIQUE FRANÇAISE ») : il est réservé aux services de l'État, et cet outil est indépendant et non officiel. Le dire en pied de page.
- **Exigences de l'utilisateur pour cette version :**
  1. permettre de **télécharger de gros volumes** (la version Streamlit est limitée à 100 000 entités par la RAM du serveur, ~1 Go) ;
  2. donner une **estimation du volume avant le téléchargement** (nombre d'entités et taille du fichier).
- Langue : français pour l'interface, les commits et la documentation.

## Ce qui a été vérifié (30/11/2026)

### Accès aux données IGN depuis un navigateur (CORS)

| Ressource | CORS | Remarque |
|---|---|---|
| Fichiers sur `data.geopf.fr` (GeoParquet, FlatGeobuf) | `Access-Control-Allow-Origin: *`, en-tête `Range` accepté (réponse 206) | lecture partielle possible depuis n'importe quel site |
| Pages catalogue `telecharger.geoplateforme.fr/topo/BDTOPO/` et `/admin/ADMIN-EXPRESS-COG/` | `Access-Control-Allow-Origin: *` | le navigateur peut découvrir l'édition courante et les URL lui-même |
| `bdtopoexplorer.ign.fr` (documentation des classes et des champs) | **pas de CORS** | il bloque aussi les IP cloud : à embarquer en instantané JSON, régénéré par une GitHub Action |

### Fichiers BD Topo

- Un fichier par classe, France entière, en FlatGeobuf zippé (SOZip, `.fgb.zip`) et en GeoParquet (`.parquet`). **Le SOZip n'est pas lisible tel quel dans un navigateur : utiliser le GeoParquet.**
- Édition courante : **15/09/2026**, 59 classes, dont la nouvelle `batiment_rnb_lien_bdtopo`. Exemple d'URL :
  `https://data.geopf.fr/chunk/telechargement/download/BDTOPO_PQT/BDTOPO_TOUSTHEMES_3-5_GEOPARQUET_WGS84G_FRA_2026-09-15/batiment.parquet` (8,9 Go).
- **Le nommage et la structure changent d'une édition à l'autre.** Les dossiers s'appelaient `BDTOPO_3-5_TOUSTHEMES_…` en mars 2026, puis `BDTOPO_TOUSTHEMES_3-5_…` en septembre. Ne rien coder en dur : lire la page catalogue.
- **Lire la structure dans la métadonnée GeoParquet** (clé `geo` du pied de fichier : `primary_column`, `encoding`, `covering.bbox`) :
  - septembre 2026 : géométrie `geom` en **WKB**, bbox de couverture `bbox` (struct `xmin`, `ymin`, `xmax`, `ymax`) ;
  - mars 2026 : géométrie `geometrie` en GeoArrow natif (structs imbriqués), bbox `geometrie_bbox`.
  - `batiment_rnb_lien_bdtopo` (~48 millions de points) n'a **ni métadonnée `geo` ni colonne bbox** dans son GeoParquet : prévoir un autre chemin pour cette classe.

### Contours administratifs (Admin Express COG)

- FlatGeobuf **non zippé**, avec index spatial, CORS et `Range` : la géométrie exacte d'une commune, d'un département ou d'une région se lit dans le navigateur (bibliothèque `flatgeobuf` en JS, requête par emprise puis filtre sur le code INSEE).
  Exemple : `…/ADMIN-EXPRESS-COG-PARTIEL/ADMIN-EXPRESS-COG_4-0__FLATGEOBUF_WGS84G_FRA_2026-01-01/commune.fgb` (456 Mo). Vérifier l'édition courante sur la page catalogue.

### DuckDB : pièges connus

- **Injecter les valeurs des filtres en littéraux SQL échappés, pas en paramètres liés (`?`)** : les paramètres liés désactivent l'élagage par bloc (~15 fois plus lent, mesuré).
- Le premier accès à un gros fichier (lecture du pied, ~9 Go pour les bâtiments) prend de 10 à 40 s selon la charge du serveur IGN. Les accès suivants sont rapides.
- En Python, DuckDB s'accordait par défaut 80 % de la RAM de l'hôte : toujours fixer `memory_limit` et `threads` explicitement.

### Estimer le volume avant extraction (à reprendre)

Compter, dans le GeoParquet, les entités (filtres compris) **dont le centre de la bbox tombe dans la zone**, sans lire les géométries :

```sql
SELECT count(*) FROM read_parquet('<url>')
WHERE bbox.xmin <= <xmax> AND bbox.xmax >= <xmin> AND bbox.ymin <= <ymax> AND bbox.ymax >= <ymin>
  AND <filtres attributaires en littéraux>
  AND ST_Intersects(ST_GeomFromText('<contour simplifié ~50 m>'),
                    ST_Point((bbox.xmin + bbox.xmax) / 2, (bbox.ymin + bbox.ymax) / 2))
```

Mesuré à moins de 3 % du résultat réel, en quelques secondes : Bordeaux, 91 571 bâtiments estimés pour 91 794 réels ; Gironde, 1,32 million de bâtiments estimés en 20 s. Pour la **taille**, partir des octets par ligne lus dans `parquet_metadata()` (`total_compressed_size` / nombre de lignes), puis calibrer par format de sortie. Repère : 91 794 bâtiments donnent un GeoPackage de 65 Mo.

### Résultats de référence (pour les tests)

| Zone | Classe et filtres | Résultat attendu |
|---|---|---|
| Riquewihr (68277) | `batiment`, `usage_1` = Résidentiel et `hauteur` ≥ 8 | 229 entités |
| Riquewihr (68277) | `batiment`, sans filtre | 1 382 entités |
| Bordeaux (33063) | `batiment`, sans filtre | 91 794 entités |
| Gironde (33) | `plan_d_eau`, `nature` ∈ {Lac, Retenue} | 481 entités |
| France entière | `plan_d_eau`, `nature` = Lac | 1 887 entités |
| Bordeaux (33063) | `batiment`, `nature` = Château | 1 entité (Château Labottière) |

## Architecture visée

- **Site statique** (GitHub Pages), modules ES, dépendances chargées depuis un CDN avec **versions exactes épinglées** : DuckDB-WASM (+ extensions `spatial` et `httpfs`), Leaflet, `flatgeobuf`.
- **Lecture** : GeoParquet IGN via DuckDB-WASM, avec élagage par bloc sur la bbox et les attributs. C'est la même logique que `extract.py` dans la version Streamlit, à porter en JS.
- **Gros volumes** :
  - classe entière sur la France sans filtre : proposer le **lien direct vers le fichier IGN**, sans aucun traitement ;
  - sinon : traitement **par lots** et **écriture en flux sur le disque** (File System Access API `showSaveFilePicker` sous Chromium, ou OPFS), dans un format qui s'écrit en flux (GeoParquet, FlatGeobuf, GeoJSON / GeoJSONSeq) ;
  - GeoPackage : c'est du SQLite (accès aléatoire), donc a priori borné par la mémoire de l'onglet. GDAL WASM (`gdal3.js`) ou DuckDB `COPY … (FORMAT GDAL)` en WASM restent **à valider**. Le proposer au moins pour les volumes modérés.
- **Estimation affichée avant le lancement** (entités et taille), avec un avertissement au-delà de seuils.
- **GitHub Actions** : déploiement Pages, et un job planifié (hebdomadaire) qui régénère les instantanés (docs et champs depuis bdtopoexplorer, contours de zone simplifiés depuis Admin Express) et les commite s'ils ont changé.

## À réutiliser depuis `test_bdtopo_extractor`

| Chemin | Contenu |
|---|---|
| `src/bdtopo_extract/zone_picker/frontend/` | **Étape « Choisir la zone »** : `index.html`, `main.js`, `style.css` et `data/`. Portage JS fidèle du prototype, en Leaflet sans build : clic région / département / commune selon le zoom, rectangle, recherche tolérante aux fautes, « Toute la France », validation. Déjà autonome : remplacer le protocole `postMessage` des composants Streamlit par des appels directs. |
| `scripts/build_zone_data.py` | Génère les contours simplifiés (`shapely.coverage_simplify`, sans trous entre voisins), en entiers delta-encodés (~10 Mo, chargés par département à la demande). |
| `src/bdtopo_extract/themes.py` et `src/bdtopo_extract/data/icons/*.svg` | Les 7 thèmes du prototype, leurs pictogrammes et la répartition des classes. |
| `src/bdtopo_extract/data/bdtopoexplorer_docs.json` et `bdtopo_fields.json` | Instantanés : nom, thème, description et lien de chaque classe ; champs filtrables (numériques, à modalités, avec leurs valeurs). Générés par `docs.py` et `fields.py`. |
| `src/bdtopo_extract/app.py` et `dsfr_theme.py` | Référence pour les étapes 2 à 4 : thèmes en accordéons avec badge, « Affiner avec des filtres » (min/max, pastilles), panier, format et système de coordonnées, récapitulatif avec « Il manque encore », progression, téléchargement, aperçu carte. |
| `src/bdtopo_extract/extract.py` | Logique DuckDB : `_geoparquet_layout`, `_where_sql`, `estimate_count`, gestion WKB et GeoArrow. |
| `src/bdtopo_extract/territoire.py` (`resolve_code`) | Géométrie exacte d'une zone : emprise tirée des contours embarqués, puis lecture du FlatGeobuf Admin Express distant. |

## Plan proposé

1. **Preuve de concept d'abord**, avant tout portage d'interface. Une page qui, pour une commune, une classe et un filtre :
   - affiche l'estimation (nombre d'entités et taille) ;
   - extrait via DuckDB-WASM ;
   - télécharge en GeoParquet et en GeoPackage.

   Mesurer le temps et la mémoire, vérifier la faisabilité du GeoPackage et de l'écriture en flux, et valider sur les résultats de référence ci-dessus.
2. **Porter l'interface** : l'étape zone depuis `zone_picker`, puis les étapes données, format et récapitulatif.
3. **GitHub Actions** : déploiement Pages et rafraîchissement planifié des instantanés.
