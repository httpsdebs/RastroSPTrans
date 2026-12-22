const CENTER = [-46.6333, -23.5505];
const CAMERA = {center: CENTER, zoom: 10.9, pitch: 48, bearing: 0};
const BASE_STYLE = 'https://tiles.openfreemap.org/styles/dark';
const MAPLIBRE = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js';
const VIEWS = {
  geral: {center: CENTER, zoom: 10.5, bounds: [[-46.82, -23.75], [-46.37, -23.42]]},
  leste: {center: [-46.494, -23.548], zoom: 11.4, bounds: [[-46.61, -23.64], [-46.39, -23.46]]},
  radial: {center: [-46.56, -23.542], zoom: 12, bounds: [[-46.65, -23.58], [-46.47, -23.51]]},
  sul: {center: [-46.65, -23.602], zoom: 11.7, bounds: [[-46.74, -23.69], [-46.56, -23.53]]},
};
const COLORS = ['#22d3ee', '#a78bfa', '#f0abfc', '#60a5fa', '#5eead4', '#fbbf24'];
const SLOW = '#f43f5e';
const MEDIUM = '#f59e0b';
const FAST = '#10b981';
const NO_SPEED = '#9cabc0';
const RAD = Math.PI / 180;

const pointsOf = bus => Array.isArray(bus.history) ? bus.history : [];
const collection = features => ({type: 'FeatureCollection', features});
const feature = (type, coordinates, properties) => ({type: 'Feature', geometry: {type, coordinates}, properties});
const range = (v, min, max) => Math.max(min, Math.min(v, max));
const lineOf = value => String(value ?? '').replace(/\s+/g, '').toUpperCase();

function segment(from, to) {
  const elapsed = (typeof to.time === 'number' ? to.time : Date.parse(to.time))
    - (typeof from.time === 'number' ? from.time : Date.parse(from.time));
  if (!Number.isFinite(elapsed) || elapsed < 5000 || elapsed > 15 * 60_000) return;
  const latA = from.lat * RAD;
  const latB = to.lat * RAD;
  const lonDelta = (to.lon - from.lon) * RAD;
  const arc = Math.sin((latB - latA) / 2) ** 2
    + Math.cos(latA) * Math.cos(latB) * Math.sin(lonDelta / 2) ** 2;
  const km = 12742 * Math.asin(Math.sqrt(Math.min(arc, 1)));
  const speed = km * 3_600_000 / elapsed;
  if (!Number.isFinite(speed) || speed > 100) return;

  const bearing = km > .008 ? Math.atan2(
    Math.sin(lonDelta) * Math.cos(latB),
    Math.cos(latA) * Math.sin(latB) - Math.sin(latA) * Math.cos(latB) * Math.cos(lonDelta),
  ) / RAD : null;
  return {speed, bearing, coordinates: [[from.lon, from.lat], [to.lon, to.lat]]};
}

function mapFeatures({geometry, buses, selected, line, forceLocal}, preset) {
  const routes = [];
  const trails = [];
  const markers = [];
  const stopIds = new Set();
  const activeLines = new Set(buses.map(bus => lineOf(bus.letreiro)));
  const selectedLine = lineOf(line || buses.find(bus => bus.id === selected)?.letreiro);
  const speeds = new Map();
  for (const bus of buses) {
    if (!Number.isFinite(bus.velocidade)) continue;
    const key = lineOf(bus.letreiro);
    const [sum, count] = speeds.get(key) ?? [0, 0];
    speeds.set(key, [sum + bus.velocidade, count + 1]);
  }
  for (const [index, route] of geometry.routes.entries()) {
    if (!Array.isArray(route.points) || route.points.length < 2) continue;
    const isSelected = selectedLine && selectedLine === lineOf(route.linha);
    const [[west, south], [east, north]] = VIEWS[preset].bounds;
    const intersects = route.points.some(([lon, lat]) => lon >= west && lon <= east && lat >= south && lat <= north);
    const highlighted = preset === 'geral' || (intersects && (preset !== 'leste' || route.zona_leste));
    if (!selectedLine || isSelected) for (const id of route.paradas ?? []) stopIds.add(id);
    const [total, count] = speeds.get(lineOf(route.linha)) ?? [0, 0];
    const mean = count ? total / count : -1;
    routes.push(feature('LineString', route.points, {
      line: route.linha,
      name: route.nome ?? route.linha, destination: route.destino ?? '', zone: route.zona ?? '',
      length: route.extensao_km ?? 0, speed: mean, local: route.tipo === 'local' && !forceLocal,
      color: count ? speedColor(mean) : route.zona_leste ? COLORS[index % COLORS.length] : '#73839b',
      selected: Boolean(isSelected),
      opacity: selectedLine ? isSelected ? 1 : .13 : highlighted ? .85 : activeLines.has(lineOf(route.linha)) ? .45 : .22,
    }));
  }
  for (const bus of buses) {
    if (!Number.isFinite(bus.lon) || !Number.isFinite(bus.lat)) continue;
    const history = pointsOf(bus);
    const focus = bus.id === selected;
    let latest;
    for (let i = 1; i < history.length; i++) {
      latest = segment(history[i - 1], history[i]);
      if (!latest) continue;
      if (!focus && buses.length > 1500) continue;
      trails.push(feature('LineString', latest.coordinates, {
        id: bus.id, speed: latest.speed, selected: focus, opacity: .2 + .65 * i / history.length,
      }));
    }
    const speed = latest?.speed ?? bus.velocidade;
    markers.push(feature('Point', [bus.lon, bus.lat], {
      id: bus.id, line: bus.letreiro, planned: Boolean(bus.projetado), destination: bus.destino ?? '', zone: bus.zona ?? '',
      departure: bus.partida ?? -1, progress: bus.progress ?? -1, speed: Number.isFinite(speed) ? speed : -1, bearing: latest?.bearing ?? 0,
      directed: latest?.bearing != null, selected: focus,
    }));
  }
  const stops = [];
  for (const id of stopIds) {
    const stop = geometry.paradas?.[id];
    if (stop) stops.push(feature('Point', stop.coordinates, {nome: stop.nome, hub: /term|metrô|e\.t\./i.test(stop.nome)}));
  }
  return {routes, trails, markers, stops};
}

const speedColor = value => value < 0 ? NO_SPEED : value < 14 ? SLOW : value <= 22 ? MEDIUM : FAST;

function routeBounds(routes, line) {
  const bounds = [180, 90, -180, -90];
  for (const route of routes) {
    if (line && (!route.properties.selected || lineOf(route.properties.line) !== lineOf(line))) continue;
    for (const [lon, lat] of route.geometry.coordinates) {
      bounds[0] = Math.min(bounds[0], lon);
      bounds[1] = Math.min(bounds[1], lat);
      bounds[2] = Math.max(bounds[2], lon);
      bounds[3] = Math.max(bounds[3], lat);
    }
  }
  if (bounds[0] > bounds[2]) return;
  return [bounds.slice(0, 2), bounds.slice(2)];
}

function maplibreLibrary() {
  if (window.maplibregl) return Promise.resolve(window.maplibregl);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = MAPLIBRE;
    script.async = true;
    const timer = setTimeout(() => {
      script.remove();
      reject(new Error('MapLibre indisponível'));
    }, 8000);
    script.onload = () => {
      clearTimeout(timer);
      if (window.maplibregl) resolve(window.maplibregl);
      else reject(new Error('MapLibre indisponível'));
    };
    script.onerror = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error('MapLibre indisponível'));
    };
    document.head.append(script);
  });
}

function directionIcon() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 40;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.beginPath();
  ctx.moveTo(20, 3);
  ctx.lineTo(31, 32);
  ctx.lineTo(20, 26);
  ctx.lineTo(9, 32);
  ctx.closePath();
  ctx.fill();
  return ctx.getImageData(0, 0, 40, 40);
}

const speedExpression = ['case', ['<', ['get', 'speed'], 0], NO_SPEED,
  ['<', ['get', 'speed'], 14], SLOW, ['<=', ['get', 'speed'], 22], MEDIUM, FAST];

function addCartoRaster(map) {
  const key = document.querySelector('meta[name="rastro-carto-key"]')?.content.trim();
  if (!key) return;
  map.addSource('rastro-carto', {
    type: 'raster',
    tiles: [`https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png?key=${encodeURIComponent(key)}`],
    tileSize: 256,
    maxzoom: 20,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · © <a href="https://carto.com/attributions">CARTO</a>',
  });
  map.addLayer({
    id: 'rastro-carto-raster', type: 'raster', source: 'rastro-carto',
    paint: {'raster-opacity': .45},
  }, 'rastro-route-glow');
}

function addBuildings(map) {
  const layer = map.getStyle().layers.find(item => item['source-layer'] === 'building' && item.type === 'fill');
  if (!layer || !map.getSource(layer.source) || map.getStyle().layers.some(item => item.type === 'fill-extrusion')) return;
  map.addLayer({
    id: 'rastro-buildings', type: 'fill-extrusion', source: layer.source,
    'source-layer': 'building', minzoom: 14,
    paint: {
      'fill-extrusion-color': '#253344', 'fill-extrusion-opacity': .55,
      'fill-extrusion-height': ['min', 85, ['coalesce', ['to-number', ['get', 'render_height'], null], 8]],
    },
  });
}

function addLayers(map) {
  for (const name of ['routes', 'trails', 'markers', 'stops']) {
    map.addSource(name, {type: 'geojson', data: collection([])});
  }
  map.addImage('rastro-direction', directionIcon(), {pixelRatio: 2});
  const rounded = {'line-cap': 'round', 'line-join': 'round'};
  map.addLayer({id: 'rastro-route-glow', type: 'line', source: 'routes', filter: ['==', ['get', 'local'], false], layout: rounded, paint: {
    'line-color': ['get', 'color'], 'line-opacity': ['*', ['get', 'opacity'], .32],
    'line-width': ['case', ['get', 'selected'], 14, 8], 'line-blur': 5,
  }});
  map.addLayer({id: 'rastro-routes', type: 'line', source: 'routes', filter: ['==', ['get', 'local'], false], layout: rounded, paint: {
    'line-color': ['get', 'color'], 'line-opacity': ['get', 'opacity'],
    'line-width': ['case', ['get', 'selected'], 4, 1.75],
  }});
  map.addLayer({id: 'rastro-local', type: 'line', source: 'routes', minzoom: 12,
    filter: ['==', ['get', 'local'], true], layout: rounded, paint: {
      'line-color': ['get', 'color'], 'line-opacity': ['get', 'opacity'], 'line-width': 1.5,
    }});
  map.addLayer({id: 'rastro-stops', type: 'circle', source: 'stops', minzoom: 11.5, paint: {
    'circle-color': ['case', ['get', 'hub'], '#67e8f9', '#a6b6ca'],
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 11.5, 1, 15, ['case', ['get', 'hub'], 5, 3]],
    'circle-stroke-width': 1, 'circle-stroke-color': '#07090e',
  }});
  map.addLayer({id: 'rastro-trails', type: 'line', source: 'trails', layout: rounded, paint: {
    'line-color': speedExpression, 'line-opacity': ['get', 'opacity'],
    'line-width': ['case', ['get', 'selected'], 4.5, 2.25],
  }});
  map.addLayer({
    id: 'rastro-dots', type: 'circle', source: 'markers', paint: {
      'circle-color': speedExpression, 'circle-radius': ['case', ['get', 'selected'], 7, 4.5],
      'circle-opacity': .92, 'circle-stroke-color': '#07090e', 'circle-stroke-width': 1.25,
    },
  });
  map.addLayer({
    id: 'rastro-directions', type: 'symbol', source: 'markers', filter: ['==', ['get', 'directed'], true], layout: {
      'icon-image': 'rastro-direction', 'icon-rotate': ['get', 'bearing'],
      'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'viewport',
      'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'icon-size': ['case', ['get', 'selected'], .85, .66],
    }, paint: {'icon-opacity': .94},
  });
}

function makeCanvas(container, selectBus, selectLine) {
  const canvas = document.createElement('canvas');
  canvas.className = 'rastro-map-fallback';
  canvas.setAttribute('aria-hidden', 'true');
  container.prepend(canvas);
  const ctx = canvas.getContext('2d');
  let data = {routes: [], trails: [], markers: [], stops: []};
  let center = CENTER;
  let scaleFactor = 1;
  let offset = [0, 0];
  let frame = 0;
  let markers = [];
  let routes = [];
  let drag;

  function projection(width,height) {
    const scale = Math.min(width / .32, height / .28) * scaleFactor;
    return ([lon,lat]) => [
      width / 2 + offset[0] + (lon - center[0]) * .917 * scale,
      height / 2 + offset[1] - (lat - center[1]) * scale,
    ];
  }

  function render() {
    frame = 0;
    if (!ctx || document.hidden) return;
    const {width, height} = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const project = projection(width,height);

    function stroke(points, color, opacity, width) {
      ctx.beginPath();
      ctx.moveTo(...points[0]);
      for (const point of points.slice(1)) ctx.lineTo(...point);
      ctx.strokeStyle = color;
      ctx.globalAlpha = opacity;
      ctx.lineWidth = width;
      ctx.stroke();
    }

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    routes = data.routes.map(route => ({...route.properties, points: route.geometry.coordinates.map(project)}));
    for (const route of routes) {
      stroke(route.points, route.color, route.opacity * .18, route.selected ? 11 : 6);
      stroke(route.points, route.color, route.opacity, route.selected ? 4 : 1.5);
    }
    for (const item of data.trails) {
      const {speed, selected, opacity} = item.properties;
      stroke(item.geometry.coordinates.map(project), speedColor(speed), opacity, selected ? 4 : 2);
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#67e8f9';
    for (const stop of data.stops) {
      if (!stop.properties.hub && scaleFactor < 2) continue;
      const [x, y] = project(stop.geometry.coordinates);
      ctx.beginPath();
      ctx.arc(x, y, stop.properties.hub ? 2.5 : 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
    markers = data.markers.map(marker => ({...marker.properties, point: project(marker.geometry.coordinates)}));
    for (const {point: [x, y], speed, selected, directed, bearing} of markers) {
      if (x < -12 || x > width + 12 || y < -12 || y > height + 12) continue;
      ctx.beginPath();
      ctx.fillStyle = speedColor(speed);
      ctx.arc(x, y, selected ? 7 : 4.5, 0, Math.PI * 2);
      ctx.fill();
      if (!directed) continue;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(bearing * RAD);
      ctx.beginPath();
      ctx.moveTo(0, -7);
      ctx.lineTo(3.5, 2.5);
      ctx.lineTo(0, 1);
      ctx.lineTo(-3.5, 2.5);
      ctx.closePath();
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.restore();
    }
  }

  function draw() {
    if (!frame) frame = requestAnimationFrame(render);
  }

  function pick([x, y]) {
    let closest;
    let distance = 17;
    for (const marker of markers) {
      const gap = Math.hypot(marker.point[0] - x, marker.point[1] - y);
      if (gap < distance) [closest, distance] = [marker.id, gap];
    }
    if (closest !== undefined) {
      selectBus(closest);
      return;
    }
    distance = 8;
    for (const route of routes) {
      for (let i = 1; i < route.points.length; i++) {
        const [ax, ay] = route.points[i - 1];
        const [bx, by] = route.points[i];
        const dx = bx - ax;
        const dy = by - ay;
        const along = range(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1), 0, 1);
        const gap = Math.hypot(x - ax - along * dx, y - ay - along * dy);
        if (gap < distance) [closest, distance] = [route.line, gap];
      }
    }
    if (closest !== undefined) selectLine(closest);
  }

  canvas.addEventListener('pointerdown', event => {
    drag = {x: event.clientX, y: event.clientY, offset, moved: false};
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', event => {
    if (!drag) return;
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    if (Math.hypot(x, y) > 5) drag.moved = true;
    if (drag.moved) {
      offset = [drag.offset[0] + x, drag.offset[1] + y];
      draw();
    }
  });
  canvas.addEventListener('pointercancel', () => { drag = undefined; });
  canvas.addEventListener('pointerup', event => {
    if (drag && !drag.moved) {
      const {left, top} = canvas.getBoundingClientRect();
      pick([event.clientX - left, event.clientY - top]);
    }
    drag = undefined;
  });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(draw) : null;
  resize?.observe(canvas);
  if (!resize) window.addEventListener('resize', draw);
  return {
    projection,
    update(value) { data = value; draw(); },
    zoom(by) { scaleFactor = range(scaleFactor * by, .6, 12); draw(); },
    reset() { center = CENTER; scaleFactor = 1; offset = [0, 0]; draw(); },
    fit([[west, south], [east, north]]) {
      center = [(west + east) / 2, (south + north) / 2];
      const {width, height} = canvas.getBoundingClientRect();
      const base = Math.min(width / .32, height / .28);
      if (base) scaleFactor = range(.8 * Math.min(width / ((east - west) * .917), height / (north - south)) / base, .6, 12);
      offset = [0, 0];
      draw();
    },
    remove() { resize?.disconnect(); window.removeEventListener('resize', draw); cancelAnimationFrame(frame); canvas.remove(); },
  };
}

/** O mapa usa apenas geometrias GTFS e posições recebidas da coleta. */
export function makeMap(container, selectBus, selectLine = () => {}) {
  let map;
  let canvas;
  let ready = false;
  let onScreen = true;
  let requestedPitch = CAMERA.pitch;
  let data = {routes: [], trails: [], markers: [], stops: []};
  let latest;
  const host = document.createElement('div');
  host.className = 'rastro-map-gl';
  container.append(host);
  let previousLine = '';
  let pendingBounds;
  let preset = 'leste';
  let stopPopup;
  let hoverPopup;
  let loadingTimer;
  container.dataset.view = 'loading';
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const notice = document.createElement('p');
  notice.className = 'rastro-map-notice';
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  container.append(notice);

  const pulse = document.createElement('canvas');
  pulse.className='route-wave';
  pulse.setAttribute('aria-hidden','true');
  container.append(pulse);
  let waveFrame;
  function stopWave() {
    cancelAnimationFrame(waveFrame);
    pulse.hidden=true;
  }
  document.addEventListener('visibilitychange', stopWave);
  reduceMotion.addEventListener('change', stopWave);
  container.addEventListener('pointerdown',stopWave);
  window.addEventListener('resize',stopWave);

  function signal(corridor) {
    stopWave();
    if (document.hidden || reduceMotion.matches || !onScreen) return;
    const paths = data.routes.filter(r=>corridor || r.properties.selected).slice(0,12);
    if (!paths.length || !container.clientWidth || !container.clientHeight) return;
    if (corridor) {
      const bounds = routeBounds(paths);
      if (bounds && ready) map.fitBounds(bounds,{padding:32,maxZoom:14,duration:0});
      else if (bounds) canvas?.fit(bounds);
    }
    const w=container.clientWidth, h=container.clientHeight;
    const project=ready ? point=>{
      const {x,y}=map.project(point);
      return [x,y];
    } : canvas?.projection(w,h);
    const ctx=pulse.getContext('2d');
    if (!ctx || !project || !w || !h) return;
    const ratio=Math.min(devicePixelRatio,1.5,Math.sqrt(450000/(w*h)));
    pulse.width=w*ratio;
    pulse.height=h*ratio;
    pulse.hidden=false;
    ctx.scale(ratio,ratio);
    // Project once per selection, not on each animation frame.
    const tracks=paths.map(route=>{
      const path=new Path2D();
      const points=route.geometry.coordinates.map(project);
      let length=0;
      points.forEach(([x,y],i)=>{
        if (!i) return path.moveTo(x,y);
        path.lineTo(x,y);
        length+=Math.hypot(x-points[i-1][0],y-points[i-1][1]);
      });
      return {path,length};
    });
    const start=performance.now();
    function sweep(now) {
      const t=Math.max(0,(now-start)/1250);
      if (t>=1) return stopWave();
      ctx.clearRect(0,0,w,h);
      ctx.lineCap='round';
      for (const {path,length} of tracks) {
        if (!length) continue;
        ctx.setLineDash([length*.22, length*2]);
        ctx.lineDashOffset=length*(.22-t*1.22);
        for (const [width,color] of [[12,'#39fff477'],[4,'#fffbd1']]) {
          ctx.strokeStyle=color;
          ctx.lineWidth=width;
          ctx.stroke(path);
        }
      }
      waveFrame=requestAnimationFrame(sweep);
    }
    waveFrame=requestAnimationFrame(sweep);
  }

  function updateLayers(keys = Object.keys(data)) {
    if (!onScreen || document.hidden) return;
    if (keys.includes('routes')) canvas?.update({...data, routes: data.routes.filter(route => !route.properties.local), trails: [], markers: []});
    if (ready) {
      for (const key of keys) map.getSource(key).setData(collection(data[key]));
    }
    if (pendingBounds) {
      if (ready) map.fitBounds(pendingBounds, {padding: 45, maxZoom: 14, duration: 0});
      else if (canvas) canvas.fit(pendingBounds);
      if (ready || canvas) pendingBounds = undefined;
    }
  }

  function fallback(message) {
    clearTimeout(loadingTimer);
    ready = false;
    container.dataset.view = '2d';
    hoverPopup?.remove();
    hoverPopup = undefined;
    map?.remove();
    map = undefined;
    host.style.visibility = 'hidden';
    if (!canvas) {
      canvas = makeCanvas(container, selectBus, selectLine);
      canvas.fit(VIEWS[preset].bounds);
    }
    notice.textContent = message;
    notice.hidden = false;
    updateLayers();
  }

  let attempt = 0;
  async function start() {
    const version = ++attempt;
    if (reduceMotion.matches) {
      fallback('Vista 2D · movimento reduzido');
      return;
    }
    try {
      const maplibre = await maplibreLibrary();
      if (version !== attempt) return;
      if (map) return;
      map = new maplibre.Map({
        container: host, style: BASE_STYLE, ...CAMERA, ...VIEWS[preset], bounds: undefined, pitch: requestedPitch,
        pixelRatio: Math.min(2, window.devicePixelRatio || 1), maxPitch: 55, maxZoom: 19,
        minZoom: 8, renderWorldCopies: false, cooperativeGestures: true,
        attributionControl: false,
      });
      map.addControl(new maplibre.AttributionControl({compact: true}), 'bottom-right');
      loadingTimer = setTimeout(() => fallback('Vista 2D · base cartográfica indisponível'), 12_000);
      const currentMap = map;
      map.on('load', () => {
        if (map !== currentMap) return;
        try {
          addBuildings(map);
          addLayers(map);
          ready = true;
          updateLayers();
          currentMap.once('idle', () => {
            if (map !== currentMap) return;
            clearTimeout(loadingTimer);
            canvas?.remove();
            canvas = undefined;
            notice.hidden = true;
            host.style.visibility = 'visible';
            container.dataset.view = 'maplibre';
            addCartoRaster(currentMap);
          });
        } catch {
          fallback('Vista 2D · visualização 3D indisponível');
        }
      });
      map.on('webglcontextlost', () => fallback('Vista 2D · visualização 3D indisponível'));
      function items(event) {
        const {x, y} = event.point;
        return map.queryRenderedFeatures([[x - 7, y - 7], [x + 7, y + 7]], {
          layers: ['rastro-dots', 'rastro-routes', 'rastro-local', 'rastro-stops'],
        });
      }
      function describe(item) {
        const p = item.properties;
        const speed = p.speed >= 0 ? ` · ${p.speed.toFixed(1)} km/h` : '';
        if (item.layer.id === 'rastro-dots') {
          if (!p.planned) return `${p.line} · Ônibus ${p.id} · ${p.destination}${speed}`;
          const time = [Math.floor(p.departure / 3600) % 24, Math.floor(p.departure / 60) % 60]
            .map(n => String(n).padStart(2, '0')).join(':');
          return `${p.line} · ${p.destination} · ${p.zone} · Grade ${time} · ${Math.round(p.progress * 100)}%${speed}`;
        }
        if (item.layer.id === 'rastro-routes' || item.layer.id === 'rastro-local') {
          return `${p.line} · ${p.name} · Sentido ${p.destination} · ${p.zone} · ${p.length} km${speed}`;
        }
        return p.nome;
      }
      map.on('mousemove', event => {
        if (!ready) return;
        const item = items(event).find(result => result.layer.id !== 'rastro-stops');
        map.getCanvas().style.cursor = item ? 'pointer' : '';
        if (!item) {
          hoverPopup?.remove();
          return;
        }
        hoverPopup ??= new maplibre.Popup({closeButton: false, closeOnClick: false, offset: 12, className: 'rastro-tooltip'});
        hoverPopup.setLngLat(event.lngLat).setText(describe(item)).addTo(map);
      });
      map.getCanvas().addEventListener('pointerleave', () => hoverPopup?.remove());
      map.on('click', event => {
        if (!ready) return;
        const {x, y} = event.point;
        const hit = [[x - 9, y - 9], [x + 9, y + 9]];
        const bus = map.queryRenderedFeatures(hit, {layers: ['rastro-dots']})[0];
        if (bus) selectBus(bus.properties.id);
        else {
          const route = map.queryRenderedFeatures(hit, {layers: ['rastro-routes', 'rastro-local']})[0];
          const stop = map.queryRenderedFeatures(hit, {layers: ['rastro-stops']})[0];
          if (stop) {
            stopPopup?.remove();
            stopPopup = new maplibre.Popup({closeButton: true}).setLngLat(stop.geometry.coordinates)
              .setText(stop.properties.nome).addTo(map);
            stopPopup.getElement().classList.add('panel-reveal');
          } else if (route) {
            selectLine(route.properties.line);
            stopPopup?.remove();
            stopPopup = new maplibre.Popup({closeButton: true}).setLngLat(event.lngLat)
              .setText(describe(route)).addTo(map);
          }
        }
      });
    } catch {
      if (version !== attempt) return;
      if (!notice.isConnected) container.append(notice);
      fallback('Vista 2D · visualização 3D indisponível');
    }
  }

  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    if (onScreen) updateLayers();
  }) : null;
  observer?.observe(container);
  document.addEventListener('visibilitychange', () => updateLayers());
  if (reduceMotion.addEventListener) reduceMotion.addEventListener('change', start);
  else reduceMotion.addListener?.(start);
  fallback('Vista 2D · malha GTFS');
  start();

  return {
    signal,
    update(next) {
      latest = next;
      data = mapFeatures(next, preset);
      if (!next.line) {
        previousLine = '';
        pendingBounds = undefined;
      } else if (next.line !== previousLine) {
        pendingBounds = routeBounds(data.routes, next.line);
        if (pendingBounds) previousLine = next.line;
      }
      updateLayers();
    },
    updateFleet(buses, selected) {
      if (!latest || !ready || !onScreen || document.hidden) return;
      latest = {...latest, buses, selected};
      const moving = mapFeatures({geometry: {routes: []}, buses, selected}, preset);
      data = {...data, trails: moving.trails, markers: moving.markers};
      updateLayers(['trails', 'markers']);
    },
    zoom(by) {
      map?.setZoom(range(map.getZoom() + Math.log2(by) * 2, 8, 19));
      canvas?.zoom(by);
    },
    camera(key) {
      if (!VIEWS[key]) return;
      preset = key;
      pendingBounds = undefined;
      const {center, zoom, bounds} = VIEWS[key];
      const camera = {center, zoom, bearing: 0, pitch: requestedPitch};
      if (map && ready && !reduceMotion.matches) map.flyTo({...camera, duration: 850});
      else map?.jumpTo(camera);
      canvas?.fit(bounds);
      if (latest) data = mapFeatures(latest, preset);
      updateLayers();
    },
    reset() {
      requestedPitch = reduceMotion.matches ? 0 : CAMERA.pitch;
      this.camera('geral');
    },
    pitch(degrees) {
      requestedPitch = degrees;
      map?.setPitch(degrees);
    },
  };
}
