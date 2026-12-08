"""Importa traçados e partidas de referência do GTFS da SPTrans."""

from collections import Counter, defaultdict
from datetime import timedelta
from hashlib import file_digest
from statistics import mean
from zipfile import ZipFile

from preparar_geometria import coordinates, extensao, importar_paradas, rows, simplificar

LESTE = {
    "4310-10", "3763-10", "407A-10", "407F-10", "2780-10", "3139-10",
    "3721-41", "3134-10", "5142-10", "574R-10", "5110-24", "2755-10",
    "3001-10", "2080-10", "2004-10", "2009-10", "2021-10", "2058-10", "2076-10",
    "2201-10", "2202-10", "2522-10", "263J-10", "2703-10", "2704-10", "2705-10",
    "2707-10", "2708-10", "2712-10", "2713-10", "2716-10", "2718-10", "271A-10",
    "2721-10", "2723-10", "2726-10", "273J-10", "274P-10", "2766-10", "2772-10",
    "3013-10", "3019-10", "407N-10", "3020-10", "3023-10", "3027-10", "5143-10", "4311-10",
}
CODIGOS = LESTE | {"8000-10", "175T-10", "875A-10", "917H-10", "702U-10", "5106-10", "178L-10", "118Y-10", "1744-10"}
JANELA = (7 * 3600, 9 * 3600)
GTFS_URL = "https://www.sptrans.com.br/umbraco/Surface/PerfilDesenvolvedor/BaixarGTFS?memberName=sptrans"


def segundos(horario):
    horas, minutos, segundos_ = map(int, horario.split(":"))
    return horas * 3600 + minutos * 60 + segundos_


def formato_hora(seg):
    return f"{seg // 3600:02d}:{seg % 3600 // 60:02d}:{seg % 60:02d}"


def partidas(arquivo, viagens, servicos):
    ativas = {chave for chave, viagem in viagens.items() if viagem["service_id"] in servicos}
    frequencias = defaultdict(list)
    faixas = defaultdict(set)
    if "frequencies.txt" in arquivo.namelist():
        for item in rows(arquivo, "frequencies.txt"):
            if item["trip_id"] in ativas:
                inicio, fim = map(segundos, (item["start_time"], item["end_time"]))
                intervalo = int(item["headway_secs"])
                if intervalo > 0:
                    chave = item["trip_id"]
                    frequencias[chave].extend(range(inicio, fim, intervalo) if item.get("exact_times") == "1" else [])
                    viagem = viagens[chave]
                    grupo = (viagem["route_id"], viagem.get("direction_id", ""), viagem["shape_id"])
                    if max(inicio, JANELA[0]) < min(fim, JANELA[1]):
                        faixas[grupo].add((inicio, fim, intervalo))

    primeiras = {}
    for item in rows(arquivo, "stop_times.txt"):
        chave = item["trip_id"]
        hora = item.get("departure_time") or item.get("arrival_time")
        if chave in ativas and chave not in frequencias and hora:
            partida = (int(item["stop_sequence"]), segundos(hora))
            if chave not in primeiras or partida < primeiras[chave]:
                primeiras[chave] = partida

    por_shape = defaultdict(set)
    for chave in ativas:
        viagem = viagens[chave]
        grupo = (viagem["route_id"], viagem.get("direction_id", ""), viagem["shape_id"])
        horarios = frequencias.get(chave, [primeiras[chave][1]] if chave in primeiras else [])
        por_shape[grupo].update(h for h in horarios if JANELA[0] <= h < JANELA[1])
    return por_shape, faixas


def servicos_do_dia(arquivo, dia):
    data = dia.strftime("%Y%m%d")
    semana = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
    ativos = set()
    if "calendar.txt" in arquivo.namelist():
        ativos = {
            item["service_id"] for item in rows(arquivo, "calendar.txt")
            if item["start_date"] <= data <= item["end_date"] and item[semana[dia.weekday()]] == "1"
        }
    if "calendar_dates.txt" in arquivo.namelist():
        for item in rows(arquivo, "calendar_dates.txt"):
            if item["date"] == data:
                if item["exception_type"] == "1":
                    ativos.add(item["service_id"])
                elif item["exception_type"] == "2":
                    ativos.discard(item["service_id"])
    return ativos


def grade_operacional(arquivo, viagens):
    extremos = {}
    for item in rows(arquivo, "stop_times.txt"):
        chave = item["trip_id"]
        if chave not in viagens:
            continue
        hora = item.get("departure_time") or item.get("arrival_time")
        if hora:
            instante = segundos(hora)
            primeiro, ultimo = extremos.get(chave, (instante, instante))
            extremos[chave] = min(primeiro, instante), max(ultimo, instante)
    faixas = defaultdict(list)
    if "frequencies.txt" in arquivo.namelist():
        for item in rows(arquivo, "frequencies.txt"):
            if item["trip_id"] in extremos and int(item["headway_secs"]) > 0:
                faixas[item["trip_id"]].append([
                    segundos(item["start_time"]), segundos(item["end_time"]), int(item["headway_secs"]),
                ])
    grade = defaultdict(list)
    for chave, (inicio, fim) in extremos.items():
        if fim <= inicio:
            continue
        v = viagens[chave]
        grupo = v["route_id"], v.get("direction_id", ""), v["shape_id"]
        grade[grupo].append([v["service_id"], fim - inicio, faixas.get(chave) or [[inicio, inicio + 1, 1]]])
    calendario = list(rows(arquivo, "calendar.txt")) if "calendar.txt" in arquivo.namelist() else []
    excecoes = list(rows(arquivo, "calendar_dates.txt")) if "calendar_dates.txt" in arquivo.namelist() else []
    return grade, {"dias": calendario, "excecoes": excecoes}


def zona_ponto(point):
    x, y = (point[0] + 46.635) * 0.917, point[1] + 23.55
    if x*x + y*y < .036**2:
        return "Centro"
    if abs(x) > abs(y):
        return "Leste" if x > 0 else "Oeste"
    return "Norte" if y > 0 else "Sul"


def importar(arquivo_zip, dia, codigos=CODIGOS, fonte=GTFS_URL):
    # Mantém uma variante por código e sentido. A variante mais frequente na
    # programação de referência tem prioridade sobre variantes ocasionais.
    while dia.weekday() >= 5:
        dia += timedelta(days=1)
    with arquivo_zip.open("rb") as entrada:
        resumo = file_digest(entrada, "sha256").hexdigest()
    with ZipFile(arquivo_zip) as arquivo:
        nomes = {}
        for item in rows(arquivo, "routes.txt"):
            codigo = (item.get("route_short_name") or item["route_id"]).strip().upper()
            if item.get("route_type", "3") == "3" and (codigos is None or codigo in codigos):
                nomes[item["route_id"]] = (codigo, item.get("route_long_name", "").strip() or codigo)

        esperadas = {codigo for codigo, _ in nomes.values()} if codigos is None else codigos

        viagens = {
            viagem["trip_id"]: viagem for viagem in rows(arquivo, "trips.txt")
            if viagem["route_id"] in nomes and viagem.get("shape_id")
        }
        contagem = defaultdict(Counter)
        destinos = defaultdict(Counter)
        for viagem in viagens.values():
            rota, sentido, shape = viagem["route_id"], viagem.get("direction_id", ""), viagem["shape_id"]
            contagem[rota, sentido][shape] += 1
            if viagem.get("trip_headsign", "").strip():
                destinos[rota, sentido, shape][viagem["trip_headsign"].strip()] += 1

        servicos = servicos_do_dia(arquivo, dia)
        saidas, faixas = partidas(arquivo, viagens, servicos)
        selecionados = {
            (rota, sentido): max(shapes, key=lambda shape: (
                len(saidas[rota, sentido, shape]) + sum(
                    (min(fim, JANELA[1]) - max(inicio, JANELA[0])) / intervalo
                    for inicio, fim, intervalo in faixas[rota, sentido, shape]
                ), shapes[shape], shape
            ))
            for (rota, sentido), shapes in contagem.items()
        }

        representantes = {}
        for chave, viagem in viagens.items():
            par = (viagem["route_id"], viagem.get("direction_id", ""))
            if selecionados.get(par) != viagem["shape_id"]:
                continue
            candidato = (viagem["service_id"] not in servicos, chave)
            if par not in representantes or candidato < representantes[par]:
                representantes[par] = candidato
        sequencias, paradas = importar_paradas(arquivo, {chave for _, chave in representantes.values()})

        grade, calendario = grade_operacional(arquivo, {
            chave: v for chave, v in viagens.items()
            if selecionados.get((v["route_id"], v.get("direction_id", ""))) == v["shape_id"]
        })
        ids = set(selecionados.values())
        pontos = defaultdict(list)
        for item in rows(arquivo, "shapes.txt"):
            if item["shape_id"] in ids:
                pontos[item["shape_id"]].append((
                    int(item["shape_pt_sequence"]),
                    coordinates(item["shape_pt_lon"], item["shape_pt_lat"]),
                ))

    rotas = []
    for (rota, sentido), shape in sorted(selecionados.items()):
        linha, nome = nomes[rota]
        original = [point for _, point in sorted(pontos[shape])]
        trajeto = simplificar(original, tolerancia_km=0.040 if codigos is None else 0.014)
        stops = sequencias.get(representantes[rota, sentido][1], [])
        corredores = sorted({c for stop in stops for c in paradas[stop]["corredores"]})
        principais = [stop for stop in stops if any(t in paradas[stop]["nome"].lower()
                                                       for t in ("term.", "terminal", "metrô", "cptm"))]
        if len(trajeto) < 2:
            continue
        tamanho = extensao(original)
        extremos = {zona_ponto(trajeto[0]), zona_ponto(trajeto[-1])}
        zona = next(iter(extremos)) if len(extremos) == 1 else "Inter-regional"
        tipo = "estrutural" if tamanho >= 12 or len(corredores) >= 2 else "local"
        horas = sorted(saidas[rota, sentido, shape])
        programacao = sorted(faixas[rota, sentido, shape])
        janelas = [(min(fim, JANELA[1]) - max(inicio, JANELA[0]), intervalo)
                   for inicio, fim, intervalo in programacao]
        headway = (sum(duracao for duracao, _ in janelas) /
                   sum(duracao / intervalo for duracao, intervalo in janelas) / 60) if janelas else None
        gaps = [(depois - antes) / 60 for antes, depois in zip(horas, horas[1:])]
        destino = destinos[rota, sentido, shape].most_common(1)
        rotas.append({
            "linha": linha,
            "nome": nome,
            "sentido": sentido,
            "destino": destino[0][0] if destino else "",
            "points": trajeto,
            "zona_leste": linha in LESTE or any(zona_ponto(point) == "Leste" for point in trajeto[::10]),
            "paradas": stops,
            "paradas_principais": list(dict.fromkeys([*stops[:1], *principais, *stops[-1:]])),
            "corredores": corredores,
            "zona": zona,
            "tipo": tipo,
            "extensao_km": round(tamanho, 2),
            "grade": grade[rota, sentido, shape],
            "partidas": [formato_hora(hora) for hora in horas],
            "frequencias": [
                {"inicio": formato_hora(inicio), "fim": formato_hora(fim), "headway": intervalo / 60}
                for inicio, fim, intervalo in programacao
            ],
            "headway": round(mean(gaps) if gaps else headway, 1) if gaps or headway is not None else None,
        })
    if not rotas:
        raise ValueError("O GTFS não contém traçados válidos das linhas solicitadas.")
    ausentes = esperadas - {rota["linha"] for rota in rotas}
    return rotas, {
        "fonte": fonte,
        "sha256": resumo,
        "data_servico": dia.isoformat(),
        "janela": ["07:00", "09:00"],
        "paradas": paradas,
        "calendario": calendario,
        "linhas_ausentes": sorted(ausentes),
        "catalogo_sem_trajeto": {codigo: nome for codigo, nome in nomes.values() if codigo in ausentes},
    }
