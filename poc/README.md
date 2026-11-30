# Preuve de concept : extraction BD Topo dans le navigateur

Page statique (`index.html`) qui, pour une zone, une classe et des filtres :

1. **estime** le volume (nombre d'entités et taille du fichier) sans lire les géométries ;
2. **extrait** via DuckDB-WASM, en lisant par morceaux les GeoParquet de l'IGN sur `data.geopf.fr` ;
3. **télécharge** en GeoParquet (écrit en flux sur le disque) ou en GeoPackage.

Un banc de mesure rejoue les résultats de référence du `CLAUDE.md` et journalise, pour chaque opération, la durée, le volume téléchargé, le pic de mémoire WebAssembly du worker DuckDB et le pic du tas JS de la page.

Aucun serveur : la page est servie telle quelle (GitHub Pages ou tout hébergement statique).

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | Formulaire, banc de mesure et journal |
| `poc.js` | Interface, mesures, banc de référence |
| `../lib/core.js` | Catalogue IGN, moteur DuckDB-WASM, estimation, extraction GeoParquet et GeoPackage |
| `../lib/gpkg.js` | Écriture d'un GeoPackage avec SQLite WASM (tables `gpkg_*`, en-tête GP, index R*Tree) |
| `../lib/zones.js` | Contours simplifiés embarqués (`../data/zones/`, repris de `test_bdtopo_extractor`) et géométrie exacte lue dans Admin Express (FlatGeobuf) |

Dépendances, toutes chargées depuis jsDelivr avec une version exacte :
DuckDB-WASM `1.33.1-dev65.0` (DuckDB 1.5.6, extensions `spatial` et `parquet`), SQLite WASM `3.54.1-build1`, `flatgeobuf` `4.6.1`, police Marianne (`@gouvfr/dsfr` `1.14.2`).

## Résultats (30/11/2026)

Mesuré le 30/11/2026 dans le navigateur intégré de l'application Claude (Chromium 156, Windows, 6 cœurs, 16 Go), édition BD Topo du 15/09/2026, limite mémoire DuckDB 1 Go. Les durées dépendent beaucoup du serveur IGN, qui a marqué des pauses de 2 à 120 s sur certaines requêtes pendant les mesures.

### Estimation et comptage exact

| Zone | Classe et filtres | Attendu | Estimation | Comptage exact |
|---|---|---|---|---|
| Riquewihr (68277) | `batiment`, `usage_1` = Résidentiel et `hauteur` ≥ 8 | 229 | **229** | **229** |
| Riquewihr (68277) | `batiment`, sans filtre | 1 382 | 1 375 (−0,5 %) | **1 382** |
| Bordeaux (33063) | `batiment`, sans filtre | 91 794 | 92 050 (+0,3 %), 7 à 38 s | 91 783 (−11) |
| Gironde (33) | `plan_d_eau`, `nature` ∈ {Lac, Retenue} | 481 | 478 (−0,6 %), 5,5 s | **481** |
| France entière | `plan_d_eau`, `nature` = Lac | 1 887 | **1 887**, 0,05 s | **1 887** |
| Bordeaux (33063) | `batiment`, `nature` = Château | 1 | **1**, 2 s | **1** |

- Toutes les estimations tombent à moins de 1 % du résultat attendu.
- Le comptage exact (`ST_Intersects` avec la géométrie Admin Express) retrouve 5 références sur 6. Bordeaux donne 11 bâtiments de moins (0,01 %), probablement parce que le contour Admin Express utilisé (édition du 01/01/2026) n'est pas celui de la version Streamlit au moment de la mesure de référence. À vérifier à l'étape 2.
- Le premier accès à un fichier lit son pied (1,5 Mo pour les bâtiments, 419 groupes de lignes de ~123 000 entités) : de 30 à 60 s selon la charge du serveur IGN. Les requêtes suivantes sur le même fichier sont rapides.

### Extraction

| Zone | Sortie | Entités | Taille | Durée | Pic WASM | Pic tas JS |
|---|---|---|---|---|---|---|
| Riquewihr | GeoParquet, en flux (OPFS) | 1 382 | 197 Ko | 0,8 s (données en cache) à 36 s (premier accès) | < 570 Mo | 12 Mo |
| Riquewihr | GeoPackage (SQLite WASM) | 1 382 | 912 Ko | 52 s, dont téléchargement | 279 Mo | 18 Mo |
| Bordeaux | GeoParquet, en flux (OPFS) | 91 783 | 13,7 Mo | 3 s (en cache) à 43 s | < 570 Mo | 13 Mo |
| Bordeaux | GeoParquet découpé aux limites | 91 783 | 13,7 Mo | 17 s (en cache) | < 570 Mo | 27 Mo |
| Bordeaux | GeoPackage (SQLite WASM) | 91 783 | 57,7 Mo | 2 min 32 | 482 Mo | 146 Mo |
| Gironde (département) | GeoParquet, en flux (OPFS) | 1 324 645 | 180 Mo | 6 min 30 | 648 Mo | 22 Mo |

Volume téléchargé : une extraction lit, pour chaque groupe de lignes qui recoupe l'emprise, les colonnes en entier. Avec des groupes de 123 000 bâtiments, même une petite commune coûte de 40 à 120 Mo de lecture distante. C'est la principale piste d'optimisation (voir plus bas).

Calibrage de la taille estimée, à partir des octets par ligne du GeoParquet IGN (143 o/ligne pour `batiment`) : 156 o/ligne en GeoParquet (facteur 1,1) et 660 o/ligne en GeoPackage (facteur 4,6). Le repère du `CLAUDE.md` (65 Mo pour 91 794 bâtiments en GeoPackage écrit par GDAL) est cohérent avec les 57,7 Mo obtenus ici.

### Gros volume : bâtiments de Gironde

- **Estimation** : 1 322 917 bâtiments et 181 Mo en GeoParquet, en 4 min 10 (serveur IGN lent, ~0,5 Mo/s pendant la mesure ; la version Streamlit mesurait 20 s).
- **Extraction GeoParquet en flux sur disque** : 1 324 645 bâtiments, fichier de 180 Mo (la taille estimée était juste à 0,1 % près), 6 min 30, 714 Mo lus sur `data.geopf.fr` en 292 requêtes, 14 reprises après délai dépassé.
- **Mémoire** : pic WASM de 648 Mo avec une limite DuckDB à 1 Go, tas JS de 22 Mo. Le fichier ne passe jamais par la mémoire de l'onglet : c'est 13 fois le plafond de la version Streamlit (100 000 entités), sans difficulté.
- **GeoPackage** : non tenté à ce volume. Avec l'écrivain actuel (en mémoire, ~600 entités/s), il faudrait environ 870 Mo de base SQLite plus la copie d'export, et plus d'une demi-heure.

### Contrôle des fichiers produits

- **GeoPackage** : `PRAGMA integrity_check` = ok, `application_id` GPKG, `user_version` 10400, tables `gpkg_*` conformes, index R*Tree rempli (229/229), géométries valides (MultiPolygon Z). Le même écrivain, testé sur un jeu synthétique de 50 000 polygones, est lu par GDAL 3.10 (`fast_spatial_filter` actif, filtre par emprise correct).
- **GeoParquet** : GeoParquet 1.1, géométrie WKB, colonne `bbox` de couverture déclarée, CRS par défaut (OGC:CRS84). Un fichier écrit de la même façon est relu par GeoPandas 1.1, y compris le filtre par emprise sur la colonne de couverture.

## Ce que la preuve de concept a appris

### Pièges rencontrés (tous contournés dans `lib/core.js`)

1. **`data.geopf.fr` répond 200, et non 206, à un `HEAD` portant `Range: bytes=0-`**, alors que ses `GET` partiels répondent bien 206. DuckDB-WASM en conclut que le serveur ne gère pas les lectures partielles, puis refuse le fichier ou, selon les options, **le télécharge en entier (7 à 9 Go)**. Contournement : une sonde dans le worker présente 206 à DuckDB pour ce `HEAD` précis, après avoir vérifié côté page qu'un `GET` partiel répond bien 206. Les lectures complètes sont interdites (`allowFullHTTPReads: false`, `forceFullHTTPReads: false` explicitement : sans ce dernier, un `GET` complet a été observé).
2. **La métadonnée `geo` des GeoParquet IGN fait échouer DuckDB-WASM** (« stoi: no conversion », en 1.5.4 comme en 1.5.6, y compris sur un GeoParquet minimal écrit par DuckDB lui-même : c'est un défaut de la build WASM). Contournement : `SET enable_geoparquet_conversion = false`. La colonne `geom` est quand même lue en `GEOMETRY('EPSG:4326')` grâce au type logique Parquet GEOMETRY que portent ces fichiers (écrits par DuckDB 1.5.5). En sortie, la métadonnée `geo` est posée à la main (`KV_METADATA`).
3. **Les requêtes synchrones de DuckDB n'ont pas de délai d'expiration** : une requête restée sans réponse a bloqué l'onglet plus de 2 min. La sonde impose 30 s et réessaie jusqu'à 4 fois (7 reprises pendant le banc, toutes réussies).
4. **Premier chargement de DuckDB-WASM depuis jsDelivr** : quand la version n'est pas en cache sur le CDN, le module WASM (36 Mo) est arrivé à ~140 Ko/s, soit plus de 3 min. Pour la version publique, servir les fichiers `.wasm` depuis GitHub Pages (copiés du paquet npm par la GitHub Action) plutôt que depuis le CDN.
5. **`flatgeobuf` 4.6** prend ses options en objet : `deserialize(url, { rect })`.

### GeoPackage

- **GDAL de DuckDB-WASM ne sait pas écrire de GeoPackage** : `COPY … (FORMAT GDAL, DRIVER 'GPKG')` échoue (« file is not a database » en mémoire, « unable to open database file » vers OPFS). Le même `COPY` fonctionne en **GeoJSON et en FlatGeobuf**.
- **Écrivain JS sur SQLite WASM : faisable et conforme**, alimenté par lots Arrow depuis DuckDB (DuckDB ne garde qu'un lot à la fois). Le GeoPackage est construit en mémoire puis exporté, donc borné par la mémoire de l'onglet : environ 2 × la taille du fichier au moment de l'export. Bordeaux (58 Mo) passe sans difficulté ; au-delà de quelques centaines de Mo, il faudra soit écrire la base SQLite directement sur OPFS (VFS `opfs-sahpool` de SQLite WASM, dans un worker, sans en-têtes COOP/COEP), soit orienter vers GeoParquet ou FlatGeobuf.
- L'écriture est lente (~600 entités/s pour Bordeaux), surtout à cause de la lecture ligne à ligne des vecteurs Arrow en JS. À optimiser (lecture colonne par colonne, écriture dans un worker).

### Écriture en flux

`COPY … TO 'opfs://…' (FORMAT parquet)` écrit directement sur le disque (Origin Private File System), sans passer par la mémoire de l'onglet. Le fichier est ensuite remis à l'utilisateur par `showSaveFilePicker` (copie disque à disque en flux, Chromium) ou par un lien de téléchargement sur un `File` adossé au disque (autres navigateurs).

## Pistes pour l'étape 2

- Mutualiser les lectures : estimation et extraction relisent les mêmes groupes de lignes ; garder le moteur et son cache entre les étapes.
- Réduire les octets lus : ne sélectionner que les colonnes demandées, et pour les petites zones tester l'index de pages Parquet si l'IGN l'écrit.
- GeoPackage au-delà de quelques centaines de Mo : SQLite WASM sur OPFS dans un worker.
- Proposer FlatGeobuf (GDAL de DuckDB-WASM, en flux) comme format « gros volume » lisible par QGIS.
- Servir DuckDB-WASM et ses extensions depuis GitHub Pages.

## Lancer la page

Servir le dépôt en statique (par exemple `python -m http.server` à la racine) et ouvrir `/poc/`. Cliquer sur « Démarrer », puis « Lancer les tests de référence ». Le bouton « Copier les résultats (JSON) » copie le journal complet.
