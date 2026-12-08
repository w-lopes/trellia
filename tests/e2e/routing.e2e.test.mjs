// Testes E2E do roteamento por hash (ticket 23 — "arrumar navegação entre projetos").
//
// Sobe uma instância isolada do servidor Trellia (config + SQLite em diretório
// temporário, porta própria), semeia dois projetos com tarefas e dirige o
// frontend REAL (index.html + app.js servidos pelo próprio servidor) dentro do
// jsdom — simulando clique na sidebar e "F5" (novo JSDOM na mesma URL com hash).
//
// Uso:
//   cd tests/e2e && npm install && npm test
//
// Variáveis de ambiente:
//   TRELLIA_BIN        binário trellia (padrão: ../../target/debug/trellia)
//   TRELLIA_TEST_PORT  porta do servidor de teste (padrão: porta livre aleatória)
//   TRELLIA_APP_JS     arquivo app.js alternativo em vez do servido pelo
//                      servidor (usado para reproduzir o bug na versão antiga)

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

/** Porta TCP livre (evita colisão com o serviço real na 9728 e resto do host). */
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
let alpha = null; // projeto semeado (ordem alfabética: vem primeiro na sidebar)
let beta = null;
let betaTickets = [];

const openWindows = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Contexto de ciclo de vida de cada janela jsdom. No afterEach, ele permite
 * limpar os timers do app e drenar os fetches em voo ANTES de fechar o jsdom:
 * sem isso, uma continuação assíncrona (ex.: loadBoard fire-and-forget de
 * selectProject) pode resolver depois do close, tocar um `document` já
 * destruído e gerar unhandledRejection fora do teste.
 */
function trackWindow(dom) {
  const win = dom.window;
  const ctx = { closed: false, inflight: new Set(), timers: new Set() };
  openWindows.add(dom);
  dom.__ctx = ctx;

  // app.js usa fetch com caminhos relativos; liga no servidor de teste.
  // Depois do "closed", fetches nunca resolvem — nenhuma continuação órfã.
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

  // rastreia timers do app (polling de 4s, toast) para limpá-los antes do close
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
  if (!resp.ok) throw new Error(`${method} ${url} -> HTTP ${resp.status}`);
  return resp.status === 204 ? null : resp.json();
}

async function readAsset(servedPath, overrideEnv) {
  if (process.env[overrideEnv]) {
    return fs.readFileSync(process.env[overrideEnv], "utf8");
  }
  const resp = await fetch(BASE + servedPath);
  assert.equal(resp.ok, true, `GET ${servedPath} falhou`);
  return resp.text();
}

/** Carrega o frontend num jsdom na URL dada (hash opcional), como um F5 faria. */
async function loadApp(hash = "") {
  const [indexHtml, appJs] = await Promise.all([
    readAsset("/index.html", "TRELLIA_INDEX_HTML"),
    readAsset("/app.js", "TRELLIA_APP_JS"),
  ]);
  const dom = new JSDOM(indexHtml, {
    url: BASE + "/" + hash,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  trackWindow(dom);
  // app.js usa fetch com caminhos relativos; liga no servidor de teste
  dom.window.eval(appJs);
  return dom;
}

const titlesOf = (dom, column) =>
  [...dom.window.document.querySelectorAll(`[data-drop="${column}"] .card-title`)].map((el) => el.textContent);

/** Espera o board mostrar exatamente os cards esperados (loadBoard é assíncrono). */
async function waitForTitles(dom, column, expected, label) {
  await waitFor(
    () => {
      const got = titlesOf(dom, column);
      return got.length === expected.length && got.every((t, i) => t === expected[i]);
    },
    { label },
  );
}

before(async () => {
  assert.ok(fs.existsSync(BIN), `binário não encontrado: ${BIN} (rode: cargo build)`);

  PORT = process.env.TRELLIA_TEST_PORT ? Number(process.env.TRELLIA_TEST_PORT) : await getFreePort();
  BASE = `http://127.0.0.1:${PORT}`;

  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellia-e2e-"));
  // config_dir() do trellia = $XDG_CONFIG_HOME/trellia
  const cfgDir = path.join(tmpRoot, "xdg", "trellia");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, "config.toml"),
    [
      `port = ${PORT}`,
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

  const projectDirs = ["alpha", "beta"].map((name) => {
    const d = path.join(tmpRoot, name);
    fs.mkdirSync(d, { recursive: true });
    return d;
  });

  server = spawn(BIN, [], {
    env: { ...process.env, XDG_CONFIG_HOME: path.join(tmpRoot, "xdg") },
    stdio: "ignore",
  });

  await waitFor(() => fetch(BASE + "/api/projects").then((r) => r.ok), {
    timeout: 15000,
    label: "servidor subir",
  });

  alpha = await api("POST", "/api/projects", { name: "Alpha", path: projectDirs[0] });
  beta = await api("POST", "/api/projects", { name: "Beta", path: projectDirs[1] });
  betaTickets = [
    await api("POST", "/api/tickets", { project_id: beta.id, title: "beta-tarefa-1", description: "" }),
    await api("POST", "/api/tickets", { project_id: beta.id, title: "beta-tarefa-2", description: "" }),
  ];
  await api("POST", "/api/tickets", { project_id: alpha.id, title: "alpha-tarefa-1", description: "" });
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
    ctx.closed = true; // novos fetches nunca resolvem daqui pra frente
    clearTimers(dom, ctx);
    // drena fetches em voo: continuações rodam com o document ainda vivo
    const deadline = Date.now() + 2000;
    while (ctx.inflight.size > 0 && Date.now() < deadline) await sleep(10);
    clearTimers(dom, ctx); // toast durante o dreno pode ter agendado outro timer
    try {
      dom.window.close();
    } catch {
      // janela já fechada
    }
  }
  openWindows.clear();
});

test("sem hash: seleciona o primeiro projeto e escreve a rota", async () => {
  const dom = await loadApp("");
  const { document: doc, location } = dom.window;
  await waitFor(() => doc.querySelector("#project-title").textContent === "Alpha", {
    label: "auto-seleção do primeiro projeto",
  });
  assert.equal(location.hash, `#p/${alpha.id}`);
  assert.equal(doc.querySelector("#board").style.display, "flex");
  await waitForTitles(dom, "todo", ["alpha-tarefa-1"], "board do Alpha");
});

test("trocar de projeto atualiza a rota (hash) e carrega o board do novo projeto", async () => {
  const dom = await loadApp("");
  const { document: doc, location } = dom.window;
  await waitFor(() => location.hash === `#p/${alpha.id}`, { label: "carga inicial" });

  const items = doc.querySelectorAll("#project-list li");
  assert.equal(items.length, 2);
  items[1].dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));

  await waitFor(() => location.hash === `#p/${beta.id}`, { label: "hash após trocar de projeto" });
  assert.equal(doc.querySelector("#project-title").textContent, "Beta");
  assert.equal(doc.querySelector("#project-list li.active .proj-name").textContent, "Beta");
  await waitForTitles(dom, "todo", ["beta-tarefa-1", "beta-tarefa-2"], "board do Beta");
});

test("F5 em #p/<beta> restaura o projeto em foco (bug do ticket 23)", async () => {
  // sem a correção: sidebar marca Beta como ativo, mas selectProject() nunca é
  // chamado — título fica "Selecione um projeto", board vazio e hash descartado.
  const dom = await loadApp(`#p/${beta.id}`);
  const { document: doc } = dom.window;
  await waitFor(() => doc.querySelector("#project-title").textContent === "Beta", {
    label: "restauração do projeto em foco após refresh",
  });
  assert.equal(doc.querySelector("#board").style.display, "flex");
  assert.equal(doc.querySelector("#empty-state").hidden, true);
  assert.equal(doc.querySelector("#project-list li.active .proj-name").textContent, "Beta");
  await waitForTitles(dom, "todo", ["beta-tarefa-1", "beta-tarefa-2"], "board do Beta restaurado");
});

test("F5 em #p/<beta>/t/<tarefa> restaura o projeto e abre o detalhe da tarefa", async () => {
  const ticket = betaTickets[0];
  const dom = await loadApp(`#p/${beta.id}/t/${ticket.id}`);
  const { document: doc } = dom.window;
  await waitFor(() => doc.querySelector("#project-title").textContent === "Beta", {
    label: "restauração do projeto",
  });
  await waitFor(() => !doc.querySelector("#modal-detail").hidden, {
    label: "abertura do modal de detalhe",
  });
  assert.equal(doc.querySelector("#detail-title").textContent, ticket.title);
});

test("hash obsoleto (#p/99999) cai no primeiro projeto em vez de mostrar estado vazio", async () => {
  const dom = await loadApp("#p/99999");
  const { document: doc, location } = dom.window;
  // timeout curto de propósito: sem a correção o app mostraria o estado vazio
  // até o polling de 4s "curar" a situação; a correção faz o fallback imediato
  await waitFor(() => doc.querySelector("#project-title").textContent === "Alpha", {
    timeout: 2000,
    label: "fallback imediato para o primeiro projeto",
  });
  assert.equal(location.hash, `#p/${alpha.id}`);
  assert.equal(doc.querySelector("#board").style.display, "flex");
  assert.equal(doc.querySelector("#empty-state").hidden, true);
  await waitForTitles(dom, "todo", ["alpha-tarefa-1"], "board do Alpha (fallback)");
});
