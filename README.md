# Trellia

Kanban board that dispatches coding agents (qwen code / opencode) with an automatic validation loop.

<img width="1917" height="941" alt="image" src="https://github.com/user-attachments/assets/de34b4dd-3a9d-45cb-8d7a-131dc9ac0bf3" />


## Features

- **Projects**: Register projects with a name, filesystem path, and optional base branch (where tickets are merged)
- **Tickets**: Create tasks on the Kanban board (To do → Doing → Validating → Done/Failed)
- **Id on card**: Each card shows the ticket id before the title (`#12`), making it easier to reference in conversations, logs, and worktrees
- **Datetime on card**: Each card shows the date and time it entered the current column (`dd/mm hh:mm`); old databases are migrated automatically with backfill from the timeline
- **Done/Failed show only the last 14 days**: The columns are ordered by the date the ticket entered (most recent first) and tickets older than 14 days in the column are hidden; the "show all (N)" button in the header reveals the old ones (and "hide old" hides them again)
- **Coding agents**: When a ticket is moved to "Doing", an agent (qwen code, opencode, or claude code) is dispatched automatically to implement the task
- **Per-task worktrees**: Each git ticket gets its own worktree in `~/.config/trellia/worktrees/`, allowing several tasks in parallel without touching the main working copy; the worktree is removed when the ticket is finalized (Done)
- **Concurrent execution**: `max_concurrent_tasks` controls how many tasks run at the same time (default: 1)
- **WIP limit per project**: Each project has a `wip_limit` (default: 0 = no limit); when you play a task, Trellia refuses if the project has already reached its limit of tasks in Doing. The Doing column counter shows `N/limit` in red when at the limit
- **Autoplay**: A background worker asks an LLM which is the next To Do ticket and runs it automatically, respecting the limit of concurrent tasks (can be restricted to a single project)
- **Automatic validation**: After the agent finishes, an LLM validates whether the task was completed correctly
- **Units in validation**: Global rule for all projects — validation always requires unit tests (units) covering the delivered code; the tests use mocks and never make real calls to APIs or services
- **Fix loop**: If validation fails, the ticket goes back to "Doing" with a fix prompt (up to `max_retries` attempts, default: 3)
- **Timeline**: View the time spent in each stage and the full event history
- **i18n**: Interface in English (en-us, default) or Brazilian Portuguese (pt-br), configurable via `config.toml` or the Settings screen
- **Configuration**: Configure harnesses, LLM model, OpenAI-compatible endpoint, and much more

## Requirements

- Rust 1.80+ (MSRV of axum 0.8)
- SQLite (bundled via rusqlite)
- A configured coding agent (qwen, opencode, or claude)
- An OpenAI-compatible LLM endpoint (llama.cpp, Ollama, etc.)

## Installation

```bash
cargo build --release
```

The binary will be at `target/release/trellia`.

## Usage

```bash
./target/release/trellia
```

The server will be available at `http://localhost:9728`.

Data is stored in `$XDG_CONFIG_HOME/trellia` (default: `~/.config/trellia/`):
- `config.toml`: Server configuration
- `trellia.db`: SQLite database
- `worktrees/`: Git worktrees created for tasks (`ticket-{id}`)

## Configuration

The configuration is saved in `~/.config/trellia/config.toml`:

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

### General configuration

- `port`: HTTP server port
- `locale`: Interface language (default: `en-us`); supported: `en-us`, `pt-br`. It can also be changed in the app's Settings screen
- `max_concurrent_tasks`: Maximum number of tasks run simultaneously by the runner and by autoplay (default: 1, minimum: 1)

### Harnesses

Configure coding agents in `[harness.defs]`. The `{prompt}` placeholder is replaced by the task prompt.

The default definitions include `qwen`, `opencode`, and `claude` (Claude Code in headless mode: `claude -p "{prompt}"`; use `--dangerously-skip-permissions` for autonomous execution without confirmations). Older installations can add the Claude Code adapter to `config.toml`:

```toml
[harness.defs.claude]
command = "claude"
args = ["-p", "{prompt}", "--dangerously-skip-permissions"]
```

### LLM

Configure the OpenAI-compatible endpoint for automatic validation:
- `base_url`: Base URL (e.g., `http://localhost:11434/v1` for Ollama)
- `model`: Model for validation (leave empty to use the same one as the agent)
- `validate_model`: Model specifically for validation (optional)
- `max_retries`: Maximum number of fix attempts (default: 3)

In Settings, the model fields are select fields with a search box: the list of
models is loaded from the selected endpoint (`GET <base_url>/models`, via the
trellia API `GET /api/models`), so you only pick models actually available
there. Changing the base URL or API key reloads the list.

## Systemd (optional)

To keep the server always running as a system service:

1. Configure the user and the binary path in `.env`:

```bash
cp .env.example .env
# edit .env with your user/group and the binary path
```

2. Generate the service file from the template (`trellia.service.in`):

```bash
./render-service.sh
```

3. Install and enable:

```bash
sudo cp trellia.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable trellia
sudo systemctl start trellia
```

## API

### Projects

- `GET /api/projects` - List projects
- `POST /api/projects` - Create project
- `GET /api/projects/{id}` - Get project
- `PUT /api/projects/{id}` - Update project
- `DELETE /api/projects/{id}` - Delete project
- `GET /api/projects/{id}/board` - List project tickets

### Tickets

- `POST /api/tickets` - Create ticket
- `GET /api/tickets/{id}` - Get ticket
- `PUT /api/tickets/{id}` - Update ticket
- `DELETE /api/tickets/{id}` - Delete ticket
- `GET /api/tickets/{id}/detail` - Details with timeline and runs
- `POST /api/tickets/{id}/move` - Move ticket (dispatches agent when moving to "doing")
- `POST /api/tickets/{id}/play` - Run ticket (same as moving to "doing"; respects `max_concurrent_tasks`)
- `POST /api/tickets/{id}/cancel` - Interrupt execution (the ticket goes back to To Do; the worktree is preserved)

### Worktrees

- `GET /api/worktrees` - List the worktrees created for tickets, with card status
- `DELETE /api/tickets/{id}/worktree` - Remove the task's worktree (the working branch is kept; fails if the task is running)

The worktree is also removed automatically when validation passes (ticket finalized in Done) and when the ticket is deleted. Projects without a git repository do not create worktrees.

### Autoplay

- `GET /api/autoplay` - Autoplay status (includes `running_tickets`)
- `POST /api/autoplay/start` - Start autoplay (optional: `{ "project_id": N }` to restrict to a single project)
- `POST /api/autoplay/pause` - Pause (interrupts running tasks)
- `POST /api/autoplay/resume` - Resume
- `POST /api/autoplay/stop` - Stop (interrupts running tasks, which go back to To Do)

### Configuration

- `GET /api/config` - Get configuration
- `PUT /api/config` - Update configuration
- `GET /api/models` - List models available on the LLM endpoint (optional `base_url`/`api_key` query params override the saved endpoint)
- `GET /api/locale` - Active interface language (`{ "locale": "en-us" }`)
- `GET /api/fs/browse` - List subdirectories of a path (used by the project path picker; default: user home)

## License

MIT