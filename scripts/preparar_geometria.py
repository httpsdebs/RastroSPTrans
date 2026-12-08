"""Converte o GTFS local e, opcionalmente, o limite municipal GeoSampa para o Rastro."""

import argparse
from collections import defaultdict
import csv
from io import TextIOWrapper
import json
from math import hypot
from pathlib import Path
from unicodedata import normalize
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def rows(archive, filename):
    with archive.open(filename) as raw, TextIOWrapper(raw, encoding="utf-8-sig", newline="") as stream:
        yield from csv.DictReader(stream)


def coordinates(lon, lat):
    lon, lat = float(lon), float(lat)
    if not (-47.5 <= lon <= -45.7 and -24.4 <= lat <= -22.8):
        raise ValueError("Coordenada fora do entorno de São Paulo. Use longitude/latitude WGS84 (EPSG:4326).")
    return round(lon, 5), round(lat, 5)


def simplificar(points, tolerancia_km=0.014):
    """Douglas–Peucker em coordenadas métricas locais de São Paulo."""
    manter = {0, len(points) - 1}
    pilha = [(0, len(points) - 1)]
    while pilha:
        inicio, fim = pilha.pop()
        lon, lat = points[inicio]
        dx = (points[fim][0] - lon) * 102
        dy = (points[fim][1] - lat) * 111
        norma = dx * dx + dy * dy
        erro = tolerancia_km
        candidato = None
        for i in range(inicio + 1, fim):
            x, y = (points[i][0] - lon) * 102, (points[i][1] - lat) * 111
            t = min(1, max(0, (x * dx + y * dy) / norma)) if norma else 0
            distancia = hypot(x - t * dx, y - t * dy)
            if distancia > erro:
                erro, candidato = distancia, i
        if candidato is not None:
            manter.add(candidato)
            pilha.extend(((inicio, candidato), (candidato, fim)))
    return [points[i] for i in sorted(manter)] if points else []


def extensao(points):
    return sum(hypot((b[0] - a[0]) * 102, (b[1] - a[1]) * 111) for a, b in zip(points, points[1:]))


CORREDORES = {
    "radial": ("radial leste", "alcantara machado", "conde de frontin", "cde. de frontin"),
    "aricanduva": ("av. aricanduva", "av aricanduva"),
    "sapopemba": ("av. sapopemba", "av sapopemba"),
    "celso": ("celso garcia",),
    "marechal": ("marechal tito",),
    "jacu": ("jacu pessego", "jacu-pessego", "nova trabalhadores"),
    "ragueb": ("ragueb chohfi",),
    "salim": ("salim farah maluf",),
    "paulista": ("av. paulista", "av paulista"),
    "santoamaro": ("av. santo amaro", "av santo amaro"),
    "reboucas": ("av. reboucas", "av reboucas"),
    "riobranco": ("av. rio branco", "av rio branco"),
    "inajar": ("inajar de souza",),
    "vinteetres": ("23 de maio", "vinte e tres de maio"),
}


def importar_paradas(arquivo, viagens):
    """Retorna paradas ordenadas por viagem e catálogo de coordenadas WGS84."""
    if "stops.txt" not in arquivo.namelist():
        return {}, {}
    sequencias = defaultdict(list)
    ids = set()
    for item in rows(arquivo, "stop_times.txt"):
        if item["trip_id"] in viagens and item.get("stop_id"):
            identificador = item["stop_id"]
            sequencias[item["trip_id"]].append((int(item["stop_sequence"]), identificador))
            ids.add(identificador)
    catalogo = {}
    for item in rows(arquivo, "stops.txt"):
        identificador = item["stop_id"]
        if identificador not in ids:
            continue
        nome = item["stop_name"]
        texto = normalize("NFKD", nome + " " + item.get("stop_desc", "")).encode("ascii", "ignore").decode().lower()
        catalogo[identificador] = {
            "nome": nome,
            "coordinates": coordinates(item["stop_lon"], item["stop_lat"]),
            "corredores": [chave for chave, termos in CORREDORES.items() if any(t in texto for t in termos)],
        }
    return {
        chave: [identificador for _, identificador in sorted(seq) if identificador in catalogo]
        for chave, seq in sequencias.items()
    }, catalogo


def import_routes(path):
    with ZipFile(path) as archive:
        names = {
            row["route_id"]: (row.get("route_short_name") or row["route_id"]).strip().upper()
            for row in rows(archive, "routes.txt")
        }
        associations = {
            (names[row["route_id"]], row["shape_id"])
            for row in rows(archive, "trips.txt")
            if row.get("shape_id") and row["route_id"] in names
        }
        ids = {shape for _, shape in associations}
        shapes = defaultdict(list)
        for row in rows(archive, "shapes.txt"):
            if row["shape_id"] in ids:
                shapes[row["shape_id"]].append((
                    int(row["shape_pt_sequence"]),
                    coordinates(row["shape_pt_lon"], row["shape_pt_lat"]),
                ))
    routes = []
    for line, shape in sorted(associations):
        points = simplificar([point for _, point in sorted(shapes[shape])])
        if len(points) >= 2:
            routes.append({"linha": line, "points": points})
    if not routes:
        raise ValueError("Nenhum traçado encontrado no GTFS.")
    return routes


def import_boundary(path):
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    geometries = [item["geometry"] for item in data["features"]] if data["type"] == "FeatureCollection" else [data]
    boundary = []
    for geometry in geometries:
        if geometry["type"] == "Feature":
            geometry = geometry["geometry"]
        polygons = geometry["coordinates"]
        if geometry["type"] == "Polygon":
            polygons = [polygons]
        elif geometry["type"] != "MultiPolygon":
            raise ValueError("Use um GeoJSON Polygon ou MultiPolygon.")
        for polygon in polygons:
            ring = [coordinates(lon, lat) for lon, lat, *_ in polygon[0]]
            if len(ring) >= 4 and ring[0] == ring[-1]:
                boundary.append(ring)
    if not boundary:
        raise ValueError("Nenhum anel municipal fechado encontrado.")
    return {
        "boundary": boundary,
        "fonte": "Prefeitura de São Paulo / GeoSampa",
        "licenca": "https://creativecommons.org/licenses/by-sa/4.0/",
        "alteracoes": "Anéis externos extraídos e coordenadas arredondadas para cinco casas decimais.",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gtfs", type=Path, help="ZIP baixado da área do desenvolvedor da SPTrans")
    parser.add_argument("--limite", type=Path, help="GeoJSON do limite do município de São Paulo (EPSG:4326)")
    parser.add_argument("--painel", action="store_true", help="Gerar frota_sp.json com malha e grade")
    args = parser.parse_args()
    if args.painel:
        from coletar_sptrans import main as coletar
        return coletar(["--gtfs", str(args.gtfs), "--somente-gtfs"])

    routes = json.dumps({"routes": import_routes(args.gtfs)}, ensure_ascii=False, separators=(",", ":"))
    boundary = import_boundary(args.limite) if args.limite else None
    if len(routes.encode()) >= 25 * 1024 * 1024:
        raise SystemExit("Traçados excedem o limite de 25 MiB por arquivo do Workers Static Assets.")
    directory = ROOT / "docs" / "data"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "trajetos.json").write_text(routes, encoding="utf-8")
    if boundary:
        (directory / "limite.json").write_text(json.dumps(boundary, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


if __name__ == "__main__":
    main()
