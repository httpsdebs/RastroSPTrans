import assert from 'node:assert/strict';
import test from 'node:test';
import {projectSchedule, summarize, track} from '../docs/model.mjs';

test('o rastro publicado permanece disponível ao abrir o painel', () => {
  const time = Date.UTC(2026, 0, 1, 12);
  const timestamp = new Date(time).toISOString();
  const result = track({
    coletado_em: timestamp,
    onibus: [{id: '1', linha: '7', letreiro: '8000-10', sentido: 1, lat: -23.55, lon: -46.63,
      observado_em: timestamp, history: [{lat: -23.55, lon: -46.631, time: time - 20_000}]}],
  }, new Map());
  const summary = summarize([...result.values()]);
  assert.equal(summary.count, 1);
  assert.equal(summary.size, 1);
  assert.ok(summary.mean > 0);
  assert.equal(result.get('1').history.length, 2);
});

test('timestamps repetidos, saltos de GPS e mudança de sentido não acrescentam velocidade indevida', () => {
  const start = Date.UTC(2026, 0, 1, 12);
  const get = (offset, lon, sentido = 1) => {
    const timestamp = new Date(start + offset).toISOString();
    return {
      coletado_em: timestamp,
      onibus: [{id: '1', linha: '1', letreiro: '8000-10', lat: -23.55, lon, sentido, observado_em: timestamp}],
    };
  };
  const first = get(0, -46.63);
  let result = track(first, new Map());
  result = track(first, result);
  assert.equal(result.get('1').history.length, 1);
  result = track(get(20_000, -46.52), result);
  assert.equal(result.get('1').velocidade, null);
  result = track(get(40_000, -46.519, 2), result);
  assert.equal(result.get('1').history.length, 1);
  assert.equal(result.get('1').velocidade, null);
});

test('a grade usa dia de serviço e duração para projetar uma viagem sem prefixo', () => {
  const routes = [{linha: '4310-10', sentido: '0', extensao_km: 10,
    points: [[-46.6, -23.55], [-46.5, -23.55]], grade: [['U', 1800, [[28800, 30600, 1200]]]]}];
  const calendar = {dias: [{service_id: 'U', tuesday: '1', start_date: '20261201', end_date: '20261201'}]};
  const result = projectSchedule(routes, calendar, new Date('2026-12-01T11:15:00Z'));
  assert.equal(result.length, 1);
  assert.equal(result[0].projetado, true);
  assert.equal(result[0].velocidade, 20);
  assert.equal(result[0].headway, 20);
  assert.ok(Math.abs(result[0].lon + 46.55) < 0.00001);
  assert.deepEqual(projectSchedule(routes, calendar, new Date('2026-12-02T11:15:00Z')), []);
});
