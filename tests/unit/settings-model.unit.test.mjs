// Testes unitários da seleção de modelo (ticket 34).
//
// Os campos de modelo viraram texto livre (sem listagem via /api/models nem
// botão "List models"). Estes testes sobem o frontend em jsdom com um `fetch`
// 100% mockado — nenhuma chamada real de rede/serviço acontece.
//
// Cobre:
//   - os campos de modelo do settings são <input type="text"> (não <select>)
//   - não existe mais o botão "List models" (#btn-load-models)
//   - abrir as configurações preenche os inputs com os valores do config
//   - abrir as configurações NUNCA chama /api/models
//   - salvar envia o modelo digitado livremente no PUT /api/config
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
const STATIC = path.resolve(HERE, "../../static");

const CONFIG_FIXTURE = {
  port: 9728,
  max_concurrent_tasks: 1,
  locale: "en-us",
  harness: {
    default: "qwen",
    defs: {
      qwen: { command: "qwen", args: ["-p", "{prompt}"] },
    },
  },
  llm: {
    base_url: "http://127.0.0.1:8080/v1",
    api_key: "",
    model: "modelo-existente-no-harness",
    validate_model: "outro-modelo",
    max_retries: 3,
  },
};

const openWindows = new Set();

function jsonResponse(body, status = 200) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

/**
 * Carrega o frontend em jsdom com fetch mockado. Toda requisição é registrada
 * em `calls` e respondida a partir de `routes` (chave: "METHOD /path"); o
 * padrão responde vazio com 200. Nenhuma rede é tocada.
 */
function loadApp({ routes = {}, calls = [] } = {}) {
  const indexHtml = fs.readFileSync(path.join(STATIC, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(STATIC, "app.js"), "utf8");

  const dom = new JSDOM(indexHtml, {
    url: "http://localhost/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  openWindows.add(dom);

  const timers = new Set();
  const origSetInterval = dom.window.setInterval.bind(dom.window);
  const origSetTimeout = dom.window.setTimeout.bind(dom.window);
  dom.window.setInterval = (...args) => {
    const id = origSetInterval(...args);
    timers.add(id);
    return id;
  };
  dom.window.setTimeout = (...args) => {
    const id = origSetTimeout(...args);
    timers.add(id);
    return id;
  };
  dom.__clearTimers = () => {
    for (const id of timers) {
      dom.window.clearInterval(id);
      dom.window.clearTimeout(id);
    }
    timers.clear();
  };

  dom.window.fetch = (input, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const url = String(input).split("?")[0];
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });
    const key = `${method} ${url}`;
    const resp = routes[key];
    if (resp !== undefined) {
      return Promise.resolve(
        typeof resp === "function" ? resp(body) : jsonResponse(resp),
      );
    }
    return Promise.resolve(jsonResponse([]));
  };

  dom.window.eval(appJs);
  return dom;
}

afterEach(() => {
  for (const dom of openWindows) {
    try {
      dom.__clearTimers();
      dom.window.close();
    } catch {
      // janela já fechada
    }
  }
  openWindows.clear();
});

async function waitFor(fn, { timeout = 2000, interval = 10, label = "condição" } = {}) {
  const start = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - start > timeout) throw new Error(`timeout esperando: ${label}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

test("campos de modelo são texto livre (input), sem select e sem botão de listar", async () => {
  const dom = loadApp();
  const doc = dom.window.document;

  const model = doc.querySelector('#form-settings input[name="llm_model"]');
  const validate = doc.querySelector('#form-settings input[name="llm_validate_model"]');
  assert.ok(model, "input de texto para llm_model deve existir");
  assert.ok(validate, "input de texto para llm_validate_model deve existir");
  assert.equal(model.type, "text");
  assert.equal(validate.type, "text");

  // não sobrou select nem o botão que listava modelos via llamacpp
  assert.equal(doc.querySelector('#form-settings select[name="llm_model"]'), null);
  assert.equal(doc.querySelector('#form-settings select[name="llm_validate_model"]'), null);
  assert.equal(doc.querySelector("#btn-load-models"), null);

  // deixa as chamadas de init (locale/projects/...) terminarem antes do close
  await new Promise((r) => setTimeout(r, 50));
});

test("abrir configurações preenche os inputs e nunca chama /api/models", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
    },
  });
  const doc = dom.window.document;

  doc.querySelector("#btn-settings").click();
  await waitFor(
    () => !doc.querySelector("#modal-settings").hidden,
    { label: "modal de configurações abrir" },
  );

  const form = doc.querySelector("#form-settings");
  assert.equal(form.elements.llm_model.value, "modelo-existente-no-harness");
  assert.equal(form.elements.llm_validate_model.value, "outro-modelo");

  const modelCalls = calls.filter((c) => c.url === "/api/models");
  assert.equal(modelCalls.length, 0, "nenhum request para /api/models");
});

test("salvar envia o modelo digitado livremente no PUT /api/config", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "PUT /api/config": (body) => jsonResponse({ ...CONFIG_FIXTURE, llm: { ...CONFIG_FIXTURE.llm, ...body.llm } }),
    },
  });
  const doc = dom.window.document;

  doc.querySelector("#btn-settings").click();
  await waitFor(
    () => !doc.querySelector("#modal-settings").hidden,
    { label: "modal de configurações abrir" },
  );

  const form = doc.querySelector("#form-settings");
  form.elements.llm_model.value = "modelo-que-ninguem-listou:tag-livre";
  form.elements.llm_validate_model.value = "";

  form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await waitFor(
    () => calls.some((c) => c.method === "PUT" && c.url === "/api/config"),
    { label: "PUT /api/config" },
  );

  const put = calls.find((c) => c.method === "PUT" && c.url === "/api/config");
  assert.equal(put.body.llm.model, "modelo-que-ninguem-listou:tag-livre");
  assert.equal(put.body.llm.validate_model, "");

  // deixa o handler do submit (closeModal/toast) terminar antes do close
  await new Promise((r) => setTimeout(r, 50));
});