# PROOF OF LIFE, spec v1

Arena pública de resgate robótico onde cada detecção é percepção visual real de IA.

## One-liner (menos de 150 chars)

Command a robot rescue team by voice in a collapsed building where every detection is real machine perception.

## Problema

Busca e salvamento tem janela crítica de cerca de 72 horas. Robôs entram onde humanos não podem, mas coordenação e percepção em ambientes colapsados são o gargalo. Embodied AI afirma raciocinar sobre espaço físico, mas quase ninguém pode testar isso de forma pública, jogável e verificável.

## Produto

Um arena no browser. O usuário assume o posto de comandante de resgate com três robôs heterogêneos num prédio colapsado gerado proceduralmente:

- SCOUT: rápido, sensores de longo alcance, não remove entulho.
- HEAVY: lento, remove entulho, abre caminho.
- MEDIC: médio, estabiliza e extrai sobreviventes.

O usuário comanda por voz (push-to-talk) ou texto em linguagem natural. O prédio começa coberto por névoa de guerra. Sobreviventes aparecem nas câmeras dos robôs como assinaturas térmicas sutis e ambíguas.

## O loop central (o que é Gemini de verdade)

1. gemini-helium traduz o comando do usuário em diretivas estruturadas (alocação de setor, prioridades, restrições) via structured output.
2. O executor determinístico move os robôs com A*, respeitando capability de cada um. Gemini nunca movimenta robô diretamente.
3. Quando um sobrevivente entra na linha de visada de um robô, dispara evento de percepção: a viewport do robô é renderizada como imagem e enviada a gemini-robotics-er-2-preview, que aponta sinais de vida na imagem. Se apontar dentro da tolerância, DETECÇÃO. Se errar, o robô realmente não detecta. Percepção é honesta e falível.
4. gemini-decision-2 verifica detecções contestadas e classifica a qualidade de decisões táticas em rubricas.
5. Injeções dinâmicas (aftershock) derrubam entulho novo, bloqueiam rotas e forçam replanejamento.
6. Fim de missão: relatório pós-ação com métricas determinísticas (vítimas extraídas, tempo, área explorada, colisões) mais julgamento de Decision 2, gerado em texto por Helium.

## Modo benchmark (a prova)

O mesmo cenário roda em duas configurações: baseline scriptado (exploração frontier com detecção por proximidade) e modo IA (percepção ER 2, alocação Helium). Métricas comparadas em N seeds. Tudo reproduzível em Node headless com o mesmo engine do browser.

## Arquitetura

- Sim determinístico 100% client-side em vanilla ES modules, zero dependências de build.
- Backend stateless em Vercel serverless functions: proxy de Gemini com a chave no servidor, semáforo de concorrência, cache e backoff.
- Mesmos módulos de engine rodam em Node para benchmark e testes.
- Sem websocket, sem servidor stateful, escala a zero, custo zero.

## Regras de segurança e compliance

- Não é sistema de despacho real nem conselho médico: disclaimer visível. É ferramenta de treinamento e benchmark.
- Chave Gemini nunca no cliente.
- Sem dados pessoais: comandos de voz viram texto e são descartados.
- Trabalho novo construído dentro da janela do hackathon.

## Golden path do demo (90s)

1. Abrir URL pública, prédio em névoa de guerra, três robôs no ponto de entrada.
2. Push-to-talk: "Scout, sweep the north rooms. Heavy, stand by to clear debris." Robôs respondem.
3. Primeira detecção: câmera do scout, assinatura térmica, ER 2 aponta, marcador confirmado.
4. Heavy abre corredor, medic estabiliza e extrai.
5. Aftershock bloqueia rota, replanejamento ao vivo.
6. Relatório pós-ação com métricas e comparação de benchmark.

## Critérios de aceite v1

- [ ] Sim roda no browser a 30+ fps com névoa de guerra.
- [ ] Comando de texto vira alocação de tarefas via Helium em menos de 5s.
- [ ] Detecção de vítima passa por chamada real de ER 2 com imagem renderizada.
- [ ] Relatório final com métricas determinísticas e rubrica de Decision 2.
- [ ] Benchmark headless em Node compara IA vs baseline em 5 seeds.
- [ ] Deploy público sem paywall abrindo em incognito.
- [ ] Fallback honesto: se quota esgotar, modo scripted rotulado continua jogável.
