![Rastro SPTrans — Ônibus de São Paulo](./assets/cover.svg)

# Rastro SPTrans

**[Demonstração ao vivo (GitHub Pages)](https://httpsdebs.github.io/RastroSPTrans/)**

## O que é

Mapa dos trajetos programados e das últimas posições disponíveis dos ônibus municipais.<br>
Filtre por linha e selecione um veículo no mapa ou na tabela.

## Interação

Selecione uma linha ou um corredor para acompanhar um pulso no traçado e o movimento dos indicadores. Abra a lista de paradas do itinerário quando houver dados GTFS. O pulso acompanha o caminho da linha e não indica a posição de um ônibus.

## Tecnologias

JavaScript, WebGL, GTFS.

## Execução local

Na raiz do repositório, execute `python3 -m http.server 8000 --directory docs` e abra [localhost:8000](http://localhost:8000/).

O site usa HTML, CSS e JavaScript sem etapa de compilação. Mapa, fontes remotas e atualização dos dados dependem das respectivas fontes externas. A tabela continua acessível pelo teclado. Se WebGL estiver indisponível ou a opção de reduzir movimento estiver ativa, o mapa usa a vista 2D.

## Fontes e créditos

| Fonte | O que fornece |
| --- | --- |
| [SPTrans Olho Vivo](https://www.sptrans.com.br/desenvolvedores/api-do-olho-vivo-guia-de-referencia/documentacao-api) | Posições, horário do GPS, prefixo do ônibus, linha e sentido. A API v2.1 exige token de aplicativo. |
| [GTFS da SPTrans](https://www.sptrans.com.br/desenvolvedores) | Itinerários e horários planejados. Consulte o registro de origem e a data do arquivo em `docs/data/frota_sp.json`. |
| [MapLibre GL JS](https://maplibre.org/maplibre-gl-js/docs/) | Biblioteca do mapa, versão 4.7.1. |
| [OpenFreeMap](https://openfreemap.org/quick_start/) | Cartografia escura baseada em dados do OpenStreetMap. As atribuições aparecem no mapa. |

A base escura do OpenFreeMap mantém o mapa público sem chaves. Os serviços raster e vetorial do Dark Matter exigem chave da CARTO. [CARTO Basemaps](https://carto.com/basemaps/index.html)

O ZIP registra 1.351 linhas de ônibus municipais. O mapa exibe 1.311 linhas e 2.236 itinerários principais, um por linha e sentido quando existe geometria utilizável. As 40 linhas restantes ficam pesquisáveis, com a ausência de itinerário indicada nos detalhes. A geometria usa Douglas–Peucker com tolerância de 40 metros e coordenadas WGS84 arredondadas para cinco casas decimais. O arquivo inicial e a grade compacta somam 3,89 MB sem compressão.

A zona considera os extremos do itinerário. Linhas com extremos em zonas diferentes são inter-regionais. A categoria estrutural identifica itinerários de pelo menos 12 km ou com paradas de referência em dois ou mais corredores. A camada local aparece a partir do zoom 12 ou com um filtro ativo.

## Coletar posições

A coleta usa Python 3.12 e Node.js 22 para reaproveitar o acesso à API do Worker. Cadastre um aplicativo na Área do Desenvolvedor da SPTrans. Configure `SPTRANS_TOKEN` como variável de ambiente local ou como secret do repositório no GitHub. O token permanece no processo de coleta. O site consome apenas o arquivo público com os dados normalizados.

```sh
python3 scripts/preparar_geometria.py caminho/sptrans_gtfs.zip --painel
python3 scripts/coletar_sptrans.py
```

Use `--baixar-gtfs` para tentar baixar o ZIP do portal da SPTrans, ou `--somente-gtfs` para importar uma malha sem consultar a API de posições. Use `--data-servico AAAA-MM-DD` para escolher o dia de serviço programado.

Em GitHub Pages, selecione **GitHub Actions** em **Settings → Pages → Build and deployment**. Execute **Atualizar Rastro** manualmente na aba Actions para fazer a primeira publicação. O workflow `.github/workflows/atualizar-rastro.yml` agenda novas coletas a cada 15 minutos. A publicação e o agendamento podem atrasar. Confira a data exibida no painel. O [guia de workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax) descreve os limites de agendamento.

O painel lê `docs/data/frota_sp.json` no Pages. A grade compacta e a telemetria são obtidas separadamente. No domínio `.workers.dev`, também consulta `GET /api/posicoes`. Para um Worker em domínio personalizado na mesma origem, defina `content="/api/posicoes"` no meta `rastro-worker` em `docs/index.html`. A posição mais recente entre o Worker e o snapshot tem prioridade. Configure o secret com `npx wrangler secret put SPTRANS_TOKEN` e use `npx wrangler deploy` no ambiente Cloudflare. Para desenvolvimento com o Worker, configure a variável em `.dev.vars`, ignorado pelo Git, e execute `npx wrangler dev`. [Secrets no Cloudflare Workers](https://developers.cloudflare.com/workers/configuration/secrets/)

## Como ler o painel

Quando o GPS está indisponível ou desatualizado, **Grade GTFS SPTrans · Ativa** identifica a projeção. O painel conta viagens programadas em curso no horário de São Paulo, considera os calendários e suas exceções e usa a distância do itinerário dividida pela duração entre primeira e última parada. A posição avança uniformemente pela distância percorrida. Para frequências sem partida exata, o modelo espaça as saídas conforme a frequência publicada. O mapa exibe viagens projetadas, sem prefixos reais, e permite pausar ou acelerar o relógio a 10×. Com GPS, o painel consulta a cada 30 segundos e interpola entre posições recebidas usando atraso visual de 30 segundos. O gráfico agrega as velocidades previstas das linhas que atendem cada corredor.

- **Frota monitorada** conta prefixos únicos retornados na última coleta e que passam pelos filtros. A cobertura depende da transmissão do GPS.
- **Velocidade média operacional** agrega as estimativas de velocidade disponíveis. Cada estimativa usa pares de posições GPS do mesmo ônibus, com intervalos de 5 a 90 segundos. Pares que indicam velocidades acima de 100 km/h são descartados. Ruído de GPS, curvas e lacunas afetam o valor.
- **Headway** indica o tempo entre ônibus da mesma linha e sentido. Quando há veículos associados ao mesmo itinerário, o painel estima o intervalo pela distância ao longo desse itinerário e pela velocidade do grupo. O intervalo programado usa as partidas entre 7h e 9h no dia de serviço indicado no arquivo GTFS importado.
- **Fluidez por corredor** agrega velocidades válidas de ônibus a até 150 m de paradas da própria linha identificadas por nomes e referências no GTFS. A classificação usa menos de 14 km/h para lento, de 14 a 22 km/h para moderado e acima de 22 km/h para livre. O recorte cobre Radial Leste, Aricanduva, Sapopemba, Celso Garcia e Marechal Tito.
- **Rastros** ligam posições GPS sucessivas. O sentido do movimento requer ao menos duas posições válidas. A seleção de corredor destaca o trajeto programado da linha.
- A hora da última posição é a hora informada pelo GPS. A hora da última coleta é a hora em que o sistema recebeu os dados da API. O painel usa o fuso de São Paulo.

## Testes

```sh
node --test tests/*.test.mjs
python3 -m pytest -q tests/test_coletar_sptrans.py
```

Os testes do Worker usam respostas simuladas da SPTrans, cache e relógio controlados.

O ZIP bruto `sptrans_gtfs.zip` está no `.gitignore`. O snapshot compacto em `docs/data/` pode ser versionado para o GitHub Pages.

## Decisões de projeto

O GTFS descreve trajetos programados e as últimas posições disponíveis complementam o mapa. O Cloudflare Worker mantém a autenticação com a SPTrans no servidor e disponibiliza as posições ao painel.

## Licença

Licença a definir.
