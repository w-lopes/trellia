// Testes E2E do badge de data/hora no card (ticket 27 — "Colocar datetime no card").
//
// Sobe uma instância isolada do servidor Trellia (config + SQLite em
// diretório temporário, porta própria) e cobre:
//   - ticket criado nasce com status_changed_at preenchido (igual a created_at)
//   - move para outra coluna atualiza status_changed_at (e updated_at junto)
//   - move para a MESMA coluna não altera o valor
//   - o card no frontend (jsdom) mostra o badge 📅 com data/hora no formato
//     do locale ativo (config dos testes não define locale, padrão en-us)
//   - backfill: banco criado antes da coluna existir tem status_changed_at
//     derivado da última transição real na timeline (fallback: updated_at)
//
// Uso:
//   cd tests/e2e && npm install && npm test
//
// Variáveis de ambiente:
//   TRELLIA_BIN        binário trellia (padrão: ../../target/debug/trellia)
//   TRELLIA_TEST_PORT  porta do servidor de teste (padrão: porta livre aleatória)

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = process.env.TRELLIA_BIN || path.resolve(HERE, "../../target/debug/trellia");

// RFC3339 com segundos, como gravado por runner::now() (sufixo Z ou +00:00)
const RFC3339_SECS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|\+00:00)$/;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let PORT = null;
let BASE = null;

let server = null;
let tmpRoot = null;
let projeto = null;
const extraServers = []; // servidores secundários (teste de backfill)
const openWindows = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 5000, interval = 25, label = "condição" } = {}) {
  const start = Date.now();
  for (;;) {
    if (server && server.exitCode !== null && !server._closing) {
      throw new Error(`servidor de teste encerrou inesperadamente (code ${server.exitCode})`);
    }
    let ok = false;
    try {
      ok = await fn();
    } catch {
      // ainda não; tenta de novo até o timeout
    }
    if (ok) return;
    if (Date.now() - start > timeout) {
      throw new Error(`timeout esperando: ${label}`);
    }
    await sleep(interval);
  }
}

async function api(method, url, body = null) {
  const resp = await fetch(BASE + url, {
    method,
    headers: body !== null ? { "Content-Type": "application/json" } : {},
    body: body !== null ? JSON.stringify(body) : null,
  });
  return { status: resp.status, body: resp.status === 204 ? null : await resp.json() };
}

async function apiOk(method, url, body = null) {
  const { status, body: b } = await api(method, url, body);
  assert.equal(status, 200, `${method} ${url} -> HTTP ${status}: ${JSON.stringify(b)}`);
  return b;
}

function trackWindow(dom) {
  const win = dom.window;
  const ctx = { closed: false, inflight: new Set(), timers: new Set() };
  openWindows.add(dom);
  dom.__ctx = ctx;

  win.fetch = (input, init) => {
    if (ctx.closed) return new Promise(() => {});
    const p = fetch(new URL(String(input), BASE), init);
    ctx.inflight.add(p);
    p.then(
      () => ctx.inflight.delete(p),
      () => ctx.inflight.delete(p),
    );
    return p;
  };

  const origSetInterval = win.setInterval.bind(win);
  const origSetTimeout = win.setTimeout.bind(win);
  win.setInterval = (...args) => {
    const id = origSetInterval(...args);
    ctx.timers.add(id);
    return id;
  };
  win.setTimeout = (...args) => {
    const id = origSetTimeout(...args);
    ctx.timers.add(id);
    return id;
  };
}

function clearTimers(dom, ctx) {
  for (const id of ctx.timers) {
    dom.window.clearInterval(id);
    dom.window.clearTimeout(id);
  }
  ctx.timers.clear();
}

async function loadApp(hash = "") {
  const [indexHtml, appJs] = await Promise.all([
    fetch(BASE + "/index.html").then((r) => r.text()),
    fetch(BASE + "/app.js").then((r) => r.text()),
  ]);
  const dom = new JSDOM(indexHtml, {
    url: BASE + "/" + hash,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  trackWindow(dom);
  dom.window.eval(appJs);
  return dom;
}

/** Configuração mínima do servidor (harness noop; nenhum teste executa nada). */
function writeConfig(cfgDir, port) {
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, "config.toml"),
    [
      `port = ${port}`,
      "max_concurrent_tasks = 1",
      "",
      "[harness]",
      'default = "noop"',
      "",
      "[harness.defs.noop]",
      'command = "/bin/true"',
      "args = []",
      "",
      "[llm]",
      'base_url = "http://127.0.0.1:9/v1"',
      'api_key = ""',
      'model = ""',
      'validate_model = ""',
      "max_retries = 3",
      "",
    ].join("\n"),
  );
}

/** Sobe um servidor isolado e espera a API responder. Retorna o child. */
async function spawnServer(xdgRoot, port) {
  const srv = spawn(BIN, [], {
    env: { ...process.env, XDG_CONFIG_HOME: xdgRoot },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(base + "/api/projects").then((r) => r.ok), {
    timeout: 15000,
    label: `servidor subir na porta ${port}`,
  });
  return srv;
}

before(async () => {
  assert.ok(fs.existsSync(BIN), `binário não encontrado: ${BIN} (rode: cargo build)`);

  PORT = process.env.TRELLIA_TEST_PORT ? Number(process.env.TRELLIA_TEST_PORT) : await getFreePort();
  BASE = `http://127.0.0.1:${PORT}`;

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellia-e2e-datetime-"));
  writeConfig(path.join(tmpRoot, "xdg", "trellia"), PORT);

  server = await spawnServer(path.join(tmpRoot, "xdg"), PORT);

  const dir = path.join(tmpRoot, "projeto");
  fs.mkdirSync(dir, { recursive: true });
  projeto = await apiOk("POST", "/api/projects", { name: "Datetime", path: dir });
});

after(async () => {
  for (const srv of extraServers) {
    srv._closing = true;
    srv.kill("SIGTERM");
    await new Promise((resolve) => srv.once("exit", resolve));
  }
  if (server) {
    server._closing = true;
    server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

afterEach(async () => {
  for (const dom of openWindows) {
    const ctx = dom.__ctx;
    ctx.closed = true;
    clearTimers(dom, ctx);
    const deadline = Date.now() + 2000;
    while (ctx.inflight.size > 0 && Date.now() < deadline) await sleep(10);
    clearTimers(dom, ctx);
    try {
      dom.window.close();
    } catch {
      // janela já fechada
    }
  }
  openWindows.clear();
});

test("ticket criado nasce com status_changed_at igual a created_at", async () => {
  const t = await apiOk("POST", "/api/tickets", {
    project_id: projeto.id,
    title: "datetime-criacao",
    description: "",
  });
  assert.equal(t.status, "todo");
  assert.match(t.created_at, RFC3339_SECS);
  assert.equal(t.status_changed_at, t.created_at);
  assert.match(t.status_changed_at, RFC3339_SECS);
});

test("move atualiza status_changed_at; move para a mesma coluna não altera", async () => {
  const t = await apiOk("POST", "/api/tickets", {
    project_id: projeto.id,
    title: "datetime-move",
    description: "",
  });
  const antes = t.status_changed_at;

  // mesmo status: atalho da API retorna o ticket sem tocar no banco
  const mesmo = await apiOk("POST", `/api/tickets/${t.id}/move`, { status: "todo" });
  assert.equal(mesmo.status_changed_at, antes);

  // para "done": status_changed_at avança e acompanha updated_at
  await sleep(1100); // garante timestamp de segundos distinto
  const movido = await apiOk("POST", `/api/tickets/${t.id}/move`, { status: "done" });
  assert.equal(movido.status, "done");
  assert.match(movido.status_changed_at, RFC3339_SECS);
  assert.notEqual(movido.status_changed_at, antes);
  assert.ok(movido.status_changed_at > antes);
  assert.equal(movido.status_changed_at, movido.updated_at);

  // o board reflete o mesmo valor
  const board = await apiOk("GET", `/api/projects/${projeto.id}/board`);
  const noBoard = board.find((x) => x.id === t.id);
  assert.equal(noBoard.status_changed_at, movido.status_changed_at);
});

test("card mostra badge 📅 com data/hora no locale ativo (en-US por padrão)", async () => {
  const t = await apiOk("POST", "/api/tickets", {
    project_id: projeto.id,
    title: "datetime-badge",
    description: "",
  });

  const dom = await loadApp(`#p/${projeto.id}`);
  const doc = dom.window.document;
  await waitFor(() => doc.querySelector(".card") !== null, { label: "card renderizado" });

  const card = [...doc.querySelectorAll(".card")].find((c) => c.dataset.id === String(t.id));
  assert.ok(card, "card da tarefa não encontrado no board");
  const badge = card.querySelector(".badge-datetime");
  assert.ok(badge, "badge .badge-datetime ausente no card");
  assert.ok(badge.textContent.includes("📅"), "badge sem o emoji 📅");

  // formato esperado: mesmo locale/opções do fmtDateTime no app.js
  // (locale padrão en-us → Intl "en-US")
  const esperado = new Date(t.status_changed_at).toLocaleString("en-US", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  const texto = badge.textContent.replace("📅", "").trim();
  assert.equal(texto, esperado);

  // title descritivo com a data completa (com segundos)
  assert.match(badge.getAttribute("title"), /entered the current column at/);
});

test("backfill: banco antigo deriva status_changed_at da última transição", async () => {
  // banco "antigo": tabela tickets sem a coluna status_changed_at, como era
  // antes da migration. O servidor, ao subir, adiciona a coluna e faz o
  // backfill a partir da timeline.
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "trellia-e2e-datetime-old-"));
  try {
    const xdg2 = path.join(tmp2, "xdg");
    const cfgDir = path.join(xdg2, "trellia");
    const dbPath = path.join(cfgDir, "trellia.db");
    fs.mkdirSync(cfgDir, { recursive: true });

    const T1 = "2026-11-01T10:00:00+00:00"; // criação
    const T2 = "2026-11-02T11:00:00+00:00"; // todo -> doing
    const T3 = "2026-11-03T12:00:00+00:00"; // doing -> todo (última transição)
    const T4 = "2026-11-04T13:00:00+00:00"; // updated_at sem transição

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        base_branch TEXT NOT NULL DEFAULT '',
        default_harness TEXT NOT NULL DEFAULT '',
        wip_limit INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE tickets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_feedback TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        from_status TEXT NOT NULL DEFAULT '',
        to_status TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO projects (id, name, path, base_branch, default_harness, wip_limit, created_at) VALUES (1, 'Antigo', ?, '', '', 0, ?)",
    ).run(path.join(tmp2, "projeto"), T1);
    db.prepare(
      "INSERT INTO tickets (id, project_id, title, status, created_at, updated_at) VALUES (1, 1, 'com-transicao', 'todo', ?, ?)",
    ).run(T1, T3);
    db.prepare(
      "INSERT INTO tickets (id, project_id, title, status, created_at, updated_at) VALUES (2, 1, 'sem-transicao', 'done', ?, ?)",
    ).run(T1, T4);
    const insEvent = db.prepare(
      "INSERT INTO events (ticket_id, from_status, to_status, kind, detail, created_at) VALUES (?, ?, ?, ?, '', ?)",
    );
    insEvent.run(1, "", "todo", "create", T1);
    insEvent.run(1, "todo", "doing", "manual", T2);
    insEvent.run(1, "doing", "todo", "manual", T3);
    db.close();

    const port2 = await getFreePort();
    writeConfig(cfgDir, port2);
    const srv2 = await spawnServer(xdg2, port2);
    extraServers.push(srv2);

    const base2 = `http://127.0.0.1:${port2}`;
    const board = await (await fetch(base2 + "/api/projects/1/board")).json();
    assert.equal(board.length, 2);

    const comTransicao = board.find((t) => t.id === 1);
    const semTransicao = board.find((t) => t.id === 2);

    // última transição real para a coluna atual (doing -> todo em T3)
    assert.equal(comTransicao.status_changed_at, T3);
    // sem transição registrada: fallback para updated_at
    assert.equal(semTransicao.status_changed_at, T4);
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});