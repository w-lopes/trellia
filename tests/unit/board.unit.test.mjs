// Testes unitários da ordenação/filtragem das colunas Done e Failed
// (ticket 22 — "Ordenar lista de Done").
//
// Carregam o static/app.js real num DOM jsdom com o fetch 100% mockado:
// nenhum servidor Trellia, nenhuma chamada HTTP real, nenhum banco,
// nenhum LLM, nenhum relógio de sistema além de datas relativas ao
// próprio teste (Date.now() do processo, usado só para montar fixtures).
//
// Cobrem:
//   - Done/Failed ordenados por data de entrada na coluna, DESC
//     (mais recentes primeiro — uma ordenação ASC inverte a ordem e falha)
//   - tickets com mais de 14 dias ocultos por padrão; contador só conta visíveis
//   - botão "mostrar todos (N)" revela os antigos; "ocultar antigos" esconde
//   - toggles de Done e Failed são independentes
//   - colunas não terminais (To Do) não são filtradas nem ganham toggle
//   - ticket com data de entrada desconhecida vai para o fim e não é filtrado
//
// Uso:
//   cd tests/unit && npm install && npm test

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.resolve(HERE, "../../static");

const DAY_MS = 24 * 60 * 60 * 1000;
const PROJECT_ID = 1;

const openWindows = [];

/** Fixture de ticket como o endpoint /api/projects/:id/board retorna. */
function ticket(id, title, status, msAgo = 0, { noDate = false } = {}) {
  const iso = noDate ? "" : new Date(Date.now() - msAgo).toISOString();
  return {
    id,
    title,
    description: "",
    status,
    status_changed_at: iso,
    updated_at: iso,
    created_at: iso,
    attempts: 0,
    running: false,
    pending_question: false,
    durations: {},
    branch: null,
    worktree_path: "",
  };
}

/**
 * Mock de fetch: roteia por URL e responde com JSON fixo.
 * Qualquer endpoint não mapeado responde 404 (visível nos testes) e toda
 * chamada é registrada em `calls` para asserções.
 */
function installMockFetch(win, calls, boardTickets) {
  win.fetch = (input, init = {}) => {
    const u = new URL(String(input), "http://unit.test");
    const method = (init.method || "GET").toUpperCase();
    calls.push(`${method} ${u.pathname}`);

    const respond = (obj, status = 200) =>
      Promise.resolve({
        status,
        ok: status >= 200 && status < 300,
        json: () => Promise.resolve(obj),
      });

    if (method === "GET" && u.pathname === "/api/projects") {
      return respond([
        {
          id: PROJECT_ID,
          name: "Projeto unitário",
          path: "/tmp/projeto-unitario",
          ticket_count: boardTickets.length,
          wip_limit: 0,
        },
      ]);
    }
    if (method === "GET" && u.pathname === `/api/projects/${PROJECT_ID}/board`) {
      return respond(boardTickets);
    }
    if (method === "GET" && u.pathname === "/api/autoplay") {
      return respond({ active: false, paused: false, running_tickets: [] });
    }
    if (method === "GET" && u.pathname === "/api/questions/pending") {
      return respond([]);
    }
    return respond({ error: `endpoint não mockado: ${method} ${u.pathname}` }, 404);
  };
}

/**
 * Carrega index.html + app.js num jsdom com fetch mockado.
 * O setInterval de polling é stubado (não agenda timers reais) para o
 * teste controlar quando re-renderiza.
 */
async function loadApp({ boardTickets }) {
  const indexHtml = fs.readFileSync(path.join(STATIC_DIR, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(STATIC_DIR, "app.js"), "utf8");

  const dom = new JSDOM(indexHtml, {
    url: `http://unit.test/#p/${PROJECT_ID}`,
    runScripts: "outside-only",
  });
  openWindows.push(dom);

  const calls = [];
  installMockFetch(dom.window, calls, boardTickets);

  // stub do polling: captura o callback mas nunca o agenda
  const intervals = [];
  dom.window.setInterval = (fn, ms) => {
    intervals.push({ fn, ms });
    return intervals.length;
  };
  dom.window.clearInterval = () => {};

  dom.window.eval(appJs);
  return { dom, calls, intervals };
}

/** Espera (com timers reais do processo node) o primeiro renderBoard concluir. */
async function waitForRender(dom) {
  const doc = dom.window.document;
  const deadline = Date.now() + 5000;
  for (;;) {
    // renderBoard preenche todos os contadores; antes deles estão vazios
    if (doc.querySelector('[data-count="done"]')?.textContent !== "") return doc;
    if (Date.now() > deadline) throw new Error("timeout esperando renderBoard");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function columnTitles(doc, status) {
  return [...doc.querySelectorAll(`[data-drop="${status}"] .card`)].map(
    (c) => c.querySelector(".card-title").textContent,
  );
}

function columnCount(doc, status) {
  return doc.querySelector(`[data-count="${status}"]`).textContent;
}

function columnToggle(doc, status) {
  return doc.querySelector(`[data-toggle="${status}"]`);
}

afterEach(() => {
  while (openWindows.length > 0) {
    const dom = openWindows.pop();
    try {
      dom.window.close();
    } catch {
      // janela já fechada
    }
  }
});

test("Done ordena por data de entrada na coluna, DESC (mais recente primeiro)", async () => {
  const board = [
    ticket(1, "done-13d", "done", 13 * DAY_MS),
    ticket(2, "done-2h", "done", 2 * 60 * 60 * 1000),
    ticket(3, "done-agora", "done"),
  ];
  const { dom, calls } = await loadApp({ boardTickets: board });
  const doc = await waitForRender(dom);

  // ordem esperada: mais recente → mais antigo (ASC inverteria e falharia aqui)
  assert.deepEqual(columnTitles(doc, "done"), ["done-agora", "done-2h", "done-13d"]);
  assert.ok(
    calls.includes(`GET /api/projects/${PROJECT_ID}/board`),
    "board deveria ter sido carregado via fetch (mockado)",
  );
});

test("Done oculta tickets com mais de 14 dias; contador reflete só os visíveis", async () => {
  const board = [
    ticket(1, "done-agora", "done"),
    ticket(2, "done-13d", "done", 13 * DAY_MS),
    ticket(3, "done-20d", "done", 20 * DAY_MS),
  ];
  const { dom } = await loadApp({ boardTickets: board });
  const doc = await waitForRender(dom);

  assert.deepEqual(columnTitles(doc, "done"), ["done-agora", "done-13d"]);
  assert.equal(columnCount(doc, "done"), "2");

  const toggle = columnToggle(doc, "done");
  assert.ok(toggle, "botão [data-toggle=done] ausente no DOM");
  assert.equal(toggle.hidden, false);
  assert.match(toggle.textContent, /mostrar todos \(1\)/);
});

test("botão 'mostrar todos' revela os antigos de Done e 'ocultar antigos' esconde de novo", async () => {
  const board = [
    ticket(1, "done-recem", "done"),
    ticket(2, "done-antiga", "done", 30 * DAY_MS),
  ];
  const { dom } = await loadApp({ boardTickets: board });
  const doc = await waitForRender(dom);

  assert.deepEqual(columnTitles(doc, "done"), ["done-recem"]);

  const toggle = columnToggle(doc, "done");
  assert.match(toggle.textContent, /mostrar todos \(1\)/);

  // revela: ordenação DESC mantém o recente primeiro
  toggle.click();
  assert.deepEqual(columnTitles(doc, "done"), ["done-recem", "done-antiga"]);
  assert.equal(columnCount(doc, "done"), "2");
  assert.equal(toggle.textContent, "ocultar antigos");

  // esconde de novo
  toggle.click();
  assert.deepEqual(columnTitles(doc, "done"), ["done-recem"]);
  assert.equal(columnCount(doc, "done"), "1");
  assert.match(toggle.textContent, /mostrar todos \(1\)/);
});

test("Failed: ordenação DESC, filtro de 14 dias e toggle independente do de Done", async () => {
  const board = [
    ticket(1, "failed-agora", "failed"),
    ticket(2, "failed-10d", "failed", 10 * DAY_MS),
    ticket(3, "failed-30d", "failed", 30 * DAY_MS),
    ticket(4, "done-controle", "done"),
    ticket(5, "done-antigo", "done", 30 * DAY_MS),
  ];
  const { dom } = await loadApp({ boardTickets: board });
  const doc = await waitForRender(dom);

  // Failed: só <= 14 dias, mais recentes primeiro
  assert.deepEqual(columnTitles(doc, "failed"), ["failed-agora", "failed-10d"]);
  assert.equal(columnCount(doc, "failed"), "2");
  const toggleFailed = columnToggle(doc, "failed");
  assert.ok(toggleFailed, "botão [data-toggle=failed] ausente no DOM");
  assert.match(toggleFailed.textContent, /mostrar todos \(1\)/);

  toggleFailed.click();
  assert.deepEqual(columnTitles(doc, "failed"), ["failed-agora", "failed-10d", "failed-30d"]);
  assert.equal(columnCount(doc, "failed"), "3");
  assert.equal(toggleFailed.textContent, "ocultar antigos");

  // Done não é afetado pelo estado do toggle de Failed
  assert.deepEqual(columnTitles(doc, "done"), ["done-controle"]);
  assert.equal(columnCount(doc, "done"), "1");
  const toggleDone = columnToggle(doc, "done");
  assert.equal(toggleDone.hidden, false);
  assert.match(toggleDone.textContent, /mostrar todos \(1\)/);
});

test("colunas não terminais (To Do/Doing) não são filtradas nem ganham toggle", async () => {
  const board = [
    ticket(1, "todo-30d", "todo", 30 * DAY_MS),
    ticket(2, "doing-agora", "doing"),
  ];
  const { dom } = await loadApp({ boardTickets: board });
  const doc = await waitForRender(dom);

  // To Do exibe o ticket antigo normalmente (sem filtro de 14 dias)
  assert.deepEqual(columnTitles(doc, "todo"), ["todo-30d"]);
  assert.equal(columnCount(doc, "todo"), "1");
  assert.equal(columnToggle(doc, "todo"), null);
  assert.equal(columnToggle(doc, "doing"), null);
  assert.deepEqual(columnTitles(doc, "doing"), ["doing-agora"]);
});

test("ticket com data de entrada desconhecida vai para o fim e não é filtrado", async () => {
  const board = [
    ticket(1, "done-sem-data", "done", 0, { noDate: true }),
    ticket(2, "done-agora", "done"),
  ];
  const { dom } = await loadApp({ boardTickets: board });
  const doc = await waitForRender(dom);

  // data desconhecida: visível, mas ordenado por último
  assert.deepEqual(columnTitles(doc, "done"), ["done-agora", "done-sem-data"]);
  assert.equal(columnCount(doc, "done"), "2");

  // nenhum ticket antigo => toggle permanece oculto
  const toggle = columnToggle(doc, "done");
  assert.equal(toggle.hidden, true);
});