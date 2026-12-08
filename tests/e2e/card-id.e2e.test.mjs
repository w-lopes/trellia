// Teste E2E do id do ticket no card (ticket 26 — "Adicionar numero do ticket (id)").
//
// Sobe uma instância isolada do servidor Trellia (config + SQLite em
// diretório temporário, porta própria) e cobre:
//   - cada card mostra o id (`#<id>`) antes do título
//   - o id aparece em qualquer coluna do board (To Do e Doing)
//   - o textContent de .card-title continua sendo só o título (regressão
//     das asserções existentes em routing/done-filter)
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
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = process.env.TRELLIA_BIN || path.resolve(HERE, "../../target/debug/trellia");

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

/** Cards renderizados numa coluna do board. */
function columnCards(doc, status) {
  return [...doc.querySelectorAll(`[data-drop="${status}"] .card`)];
}

before(async () => {
  assert.ok(fs.existsSync(BIN), `binário não encontrado: ${BIN} (rode: cargo build)`);

  PORT = process.env.TRELLIA_TEST_PORT ? Number(process.env.TRELLIA_TEST_PORT) : await getFreePort();
  BASE = `http://127.0.0.1:${PORT}`;

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellia-e2e-card-id-"));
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

test("card mostra o id (#<id>) antes do título, em todas as colunas", async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "proj-"));
  const project = await apiOk("POST", "/api/projects", { name: "CardId", path: dir });
  const t1 = await apiOk("POST", "/api/tickets", { project_id: project.id, title: "tarefa-um", description: "" });
  const t2 = await apiOk("POST", "/api/tickets", { project_id: project.id, title: "tarefa-dois", description: "" });
  await apiOk("POST", `/api/tickets/${t2.id}/move`, { status: "doing" });

  const dom = await loadApp(`#p/${project.id}`);
  const { document: doc } = dom.window;

  await waitFor(() => columnCards(doc, "todo").length === 1 && columnCards(doc, "doing").length === 1, {
    label: "board com um card em To Do e um em Doing",
  });

  for (const [status, ticket] of [
    ["todo", t1],
    ["doing", t2],
  ]) {
    const card = columnCards(doc, status)[0];
    const idEl = card.querySelector(".card-id");
    assert.ok(idEl, `card de ${ticket.title} (${status}) tem .card-id`);
    assert.equal(idEl.textContent, `#${ticket.id}`);

    // id vem antes do título (primeiro filho de .card-head)
    const head = card.querySelector(".card-head");
    assert.ok(head, `card de ${ticket.title} tem .card-head`);
    assert.equal(head.firstElementChild, idEl);

    // regressão: .card-title continua contendo apenas o título
    assert.equal(card.querySelector(".card-title").textContent, ticket.title);
  }
});