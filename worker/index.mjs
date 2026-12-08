const OLHO_VIVO = "https://api.olhovivo.sptrans.com.br/v2.1";
const CACHE_SECONDS = 20;

function cookiesDe(headers) {
  const valores = headers.getSetCookie?.() ?? headers.getAll?.("Set-Cookie")
    ?? [headers.get("Set-Cookie")].filter(Boolean);
  return valores.map((valor) => valor.split(";")[0].trim()).join("; ");
}

function codigo(valor) {
  if (typeof valor === "string") return valor.trim();
  if (Number.isSafeInteger(valor)) return String(valor);
  return "";
}

function normalizar(dados, agora) {
  if (!Array.isArray(dados?.l)) throw new Error("Formato de posições inválido");
  const onibus = new Map();
  for (const registro of dados.l) {
    const linha = codigo(registro?.cl);
    const letreiro = codigo(registro?.c);
    const sentido = Number(registro?.sl);
    if (!linha || !letreiro || ![1, 2].includes(sentido) || !Array.isArray(registro.vs)) continue;
    const destino = typeof registro.lt0 === "string" ? registro.lt0.trim() : "";

    for (const veiculo of registro.vs) {
      const id = codigo(veiculo?.p);
      const lat = veiculo?.py;
      const lon = veiculo?.px;
      const instante = typeof veiculo?.ta === "string" ? Date.parse(veiculo.ta) : NaN;
      if (!id || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(instante)
          || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) continue;

      const observado_em = new Date(instante).toISOString();
      const anterior = onibus.get(id);
      if (!anterior || observado_em > anterior.observado_em) {
        onibus.set(id, { id, linha, letreiro, sentido, destino, lat, lon, observado_em });
      }
    }
  }
  return { coletado_em: agora.toISOString(), onibus: [...onibus.values()] };
}

export async function autenticar(token, requisitar) {
  const login = new URL(`${OLHO_VIVO}/Login/Autenticar`);
  login.searchParams.set("token", token);
  const autenticacao = await requisitar(login, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!autenticacao.ok || await autenticacao.json() !== true) throw new Error("Falha na autenticação");
  const cookie = cookiesDe(autenticacao.headers);
  if (!cookie) throw new Error("Sessão indisponível");
  return cookie;
}

export async function consultar(cookie, requisitar, relogio) {
  const posicoes = await requisitar(`${OLHO_VIVO}/Posicao`, {
    headers: { Accept: "application/json", Cookie: cookie },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!posicoes.ok) throw new Error("Falha ao coletar posições");
  return normalizar(await posicoes.json(), relogio());
}

async function coletar(token, requisitar, relogio) {
  return consultar(await autenticar(token, requisitar), requisitar, relogio);
}

function erro(mensagem, status, headers = {}) {
  return Response.json({ erro: mensagem }, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function entregar(resposta) {
  const headers = new Headers(resposta.headers);
  // O cache de 20 segundos é no edge. O navegador consulta de novo a cada ciclo.
  headers.set("Cache-Control", "no-store");
  return new Response(resposta.body, { headers });
}

export function criarWorker({
  requisitar = fetch,
  obterCache = () => globalThis.caches?.default,
  relogio = () => new Date(),
} = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname !== "/api/posicoes") {
        if (url.pathname.startsWith("/api/")) return erro("Rota desconhecida.", 404);
        return env.ASSETS.fetch(request);
      }
      if (request.method !== "GET") return erro("Método indisponível.", 405, { Allow: "GET" });
      if (!env.SPTRANS_TOKEN?.trim()) return erro("Olho Vivo sem configuração.", 503);

      // O caminho fixo compartilha o cache entre todos os filtros do painel.
      const cache = obterCache();
      const chave = new Request(new URL("/api/posicoes", url.origin));
      try {
        const resposta = await cache?.match(chave);
        if (resposta) return entregar(resposta);
      } catch {
        // A consulta funciona também em ambientes sem cache disponível.
      }

      try {
        const dados = await coletar(env.SPTRANS_TOKEN.trim(), requisitar, relogio);
        const resposta = Response.json(dados, {
          headers: { "Cache-Control": `public, max-age=${CACHE_SECONDS}` },
        });
        try {
          await cache?.put(chave, resposta.clone());
        } catch {
          // A resposta continua disponível mesmo em caso de falha do cache.
        }
        return entregar(resposta);
      } catch {
        // Falhas upstream podem conter URLs autenticadas. Retorne só mensagem pública.
        return erro("Posições do Olho Vivo indisponíveis.", 502);
      }
    },
  };
}

export default criarWorker();
