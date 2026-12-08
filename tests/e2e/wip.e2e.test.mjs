// Testes E2E do controle de WIP no play (ticket 29).
//
// Sobe uma instância isolada do servidor Trellia (config + SQLite em
// diretório temporário, porta própria) com um harness LENTO (/bin/sh -c
// "sleep ...") e max_concurrent_tasks = 2, para que o bloqueio do play venha
// do limite WIP do projeto e não da concorrência global.
//
// Cobre:
//   - POST /api/projects aceita wip_limit; GET reflete o valor
//   - play bloqueado (400) quando o Doing do projeto está no limite
//   - play liberado quando há vaga; projeto sem limite (0) não bloqueia
//   - PUT sem wip_limit mantém o valor atual; valor negativo é rejeitado
//   - move para "doing" também respeita o limite (delega ao play)
//   - coluna Doing mostra a contagem "n/limite" no frontend (jsdom)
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
let limited = null; // projeto com wip_limit = 1
let unlimited = null; // projeto sem limite (wip_limit = 0)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const openWindows = new Set();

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

/**
 * O cancel é assíncrono: o child é morto, mas a tarefa só sai do conjunto de
 * execução quando o ciclo termina. Espera aqui para não esbarrar no limite de
 * concorrência global em testes subsequentes.
 */
async function cancelAndWait(ticketId) {
  await apiOk("POST", `/api/tickets/${ticketId}/cancel`);
  await waitFor(
    async () => (await apiOk("GET", `/api/tickets/${ticketId}`)).running === false,
    { label: `tarefa ${ticketId} sair da execução` },
  );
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

before(async () => {
  assert.ok(fs.existsSync(BIN), `binário não encontrado: ${BIN} (rode: cargo build)`);

  PORT = process.env.TRELLIA_TEST_PORT ? Number(process.env.TRELLIA_TEST_PORT) : await getFreePort();
  BASE = `http://127.0.0.1:${PORT}`;

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellia-e2e-wip-"));
  const cfgDir = path.join(tmpRoot, "xdg", "trellia");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, "config.toml"),
    [
      `port = ${PORT}`,
      // folga de concorrência: o bloqueio do play vem do WIP, não da concorrência
      "max_concurrent_tasks = 3",
      "",
      "[harness]",
      'default = "slow"',
      "",
      '[harness.defs.slow]',
      // sem shell no meio: o kill do runner mata o processo diretamente
      // (com "sh -c", o sleep neto sobreviveria e seguraria os pipes abertos)
      'command = "/bin/sleep"',
      'args = ["300"]',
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

  server = spawn(BIN, [], {
    env: { ...process.env, XDG_CONFIG_HOME: path.join(tmpRoot, "xdg") },
    stdio: "ignore",
  });

  await waitFor(() => fetch(BASE + "/api/projects").then((r) => r.ok), {
    timeout: 15000,
    label: "servidor subir",
  });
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

test("POST /api/projects aceita wip_limit e GET reflete o valor", async () => {
  const dir = path.join(tmpRoot, "com-limite");
  fs.mkdirSync(dir, { recursive: true });
  limited = await apiOk("POST", "/api/projects", { name: "ComLimite", path: dir, wip_limit: 1 });
  assert.equal(limited.wip_limit, 1);

  const fetched = await apiOk("GET", `/api/projects/${limited.id}`);
  assert.equal(fetched.wip_limit, 1);

  const list = await apiOk("GET", "/api/projects");
  const item = list.find((p) => p.id === limited.id);
  assert.equal(item.wip_limit, 1);
});

test("wip_limit negativo é rejeitado com 400", async () => {
  const dir = path.join(tmpRoot, "negativo");
  fs.mkdirSync(dir, { recursive: true });
  const { status, body } = await api("POST", "/api/projects", {
    name: "Negativo",
    path: dir,
    wip_limit: -1,
  });
  assert.equal(status, 400);
  assert.match(body.error ?? JSON.stringify(body), /wip_limit deve ser >= 0/);
});

test("play bloqueia com 400 quando Doing está no limite; move para doing também", async () => {
  const dir = path.join(tmpRoot, "sem-limite");
  fs.mkdirSync(dir, { recursive: true });
  unlimited = await apiOk("POST", "/api/projects", { name: "SemLimite", path: dir });
  assert.equal(unlimited.wip_limit, 0);

  // projeto com limite: 1 tarefa pode tocar; a segunda é bloqueada
  const t1 = await apiOk("POST", "/api/tickets", {
    project_id: limited.id,
    title: "wip-tarefa-1",
    description: "",
  });
  const t2 = await apiOk("POST", "/api/tickets", {
    project_id: limited.id,
    title: "wip-tarefa-2",
    description: "",
  });

  const played = await apiOk("POST", `/api/tickets/${t1.id}/play`);
  assert.equal(played.status, "doing");

  const blocked = await api("POST", `/api/tickets/${t2.id}/play`);
  assert.equal(blocked.status, 400);
  const msg = blocked.body.error ?? JSON.stringify(blocked.body);
  assert.match(msg, /limite WIP atingido/);
  assert.match(msg, /1 de 1/);

  // a tarefa bloqueada não mudou de status
  const still = await apiOk("GET", `/api/tickets/${t2.id}`);
  assert.equal(still.status, "todo");

  // move para "doing" delega ao play e também é bloqueado
  const moved = await api("POST", `/api/tickets/${t2.id}/move`, { status: "doing" });
  assert.equal(moved.status, 400);
  assert.match(moved.body.error ?? JSON.stringify(moved.body), /limite WIP atingido/);

  // projeto sem limite (0): ambas as tarefas tocam simultaneamente
  const u1 = await apiOk("POST", "/api/tickets", {
    project_id: unlimited.id,
    title: "free-tarefa-1",
    description: "",
  });
  const u2 = await apiOk("POST", "/api/tickets", {
    project_id: unlimited.id,
    title: "free-tarefa-2",
    description: "",
  });
  assert.equal((await apiOk("POST", `/api/tickets/${u1.id}/play`)).status, "doing");
  assert.equal((await apiOk("POST", `/api/tickets/${u2.id}/play`)).status, "doing");

  // encerra as execuções para o teste não deixar processos pendurados
  for (const t of [t1, u1, u2]) {
    await cancelAndWait(t.id);
  }
});

test("PUT sem wip_limit mantém o valor atual; com wip_limit libera o play", async () => {
  // cliente antigo omite wip_limit: valor atual é preservado
  const updated = await apiOk("PUT", `/api/projects/${limited.id}`, {
    name: "ComLimite",
    path: path.join(tmpRoot, "com-limite"),
    base_branch: "main",
  });
  assert.equal(updated.wip_limit, 1);

  // raising the limit frees the blocked task
  const raised = await apiOk("PUT", `/api/projects/${limited.id}`, {
    name: "ComLimite",
    path: path.join(tmpRoot, "com-limite"),
    base_branch: "main",
    wip_limit: 2,
  });
  assert.equal(raised.wip_limit, 2);

  const t2 = (await apiOk("GET", `/api/projects/${limited.id}/board`)).find(
    (t) => t.status === "todo",
  );
  const played = await apiOk("POST", `/api/tickets/${t2.id}/play`);
  assert.equal(played.status, "doing");
  await cancelAndWait(t2.id);
});

test("coluna Doing mostra a contagem n/limite no frontend", async () => {
  // ComLimite tem wip_limit = 2; toca uma tarefa para ter 1 em Doing
  const board = await apiOk("GET", `/api/projects/${limited.id}/board`);
  const todo = board.find((t) => t.status === "todo");
  await apiOk("POST", `/api/tickets/${todo.id}/play`);
  try {
    const dom = await loadApp(`#p/${limited.id}`);
    const doc = dom.window.document;
    await waitFor(
      () => doc.querySelector('[data-count="doing"]').textContent === "1/2",
      { label: 'contagem "1/2" na coluna Doing' },
    );
    const countEl = doc.querySelector('[data-count="doing"]');
    assert.ok(!countEl.classList.contains("wip-full"));
  } finally {
    await cancelAndWait(todo.id);
  }
});