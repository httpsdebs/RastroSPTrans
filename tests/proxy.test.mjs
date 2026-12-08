import assert from "node:assert/strict";
import { test } from "node:test";
import { criarWorker } from "../worker/index.mjs";

const BASE = "https://rastro.example/api/posicoes";
const SPTRANS_TOKEN = "segredo-simulado=+";
const agora = "2026-12-01T16:30:10.000Z";

function preparar() {
  const chamadas = [];
  const valores = new Map();
  let instante = Date.parse(agora);
  const cache = {
    async match(chave) {
      const entrada = valores.get(chave.url);
      if (entrada && entrada.expira > instante) return entrada.resposta.clone();
    },
    async put(chave, resposta) {
      assert.equal(resposta.headers.get("Cache-Control"), "public, max-age=20");
      valores.set(chave.url, { resposta, expira: instante + 20_000 });
    },
  };
  const worker = criarWorker({
    obterCache: () => cache,
    relogio: () => new Date(instante),
    async requisitar(url, opcoes) {
      chamadas.push({ url: String(url), opcoes });
      if (opcoes.method === "POST") {
        const resposta = Response.json(true);
        resposta.headers.append("Set-Cookie", "apiCredentials=simulada; Path=/; HttpOnly");
        resposta.headers.append("Set-Cookie", "sessao=extra; Expires=Wed, 09 Jun 2027 10:18:14 GMT");
        return resposta;
      }
      return Response.json({
        l: [
          { c: "5015-10", cl: 33887, sl: 2, lt0: "Metrô Jabaquara", vs: [
            { p: 68021, ta: "2026-12-01T16:30:01Z", py: -23.6787, px: -46.6567 },
            { p: 68021, ta: "2026-12-01T16:29:00Z", py: -23.675, px: -46.658 },
            { p: "00601", ta: "2026-12-01T13:30:00-03:00", py: -23.67, px: -46.65 },
            { p: 99999, ta: "inválida", py: -23, px: -46 },
            { p: 77777, ta: "2026-12-01T16:30:00Z", py: 0, px: 0 },
          ] },
        ],
      });
    },
  });
  return {
    chamadas,
    avanca(ms) { instante += ms; },
    fetch: (sufixo = "") => worker.fetch(new Request(BASE + sufixo), { SPTRANS_TOKEN }),
  };
}

test("autentica por HTTPS com o segredo e guarda cookies no servidor", async () => {
  const { fetch, chamadas } = preparar();
  const resposta = await fetch();
  assert.equal(resposta.status, 200);
  assert.equal(resposta.headers.get("Set-Cookie"), null);
  assert.equal(resposta.headers.get("Cache-Control"), "no-store");
  assert.equal(chamadas.length, 2);
  const login = new URL(chamadas[0].url);
  assert.equal(login.origin, "https://api.olhovivo.sptrans.com.br");
  assert.equal(login.pathname, "/v2.1/Login/Autenticar");
  assert.equal(login.searchParams.get("token"), SPTRANS_TOKEN);
  assert.equal(chamadas[0].opcoes.method, "POST");
  assert.ok(chamadas.every(({ opcoes }) => opcoes.redirect === "error"));
  assert.equal(chamadas[1].url, "https://api.olhovivo.sptrans.com.br/v2.1/Posicao");
  assert.equal(chamadas[1].opcoes.headers.Cookie, "apiCredentials=simulada; sessao=extra");
  assert.deepEqual(await resposta.json(), {
    coletado_em: agora,
    onibus: [
      {
        id: "68021", linha: "33887", letreiro: "5015-10", sentido: 2, destino: "Metrô Jabaquara",
        lat: -23.6787, lon: -46.6567, observado_em: "2026-12-01T16:30:01.000Z",
      },
      {
        id: "00601", linha: "33887", letreiro: "5015-10", sentido: 2, destino: "Metrô Jabaquara",
        lat: -23.67, lon: -46.65, observado_em: "2026-12-01T16:30:00.000Z",
      },
    ],
  });
});

test("consulta o upstream de novo ao vencer 20 segundos de cache", async () => {
  const { fetch, chamadas, avanca } = preparar();
  assert.equal((await (await fetch()).json()).coletado_em, agora);
  avanca(19_000);
  assert.equal((await (await fetch("?zona=sul")).json()).coletado_em, agora);
  assert.equal(chamadas.length, 2);
  avanca(1200);
  assert.notEqual((await (await fetch()).json()).coletado_em, agora);
  assert.equal(chamadas.length, 4);
});

test("não consulta a SPTrans sem segredo ou com rota ou método inválido", async () => {
  const worker = criarWorker({
    requisitar() { assert.fail("Não deveria consultar a SPTrans"); },
  });
  assert.equal((await worker.fetch(new Request(BASE), {})).status, 503);
  assert.equal((await worker.fetch(new Request(BASE, { method: "POST" }), { SPTRANS_TOKEN })).status, 405);
  assert.equal((await worker.fetch(new Request(BASE + "/outra"), { SPTRANS_TOKEN })).status, 404);
});

test("falhas do upstream não vazam segredos nem são armazenadas", async () => {
  const worker = criarWorker({
    obterCache: () => ({ put: () => assert.fail("Não deveria armazenar a falha") }),
    requisitar(login) { throw new Error(`Não foi possível consultar ${login}`); },
  });
  const resposta = await worker.fetch(new Request(BASE), { SPTRANS_TOKEN });
  assert.equal(resposta.status, 502);
  assert.equal(resposta.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await resposta.json(), { erro: "Posições do Olho Vivo indisponíveis." });
});

test("repassa arquivos estáticos pelo binding de assets", async () => {
  const worker = criarWorker({
    requisitar() { assert.fail("Não deveria consultar a SPTrans"); },
  });
  const resposta = await worker.fetch(new Request("https://rastro.example/"), {
    ASSETS: { fetch: (request) => new Response(new URL(request.url).pathname) },
  });
  assert.equal(await resposta.text(), "/");
});
