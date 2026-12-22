import {track, summarize, estimateHeadway, projectSchedule, interpolatedFleet} from './model.mjs';
import {makeMap} from './map.mjs';

const $ = id => document.getElementById(id);
const view = makeMap($('map'), selectBus, selectLine);
const timeFormat = new Intl.DateTimeFormat('pt-BR', {timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit'});
const numberFormat = new Intl.NumberFormat('pt-BR', {maximumFractionDigits: 1});
const collator = new Intl.Collator('pt-BR', {numeric: true});
const speed = value => Number.isFinite(value) ? `${numberFormat.format(value)} km/h` : '—';
const time = value => timeFormat.format(new Date(value));
const direction = bus => [bus.sentido !== '' && bus.sentido != null ? `Sentido ${bus.sentido}` : 'Sentido indisponível', bus.destino].filter(Boolean).join(' · ');
let labels = new Map();
let searchIndex = new Map();
let routeIndex = new Map();
let matchSet = null;
let gradeRequest;
let gradeVersion;
const motion = matchMedia('(prefers-reduced-motion: reduce)');
let paused = motion.matches;
let rate = 1;
let frozenGPS;
let dashboardUsesGrade;
let cityAnchor = Date.now();
let wallAnchor = cityAnchor;
const cityNow = () => paused ? cityAnchor : cityAnchor + (Date.now() - wallAnchor) * rate;
const clockFormat = new Intl.DateTimeFormat('pt-BR', {timeZone: 'America/Sao_Paulo', timeStyle: 'medium'});
let tracks = new Map();
let geographic = {routes: [], paradas: {}};
let corridorStops = new Map();
let receivedFromWorker = false;
const serviceClock = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short'});
const proxy = document.querySelector('meta[name="rastro-worker"]')?.content.trim()
  || (location.hostname.endsWith('.workers.dev') ? './api/posicoes' : '');
const corridors = [
  ['radial', 'Radial Leste'], ['aricanduva', 'Av. Aricanduva'], ['sapopemba', 'Av. Sapopemba'],
  ['celso', 'Av. Celso Garcia'], ['marechal', 'Av. Marechal Tito'], ['jacu', 'Jacu-Pêssego'],
  ['ragueb', 'Av. Ragueb Chohfi'], ['salim', 'Salim Farah Maluf'], ['paulista', 'Av. Paulista'],
  ['santoamaro', 'Av. Santo Amaro'], ['reboucas', 'Av. Rebouças'], ['riobranco', 'Av. Rio Branco'],
  ['inajar', 'Inajar de Souza'], ['vinteetres', 'Av. 23 de Maio'],
];
const regionTitles = {
  geral: ['São Paulo', ' em rede.'],
  leste: ['Zona Leste', ' em rede.'],
  radial: ['Radial Leste & Centro', ''],
  sul: ['Eixo Paulista / Sul', ''],
};
let activeRegion = 'leste';
let selected;
const plannedMode = () => !received || Date.now() - Date.parse(received) > (receivedFromWorker ? 90_000 : 1_200_000);
let received;
let sort = {key: 'letreiro', direction: 1};
let pending = false;
let visible = [];
let page = 0;
const pageSize = 100;

function add(parent, tag, content) {
  const child = document.createElement(tag);
  child.textContent = content;
  parent.append(child);
  return child;
}

function setStatus(status) {
  $('status').dataset.mode = status;
  if (plannedMode() && geographic.gtfs?.calendario) {
    $('status').textContent = 'Grade GTFS SPTrans · Ativa';
    $('notice').textContent = 'Projeção da grade · posições e velocidades estimadas, sem sinal GPS.';
    return;
  }
  $('status').textContent = received ? `Última coleta · ${time(received)}` : geographic.routes.length ? 'Malha GTFS SPTrans · Zona Leste & Capital' : 'Malha GTFS indisponível';
  $('notice').textContent = {
    live: 'Fonte: SPTrans Olho Vivo.',
    stale: 'Coleta atrasada. Exibindo as últimas posições disponíveis.',
    empty: geographic.routes.length
      ? `${labels.size.toLocaleString('pt-BR')} linhas · ${Object.keys(geographic.paradas).length.toLocaleString('pt-BR')} paradas. Posições GPS aguardam coleta do Olho Vivo.`
      : 'Não foi possível abrir os dados locais. Verifique docs/data/frota_sp.json no servidor.',
  }[status];
}

function highlight(corridor=false) {
  const line=$('linha').value || visible.find(bus=>bus.id===selected)?.letreiro;
  const panel=$('stops');
  const route=routeIndex.get(line)?.find(item=>item.paradas?.length && matchRoute(item));
  const stops=(route?.paradas ?? []).map(id=>geographic.paradas[id]?.nome).filter(Boolean);
  panel.hidden=!stops.length;
  panel.open=false;
  $('stop-label').textContent=[route?.destino,stops.length+' paradas'].filter(Boolean).join(' · ');
  const items=document.createDocumentFragment();
  for(const stop of stops) add(items,'li',stop);
  $('stop-names').replaceChildren(items);
  if (motion.matches || document.hidden) return;
  view.signal(corridor);
  document.querySelectorAll('.metrics > div').forEach((card,i)=>{
    card.getAnimations().forEach(a=>a.cancel());
    card.animate([0,-10,5,-2.5,1,0].map(y=>({transform:'translateY('+y+'px)'})),
      {duration:650,delay:i*50,easing:'ease-out'});
  });
  $('detail').animate([{clipPath:'inset(0 100% 0 0)'},{clipPath:'inset(0)'}],{duration:480,easing:'ease-out'});
}

function selectLine(id) {
  if (!labels.has(id)) return;
  if ($('line-search')) $('line-search').value = '';
  updateLineOptions();
  if (![...$('linha').options].some(option => option.value === id)) $('linha').append(new Option(`${id} · ${labels.get(id)}`, id));
  $('linha').value = id;
  if (tracks.get(selected)?.letreiro !== id) selected = undefined;
  page = 0;
  render();
  highlight();
}

function selectBus(id) {
  selected = id;
  const drawer = $('drawer-toggle');
  if (drawer?.getAttribute('aria-expanded') === 'false') drawer.click();
  for (const button of $('rows').querySelectorAll('button[data-bus]')) {
    button.setAttribute('aria-pressed', String(button.dataset.bus === id));
    button.closest('tr').toggleAttribute('data-selected', button.dataset.bus === id);
  }
  renderSelection();
  highlight();
}

function matchRoute(route) {
  const zone = $('zona').value;
  const corridor = $('corridor').value;
  const type = $('route-type').value;
  return (!zone || route.zona === zone) && (!corridor || route.corredores?.includes(corridor))
    && (!type || route.tipo === type);
}

function filteredRoutes() {
  const line = $('linha').value;
  return geographic.routes.filter(route => matches(route.linha) && (!line || route.linha === line) && matchRoute(route));
}

function displayedFleet(routes = filteredRoutes()) {
  if (plannedMode() && geographic.gtfs?.calendario) {
    return projectSchedule(routes, geographic.gtfs.calendario, new Date(cityNow()));
  }
  const line = $('linha').value;
  const filtered = $('zona').value || $('corridor').value || $('route-type').value;
  return (frozenGPS ?? interpolatedFleet(tracks, cityNow())).filter(bus => (!line || bus.letreiro === line) && matches(bus.letreiro)
    && (!filtered || routeIndex.get(bus.letreiro)?.some(matchRoute)));
}

function updateMap(buses) {
  const line = $('linha').value;
  view.update({geometry: {...geographic, routes: filteredRoutes()}, buses, selected, line, forceLocal: Boolean(line || matchSet || $('corridor').value || $('zona').value || $('route-type').value)});
}

function renderSelection() {
  const bus = visible.find(record => record.id === selected);
  updateMap(visible);
  $('detail').replaceChildren();
  $('map-selection').hidden = !bus;
  if (!bus) {
    const line = $('linha').value;
    if (!line) {
      $('detail').textContent = 'Selecione uma linha no mapa ou um ônibus na tabela.';
      return;
    }
    add($('detail'), 'strong', [line, labels.get(line)].filter(Boolean).join(' · '));
    const schedules = geographic.routes.filter(route => route.linha === line
      && (route.partidas?.length || route.frequencias?.length));
    if (!routeIndex.has(line)) add($('detail'), 'div', 'O catálogo GTFS registra esta linha sem itinerário disponível.');
    else if (!schedules.length) add($('detail'), 'div', 'Sem horários programados no recorte.');
    for (const route of schedules) {
      const label = route.destino || 'Itinerário programado';
      if (route.partidas?.length) {
        const first = route.partidas[0].slice(0, 5);
        const last = route.partidas.at(-1).slice(0, 5);
        add($('detail'), 'div', `${label} · ${route.partidas.length} partidas GTFS · ${first}–${last}`);
      } else {
        add($('detail'), 'div', `${label} · intervalos programados no GTFS`);
      }
      for (const faixa of route.frequencias ?? []) {
        add($('detail'), 'div', `${faixa.inicio.slice(0, 5)}–${faixa.fim.slice(0, 5)} · a cada ${minutes(faixa.headway)}`);
      }
    }
    return;
  }
  if (bus.projetado) {
    $('map-selection').textContent = `${bus.letreiro} · Posição projetada pela grade`;
    add($('detail'), 'strong', [bus.letreiro, labels.get(bus.letreiro)].filter(Boolean).join(' · '));
    add($('detail'), 'div', `${direction(bus)} · Viagem programada`);
    const departure = [Math.floor(bus.partida / 3600) % 24, Math.floor(bus.partida / 60) % 60]
      .map(n => String(n).padStart(2, '0')).join(':');
    add($('detail'), 'div', `Partida ${departure} · ${Math.round(bus.progress * 100)}% do trajeto · Zona ${bus.zona}`);
    add($('detail'), 'div', `Velocidade pela grade · ${speed(bus.velocidade)}`);
    return;
  }
  $('map-selection').textContent = `${bus.letreiro} · ${direction(bus)} · ${time(bus.observado_em)}`;
  add($('detail'), 'strong', `${bus.letreiro} · Ônibus ${bus.id}`);
  if (labels.get(bus.letreiro)) add($('detail'), 'div', labels.get(bus.letreiro));
  add($('detail'), 'div', direction(bus));
  add($('detail'), 'div', `Última posição · ${time(bus.observado_em)}`);
  add($('detail'), 'div', `Velocidade do último trecho · ${speed(bus.velocidade_instantanea ?? null)}`);
  add($('detail'), 'div', `Regularidade · ${bus.regularidade ?? 'Dados insuficientes'}`);
}

function normalize(value) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase();
}

function matches(line) {
  return !matchSet || matchSet.has(line);
}

function updateLineOptions() {
  const current = $('linha').value;
  const query = normalize($('line-search').value);
  matchSet = query ? new Set([...searchIndex].filter(([, text]) => text.includes(query)).map(([id]) => id)) : null;
  const lines = [...(matchSet ?? searchIndex.keys())].slice(0, 100);
  if (current && matches(current) && labels.has(current) && !lines.includes(current)) lines.push(current);
  const all = new Option(lines.length || !query ? 'Todas as linhas' : 'Nenhuma linha encontrada', '');
  $('linha').replaceChildren(all, ...lines.map(line => new Option([line, labels.get(line)].filter(Boolean).join(' · '), line)));
  $('linha').value = lines.includes(current) ? current : '';
}

const minutes = value => Number.isFinite(value) ? `${numberFormat.format(value)} min` : '—';
function average(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? valid.reduce((total, value) => total + value, 0) / valid.length : null;
}

function renderAnalytics(line, selectedZone, routes) {
  const planned = new Map();
  for (const route of routes) {
    if (Number.isFinite(route.headway)) planned.set(`${route.linha}/${route.sentido ?? ''}`, route.headway);
  }
  const estimated = average(visible.map(bus => bus.headway));
  const scheduled = average([...planned.values()]);
  $('headway').textContent = minutes(estimated ?? scheduled);
  const note = $('headway-note');
  if (note) note.textContent = estimated !== null ? plannedMode() ? 'Grade na faixa atual' : 'Intervalo estimado por GPS' : scheduled !== null ? 'Intervalo programado · GTFS' : 'Intervalo indisponível';

  const zones = $('zones');
  zones.replaceChildren();
  const ranking = corridors.map(([key, name]) => {
    const speeds = [];
    for (const bus of visible) {
      if (!Number.isFinite(bus.velocidade)) continue;
      if (bus.projetado) {
        if (bus.corredores?.includes(key)) speeds.push(bus.velocidade);
        continue;
      }
      const stops = corridorStops.get(bus.letreiro)?.get(key) ?? [];
      if (stops.some(([lon, lat]) => Math.hypot((bus.lon - lon) * 102, (bus.lat - lat) * 111) <= .15)) {
        speeds.push(bus.velocidade);
      }
    }
    return {key, name, mean: average(speeds)};
  }).sort((a, b) => (b.mean ?? -1) - (a.mean ?? -1));
  for (const {key, name, mean} of ranking.slice(0, 8)) {
    const row = add(zones, 'button', '');
    row.type='button';
    row.setAttribute('aria-label','Selecionar corredor '+name);
    row.addEventListener('click',()=>{
      $('linha').value='';
      $('line-search').value='';
      updateLineOptions();
      $('corridor').value=key;
      $('corridor').dispatchEvent(new Event('change'));
    });
    row.className = 'zone-row';
    add(row, 'span', name);
    const flow = mean < 14 ? 'Lento' : mean <= 22 ? 'Moderado' : 'Livre';
    const bar = add(row, 'span', '');
    bar.className = 'corridor-bar';
    bar.style.setProperty('--fill', `${Math.min(100, (mean ?? 0) / 45 * 100)}%`);
    bar.dataset.flow = flow;
    add(row, 'strong', mean === null ? 'Sem viagens' : speed(mean));
  }

  const profile = $('profile');
  profile.replaceChildren();
  const grouped = new Map();
  for (const bus of visible) {
    if (!grouped.has(bus.letreiro)) grouped.set(bus.letreiro, []);
    grouped.get(bus.letreiro).push(bus);
  }
  const ids = [...new Set([...routes.map(route => route.linha), ...grouped.keys()])];
  const featured = ids.sort((a, b) => (grouped.get(b)?.length ?? 0) - (grouped.get(a)?.length ?? 0)).slice(0, 8);
  if (!featured.length) add(profile, 'p', 'Sem dados para este filtro.');
  for (const id of featured) {
    const buses = grouped.get(id) ?? [];
    const mean = average(buses.map(bus => bus.velocidade));
    const interval = average(buses.map(bus => bus.headway));
    const programado = selectedZone ? null : average([...planned].filter(([key]) => key.startsWith(id + '/')).map(([, value]) => value));
    const row = add(profile, 'div', '');
    row.className = 'profile-row';
    const button = add(row, 'button', id);
    button.type = 'button';
    button.setAttribute('aria-label', `Filtrar linha ${id}`);
    button.addEventListener('click', () => selectLine(id));
    const bars = add(row, 'span', '');
    bars.className = 'profile-bars';
    bars.setAttribute('aria-hidden', 'true');
    const speedBar = add(bars, 'span', '');
    speedBar.className = 'profile-bar';
    speedBar.style.setProperty('--fill', `${Math.min(100, (mean ?? 0) / 60 * 100)}%`);
    const intervalBar = add(bars, 'span', '');
    intervalBar.className = 'profile-bar interval';
    intervalBar.style.setProperty('--fill', `${Math.min(100, (interval ?? programado ?? 0) / 30 * 100)}%`);
    add(row, 'span', `${speed(mean)} · ${minutes(interval ?? programado)}${interval === null && programado !== null ? ' GTFS' : ''}`);
  }
}

function updateTitle() {
  const line = $('linha').value || (matchSet?.size === 1 ? [...matchSet][0] : '');
  const corridor = corridors.find(([key]) => key === $('corridor').value)?.[1];
  const zone = $('zona').value;
  let [name, accent] = regionTitles[activeRegion];
  if (line) [name, accent] = ['Linha ' + line, ''];
  else if (corridor) [name, accent] = [corridor, ''];
  else if (zone) {
    name = zone === 'Centro' || zone === 'Inter-regional' ? zone : 'Zona ' + zone;
    accent = ' em rede.';
  }
  $('map-title-name').textContent = name;
  $('map-title-accent').textContent = accent;
}

function render() {
  updateTitle();
  const line = $('linha').value;
  const zone = $('zona').value;
  const projected = plannedMode() && geographic.gtfs?.calendario;
  dashboardUsesGrade = plannedMode();
  const routes = filteredRoutes();
  visible = displayedFleet(routes);
  const length = routes.reduce((sum, route) => sum + (route.extensao_km ?? 0), 0);
  $('network-length').textContent = `${numberFormat.format(length)} km`;
  $('fleet-label').textContent = projected ? 'Viagens previstas em curso' : 'Ônibus monitorados';
  $('speed-label').textContent = projected ? 'Velocidade pela grade' : 'Velocidade média';
  renderAnalytics(line, zone, routes);
  const summary = summarize(visible);
  $('count').textContent = received || projected ? numberFormat.format(summary.count) : '—';
  $('summary').textContent = projected ? `${numberFormat.format(summary.count)} viagens da grade` : received ? `${numberFormat.format(summary.count)} ônibus no recorte` : '';
  $('mean').textContent = speed(summary.mean);
  $('sample-size').textContent = String(summary.size);
  $('line-counts').textContent = summary.byLine.length
    ? summary.byLine.map(([id, count]) => `${id}: ${count}`).join(' · ') : 'Nenhum ônibus neste recorte.';

  const active = document.activeElement?.dataset.bus;
  const sorted = [...visible].sort((a, b) => {
    const x = a[sort.key], y = b[sort.key];
    if (x === y) return collator.compare(String(a.id), String(b.id));
    if (x === null) return 1;
    if (y === null) return -1;
    return sort.direction * (typeof x === 'number' ? x - y : collator.compare(String(x), String(y)));
  });
  const rows = document.createDocumentFragment();
  if (!sorted.length) {
    const row = add(rows, 'tr', '');
    row.setAttribute('role', 'row');
    const message = projected ? 'Nenhuma viagem programada em curso neste recorte.' : received ? 'Nenhum ônibus neste recorte.' : 'Nenhuma coleta de posições disponível.';
    const cell = add(row, 'td', message);
    cell.setAttribute('role', 'cell');
    cell.colSpan = 6;
  }
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  page = Math.min(page, pages - 1);
  $('pagination').hidden = pages === 1;
  $('page-info').textContent = `Página ${page + 1} de ${pages}`;
  $('previous').disabled = page === 0;
  $('next').disabled = page === pages - 1;
  let restore;
  for (const bus of sorted.slice(page * pageSize, (page + 1) * pageSize)) {
    const row = add(rows, 'tr', '');
    row.setAttribute('role', 'row');
    row.toggleAttribute('data-selected', bus.id === selected);
    const button = add(add(row, 'td', ''), 'button', bus.projetado ? `Viagem ${bus.letreiro}` : bus.id);
    button.type = 'button';
    button.dataset.bus = bus.id;
    button.setAttribute('aria-label', bus.projetado ? `Viagem programada ${bus.letreiro}` : `Ônibus ${bus.id}`);
    button.setAttribute('aria-pressed', String(bus.id === selected));
    if (bus.id === active) restore = button;
    button.closest('td').dataset.label = 'Ônibus';
    button.closest('td').setAttribute('role', 'cell');
    const cells = [['Linha', bus.letreiro], ['Sentido', direction(bus)], ['Zona', bus.zona],
      ['Última posição', bus.projetado ? 'Projeção GTFS' : time(bus.observado_em)], ['Velocidade', speed(bus.velocidade)]];
    for (const [label, content] of cells) {
      const cell = add(row, 'td', content);
      cell.dataset.label = label;
      cell.setAttribute('role', 'cell');
    }
  }
  $('rows').replaceChildren(rows);
  restore?.focus({preventScroll: true});
  $('terrain').textContent = geographic.routes.length ? 'Traçados GTFS SPTrans' : 'Traçados GTFS indisponíveis';
  $('credits').textContent = 'Fontes · SPTrans Olho Vivo e GTFS da SPTrans';
  renderSelection();
}

async function fetchData(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, {cache: 'no-cache', signal: controller.signal});
    if (!response.ok) throw new Error('Dados indisponíveis');
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

function loadNetwork(data) {
  if (geographic.gtfs?.sha256 && geographic.gtfs.sha256 === data.gtfs?.sha256) {
    geographic.publishedTelemetry = data.telemetria;
    return;
  }
  geographic = {routes: data.routes, paradas: data.paradas ?? {}, gtfs: data.gtfs, publishedTelemetry: data.telemetria};
  corridorStops = new Map();
  routeIndex = new Map();
  labels = new Map();
  searchIndex = new Map();
  for (const route of data.routes) {
    if (!routeIndex.has(route.linha)) routeIndex.set(route.linha, []);
    routeIndex.get(route.linha).push(route);
    labels.set(route.linha, route.nome || route.linha);
    searchIndex.set(route.linha, normalize(`${searchIndex.get(route.linha) ?? route.linha} ${route.nome} ${route.destino ?? ''}`));
    if (!corridorStops.has(route.linha)) corridorStops.set(route.linha, new Map());
    const byCorridor = corridorStops.get(route.linha);
    for (const id of route.paradas ?? []) {
      const stop = geographic.paradas[id];
      for (const key of stop?.corredores ?? []) {
        if (!byCorridor.has(key)) byCorridor.set(key, []);
        byCorridor.get(key).push(stop.coordinates);
      }
    }
  }
  for (const [line, name] of Object.entries(data.gtfs?.catalogo_sem_trajeto ?? {})) {
    labels.set(line, name);
    searchIndex.set(line, normalize(`${line} ${name}`));
  }
}

function applyFleet(data, worker) {
  const timestamp = Date.parse(data?.coletado_em);
  if (!Number.isFinite(timestamp) || !Array.isArray(data?.onibus)) return;
  if (received && timestamp <= Date.parse(received)) return;
  tracks = track(data, tracks);
  if (worker) {
    const [day, hour] = serviceClock.format(new Date(timestamp)).split(' ');
    const gtfs = geographic.gtfs;
    const compare = day === gtfs?.data_servico && hour >= gtfs.janela?.[0] && hour < gtfs.janela?.[1];
    estimateHeadway(tracks, geographic.routes, compare);
  }
  received = data.coletado_em;
  receivedFromWorker = worker;
}

function loadGrade() {
  const meta = geographic.gtfs;
  if (!meta?.grade || !/^grade-[a-f0-9]{12}\.json$/.test(meta.grade) || gradeVersion === meta.sha256 || gradeRequest) return;
  gradeRequest = fetchData(`./data/${meta.grade}`).then(data => {
    if (data.sha256 !== meta.sha256 || geographic.gtfs !== meta) return;
    for (const route of geographic.routes) {
      route.grade = (data.grade[`${route.linha}/${route.sentido}`] ?? []).map(([service, duration, sequence]) => {
        const windows = [];
        for (let i = 0; i < sequence.length; i += 3) windows.push(sequence.slice(i, i + 3));
        return [service, duration, windows];
      });
    }
    meta.calendario = data.calendario;
    gradeVersion = meta.sha256;
    updateDashboard();
  }).catch(() => {}).finally(() => { gradeRequest = null; });
}

function updateDashboard() {
  const limit = receivedFromWorker ? 90_000 : 20 * 60_000;
  setStatus(received ? Date.now() - Date.parse(received) > limit ? 'stale' : 'live' : 'empty');
  for (const bus of tracks.values()) {
    if (labels.has(bus.letreiro)) continue;
    labels.set(bus.letreiro, bus.destino ?? '');
    searchIndex.set(bus.letreiro, normalize(`${bus.letreiro} ${bus.destino ?? ''}`));
  }
  if (!plannedMode() && rate !== 1) setPlayback(1);
  $('playback').disabled = !plannedMode();
  updateLineOptions();
  render();
}

async function refresh() {
  if (pending || document.hidden) return;
  pending = true;
  try {
    const local = fetchData('./data/frota_sp.json').then(data => {
      if (Array.isArray(data?.routes)) loadNetwork(data);
      applyFleet(data, false);
    }, () => {});
    const telemetry = proxy ? fetchData(proxy).catch(() => null) : null;
    await local;
    updateDashboard();
    loadGrade();
    if (geographic.publishedTelemetry) {
      fetchData('./data/telemetria.json').then(data => {
        applyFleet(data, false);
        updateDashboard();
      }).catch(() => {});
    }
    if (telemetry) {
      applyFleet(await telemetry, true);
      updateDashboard();
    }
  } finally {
    pending = false;
  }
}

for (const [key, name] of corridors) $('corridor').append(new Option(name, key));
for (const id of ['linha', 'zona', 'corridor', 'route-type']) {
  $(id).addEventListener('change', () => {
    selected=undefined;
    page = 0;
    render();
    highlight(!$('linha').value && Boolean($('corridor').value));
  });
}
$('previous').addEventListener('click', () => { page--; render(); });
$('next').addEventListener('click', () => { page++; render(); });
$('rows').addEventListener('click', event => {
  const button = event.target.closest('button[data-bus]');
  if (button) selectBus(button.dataset.bus);
});
for (const button of document.querySelectorAll('[data-sort]')) {
  button.addEventListener('click', () => {
    const key = button.dataset.sort;
    page = 0;
    sort = {key, direction: sort.key === key ? -sort.direction : 1};
    document.querySelector('th[aria-sort]')?.removeAttribute('aria-sort');
    button.closest('th').setAttribute('aria-sort', sort.direction === 1 ? 'ascending' : 'descending');
    render();
  });
}
$('zoom-in').addEventListener('click', () => view.zoom(1.25));
$('zoom-out').addEventListener('click', () => view.zoom(.8));
function setCamera(pitch) {
  view.pitch(pitch);
  $('camera-2d')?.setAttribute('aria-pressed', String(pitch === 0));
  $('camera-3d')?.setAttribute('aria-pressed', String(pitch !== 0));
}
const initialPitch = () => matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 48;
$('reset').addEventListener('click', () => { view.reset(); setCamera(initialPitch()); });
$('camera-2d')?.addEventListener('click', () => setCamera(0));
$('camera-3d')?.addEventListener('click', () => setCamera(48));
setCamera(initialPitch());
$('line-search')?.addEventListener('input', () => {
  page = 0;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { updateLineOptions(); render(); $('stops').hidden=true; }, 75);
});
let searchTimer;
const cameraButtons = [...document.querySelectorAll('[data-camera]')];
function chooseCamera(key) {
  activeRegion = key;
  updateTitle();
  view.camera(key);
  for (const button of cameraButtons) button.setAttribute('aria-pressed', String(button.dataset.camera === key));
}
for (const button of cameraButtons) button.addEventListener('click', () => chooseCamera(button.dataset.camera));
$('reset').addEventListener('click', () => chooseCamera('geral'));
const refreshEvery = proxy ? 30_000 : 60_000;
let timer = setInterval(refresh, refreshEvery);
document.addEventListener('visibilitychange', () => {
  clearInterval(timer);
  if (document.hidden) return;
  refresh();
  timer = setInterval(refresh, refreshEvery);
});
refresh();

function updateClock() {
  $('operational-clock').textContent = clockFormat.format(new Date(cityNow()));
}

function setPlayback(next) {
  rate = next;
  cityAnchor = Date.now();
  wallAnchor = cityAnchor;
  $('playback').textContent = next === 10 ? '10× Fluxo acelerado' : '1× Ao vivo';
  $('playback').setAttribute('aria-pressed', String(next === 10));
  updateClock();
}

function updatePause() {
  $('movement').textContent = paused ? 'Retomar' : 'Pausar';
  $('movement').setAttribute('aria-pressed', String(paused));
}
$('movement').addEventListener('click', () => {
  cityAnchor = cityNow();
  wallAnchor = Date.now();
  paused = !paused;
  frozenGPS = paused && !plannedMode() ? interpolatedFleet(tracks, cityAnchor) : undefined;
  if (!paused && rate === 1) cityAnchor = wallAnchor;
  updatePause();
  updateClock();
});
$('playback').addEventListener('click', () => {
  if (!plannedMode()) return;
  setPlayback(rate === 1 ? 10 : 1);
  render();
});
updatePause();
updateClock();

let stageVisible = true;
if (typeof IntersectionObserver === 'function') {
  new IntersectionObserver(([entry]) => { stageVisible = entry.isIntersecting; }).observe($('map'));
}
let tick = 0;
function advanceFleet() {
  if (paused || document.hidden) return;
  updateClock();
  if (!stageVisible) return;
  if (dashboardUsesGrade !== plannedMode()) updateDashboard();
  visible = displayedFleet();
  view.updateFleet(visible, selected);
  if (++tick % 10 === 0) render();
}
let fleetTimer;
function syncFleet(){
  clearInterval(fleetTimer);
  if (!document.hidden) fleetTimer=setInterval(advanceFleet,1000);
}
document.addEventListener('visibilitychange',syncFleet);
syncFleet();
