(() => {
  "use strict";

  const D = window.UT_DATA;
  const [W, H] = D.world;
  const ZMAX = D.zmax;
  const PIN_MIN_ZOOM = ZMAX - 3.25; // markers only appear once rooms are legible (~1/9 scale)
  const $ = (s) => document.querySelector(s);

  const groupsByKey = Object.fromEntries(D.groups.map((g) => [g.k, g]));
  const regionsByKey = Object.fromEntries(D.regions.map((r) => [r.k, r]));
  const tileSets = Object.fromEntries(Object.entries(D.tiles).map(([z, list]) => [z, new Set(list)]));

  // ---------------------------------------------------------------- map
  const map = L.map("map", {
    crs: L.CRS.Simple,
    minZoom: ZMAX - 7,
    maxZoom: ZMAX + 2,
    zoomSnap: 0,
    zoomDelta: 0.5,
    scrollWheelZoom: false, // replaced by the smooth handler below
    zoomControl: false,
    attributionControl: false,
    inertia: true,
    inertiaDeceleration: 2500,
    easeLinearity: 0.15,
  });
  L.control.zoom({ position: "bottomright", zoomInTitle: "Zoom in", zoomOutTitle: "Zoom out" }).addTo(map);

  // ---------------------------------------------------------------- smooth wheel / pinch zoom
  // Leaflet's built-in wheel zoom jumps in fixed steps with a debounce. This one eases the
  // zoom toward a target every animation frame and keeps the point under the cursor fixed.
  const SmoothWheelZoom = L.Handler.extend({
    addHooks() {
      L.DomEvent.on(this._map.getContainer(), "wheel", this._onWheel, this);
    },
    removeHooks() {
      L.DomEvent.off(this._map.getContainer(), "wheel", this._onWheel, this);
    },
    _onWheel(e) {
      L.DomEvent.preventDefault(e);
      const map = this._map;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16; // lines
      else if (e.deltaMode === 2) dy *= 400; // pages
      dy = Math.max(-120, Math.min(120, dy));
      const rate = e.ctrlKey ? 0.011 : 0.0042; // trackpad pinch reports small deltas with ctrlKey

      if (!this._active) {
        map.stop();
        this._active = true;
        this._goal = map.getZoom();
        map._moveStart(true, false);
        this._raf = requestAnimationFrame(() => this._step());
      }
      this._goal = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), this._goal - dy * rate));
      this._anchorPx = map.mouseEventToContainerPoint(e);
      this._anchorLL = map.containerPointToLatLng(this._anchorPx);
      // start fetching the destination's tiles now, while the zoom is still easing toward it
      const off = this._anchorPx.subtract(map.getSize().divideBy(2));
      prefetchView(map.unproject(map.project(this._anchorLL, this._goal).subtract(off), this._goal), this._goal);
      this._wheeling = true;
      clearTimeout(this._idle);
      this._idle = setTimeout(() => (this._wheeling = false), 120);
    },
    _step() {
      const map = this._map;
      const z0 = map.getZoom();
      let z = z0 + (this._goal - z0) * 0.3;
      if (Math.abs(this._goal - z) < 0.003) z = this._goal;
      if (z !== z0) {
        const offset = this._anchorPx.subtract(map.getSize().divideBy(2));
        map._move(map.unproject(map.project(this._anchorLL, z).subtract(offset), z), z);
      }
      if (z !== this._goal || this._wheeling) {
        this._raf = requestAnimationFrame(() => this._step());
      } else {
        this._active = false;
        map._moveEnd(true);
      }
    },
  });
  map.addHandler("smoothWheelZoom", SmoothWheelZoom);
  map.smoothWheelZoom.enable();

  const toLL = (x, y) => map.unproject([x, y], ZMAX);
  const fromLL = (ll) => map.project(ll, ZMAX);
  const worldBounds = L.latLngBounds(toLL(0, H), toLL(W, 0));
  map.setMaxBounds(worldBounds.pad(0.75));

  // ---------------------------------------------------------------- tiles
  // Two layers of the same art:
  //  * "detail": the sharp tiles for the current zoom, plus one extra ring of tiles beyond the
  //    edges of the screen so panning reveals art that has already loaded.
  //  * "base": the 1/4-scale level stretched to fit. It sits underneath and only fades in while
  //    on-screen detail tiles are still arriving, so you see a soft preview instead of black.
  const TILE_V = D.v; // stamped by each build, so cached tiles are refetched after a rebuild
  const BASE_Z = ZMAX - 2; // quarter-scale level
  const hasTile = (z, x, y) => !!tileSets[z] && tileSets[z].has(x + "/" + y);
  const tileUrl = (z, x, y) => `tiles/${z}/${x}/${y}.webp?v=${TILE_V}`;

  const Tiles = L.TileLayer.extend({
    createTile(coords, done) {
      if (!hasTile(coords.z, coords.x, coords.y)) {
        const blank = document.createElement("div");
        setTimeout(() => done(null, blank), 0);
        return blank;
      }
      const img = L.TileLayer.prototype.createTile.call(this, coords, done);
      img.decoding = "async";
      return img;
    },
    _getTiledPixelBounds(center) {
      const b = L.TileLayer.prototype._getTiledPixelBounds.call(this, center);
      const pad = this.getTileSize().multiplyBy(this.options.edgeBuffer || 0);
      return new L.Bounds(b.min.subtract(pad), b.max.add(pad));
    },
  });

  const tileOpts = {
    tileSize: D.tile, bounds: worldBounds, noWrap: true, maxZoom: ZMAX + 2, updateInterval: 50,
  };
  map.createPane("base").style.zIndex = 150; // below the normal tile pane (200)
  const base = new Tiles("tiles/{z}/{x}/{y}.webp?v=" + TILE_V, {
    ...tileOpts, pane: "base", minNativeZoom: BASE_Z, maxNativeZoom: BASE_Z, minZoom: BASE_Z - 0.5, keepBuffer: 6,
  }).addTo(map);
  const detail = new Tiles("tiles/{z}/{x}/{y}.webp?v=" + TILE_V, {
    ...tileOpts, minNativeZoom: 0, maxNativeZoom: ZMAX, keepBuffer: 3, edgeBuffer: 1,
  }).addTo(map);

  // Show the soft base only while a tile that is actually on screen is still loading.
  const basePane = map.getPane("base");
  let baseTimer = 0;
  let detailBusy = false;
  function onScreenTilePending() {
    const z = detail._tileZoom;
    if (z === undefined) return false;
    const range = detail._pxBoundsToTileRange(L.TileLayer.prototype._getTiledPixelBounds.call(detail, map.getCenter()));
    for (const key in detail._tiles) {
      const t = detail._tiles[key];
      if (!t.loaded && t.coords.z === z && range.contains(t.coords)) return true;
    }
    return false;
  }
  const syncBase = () => basePane.classList.toggle("show", onScreenTilePending());
  detail.on("loading", () => {
    detailBusy = true;
    clearTimeout(baseTimer);
    baseTimer = setTimeout(syncBase, 60); // cached tiles land faster than this; no flash for those
  });
  detail.on("tileload tileerror", () => basePane.classList.contains("show") && syncBase());
  detail.on("load", () => {
    detailBusy = false;
    clearTimeout(baseTimer);
    basePane.classList.remove("show");
  });

  // ---------------------------------------------------------------- prefetching
  const requested = new Set();
  function prefetchTile(z, x, y, low) {
    const key = z + "/" + x + "/" + y;
    if (requested.has(key) || !hasTile(z, x, y)) return null;
    requested.add(key);
    const img = new Image();
    img.decoding = "async";
    if (low) img.fetchPriority = "low";
    img.src = tileUrl(z, x, y);
    return img;
  }

  // Request the tiles a view will need before the map gets there (zoom/fly targets).
  function prefetchView(center, zoom) {
    const T = D.tile;
    for (const level of new Set([Math.max(0, Math.min(ZMAX, Math.round(zoom))), BASE_Z])) {
      if (level === BASE_Z && zoom < BASE_Z - 0.5) continue;
      const half = map.getSize().divideBy(2 * map.getZoomScale(zoom, level));
      const c = map.project(center, level);
      const x0 = Math.floor((c.x - half.x) / T) - 1, x1 = Math.floor((c.x + half.x) / T) + 1;
      const y0 = Math.floor((c.y - half.y) / T) - 1, y1 = Math.floor((c.y + half.y) / T) + 1;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) prefetchTile(level, x, y);
    }
  }
  map.on("zoomanim", (e) => prefetchView(e.center, e.zoom)); // buttons, keyboard, double-click
  // tiles the layers load themselves don't need fetching again
  const markLoaded = (e) => requested.add(e.coords.z + "/" + e.coords.x + "/" + e.coords.y);
  detail.on("tileloadstart", markLoaded);
  base.on("tileloadstart", markLoaded);

  // After the first view is drawn, quietly cache every level up to 1/2 scale (about 4 MB),
  // nearest to the current view first, pausing whenever on-screen tiles are loading.
  function warmCache() {
    const c = fromLL(map.getCenter());
    const queue = [];
    for (let z = 0; z <= ZMAX - 1; z++) {
      const span = D.tile * Math.pow(2, ZMAX - z);
      const d = ([x, y]) => Math.hypot((x + 0.5) * span - c.x, (y + 0.5) * span - c.y);
      const list = D.tiles[z].map((k) => k.split("/").map(Number)).sort((a, b) => d(a) - d(b));
      for (const [x, y] of list) queue.push([z, x, y]);
    }
    let inflight = 0;
    (function pump() {
      while (inflight < 4 && queue.length) {
        if (detailBusy) { setTimeout(pump, 200); return; }
        const img = prefetchTile(...queue.shift(), true);
        if (!img) continue;
        inflight++;
        img.onload = img.onerror = () => { inflight--; pump(); };
      }
    })();
  }
  detail.once("load", () => setTimeout(warmCache, 400));

  const regionBounds = (r) => L.latLngBounds(toLL(r.x, r.y + r.h), toLL(r.x + r.w, r.y));

  // ---------------------------------------------------------------- links between areas
  // path: walking from one area's exit to the next one's entrance
  // elevator: the hidden elevator down to the True Lab; boat: the River Person's ferry
  const LINK_STYLE = {
    path: { color: "#ffde00", weight: 4, opacity: 0.9, dashArray: "1 9", lineCap: "square" },
    elevator: { color: "#ffde00", weight: 3, opacity: 0.8, dashArray: "10 8" },
    boat: { color: "#5fb8ff", weight: 3, opacity: 0.55, dashArray: "2 12", lineCap: "round", smoothFactor: 2 },
  };
  // what the SHOW tab can switch on and off; remembered between visits
  const saved = (() => { try { return JSON.parse(localStorage.getItem("utmap-show")) || {}; } catch { return {}; } })();
  const save = () => { try { localStorage.setItem("utmap-show", JSON.stringify({ layers: [...shownLayers], groups: [...visibleGroups] })); } catch {} };

  const route = L.layerGroup(
    D.links.map((l) => {
      const line = L.polyline(l.p.map(([x, y]) => toLL(x, y)), { ...LINK_STYLE[l.t], className: "link link-" + l.t });
      line.bindTooltip(esc(l.n), { className: "pin-tip", sticky: true });
      return line;
    })
  );
  const labels = L.layerGroup();
  for (const n of D.notes) {
    L.marker(toLL(n.x, n.y), {
      icon: L.divIcon({ className: "map-note " + n.c, html: `<div>${esc(n.t)}</div>`, iconSize: [0, 0] }),
      keyboard: false, interactive: false, zIndexOffset: -1000,
    }).addTo(labels);
  }
  const [fx0, fy0, fx1, fy1] = D.frame;
  L.rectangle(L.latLngBounds(toLL(fx0, fy1), toLL(fx1, fy0)), {
    color: "#777", weight: 2, dashArray: "6 8", fill: false, interactive: false,
  }).addTo(labels);

  // ---------------------------------------------------------------- area labels + list
  const areaList = $("#areas");
  let extraHeadAdded = false;
  for (const r of D.regions) {
    const label = L.marker(toLL(r.l[0], r.l[1]), {
      icon: L.divIcon({
        className: "area-label" + (r.extra ? " extra" : "") + (r.l[2] ? " below" : ""),
        html: `<div>${esc(shortTitle(r))}</div>`,
        iconSize: [0, 0],
      }),
      keyboard: false,
      zIndexOffset: -1000,
    }).addTo(labels);
    label.on("click", () => goToRegion(r));

    if (r.extra && !extraHeadAdded) {
      extraHeadAdded = true;
      areaList.append(li("10TH ANNIVERSARY EXTRAS", "head"));
    }
    const item = li(shortTitle(r));
    item.dataset.k = r.k;
    item.title = r.b;
    item.addEventListener("click", () => goToRegion(r));
    areaList.append(item);
  }

  function li(text, cls) {
    const el = document.createElement("li");
    if (cls) el.className = cls;
    el.innerHTML = `<span class="name">${esc(text)}</span>`;
    return el;
  }

  function shortTitle(r) {
    return r.t.replace(" (10th Anniversary)", "");
  }

  const LAYERS = [
    { k: "labels", t: "Area names", layer: labels },
    { k: "paths", t: "Paths between areas", layer: route },
  ];
  const shownLayers = new Set(saved.layers || LAYERS.map((l) => l.k));
  const layerList = $("#layers");
  for (const l of LAYERS) {
    const item = li(l.t);
    item.dataset.k = l.k;
    item.addEventListener("click", () => {
      shownLayers.has(l.k) ? shownLayers.delete(l.k) : shownLayers.add(l.k);
      syncLayers(); save();
    });
    layerList.append(item);
  }
  function syncLayers() {
    for (const l of LAYERS) {
      const on = shownLayers.has(l.k);
      on ? l.layer.addTo(map) : l.layer.remove();
      layerList.querySelector(`[data-k="${l.k}"]`).classList.toggle("off", !on);
    }
  }
  syncLayers();

  // keep fitted views clear of the menu boxes
  function fitPad() {
    if (isPhone()) return { paddingTopLeft: [30, $("#ui").getBoundingClientRect().bottom + 20], paddingBottomRight: [30, 30] };
    return { paddingTopLeft: [$("#ui").getBoundingClientRect().right + 40, 50], paddingBottomRight: [80, 50] };
  }
  function isPhone() { return matchMedia("(max-width: 640px)").matches; }

  function goToRegion(r) {
    const opts = { ...fitPad(), duration: 0.8, maxZoom: ZMAX - 1 };
    const t = map._getBoundsCenterZoom(regionBounds(r), opts);
    prefetchView(t.center, t.zoom);
    map.flyToBounds(regionBounds(r), opts);
    if (isPhone()) openTab(null);
  }

  // ---------------------------------------------------------------- markers
  const visibleGroups = new Set(saved.groups || D.groups.map((g) => g.k).filter((k) => k !== "signs" && k !== "calls"));
  const groupLayers = {};
  const markerObjs = [];
  const pinsRoot = L.layerGroup();

  for (const g of D.groups) groupLayers[g.k] = L.layerGroup();

  D.markers.forEach((m, i) => {
    const g = groupsByKey[m.g];
    const big = m.g === "sublocations" || m.g === "connections";
    const size = big ? 26 : 20;
    const mk = L.marker(toLL(m.x, m.y), {
      icon: L.divIcon({
        className: "pin" + (big ? " big" : ""),
        html: `<span style="--c:${g.c}">${g.i}</span>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
        popupAnchor: [0, -size / 2],
      }),
      title: "",
      riseOnHover: true,
    });
    mk.bindTooltip(esc(m.n), { className: "pin-tip", direction: "top", offset: [0, -size / 2 - 2] });
    mk.bindPopup(() => popupHtml(m), { maxWidth: 340, autoPanPadding: [60, 60] });
    mk.addTo(groupLayers[m.g]);
    markerObjs[i] = mk;
  });

  function popupHtml(m) {
    const g = groupsByKey[m.g];
    const r = regionsByKey[m.r];
    return `<div class="pop">
      <h3>${esc(m.n)}</h3>
      <div class="meta"><span class="dot" style="--c:${g.c}">${g.i}</span>${esc(g.t)} · ${esc(r.t)}</div>
      ${m.d ? `<p>${m.d}</p>` : ""}
      ${m.a ? `<a class="more" href="${esc(m.a)}" target="_blank" rel="noopener">Read on the wiki →</a>` : ""}
    </div>`;
  }

  function syncGroups() {
    for (const g of D.groups) {
      const on = visibleGroups.has(g.k);
      if (on && !pinsRoot.hasLayer(groupLayers[g.k])) pinsRoot.addLayer(groupLayers[g.k]);
      if (!on && pinsRoot.hasLayer(groupLayers[g.k])) pinsRoot.removeLayer(groupLayers[g.k]);
      const item = document.querySelector(`#groups li[data-k="${g.k}"]`);
      if (item) item.classList.toggle("off", !on);
    }
  }

  const counts = {};
  for (const m of D.markers) counts[m.g] = (counts[m.g] || 0) + 1;
  const groupList = $("#groups");
  for (const g of D.groups) {
    if (!counts[g.k]) continue;
    const item = document.createElement("li");
    item.dataset.k = g.k;
    item.innerHTML = `<span class="dot" style="--c:${g.c}">${g.i}</span><span class="name">${esc(g.t)}</span><small>${counts[g.k]}</small>`;
    item.addEventListener("click", () => {
      visibleGroups.has(g.k) ? visibleGroups.delete(g.k) : visibleGroups.add(g.k);
      syncGroups(); save();
    });
    groupList.append(item);
  }
  document.querySelectorAll("[data-all]").forEach((b) =>
    b.addEventListener("click", () => {
      visibleGroups.clear();
      if (b.dataset.all === "1") D.groups.forEach((g) => visibleGroups.add(g.k));
      syncGroups(); save();
    })
  );
  syncGroups();

  // ---------------------------------------------------------------- search
  const searchBox = $("#search");
  const results = $("#results");
  const plain = (h) => h.replace(/<[^>]+>/g, "").toLowerCase();
  const index = D.markers.map((m) => ({
    name: m.n.toLowerCase(),
    rest: (regionsByKey[m.r].t + " " + groupsByKey[m.g].t + " " + plain(m.d)).toLowerCase(),
  }));
  let hits = [];
  let sel = -1;

  function runSearch() {
    const q = searchBox.value.trim().toLowerCase();
    results.innerHTML = "";
    sel = -1;
    if (!q) { hits = []; return; }
    const terms = q.split(/\s+/);
    hits = [];
    index.forEach((ix, i) => {
      let score = 0;
      for (const t of terms) {
        if (ix.name.startsWith(t)) score += 4;
        else if (ix.name.includes(t)) score += 3;
        else if (ix.rest.includes(t)) score += 1;
        else return;
      }
      hits.push([score, i]);
    });
    hits.sort((a, b) => b[0] - a[0] || D.markers[a[1]].n.localeCompare(D.markers[b[1]].n));
    hits = hits.slice(0, 80).map((h) => h[1]);
    if (!hits.length) results.innerHTML = `<li class="none">Nothing like that here.</li>`;
    for (const i of hits) {
      const m = D.markers[i];
      const g = groupsByKey[m.g];
      const item = document.createElement("li");
      item.innerHTML = `<span class="dot" style="--c:${g.c}">${g.i}</span><span class="name">${esc(m.n)}</span><small>${esc(shortTitle(regionsByKey[m.r]))}</small>`;
      item.addEventListener("click", () => focusMarker(i));
      results.append(item);
    }
  }

  function focusMarker(i) {
    const m = D.markers[i];
    if (!visibleGroups.has(m.g)) { visibleGroups.add(m.g); syncGroups(); }
    const mk = markerObjs[i];
    const z = Math.max(map.getZoom(), ZMAX - 1);
    // shift the target so the marker lands in the middle of the area not covered by the panel
    const shift = fitPad().paddingTopLeft[0] - 40;
    const target = map.unproject(map.project(mk.getLatLng(), z).subtract([shift / 2, 0]), z);
    prefetchView(target, z);
    map.flyTo(target, z, { duration: 0.8 });
    map.once("moveend", () => {
      mk.openPopup();
      const el = mk.getElement();
      if (el) { el.classList.add("hot"); setTimeout(() => el.classList.remove("hot"), 1500); }
    });
    if (isPhone()) openTab(null);
  }

  searchBox.addEventListener("input", runSearch);
  searchBox.addEventListener("keydown", (e) => {
    const items = [...results.querySelectorAll("li:not(.none)")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items.forEach((li, j) => li.classList.toggle("sel", j === sel));
      items[sel].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && hits.length) {
      focusMarker(hits[Math.max(sel, 0)]);
    } else if (e.key === "Escape") {
      searchBox.value = ""; runSearch(); searchBox.blur();
    }
  });

  // ---------------------------------------------------------------- panel, keys, HUD, hash
  const sheet = $("#sheet");
  function openTab(tab) {
    sheet.hidden = !tab;
    if (tab) sheet.dataset.tab = tab;
    document.querySelectorAll("#menu button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
    if (tab === "find") setTimeout(() => searchBox.focus(), 0);
  }
  document.querySelectorAll("#menu button").forEach((b) =>
    b.addEventListener("click", () => openTab(sheet.hidden || sheet.dataset.tab !== b.dataset.tab ? b.dataset.tab : null))
  );
  if (!isPhone()) openTab("areas");

  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input")) return;
    if (e.key === "/") { e.preventDefault(); openTab("find"); }
    else if (e.key === "0") overview();
    else if (e.key === "Escape") { map.closePopup(); openTab(null); }
  });

  function overview() {
    map.fitBounds(worldBounds, { ...fitPad(), animate: true });
  }

  function regionAt(p) {
    let best = null, bestD = Infinity;
    for (const r of D.regions) {
      const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w));
      const dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h));
      const d = Math.hypot(dx, dy);
      if (d < bestD) { bestD = d; best = r; }
    }
    return bestD < 600 ? best : null;
  }

  // Cheap updates that run on every animation frame of a zoom, so nothing jumps at the end.
  // Pins stay on the map and are hidden with CSS: adding/removing ~700 DOM markers mid-gesture stutters.
  const rootStyle = document.documentElement.style;
  const bodyCls = document.body.classList;
  function onZoomFrame() {
    const z = map.getZoom();
    rootStyle.setProperty("--label-size", Math.min(46, Math.max(16, 260 * Math.pow(2, z - ZMAX))).toFixed(1) + "px");
    bodyCls.toggle("pins-hidden", z < PIN_MIN_ZOOM);
    bodyCls.toggle("pins-small", z < ZMAX - 1.5);
    // nearest-neighbour only when magnifying past 1:1; smooth filtering when tiles are shrunk
    bodyCls.toggle("tiles-px", z > ZMAX - 0.25);
    $("#where-zoom").textContent = "ZOOM " + Math.round(Math.pow(2, z - ZMAX) * 100) + "%";
  }
  pinsRoot.addTo(map);
  map.on("zoom", onZoomFrame);

  function onView() {
    const z = map.getZoom();
    onZoomFrame();
    const c = fromLL(map.getCenter());
    const r = regionAt(c);
    $("#where-name").textContent = r ? shortTitle(r) : "UNDERGROUND";
    document.querySelectorAll("#areas li[data-k]").forEach((li) => li.classList.toggle("here", !!r && li.dataset.k === r.k));
    history.replaceState(null, "", `#${+z.toFixed(2)}/${Math.round(c.x)}/${Math.round(c.y)}`);
  }
  map.on("moveend", onView);

  function viewFromHash() {
    const h = location.hash.slice(1).split("/").map(Number);
    if (h.length !== 3 || !h.every(Number.isFinite)) return false;
    map.setView(toLL(h[1], h[2]), h[0]);
    return true;
  }
  if (!viewFromHash()) overview();
  window.addEventListener("hashchange", viewFromHash); // pasted / edited links (our own updates don't fire this)
  onView();

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }
})();
