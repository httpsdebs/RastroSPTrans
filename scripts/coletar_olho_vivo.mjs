import {setTimeout as esperar} from 'node:timers/promises';
import {autenticar, consultar} from '../worker/index.mjs';

const [quantidade, segundos] = process.argv.slice(2).map(Number);
const token = process.env.SPTRANS_TOKEN?.trim();

async function requisitar(url, options) {
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    try {
      const resposta = await fetch(url, {...options, signal: AbortSignal.timeout(8000)});
      const temporario = resposta.status === 429 || resposta.status >= 500;
      if (!temporario || tentativa === 2) return resposta;
      const atraso = resposta.headers.get('Retry-After');
      const espera = atraso === null ? 0
        : /^\d+$/.test(atraso) ? Number(atraso) * 1000 : Date.parse(atraso) - Date.now();
      await resposta.body?.cancel();
      // A próxima execução do cron cobre pausas maiores impostas pela origem.
      if (espera > 60_000) throw new Error('Limite da API');
      await esperar(Math.max(espera || 0, 1000 * 2 ** tentativa));
    } catch (erro) {
      if (tentativa === 2 || erro.message === 'Limite da API') throw erro;
      await esperar(1000 * 2 ** tentativa);
    }
  }
}

try {
  if (!token) throw new Error('Token ausente');
  const cookie = await autenticar(token, requisitar);
  const capturas = [];
  for (let i = 0; i < quantidade; i++) {
    if (i) await esperar(segundos * 1000);
    capturas.push(await consultar(cookie, requisitar, () => new Date()));
  }
  process.stdout.write(JSON.stringify(capturas));
} catch {
  // O erro de rede pode incluir a URL de autenticação.
  process.stderr.write('Não foi possível coletar posições do Olho Vivo.\n');
  process.exitCode = 1;
}
