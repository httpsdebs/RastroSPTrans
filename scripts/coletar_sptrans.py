"""Atualiza o snapshot do Rastro com GTFS e telemetria real do Olho Vivo."""

import argparse
from collections import defaultdict
from datetime import date, datetime, timezone
import json
from math import atan2, cos, degrees, hypot, radians, sin
import os
from pathlib import Path
from statistics import mean
import subprocess
from tempfile import NamedTemporaryFile, TemporaryDirectory
from urllib.request import Request, urlopen
from zipfile import BadZipFile
from zoneinfo import ZoneInfo

from importar_programacao import CODIGOS, GTFS_URL, importar

ROOT = Path(__file__).resolve().parents[1]
DESTINO = ROOT / "docs/data/frota_sp.json"
SAO_PAULO = ZoneInfo("America/Sao_Paulo")
ZONAS = ("Centro", "Oeste", "Sul", "Norte", "Leste")


def epoch(valor):
    return datetime.fromisoformat(valor.replace("Z", "+00:00")).timestamp()


def zona(lat, lon):
    norte, leste = lat + 23.55, (lon + 46.635) * 0.917
    if hypot(norte, leste) < 0.036:
        return "Centro"
    if abs(norte) > abs(leste):
        return "Norte" if norte > 0 else "Sul"
    return "Leste" if leste > 0 else "Oeste"


def deslocamento(a, b):
    lat_a, lat_b = radians(a["lat"]), radians(b["lat"])
    delta_lon = radians(b["lon"] - a["lon"])
    seno = sin((lat_b - lat_a) / 2) ** 2 + cos(lat_a) * cos(lat_b) * sin(delta_lon / 2) ** 2
    km = 12742 * atan2(seno ** 0.5, max(0, 1 - seno) ** 0.5)
    rumo = degrees(atan2(sin(delta_lon) * cos(lat_b), cos(lat_a) * sin(lat_b) -
                        sin(lat_a) * cos(lat_b) * cos(delta_lon))) % 360
    return km, rumo


def medir(capturas):
    ultima = capturas[-1]
    agora = epoch(ultima["coletado_em"])
    por_veiculo = defaultdict(dict)
    for captura in capturas:
        for bus in captura["onibus"]:
            instante = epoch(bus["observado_em"])
            if 0 <= agora - instante <= 180:
                chave = (bus["id"], bus["linha"], bus["sentido"])
                por_veiculo[chave][instante] = {"lat": bus["lat"], "lon": bus["lon"], "time": int(instante * 1000)}

    result = []
    for bus in ultima["onibus"]:
        instante = epoch(bus["observado_em"])
        # GPS antigo não é contado como frota do recorte.
        if not 0 <= agora - instante <= 180:
            continue
        chave = (bus["id"], bus["linha"], bus["sentido"])
        candidatos = por_veiculo[chave]
        pontos = [candidatos[t] for t in sorted(candidatos) if t <= instante]
        history = [{**pontos[0], "velocidade": None}]
        distancia = duracao = 0
        rumo = velocidade_atual = None
        for a, b in zip(pontos, pontos[1:]):
            segundos = (b["time"] - a["time"]) / 1000
            km, heading = deslocamento(a, b)
            velocidade = km * 3600 / segundos
            if not 5 <= segundos <= 90 or velocidade > 100:
                history = [{**b, "velocidade": None}]
                distancia = duracao = 0
                rumo = velocidade_atual = None
                continue
            distancia += km
            duracao += segundos
            velocidade_atual = round(velocidade, 1)
            if km >= 0.01:
                rumo = round(heading, 1)
            history.append({**b, "velocidade": velocidade_atual})
        result.append({
            **bus, "history": history,
            "zona": zona(bus["lat"], bus["lon"]),
            "velocidade": round(3600 * distancia / duracao, 1) if duracao else None,
            "velocidade_instantanea": velocidade_atual, "rumo": rumo,
            "headway": None, "regularidade": None,
        })
    return result


def xy(lon, lat):
    # Aproximação local em km, suficiente para projetar o GPS no traçado.
    return lon * 102.0, lat * 111.2


def preparar_segmentos(pontos):
    segmentos = []
    acumulado = 0
    plano = [xy(lon, lat) for lon, lat in pontos]
    for (x1, y1), (x2, y2) in zip(plano, plano[1:]):
        dx, dy = x2 - x1, y2 - y1
        tamanho = hypot(dx, dy)
        if tamanho:
            segmentos.append((x1, y1, dx, dy, tamanho, acumulado))
            acumulado += tamanho
    return segmentos


def projetar(ponto, segmentos):
    x, y = xy(ponto["lon"], ponto["lat"])
    menor = (float("inf"), 0)
    for x1, y1, dx, dy, tamanho, acumulado in segmentos:
        proporcao = max(0, min(1, ((x - x1) * dx + (y - y1) * dy) / tamanho ** 2))
        distancia = hypot(x - (x1 + proporcao * dx), y - (y1 + proporcao * dy))
        menor = min(menor, (distancia, acumulado + proporcao * tamanho))
    return menor


def medir_headway(onibus, rotas, gtfs, instante):
    grupos = defaultdict(list)
    por_linha = defaultdict(list)
    for indice, rota in enumerate(rotas):
        por_linha[rota["linha"]].append((indice, preparar_segmentos(rota["points"])))

    for bus in onibus:
        history = bus["history"]
        if len(history) < 2:
            continue
        opcoes = []
        for indice, segmentos in por_linha[bus["letreiro"]]:
            erro_atual, atual = projetar(history[-1], segmentos)
            erro_anterior, anterior = projetar(history[0], segmentos)
            if max(erro_atual, erro_anterior) <= 0.1 and 0.01 <= atual - anterior <= 2.5:
                opcoes.append((indice, atual))
        # Em trajetos sobrepostos ou variantes ambíguas, mantenha o dado em branco.
        if len(opcoes) == 1:
            indice, km = opcoes[0]
            grupos[indice, bus["linha"], bus["sentido"]].append((km, bus))

    local = instante.astimezone(SAO_PAULO)
    comparar = local.date().isoformat() == (gtfs or {}).get("data_servico") and 7 <= local.hour < 9
    for (indice, _, _), grupo in grupos.items():
        velocidades = [bus["velocidade"] for _, bus in grupo if bus["velocidade"] is not None]
        velocidade = mean(velocidades) if velocidades else 0
        if len(grupo) < 2 or velocidade < 5:
            continue
        ordenado = sorted(grupo, key=lambda item: item[0])
        for (km, bus), (km_frente, frente) in zip(ordenado, ordenado[1:]):
            atualizacao = abs(bus["history"][-1]["time"] - frente["history"][-1]["time"])
            if atualizacao > 30_000:
                continue
            intervalo = (km_frente - km) / velocidade * 60
            if not 0.5 <= intervalo <= 90:
                continue
            bus["headway"] = round(intervalo, 1)
            planejado = rotas[indice].get("headway")
            if comparar and planejado:
                razao = intervalo / planejado
                if razao < 0.75:
                    bus["regularidade"] = "Abaixo do intervalo planejado"
                elif razao > 1.25:
                    bus["regularidade"] = "Acima do intervalo planejado"
                else:
                    bus["regularidade"] = "Próximo do intervalo planejado"


def perfil(buses):
    speeds = [bus["velocidade"] for bus in buses if bus["velocidade"] is not None]
    headways = [bus["headway"] for bus in buses if bus["headway"] is not None]
    velocidade = mean(speeds) if speeds else None
    fluidez = round(100 * sum(v >= 15 for v in speeds) / len(speeds)) if speeds else None
    return {
        "frota": len(buses), "amostra_velocidade": len(speeds), "amostra_headway": len(headways),
        "velocidade_media": round(velocidade, 1) if velocidade is not None else None,
        "headway": round(mean(headways), 1) if headways else None, "fluidez": fluidez,
        "status": None if fluidez is None else "Lento" if fluidez < 40
                  else "Moderado" if fluidez < 72 else "Fluido",
    }


def resumir(onibus):
    linhas = defaultdict(list)
    zonas = defaultdict(list)
    for bus in onibus:
        linhas[bus["letreiro"]].append(bus)
        zonas[bus["zona"]].append(bus)
    ranking = sorted(linhas.items(), key=lambda item: (-len(item[1]), item[0]))
    return {
        **perfil(onibus),
        "zonas": {nome: perfil(zonas[nome]) for nome in ZONAS},
        "linhas": [{"linha": linha, **perfil(buses)} for linha, buses in ranking[:20]],
    }


def coletar():
    proc = subprocess.run(
        ["node", str(ROOT / "scripts/coletar_olho_vivo.mjs"), "4", "20"],
        capture_output=True, check=False, timeout=540,
    )
    if proc.returncode:
        raise RuntimeError("Não foi possível coletar posições do Olho Vivo.")
    capturas = json.loads(proc.stdout)
    if not capturas[-1]["onibus"]:
        raise RuntimeError("Olho Vivo retornou uma frota vazia. Coleta anterior preservada.")
    return capturas


def gravar(destino, dados):
    destino.parent.mkdir(parents=True, exist_ok=True)
    temporario = None
    try:
        with NamedTemporaryFile("w", encoding="utf-8", dir=destino.parent, delete=False) as arquivo:
            temporario = Path(arquivo.name)
            json.dump(dados, arquivo, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
            arquivo.write("\n")
        temporario.chmod(0o644)
        temporario.replace(destino)
    finally:
        if temporario:
            temporario.unlink(missing_ok=True)


def baixar_gtfs(destino):
    req = Request(GTFS_URL, headers={"User-Agent": "Rastro-mobilidade/1.0"})
    with urlopen(req, timeout=50) as resposta, destino.open("wb") as zipfile:
        limite = 80 * 1024 ** 2
        while bloco := resposta.read(256 * 1024):
            if zipfile.tell() + len(bloco) > limite:
                raise ValueError("Arquivo GTFS acima do limite de download.")
            zipfile.write(bloco)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    origem = parser.add_mutually_exclusive_group()
    origem.add_argument("--gtfs", type=Path, help="ZIP oficial da SPTrans")
    origem.add_argument("--baixar-gtfs", action="store_true", help="obter o ZIP no portal oficial")
    parser.add_argument("--somente-gtfs", action="store_true")
    parser.add_argument("--data-servico", type=date.fromisoformat)
    parser.add_argument("--saida", type=Path, default=DESTINO)
    args = parser.parse_args(argv)
    if args.somente_gtfs and not (args.gtfs or args.baixar_gtfs):
        parser.error("--somente-gtfs exige --gtfs ou --baixar-gtfs")

    dados = json.loads(args.saida.read_text(encoding="utf-8")) if args.saida.is_file() else {
        "coletado_em": None, "onibus": [], "routes": [], "gtfs": None,
        "fonte": "SPTrans Olho Vivo", "linhas_prioritarias": sorted(CODIGOS),
    }
    try:
        if args.gtfs or args.baixar_gtfs:
            dia = args.data_servico or datetime.now(SAO_PAULO).date()
            with TemporaryDirectory() as diretorio:
                zipfile = args.gtfs or Path(diretorio) / "gtfs.zip"
                if args.baixar_gtfs:
                    baixar_gtfs(zipfile)
                dados["routes"], dados["gtfs"] = importar(zipfile, dia, codigos=None)
                catalogo = dados["gtfs"].pop("paradas")
                calendario = dados["gtfs"].pop("calendario")
                versao = dados["gtfs"]["sha256"]
                grade = {}
                pontos = set()
                for rota in dados["routes"]:
                    chave = f'{rota["linha"]}/{rota["sentido"]}'
                    grade[chave] = [[servico, duracao, [n for faixa in faixas for n in faixa]]
                                    for servico, duracao, faixas in rota.pop("grade")]
                    referencias = rota.pop("paradas_principais")
                    rota["paradas"] = [identificador for identificador in rota["paradas"]
                                       if identificador in referencias or catalogo[identificador]["corredores"]]
                    pontos.update(rota["paradas"])
                dados["paradas"] = {chave: catalogo[chave] for chave in sorted(pontos)}
                dados.pop("linhas_prioritarias", None)
                nome_grade = f"grade-{versao[:12]}.json"
                dados["gtfs"]["grade"] = nome_grade
                gravar(args.saida.with_name(nome_grade), {"sha256": versao, "calendario": calendario, "grade": grade})
        if not args.somente_gtfs and os.environ.get("SPTRANS_TOKEN", "").strip():
            capturas = coletar()
            dados["coletado_em"] = capturas[-1]["coletado_em"]
            dados["onibus"] = medir(capturas)
            if not dados["onibus"]:
                raise RuntimeError("A SPTrans não retornou posições recentes.")
            instante = datetime.fromtimestamp(epoch(dados["coletado_em"]), timezone.utc)
            medir_headway(dados["onibus"], dados["routes"], dados["gtfs"], instante)
            dados["resumo"] = resumir(dados["onibus"])
            telemetria = {chave: dados.pop(chave) for chave in ("coletado_em", "onibus", "resumo")}
            gravar(args.saida.with_name("telemetria.json"), telemetria)
            dados.update({"coletado_em": None, "onibus": [], "telemetria": True})
        elif not args.somente_gtfs:
            print("Sem SPTRANS_TOKEN. A última coleta disponível é preservada.")
        gravar(args.saida, dados)
    except (OSError, RuntimeError, ValueError, BadZipFile, KeyError, subprocess.TimeoutExpired) as erro:
        if isinstance(erro, RuntimeError):
            raise SystemExit(str(erro)) from None
        raise SystemExit("Falha ao montar snapshot. O arquivo anterior foi preservado.") from None


if __name__ == "__main__":
    main()
