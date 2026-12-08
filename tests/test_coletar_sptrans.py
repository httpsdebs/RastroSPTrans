from datetime import date, datetime, timezone
from pathlib import Path
import sys
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

from coletar_sptrans import medir, medir_headway, resumir
from importar_programacao import importar, partidas


def captura(hora, latitude):
    momento = f"2026-12-01T10:00:{hora:02d}Z"
    return {
        "coletado_em": momento,
        "onibus": [
            {
                "id": name, "linha": "11", "letreiro": "8000-10", "sentido": 1,
                "lat": latitude + offset, "lon": -46.63, "observado_em": momento,
            }
            for name, offset in [("100", 0), ("101", 0.009)]
        ],
    }


def test_velocidade_rumo_headway_e_fluidez():
    buses = medir([captura(0, -23.56), captura(20, -23.559)])
    assert buses[0]["velocidade"] == 20
    assert buses[0]["rumo"] == 0
    rota = {"linha": "8000-10", "points": [[-46.63, -23.57], [-46.63, -23.53]], "headway": 3}
    medir_headway(buses, [rota], {"data_servico": "2026-12-01"},
                  datetime(2026, 12, 1, 10, tzinfo=timezone.utc))
    assert buses[0]["headway"] == 3
    assert buses[0]["regularidade"] == "Próximo do intervalo planejado"
    assert buses[1]["headway"] is None
    resumo = resumir(buses)
    assert resumo["zonas"]["Centro"]["fluidez"] == 100
    assert resumo["zonas"]["Sul"]["fluidez"] is None
    assert resumo["linhas"][0]["status"] == "Fluido"


def test_repeticao_e_salto_de_gps_nao_geram_velocidade():
    dados = [captura(0, -23.56), captura(0, -23.56), captura(20, -23.54)]
    buses = medir(dados)
    assert len(buses[0]["history"]) == 1
    assert buses[0]["velocidade"] is None
    assert resumir(buses)["headway"] is None


def test_importa_rota_e_partidas_ordenadas(tmp_path):
    path = tmp_path / "gtfs.zip"
    with ZipFile(path, "w") as arquivo:
        arquivo.writestr("routes.txt", "route_id,route_short_name,route_long_name\n1,8000-10,Lapa\n")
        arquivo.writestr("trips.txt",
                         "trip_id,route_id,service_id,shape_id,direction_id,trip_headsign\n"
                         "x,1,w,a,0,Centro\ny,1,w,a,0,Centro\n")
        arquivo.writestr("calendar_dates.txt", "service_id,date,exception_type\nw,20261201,1\n")
        arquivo.writestr("shapes.txt",
                         "shape_id,shape_pt_sequence,shape_pt_lon,shape_pt_lat\n"
                         "a,23,-46.63,-23.53\na,1,-46.63,-23.56\n")
        arquivo.writestr("stops.txt",
                         "stop_id,stop_name,stop_desc,stop_lat,stop_lon\n"
                         "a,Av. Sapopemba,,-23.56,-46.63\nb,Parada Centro,,-23.53,-46.63\n")
        arquivo.writestr("stop_times.txt",
                         "trip_id,departure_time,stop_sequence,stop_id\nx,08:30:00,2,b\n"
                         "x,08:00:00,1,a\ny,08:15:00,3,a\n")
    rotas, meta = importar(path, date(2026, 12, 1))
    assert rotas[0]["partidas"] == ["08:00:00", "08:15:00"]
    assert rotas[0]["headway"] == 15
    assert rotas[0]["points"][0] == (-46.63, -23.56)
    assert rotas[0]["paradas"] == ["a", "b"]
    assert meta["paradas"]["a"]["corredores"] == ["sapopemba"]
    assert meta["data_servico"] == "2026-12-01"
    assert "5106-10" in meta["linhas_ausentes"]


def test_frequencias_sem_horario_exato_sao_intervalos_e_nao_partidas(tmp_path):
    path = tmp_path / "gtfs.zip"
    viagens = {"x": {"service_id": "w", "route_id": "1", "shape_id": "a", "direction_id": "0"}}
    with ZipFile(path, "w") as arquivo:
        arquivo.writestr("frequencies.txt", "trip_id,start_time,end_time,headway_secs,exact_times\n"
                         "x,08:00:00,09:00:00,600,0\n")
        arquivo.writestr("stop_times.txt", "trip_id,departure_time,stop_sequence\nx,08:00:00,1\n")
    with ZipFile(path) as arquivo:
        saidas, frequencias = partidas(arquivo, viagens, {"w"})
    assert saidas["1", "0", "a"] == set()
    assert frequencias["1", "0", "a"] == {(8 * 3600, 9 * 3600, 600)}
