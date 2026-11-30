/* Étape « Choisir la zone » — portage du prototype IGN BD France (page Carte-Acces),
   repris de zone_picker (version Streamlit). L'état (zones retenues, validation) vit ici ;
   chaque changement est remonté à l'application par le rappel onChange.
   Leaflet est chargé en script classique (global L) par la page. */

/* global L */

/**
 * Monte l'étape dans la page (le balisage #ex-zone doit y être).
 * @param {object} opts
 * @param {URL|string} opts.donnees dossier des contours simplifiés (data/zones/)
 * @param {{picked?: object[], validated?: boolean}} [opts.initial] sélection à restaurer
 * @param {(v: {picked: object[], validated: boolean}) => void} [opts.onChange]
 * @returns {{ etat: () => {picked: object[], validated: boolean}, signaler: (on: boolean) => void }}
 */
export function monterChoixZone({ donnees, initial = {}, onChange = () => {} } = {}) {

  var METRO = [[41.3, -5.2], [51.1, 9.6]];
  var SCALE = 10000;
  var KIND_LABEL = { region: 'Région', departement: 'Département', commune: 'Commune' };
  var TYPE_LABEL = { region: 'région', departement: 'département', commune: 'commune', rect: 'rectangle', france: '' };
  var LV = { region: 'régions', departement: 'départements', commune: 'communes' };

  var state = { picked: [], validated: false, tool: 'click', help: false, valTried: false, drawBB: null };
  var mapReady = false, mapError = false, cLoading = false;
  var map = null, renderer = null, lvl = null, drag = null;
  var layers = {}, selLayer = null, rectLayer = null, ctxLayer = null;
  var F = { region: [], departement: [] };
  var byKey = {};
  var communesByDep = {};
  var depLoads = {};
  var communeIndex = null, indexLoading = null;
  var suggItems = [], suggActive = -1;

  function $(id) { return document.getElementById(id); }

  // ---------- Remontée de l'état vers l'application ----------
  function sendValue() {
    onChange({ picked: state.picked.slice(), validated: state.validated });
  }

  // ---------- Données (contours simplifiés, cf. scripts/build_zone_data.py) ----------
  function getJSON(url) { return fetch(new URL(url, donnees)).then(function (r) { if (!r.ok) throw new Error(url); return r.json(); }); }
  function decodeRing(a) {
    var out = [], x = 0, y = 0;
    for (var i = 0; i < a.length; i += 2) { x += a[i]; y += a[i + 1]; out.push([x / SCALE, y / SCALE]); }
    return out;
  }
  function geomBounds(coords) {
    var b = [180, 90, -180, -90];
    (function walk(c) {
      if (typeof c[0] === 'number') {
        if (c[0] < b[0]) b[0] = c[0]; if (c[1] < b[1]) b[1] = c[1];
        if (c[0] > b[2]) b[2] = c[0]; if (c[1] > b[3]) b[3] = c[1];
      } else c.forEach(walk);
    })(coords);
    return b;
  }
  function toFeature(row, type) {
    var coords = row[2] === 'P' ? row[3].map(decodeRing) : row[3].map(function (p) { return p.map(decodeRing); });
    var f = {
      type: 'Feature',
      properties: { code: row[0], nom: row[1], _t: type, _b: geomBounds(coords) },
      geometry: { type: row[2] === 'P' ? 'Polygon' : 'MultiPolygon', coordinates: coords }
    };
    byKey[type + ':' + row[0]] = f;
    return f;
  }
  function loadDep(dep) {
    if (!depLoads[dep]) {
      depLoads[dep] = getJSON('communes/' + encodeURIComponent(dep) + '.json')
        .then(function (rows) { communesByDep[dep] = rows.map(function (r) { return toFeature(r, 'commune'); }); })
        .catch(function () { communesByDep[dep] = []; });
    }
    return depLoads[dep];
  }
  function loadIndex() {
    if (!indexLoading) {
      indexLoading = getJSON('communes_index.json').then(function (rows) {
        communeIndex = rows.map(function (r) { return { code: r[0], nom: r[1], dep: r[2], f: fold(r[1]) }; });
        renderSugg();
      }).catch(function () { communeIndex = []; });
    }
    return indexLoading;
  }

  function boot() {
    Promise.all([getJSON('regions.json'), getJSON('departements.json')]).then(function (res) {
      F.region = res[0].map(function (r) { return toFeature(r, 'region'); });
      F.departement = res[1].map(function (r) { return toFeature(r, 'departement'); });
      // Sélection restaurée : charge les communes retenues pour pouvoir les dessiner.
      state.picked.forEach(function (p) { if (p.type === 'commune' && p.dep) loadDep(p.dep).then(sync); });
      initMap();
      mapReady = true;
      render();
    }).catch(function () { mapError = true; render(); });
  }

  // ---------- Carte ----------
  function level(z) { return z < 7 ? 'region' : (z < 9.5 ? 'departement' : 'commune'); }
  function isFrance() { return state.picked.some(function (p) { return p.type === 'france'; }); }
  function isPicked(key) { return state.picked.some(function (p) { return p.key === key; }); }

  function featStyle(type, key, hover) {
    var on = isPicked(key), france = isFrance();
    return {
      color: on ? '#e1000f' : '#6a6af4', weight: on ? 2 : (type === 'commune' ? 0.6 : 1),
      fillColor: france ? '#e1000f' : (on ? '#e1000f' : (hover ? '#000091' : '#ffffff')),
      fillOpacity: france ? 0.12 : (on ? 0.28 : (hover ? 0.18 : 0.85))
    };
  }
  function bindFeature(type, f, layer) {
    var key = type + ':' + f.properties.code;
    layer.bindTooltip(f.properties.nom + ' (' + f.properties.code + ')', { sticky: true, direction: 'top', opacity: 0.95 });
    layer.on('mouseover', function () { if (state.tool === 'click' && !isFrance()) layer.setStyle(featStyle(type, key, true)); });
    layer.on('mouseout', function () { layer.setStyle(featStyle(type, key, false)); });
    layer.on('click', function () { if (state.tool === 'click') toggle(type, f); });
  }
  function geoLayer(type, feats) {
    return L.geoJSON({ type: 'FeatureCollection', features: feats }, {
      renderer: renderer,
      style: function (f) { return featStyle(type, type + ':' + f.properties.code, false); },
      onEachFeature: function (f, layer) { bindFeature(type, f, layer); }
    });
  }

  function initMap() {
    renderer = L.canvas({ padding: 0.3 });
    map = L.map('map', {
      zoomSnap: 0.5, zoomDelta: 1, minZoom: 4.5, maxZoom: 14,
      attributionControl: false, zoomControl: false, renderer: renderer, preferCanvas: true
    });
    map.fitBounds(METRO);
    layers.region = geoLayer('region', F.region);
    layers.departement = geoLayer('departement', F.departement);
    selLayer = L.layerGroup().addTo(map);
    rectLayer = L.layerGroup().addTo(map);
    map.on('zoomend', onView);
    map.on('moveend', function () { if (lvl === 'commune') buildCommunes(); });

    function bbOf(a, b) {
      return {
        xmin: +Math.min(a.lng, b.lng).toFixed(4), xmax: +Math.max(a.lng, b.lng).toFixed(4),
        ymin: +Math.min(a.lat, b.lat).toFixed(4), ymax: +Math.max(a.lat, b.lat).toFixed(4)
      };
    }
    map.on('mousedown', function (e) {
      if (state.tool !== 'rect') return;
      drag = e.latlng;
      map.dragging.disable();
      state.drawBB = bbOf(e.latlng, e.latlng);
      sync();
    });
    map.on('mousemove', function (e) {
      if (!drag) return;
      state.drawBB = bbOf(drag, e.latlng);
      sync();
    });
    function endDraw(e) {
      if (!drag) return;
      var bb = bbOf(drag, e && e.latlng ? e.latlng : drag);
      drag = null;
      state.drawBB = null;
      if (bb.xmax - bb.xmin > 0.0005 && bb.ymax - bb.ymin > 0.0005) {
        var others = state.picked.filter(function (p) { return p.type !== 'rect' && p.type !== 'france'; });
        setPicked(others.concat([{ key: 'rect', type: 'rect', nom: 'Rectangle', bb: bb }]));
      } else sync();
    }
    map.on('mouseup', endDraw);
    map.on('mouseout', function (e) {
      if (drag && e.originalEvent && !$('map').contains(e.originalEvent.relatedTarget)) endDraw(e);
    });
    onView();
  }

  function onView() {
    if (!map) return;
    var l = level(map.getZoom());
    if (l === lvl) return;
    ['region', 'departement', 'commune'].forEach(function (k) {
      if (layers[k] && map.hasLayer(layers[k])) map.removeLayer(layers[k]);
    });
    lvl = l;
    if (l === 'commune') buildCommunes();
    else { layers[l].addTo(map); ctx(); }
    sync(true);
    render();
  }

  function intersects(b, w, s, e, n) { return b[2] >= w && b[0] <= e && b[3] >= s && b[1] <= n; }

  function buildCommunes() {
    if (!map) return;
    var v = map.getBounds().pad(0.2), w = v.getWest(), s = v.getSouth(), e = v.getEast(), n = v.getNorth();
    var deps = F.departement
      .filter(function (f) { return intersects(f.properties._b, w, s, e, n); })
      .map(function (f) { return f.properties.code; });
    var missing = deps.filter(function (d) { return !communesByDep[d]; });
    if (missing.length) {
      cLoading = true;
      render();
      Promise.all(missing.map(loadDep)).then(function () {
        cLoading = false;
        render();
        if (lvl === 'commune') buildCommunes();
      });
    }
    var feats = [];
    deps.forEach(function (d) {
      (communesByDep[d] || []).forEach(function (f) {
        if (feats.length < 3000 && intersects(f.properties._b, w, s, e, n)) feats.push(f);
      });
    });
    if (layers.commune) map.removeLayer(layers.commune);
    layers.commune = geoLayer('commune', feats).addTo(map);
    ctx();
    sync(true);
  }

  // Contour des départements par-dessus les communes, pour se repérer.
  function ctx() {
    if (ctxLayer) { map.removeLayer(ctxLayer); ctxLayer = null; }
    if (lvl === 'commune') {
      ctxLayer = L.geoJSON({ type: 'FeatureCollection', features: F.departement }, {
        renderer: renderer, interactive: false, style: { color: '#000091', weight: 1.6, fill: false }
      }).addTo(map);
    }
  }

  var lastSig = null;
  function sync(force) {
    if (!map) return;
    var rectItem = state.picked.filter(function (p) { return p.type === 'rect'; })[0];
    var bb = state.drawBB || (rectItem && rectItem.bb);
    var sig = JSON.stringify([state.tool, state.picked.map(function (p) { return p.key; }), bb, lvl, Object.keys(communesByDep).length]);
    if (!force && sig === lastSig) return;
    lastSig = sig;
    var cur = layers[lvl];
    if (cur) cur.eachLayer(function (l) { l.setStyle(featStyle(lvl, lvl + ':' + l.feature.properties.code, false)); });
    // Zones retenues d'un autre niveau que celui affiché : toujours visibles.
    selLayer.clearLayers();
    state.picked.forEach(function (p) {
      if (p.type === lvl || p.type === 'rect' || p.type === 'france') return;
      var f = byKey[p.key];
      if (f) {
        L.geoJSON(f, {
          renderer: renderer, interactive: false,
          style: { color: '#e1000f', weight: 2.4, fillColor: '#e1000f', fillOpacity: 0.1 }
        }).addTo(selLayer);
      }
    });
    rectLayer.clearLayers();
    if (bb && bb.xmax >= bb.xmin && bb.ymax >= bb.ymin) {
      L.rectangle([[bb.ymin, bb.xmin], [bb.ymax, bb.xmax]], {
        renderer: renderer, interactive: false, color: '#e1000f', weight: 2, fillColor: '#e1000f', fillOpacity: 0.15
      }).addTo(rectLayer);
    }
    if (state.tool === 'rect') map.dragging.disable(); else if (!drag) map.dragging.enable();
  }

  function focusFeature(f) {
    if (!map || !f) return;
    var t = f.properties._t;
    map.flyToBounds(L.geoJSON(f).getBounds(), {
      padding: [40, 40], maxZoom: t === 'commune' ? 12 : (t === 'departement' ? 8.5 : 6.5), duration: 0.6
    });
  }

  // ---------- Sélection ----------
  function setPicked(list) {
    state.picked = list;
    state.validated = false;
    state.valTried = false;
    sendValue();
    sync();
    render();
  }
  function pickedEntry(type, code, nom, dep) {
    var p = { key: type + ':' + code, type: type, code: code, nom: nom };
    if (dep) p.dep = dep;
    return p;
  }
  function toggle(type, f) {
    var key = type + ':' + f.properties.code;
    var list = state.picked.filter(function (p) { return p.type !== 'france'; });
    if (list.some(function (p) { return p.key === key; })) list = list.filter(function (p) { return p.key !== key; });
    else {
      var dep = type === 'commune' ? depOfCommune(f.properties.code) : null;
      list = list.concat([pickedEntry(type, f.properties.code, f.properties.nom, dep)]);
    }
    setPicked(list);
  }
  function depOfCommune(code) {
    for (var d in communesByDep) {
      if (communesByDep[d].some(function (f) { return f.properties.code === code; })) return d;
    }
    return null;
  }
  function itemLabel(p) {
    if (p.type === 'rect') return 'Rectangle ' + p.bb.xmin + ', ' + p.bb.ymin + ' → ' + p.bb.xmax + ', ' + p.bb.ymax;
    if (p.type === 'france') return 'Toute la France';
    return p.nom + ' · ' + TYPE_LABEL[p.type];
  }

  // ---------- Recherche ----------
  function fold(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[-’']/g, ' ');
  }
  function rankOf(nf, q) {
    if (nf === q) return 0;
    if (nf.indexOf(q) === 0) return 1;
    if (nf.indexOf(' ' + q) >= 0) return 2;
    if (nf.indexOf(q) >= 0) return 3;
    return -1;
  }
  // Repli tolérant aux fautes de frappe (ex. « bordaux » → Bordeaux), seulement si
  // la recherche directe ne donne rien.
  function editDistance(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    var prev = [], cur, i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur = [i];
      var rowMin = i;
      for (j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (cur[j] < rowMin) rowMin = cur[j];
      }
      if (rowMin > max) return max + 1;
      prev = cur;
    }
    return prev[b.length];
  }

  function candidates() {
    var out = [];
    F.region.forEach(function (f) { out.push({ t: 'region', code: f.properties.code, nom: f.properties.nom, nf: fold(f.properties.nom) }); });
    F.departement.forEach(function (f) { out.push({ t: 'departement', code: f.properties.code, nom: f.properties.nom, nf: fold(f.properties.nom) }); });
    (communeIndex || []).forEach(function (c) { out.push({ t: 'commune', code: c.code, nom: c.nom, nf: c.f, dep: c.dep }); });
    return out;
  }

  function computeSugg(q) {
    var isCode = /^[0-9][0-9ab]*$/i.test(q);
    var limit = { region: 4, departement: 4, commune: 8 };
    var all = candidates(), groups = { region: [], departement: [], commune: [] };
    all.forEach(function (c) {
      var rank = isCode ? (String(c.code).toLowerCase().indexOf(q) === 0 ? String(c.code).length : -1) : rankOf(c.nf, q);
      if (rank >= 0) groups[c.t].push([rank, c.nf.length, c]);
    });
    var res = [];
    ['region', 'departement', 'commune'].forEach(function (t) {
      groups[t].sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; })
        .slice(0, limit[t]).forEach(function (h) { res.push(h[2]); });
    });
    if (!res.length && !isCode && q.length >= 4) {
      var max = q.length >= 8 ? 2 : 1, fuzzy = [];
      all.forEach(function (c) {
        var d = Math.min(editDistance(q, c.nf, max), editDistance(q, c.nf.slice(0, q.length), max));
        if (d <= max) fuzzy.push([d, c.t === 'commune' ? 1 : 0, c.nf.length, c]);
      });
      fuzzy.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; });
      res = fuzzy.slice(0, 10).map(function (h) { return h[3]; });
    }
    return res.filter(function (c) { return !isPicked(c.t + ':' + c.code); }).slice(0, 12);
  }

  function pickSugg(c) {
    var list = state.picked.filter(function (p) { return p.type !== 'france'; });
    list = list.concat([pickedEntry(c.t, c.code, c.nom, c.t === 'commune' ? c.dep : null)]);
    $('ex-search').value = '';
    setPicked(list);
    if (c.t === 'commune') loadDep(c.dep).then(function () { sync(true); focusFeature(byKey['commune:' + c.code]); });
    else focusFeature(byKey[c.t + ':' + c.code]);
  }

  function renderSugg() {
    var raw = $('ex-search').value, q = fold(raw).trim();
    var ul = $('sugg'), msg = $('search-msg');
    ul.innerHTML = '';
    suggItems = [];
    suggActive = -1;
    var text = '';
    if (q.length > 0 && q.length < 3) text = 'Saisissez au moins 3 caractères.';
    else if (q.length >= 3) {
      if (!communeIndex) loadIndex();
      suggItems = mapReady ? computeSugg(q) : [];
      if (!suggItems.length) text = (!communeIndex || !mapReady) ? 'Chargement…' : 'Aucun résultat pour « ' + raw + ' ».';
    }
    suggItems.forEach(function (c, i) {
      var li = document.createElement('li');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'sugg';
      var left = document.createElement('span');
      left.appendChild(document.createTextNode(c.nom + ' '));
      var code = document.createElement('span');
      code.className = 'code';
      code.textContent = '(' + c.code + ')';
      left.appendChild(code);
      var kind = document.createElement('span');
      kind.className = 'kind';
      kind.textContent = KIND_LABEL[c.t] + (c.t === 'commune' ? ' · ' + c.dep : '');
      b.appendChild(left);
      b.appendChild(kind);
      b.addEventListener('mousedown', function (e) { e.preventDefault(); });
      b.addEventListener('click', function () { pickSugg(c); renderSugg(); });
      li.appendChild(b);
      ul.appendChild(li);
      b.dataset.i = i;
    });
    ul.hidden = suggItems.length === 0;
    msg.hidden = !text;
    msg.textContent = text;
  }
  function moveActive(delta) {
    var btns = $('sugg').querySelectorAll('.sugg');
    if (!btns.length) return;
    suggActive = (suggActive + delta + btns.length) % btns.length;
    btns.forEach(function (b, i) { b.classList.toggle('active', i === suggActive); });
    btns[suggActive].scrollIntoView({ block: 'nearest' });
  }

  // ---------- Rendu du panneau ----------
  function render() {
    var v = state.validated;
    var dot = $('zone-dot');
    dot.textContent = v ? '✓' : '1';
    dot.classList.toggle('ok', v);
    $('edit-zone').hidden = !v;
    $('zone-summary').hidden = !v;
    $('zone-summary').textContent = state.picked.map(itemLabel).join(' · ');
    $('zone-editing').hidden = v;

    document.querySelectorAll('[data-tool]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.dataset.tool === state.tool ? 'true' : 'false');
    });
    $('help').hidden = !state.help;
    $('help-btn').setAttribute('aria-expanded', state.help ? 'true' : 'false');
    var l = lvl || 'region';
    $('level-msg').textContent = state.tool === 'click'
      ? 'Clic : sélection des ' + LV[l] + ' — zoomez pour changer de niveau'
      : (state.tool === 'rect' ? 'Cliquez-glissez pour dessiner un rectangle' : 'Déplacement de la carte');
    var mapEl = $('map');
    mapEl.classList.toggle('cur-click', state.tool === 'click');
    mapEl.classList.toggle('cur-rect', state.tool === 'rect');
    mapEl.classList.toggle('cur-pan', state.tool === 'pan');

    var loading = $('map-loading');
    loading.hidden = !(mapError || !mapReady || (l === 'commune' && cLoading));
    loading.textContent = mapError ? 'Impossible de charger la carte' : (!mapReady ? 'Chargement de la carte…' : 'Chargement des communes…');

    var n = state.picked.length;
    $('sel-title').textContent = n ? 'Périmètre sélectionné (' + n + ')' : 'Périmètre sélectionné';
    var ul = $('picked');
    ul.innerHTML = '';
    state.picked.forEach(function (p) {
      var li = document.createElement('li');
      li.appendChild(document.createTextNode(itemLabel(p)));
      var x = document.createElement('button');
      x.type = 'button';
      x.className = 'tag-x';
      x.setAttribute('aria-label', 'Retirer ' + (p.type === 'rect' ? 'le rectangle' : p.nom));
      x.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4"></path></svg>';
      x.addEventListener('click', function () { setPicked(state.picked.filter(function (q) { return q.key !== p.key; })); });
      li.appendChild(x);
      ul.appendChild(li);
    });
    ul.hidden = n === 0;
    $('no-picked').hidden = n > 0;

    $('validate-hint').hidden = !(state.valTried && n === 0);
    var vb = $('validate-zone');
    vb.setAttribute('aria-disabled', n ? 'false' : 'true');
  }

  // ---------- Événements ----------
  document.querySelectorAll('[data-tool]').forEach(function (b) {
    b.addEventListener('click', function () { state.tool = b.dataset.tool; sync(); render(); });
  });
  $('help-btn').addEventListener('click', function () { state.help = !state.help; render(); });
  $('zoom-in').addEventListener('click', function () { if (map) map.zoomIn(); });
  $('zoom-out').addEventListener('click', function () { if (map) map.zoomOut(); });
  $('ex-search').addEventListener('input', renderSugg);
  $('ex-search').addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
    else if (e.key === 'Enter' && suggItems.length) {
      e.preventDefault();
      pickSugg(suggItems[Math.max(suggActive, 0)]);
      renderSugg();
    } else if (e.key === 'Escape') { $('ex-search').value = ''; renderSugg(); }
  });
  $('pick-france').addEventListener('click', function () {
    setPicked([{ key: 'france', type: 'france', nom: 'Toute la France' }]);
    if (map) map.fitBounds(METRO);
  });
  $('reset-zone').addEventListener('click', function () {
    state.drawBB = null;
    $('ex-search').value = '';
    renderSugg();
    setPicked([]);
    if (map) map.fitBounds(METRO);
  });
  $('validate-zone').addEventListener('click', function () {
    if (!state.picked.length) { state.valTried = true; render(); return; }
    state.validated = true;
    state.valTried = false;
    $('ex-zone').classList.remove('highlight');
    sendValue();
    render();
  });
  $('edit-zone').addEventListener('click', function () {
    state.validated = false;
    sendValue();
    render();
    setTimeout(function () { if (map) map.invalidateSize(false); }, 0);
  });

  // ---------- Démarrage ----------
  state.picked = Array.isArray(initial.picked) ? initial.picked : [];
  state.validated = !!initial.validated && state.picked.length > 0;
  boot();
  render();

  return {
    etat: function () { return { picked: state.picked.slice(), validated: state.validated }; },
    // Bordure rouge quand une étape suivante attend une zone validée.
    signaler: function (on) { $('ex-zone').classList.toggle('highlight', !!on && !state.validated); }
  };
}
