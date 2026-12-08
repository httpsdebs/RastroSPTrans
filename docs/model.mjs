const MINUTE = 60_000;
export const WINDOW = 3 * MINUTE;
const radians = degrees => degrees * Math.PI / 180;

export function zona(lat, lon) {
  const north = lat + 23.55;
  const east = (lon + 46.635) * 0.917;
  if (Math.hypot(north, east) < .036) return 'Centro';
  if (Math.abs(north) > Math.abs(east)) return north > 0 ? 'Norte' : 'Sul';
  return east > 0 ? 'Leste' : 'Oeste';
}

function km(a, b) {
  const arc = Math.sin(radians(b.lat - a.lat) / 2) ** 2
    + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(radians(b.lon - a.lon) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(arc, 1)));
}

export function track(snapshot, previous) {
  const cutoff = Date.parse(snapshot.coletado_em) - WINDOW;
  const newest = new Map();
  for (const bus of snapshot.onibus) {
    const time = Date.parse(bus.observado_em);
    if (!Number.isFinite(time) || !Number.isFinite(bus.lat) || !Number.isFinite(bus.lon)) continue;
    if (time <= Date.parse(newest.get(bus.id)?.observado_em)) continue;
    newest.set(bus.id, bus);
  }

  const result = new Map();
  for (const [id, bus] of newest) {
    const time = Date.parse(bus.observado_em);
    const last = previous.get(id);
    const local = last?.linha === bus.linha && last?.sentido === bus.sentido ? last.history : [];
    const points = [...local, ...(Array.isArray(bus.history) ? bus.history : []), {lat: bus.lat, lon: bus.lon, time}];
    const byTime = new Map();
    for (const point of points) {
      if (Number.isFinite(point.lat) && Number.isFinite(point.lon)
          && Number.isFinite(point.time) && point.time >= cutoff && point.time <= time) byTime.set(point.time, point);
    }
    const history = [...byTime.values()].sort((a, b) => a.time - b.time);
    let distance = 0;
    let hours = 0;
    let lastSpeed = null;
    for (let i = 1; i < history.length; i++) {
      const gap = history[i].time - history[i - 1].time;
      const displacement = km(history[i - 1], history[i]);
      if (gap < 5000 || gap > 90_000 || displacement * 3_600_000 / gap > 100) continue;
      distance += displacement;
      hours += gap / 3_600_000;
      if (i === history.length - 1) lastSpeed = displacement * 3_600_000 / gap;
    }
    const position = history.at(-1) ?? bus;
    result.set(id, {
      ...bus,
      lat: position.lat,
      lon: position.lon,
      observado_em: position.time ? new Date(position.time).toISOString() : bus.observado_em,
      zona: zona(position.lat, position.lon),
      velocidade: Number.isFinite(bus.velocidade) ? bus.velocidade : hours ? distance / hours : null,
      velocidade_instantanea: Number.isFinite(bus.velocidade_instantanea) ? bus.velocidade_instantanea : lastSpeed,
      history,
    });
  }
  return result;
}

export function summarize(buses) {
  const byLine = new Map();
  const speeds = [];
  for (const bus of buses) {
    byLine.set(bus.letreiro, (byLine.get(bus.letreiro) ?? 0) + 1);
    if (Number.isFinite(bus.velocidade)) speeds.push(bus.velocidade);
  }
  return {
    count: buses.length,
    byLine: [...byLine].sort(([a], [b]) => a.localeCompare(b, 'pt-BR', {numeric: true})),
    mean: speeds.length ? speeds.reduce((a, b) => a + b, 0) / speeds.length : null,
    size: speeds.length,
  };
}

function projectedProgress(point, points) {
  let distance = Infinity;
  let progress = 0;
  let traveled = 0;
  for (let i = 1; i < points.length; i++) {
    const [lon, lat] = points[i - 1];
    const dx = (points[i][0] - lon) * 102;
    const dy = (points[i][1] - lat) * 111;
    const length = Math.hypot(dx, dy);
    if (!length) continue;
    const x = (point.lon - lon) * 102;
    const y = (point.lat - lat) * 111;
    const ratio = Math.min(1, Math.max(0, (x * dx + y * dy) / length ** 2));
    const gap = Math.hypot(x - ratio * dx, y - ratio * dy);
    if (gap < distance) {
      distance = gap;
      progress = traveled + ratio * length;
    }
    traveled += length;
  }
  return {distance, progress};
}

export function estimateHeadway(tracks, routes, compareSchedule) {
  const byLine = new Map();
  const groups = new Map();
  for (const route of routes) {
    if (!byLine.has(route.linha)) byLine.set(route.linha, []);
    byLine.get(route.linha).push(route);
  }
  for (const bus of tracks.values()) {
    if (bus.history.length < 2 || !Number.isFinite(bus.velocidade)) continue;
    const options = [];
    for (const route of byLine.get(bus.letreiro) ?? []) {
      const first = projectedProgress(bus.history[0], route.points);
      const last = projectedProgress(bus.history.at(-1), route.points);
      const advanced = last.progress - first.progress;
      if (Math.max(first.distance, last.distance) <= .1 && advanced >= .01 && advanced <= 2.5) {
        options.push({route, progress: last.progress, bus});
      }
    }
    if (options.length !== 1) continue;
    const [{route}] = options;
    const key = `${bus.linha}/${bus.sentido}/${route.sentido}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(options[0]);
  }
  for (const group of groups.values()) {
    const speed = group.reduce((total, {bus}) => total + bus.velocidade, 0) / group.length;
    if (speed < 5 || group.length < 2) continue;
    group.sort((a, b) => a.progress - b.progress);
    for (let i = 0; i < group.length - 1; i++) {
      const {bus, progress, route} = group[i];
      const interval = (group[i + 1].progress - progress) / speed * 60;
      if (interval < .5 || interval > 90) continue;
      bus.headway = interval;
      if (compareSchedule && route.headway > 0) {
        const ratio = interval / route.headway;
        bus.regularidade = ratio < .75 ? 'Abaixo do intervalo planejado'
          : ratio > 1.25 ? 'Acima do intervalo planejado' : 'Próximo do intervalo planejado';
      }
    }
  }
}

const calendarClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium',
});
const pathDistances = new WeakMap();

function pointAt(route, fraction) {
  const points = route.points;
  let distances = pathDistances.get(points);
  if (!distances) {
    distances = [0];
    for (let i = 1; i < points.length; i++) {
      const [[x1, y1], [x2, y2]] = [points[i - 1], points[i]];
      distances.push(distances[i - 1] + Math.hypot((x2 - x1) * 102, (y2 - y1) * 111));
    }
    pathDistances.set(points, distances);
  }
  const target = fraction * distances.at(-1);
  let low = 1;
  let high = distances.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (distances[middle] < target) low = middle + 1;
    else high = middle;
  }
  const end = low;
  const ratio = (target - distances[end - 1]) / (distances[end] - distances[end - 1] || 1);
  const [a, b] = [points[end - 1], points[end]];
  return {lon: a[0] + (b[0] - a[0]) * ratio, lat: a[1] + (b[1] - a[1]) * ratio};
}

function calendarServices(calendar, date) {
  const weekday = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][date.getUTCDay()];
  const day = date.toISOString().slice(0, 10).replaceAll('-', '');
  const active = new Set((calendar.dias ?? [])
    .filter(row => row[weekday] === '1' && day >= row.start_date && day <= row.end_date)
    .map(row => row.service_id));
  for (const row of calendar.excecoes ?? []) {
    if (row.date !== day) continue;
    if (row.exception_type === '1') active.add(row.service_id);
    else if (row.exception_type === '2') active.delete(row.service_id);
  }
  return active;
}

export function projectSchedule(routes, calendar, now = new Date()) {
  if (!calendar) return [];
  const nowMs = now.getTime();
  const iso = now.toISOString();
  const [day, clock] = calendarClock.format(now).split(' ');
  const date = new Date(day + 'T00:00:00Z');
  const [h, m, s] = clock.split(':').map(Number);
  const seconds = 3600 * h + 60 * m + s;
  const days = [0, 1].map(offset => ({
    offset, active: calendarServices(calendar, new Date(date.getTime() - offset * 86_400_000)),
  }));
  const buses = [];
  for (const route of routes) {
    for (const {offset, active} of days) {
      const localTime = seconds + offset * 86_400;
      for (const [index, [service, duration, windows]] of (route.grade ?? []).entries()) {
        if (!active.has(service)) continue;
        for (const [start, end, interval] of windows) {
          const first = Math.max(0, Math.floor((localTime - duration - start) / interval) + 1);
          for (let dep = start + first * interval; dep < end && dep <= localTime; dep += interval) {
            const elapsed = localTime - dep;
            const progress = elapsed / duration;
            const position = pointAt(route, progress);
            const speed = route.extensao_km * 3600 / duration;
            const trail = Math.min(20, elapsed);
            buses.push({
              ...position, id: `GTFS ${route.linha}/${route.sentido}/${offset}/${index}/${dep}`,
              linha: route.linha, letreiro: route.linha, sentido: route.sentido, destino: route.destino,
              zona: route.zona, progress, partida: dep, corredores: route.corredores, projetado: true, observado_em: iso,
              velocidade: speed, velocidade_instantanea: null, headway: end - start === 1 ? null : interval / 60,
              history: [{...pointAt(route, (elapsed - trail) / duration), time: nowMs - trail * 1000},
                {...position, time: nowMs}],
            });
          }
        }
      }
    }
  }
  return buses;
}

export function interpolatedFleet(tracks, now = Date.now(), delay = 30_000) {
  const cursor = now - delay;
  return [...tracks.values()].map(bus => {
    const history = bus.history;
    if (history.length < 2) return bus;
    const end = history.findIndex(point => point.time >= cursor);
    if (end < 1) return end === 0 && history[0].time - cursor <= 30_000
      ? {...bus, lat: history[0].lat, lon: history[0].lon, history: []} : bus;
    const a = history[end - 1];
    const b = history[end];
    const duration = b.time - a.time;
    if (duration < 5000 || duration > 90_000 || km(a, b) * 3_600_000 / duration > 100) return bus;
    const ratio = (cursor - a.time) / duration;
    const lat = a.lat + ratio * (b.lat - a.lat);
    const lon = a.lon + ratio * (b.lon - a.lon);
    return {...bus, lat, lon, history: [...history.slice(0, end), {lat, lon, time: cursor}]};
  });
}
