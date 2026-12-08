# Trellia

Kanban board que despacha agentes de codificação (qwen code / opencode) com loop automático de validação.

<img width="1917" height="941" alt="image" src="https://github.com/user-attachments/assets/de34b4dd-3a9d-45cb-8d7a-131dc9ac0bf3" />


## Funcionalidades

- **Projetos**: Registre projetos com nome, caminho no filesystem e branch base opcional (para onde as tarefas são mescladas)
- **Tickets**: Crie tarefas no quadro Kanban (To do → Doing → Validating → Done/Failed)
- **Id no card**: Cada card mostra o id do ticket antes do título (`#12`), facilitando a referência em conversas, logs e worktrees
- **Datetime no card**: Cada card mostra a data e hora em que entrou na coluna atual (`dd/mm hh:mm`); bancos antigos são migrados automaticamente com backfill a partir da timeline
- **Done/Failed só mostram os últimos 14 dias**: As colunas são ordenadas pela data de entrada no ticket (mais recentes primeiro) e tickets na coluna há mais de 14 dias ficam ocultos; o botão "mostrar todos (N)" no header revela os antigos (e "ocultar antigos" esconde de novo)
- **Agentes de codificação**: Ao mover um ticket para "Doing", despacha automaticamente um agente (qwen code, opencode ou claude code) para programar a tarefa
- **Worktrees por tarefa**: Cada ticket git recebe seu próprio worktree em `~/.config/trellia/worktrees/`, permitindo várias tarefas em paralelo sem tocar na cópia de trabalho principal; o worktree é removido quando o ticket é finalizado (Done)
- **Execução concorrente**: `max_concurrent_tasks` controla quantas tarefas rodam ao mesmo tempo (padrão: 1)
- **Limite de WIP por projeto**: Cada projeto tem um `wip_limit` (padrão: 0 = sem limite); ao dar play em uma tarefa, o Trellia recusa se o projeto já atingiu o limite de tarefas em Doing. O contador da coluna Doing mostra `N/limite` em vermelho quando no limite
- **Autoplay**: Um worker em segundo plano pergunta a um LLM qual o próximo ticket To Do e o executa automaticamente, respeitando o limite de tarefas simultâneas (pode ser restrito a um projeto)
- **Validação automática**: Após o agente terminar, um LLM valida se a tarefa foi concluída corretamente
- **Units na validação**: Regra global para todos os projetos — a validação sempre exige testes unitários (units) cobrindo o código entregue; os testes usam mocks e nunca fazem chamadas reais de APIs ou serviços
- **Loop de correção**: Se a validação falhar, o ticket volta para "Doing" com um prompt de correção (máximo de `max_retries` tentativas, padrão: 3)
- **Timeline**: Visualize o tempo gasto em cada estágio e o histórico completo de eventos
- **i18n**: Interface em inglês (en-us, padrão) ou português brasileiro (pt-br), configurável pelo `config.toml` ou pela tela de Configurações
- **Configuração**: Configure harnesses, modelo LLM, endpoint OpenAI-compatible, e muito mais

## Requisitos

- Rust 1.80+ (MSRV do axum 0.8)
- SQLite (bundled via rusqlite)
- Um agente de codificação configurado (qwen, opencode ou claude)
- Um endpoint LLM OpenAI-compatible (llama.cpp, Ollama, etc.)

## Instalação

```bash
cargo build --release
```

O binário estará em `target/release/trellia`.

## Uso

```bash
./target/release/trellia
```

O servidor estará disponível em `http://localhost:9728`.

Os dados são armazenados em `$XDG_CONFIG_HOME/trellia` (padrão: `~/.config/trellia/`):
- `config.toml`: Configuração do servidor
- `trellia.db`: Banco de dados SQLite
- `worktrees/`: Worktrees git criados para as tarefas (`ticket-{id}`)

## Configuração

A configuração é salva em `~/.config/trellia/config.toml`:

```toml
port = 9728
locale = "en-us"
max_concurrent_tasks = 1

[harness]
default = "qwen"

[harness.defs.qwen]
command = "qwen"
args = ["-p", "{prompt}", "--yolo"]

[harness.defs.opencode]
command = "opencode"
args = ["run", "{prompt}"]

[harness.defs.claude]
command = "claude"
args = ["-p", "{prompt}", "--dangerously-skip-permissions"]

[llm]
base_url = "http://localhost:11434/v1"
api_key = ""
model = ""
validate_model = ""
max_retries = 3
```

### Configuração geral

- `port`: Porta do servidor HTTP
- `locale`: Idioma da interface (padrão: `en-us`); suportados: `en-us`, `pt-br`. Também pode ser alterado na tela de Configurações do app
- `max_concurrent_tasks`: Número máximo de tarefas executadas simultaneamente pelo runner e pelo autoplay (padrão: 1, mínimo: 1)

### Harnesses

Configure agentes de codificação em `[harness.defs]`. O placeholder `{prompt}` será substituído pelo prompt da tarefa.

As definições padrão incluem `qwen`, `opencode` e `claude` (Claude Code no modo headless: `claude -p "{prompt}"`; use `--dangerously-skip-permissions` para execução autônoma sem confirmações). Instalações antigas podem adicionar o adapter do Claude Code ao `config.toml`:

```toml
[harness.defs.claude]
command = "claude"
args = ["-p", "{prompt}", "--dangerously-skip-permissions"]
```

### LLM

Configure o endpoint OpenAI-compatible para validação automática:
- `base_url`: URL base (ex: `http://localhost:11434/v1` para Ollama)
- `model`: Modelo para validação (deixe vazio para usar o mesmo do agente)
- `validate_model`: Modelo específico para validação (opcional)
- `max_retries`: Número máximo de tentativas de correção (padrão: 3)

## Systemd (opcional)

Para manter o servidor sempre ativo como serviço de sistema:

1. Configure o usuário e o caminho do binário no `.env`:

```bash
cp .env.example .env
# edite .env com seu usuário/grupo e o caminho do binário
```

2. Gere o arquivo de serviço a partir do template (`trellia.service.in`):

```bash
./render-service.sh
```

3. Instale e ative:

```bash
sudo cp trellia.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable trellia
sudo systemctl start trellia
```

## API

### Projetos

- `GET /api/projects` - Listar projetos
- `POST /api/projects` - Criar projeto
- `GET /api/projects/{id}` - Obter projeto
- `PUT /api/projects/{id}` - Atualizar projeto
- `DELETE /api/projects/{id}` - Deletar projeto
- `GET /api/projects/{id}/board` - Listar tickets do projeto

### Tickets

- `POST /api/tickets` - Criar ticket
- `GET /api/tickets/{id}` - Obter ticket
- `PUT /api/tickets/{id}` - Atualizar ticket
- `DELETE /api/tickets/{id}` - Deletar ticket
- `GET /api/tickets/{id}/detail` - Detalhes com timeline e runs
- `POST /api/tickets/{id}/move` - Mover ticket (dispara agente se mover para "doing")
- `POST /api/tickets/{id}/play` - Executar ticket (mesmo que mover para "doing"; respeita `max_concurrent_tasks`)
- `POST /api/tickets/{id}/cancel` - Interromper a execução (o ticket volta para To Do; o worktree é preservado)

### Worktrees

- `GET /api/worktrees` - Listar os worktrees criados para tickets, com status do card
- `DELETE /api/tickets/{id}/worktree` - Remover o worktree da tarefa (a branch de trabalho é mantida; falha se a tarefa estiver em execução)

O worktree também é removido automaticamente quando a validação passa (ticket finalizado em Done) e quando o ticket é excluído. Projetos sem repositório git não criam worktrees.

### Autoplay

- `GET /api/autoplay` - Status do autoplay (inclui `running_tickets`)
- `POST /api/autoplay/start` - Iniciar autoplay (opcional: `{ "project_id": N }` para restringir a um projeto)
- `POST /api/autoplay/pause` - Pausar (interrompe as tarefas em execução)
- `POST /api/autoplay/resume` - Retomar
- `POST /api/autoplay/stop` - Parar (interrompe as tarefas em execução, que voltam para To Do)

### Configuração

- `GET /api/config` - Obter configuração
- `PUT /api/config` - Atualizar configuração
- `GET /api/locale` - Idioma ativo da interface (`{ "locale": "en-us" }`)
- `GET /api/models` - Listar modelos disponíveis no endpoint LLM
- `GET /api/fs/browse` - Listar subdiretórios de um caminho (usado pelo seletor de caminho dos projetos; padrão: home do usuário)

## Licença

MIT
