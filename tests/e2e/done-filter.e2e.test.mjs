// Testes E2E da ordenagem/filtragem das colunas Done e Failed
// (ticket 22 — "Ordenar lista de Done").
//
// Sobe uma instância isolada do servidor Trellia (config + SQLite em
// diretório temporário, porta própria) e cobre:
//   - Done/Failed ordenados por data de entrada na coluna (mais recentes primeiro)
//   - tickets com mais de 14 dias na coluna ficam ocultos por padrão
//   - botão "show all (N)" revela os antigos; "hide old" esconde de novo
//     (textos em inglês: config dos testes não define locale, padrão en-us)
//   - contador da coluna reflete apenas os cards visíveis
//   - colunas não terminais (To Do) não são filtradas nem ganham o botão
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

const DAY_MS = 24 * 60 * 60 * 1000;

let PORT = null;
let BASE = null;

let server = null;
let tmpRoot = null;
const openWindows = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function dbPath() {
  return path.join(tmpRoot, "xdg", "trellia", "trellia.db");
}

/** Retroage status_changed_at/updated_at de um ticket (simula entrada antiga na coluna). */
function backdate(id, msAgo) {
  const iso = new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, "Z");
  const db = new DatabaseSync(dbPath());
  try {
    db.prepare("UPDATE tickets SET status_changed_at = ?1, updated_at = ?1 WHERE id = ?2").run(iso, id);
  } finally {
    db.close();
  }
}

/** Cria um projeto isolado para um teste. */
async function createProject(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return apiOk("POST", "/api/projects", { name, path: dir });
}

/** Cria um ticket, move para `status` (opcional) e retroage a data de entrada. */
async function makeTicket(projectId, title, status = null, ageMs = 0) {
  const t = await apiOk("POST", "/api/tickets", { project_id: projectId, title, description: "" });
  if (status !== null) {
    await apiOk("POST", `/api/tickets/${t.id}/move`, { status });
  }
  if (ageMs > 0) {
    backdate(t.id, ageMs);
  }
  return apiOk("GET", `/api/tickets/${t.id}`);
}

/** Títulos dos cards renderizados numa coluna, na ordem exibida. */
function columnTitles(doc, status) {
  return [...doc.querySelectorAll(`[data-drop="${status}"] .card`)]
    .map((c) => c.querySelector(".card-title").textContent);
}

function columnCount(doc, status) {
  return doc.querySelector(`[data-count="${status}"]`).textContent;
}

function columnToggle(doc, status) {
  return doc.querySelector(`[data-toggle="${status}"]`);
}

before(async () => {
  assert.ok(fs.existsSync(BIN), `binário não encontrado: ${BIN} (rode: cargo build)`);

  PORT = process.env.TRELLIA_TEST_PORT ? Number(process.env.TRELLIA_TEST_PORT) : await getFreePort();
  BASE = `http://127.0.0.1:${PORT}`;

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellia-e2e-done-filter-"));
  writeConfig(path.join(tmpRoot, "xdg", "trellia"), PORT);

  server = await spawnServer(path.join(tmpRoot, "xdg"), PORT);
});

after(async () => {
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

test("Done oculta tickets com mais de 14 dias e ordena por data de entrada (DESC)", async () => {
  const projeto = await createProject("done-filtro");

  // entradas na coluna Done: agora, 2h atrás, 13 dias atrás (visíveis) e 20 dias atrás (oculta)
  await makeTicket(projeto.id, "done-agora", "done");
  await makeTicket(projeto.id, "done-2h", "done", 2 * 60 * 60 * 1000);
  await makeTicket(projeto.id, "done-13d", "done", 13 * DAY_MS);
  const antiga = await makeTicket(projeto.id, "done-20d", "done", 20 * DAY_MS);
  // controle: coluna To Do não é filtrada, mesmo com data antiga
  await makeTicket(projeto.id, "todo-30d", null, 30 * DAY_MS);

  const dom = await loadApp(`#p/${projeto.id}`);
  const doc = dom.window.document;
  await waitFor(
    () => doc.querySelectorAll('[data-drop="todo"] .card').length === 1,
    { label: "board renderizado" },
  );

  // Done mostra apenas os 3 tickets com <= 14 dias, do mais recente para o mais antigo
  assert.deepEqual(columnTitles(doc, "done"), ["done-agora", "done-2h", "done-13d"]);
  assert.ok(
    !columnTitles(doc, "done").includes(antiga.title),
    "ticket com 20 dias em Done deveria estar oculto",
  );

  // contador reflete só os visíveis
  assert.equal(columnCount(doc, "done"), "3");

  // botão "show all (1)" visível, com a quantidade de ocultos
  const toggle = columnToggle(doc, "done");
  assert.ok(toggle, "botão [data-toggle=done] ausente");
  assert.equal(toggle.hidden, false);
  assert.match(toggle.textContent, /show all \(1\)/);

  // To Do não tem botão de toggle e continua exibindo o ticket antigo
  assert.equal(columnToggle(doc, "todo"), null);
  assert.deepEqual(columnTitles(doc, "todo"), ["todo-30d"]);
});

test("botão 'mostrar todos' revela os tickets antigos de Done e 'ocultar antigos' esconde de novo", async () => {
  const projeto = await createProject("done-toggle");

  await makeTicket(projeto.id, "done-recem", "done");
  const antiga = await makeTicket(projeto.id, "done-antiga", "done", 20 * DAY_MS);

  const dom = await loadApp(`#p/${projeto.id}`);
  const doc = dom.window.document;
  await waitFor(() => columnCount(doc, "done") !== "", { label: "board renderizado" });

  assert.deepEqual(columnTitles(doc, "done"), ["done-recem"]);

  const toggle = columnToggle(doc, "done");
  assert.match(toggle.textContent, /show all \(1\)/);

  // revela os antigos: ordenação DESC mantém o recente primeiro
  toggle.click();
  assert.deepEqual(columnTitles(doc, "done"), ["done-recem", antiga.title]);
  assert.equal(columnCount(doc, "done"), "2");
  assert.equal(toggle.textContent, "hide old");

  // esconde de novo
  toggle.click();
  assert.deepEqual(columnTitles(doc, "done"), ["done-recem"]);
  assert.equal(columnCount(doc, "done"), "1");
  assert.match(toggle.textContent, /show all \(1\)/);
});

test("Failed se comporta como Done: ordenação DESC, filtro de 14 dias e 'mostrar todos'", async () => {
  const projeto = await createProject("failed-filtro");

  await makeTicket(projeto.id, "failed-agora", "failed");
  await makeTicket(projeto.id, "failed-10d", "failed", 10 * DAY_MS);
  const antiga = await makeTicket(projeto.id, "failed-30d", "failed", 30 * DAY_MS);
  // controle: Done não vaza para Failed e vice-versa
  await makeTicket(projeto.id, "done-controle", "done", 30 * DAY_MS);

  const dom = await loadApp(`#p/${projeto.id}`);
  const doc = dom.window.document;
  await waitFor(() => columnCount(doc, "failed") !== "", { label: "board renderizado" });

  // Failed: só os tickets <= 14 dias, mais recentes primeiro
  assert.deepEqual(columnTitles(doc, "failed"), ["failed-agora", "failed-10d"]);
  assert.equal(columnCount(doc, "failed"), "2");

  const toggle = columnToggle(doc, "failed");
  assert.ok(toggle, "botão [data-toggle=failed] ausente");
  assert.equal(toggle.hidden, false);
  assert.match(toggle.textContent, /show all \(1\)/);

  toggle.click();
  assert.deepEqual(columnTitles(doc, "failed"), ["failed-agora", "failed-10d", antiga.title]);
  assert.equal(columnCount(doc, "failed"), "3");
  assert.equal(toggle.textContent, "hide old");

  // o toggle de Failed não afeta a coluna Done (que também tem um ticket de 30 dias,
  // então o botão dela aparece normalmente, independente do estado de Failed)
  assert.deepEqual(columnTitles(doc, "done"), []);
  assert.equal(columnToggle(doc, "done").hidden, false);
});