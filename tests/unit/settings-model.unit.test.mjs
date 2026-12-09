// Testes unitários da seleção de modelos (ticket 34).
//
// Os campos de modelo são comboboxes de seleção com busca: os models vêm da
// API do harness LLM (GET /api/models) e o valor só pode ser escolhido na
// lista — não é texto livre. Estes testes sobem o frontend em jsdom com um
// `fetch` 100% mockado — nenhuma chamada real de rede/serviço acontece.
//
// Cobre:
//   - os campos são comboboxes (busca + lista + input hidden com o name certo)
//   - abrir as configurações chama GET /api/models e popula a lista
//   - digitar na busca filtra a lista; valor livre não vira seleção
//   - clicar numa opção define o valor (hidden + campo de busca)
//   - salvar envia o modelo escolhido no PUT /api/config
//   - trocar base_url/api_key recarrega os models com os parâmetros do form
//   - o botão ↻ recarrega os models manualmente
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
    model: "modelo-salvo",
    validate_model: "modelo-validacao",
    max_retries: 3,
  },
};

// models que o endpoint (mockado) devolve para GET /api/models
const ENDPOINT_MODELS = ["qwen3-coder:latest", "llama-3.1-8b", "embeddings-nico"];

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
 * em `calls` (com url sem query em `url` e a url completa em `fullUrl`) e
 * respondida a partir de `routes` (chave: "METHOD /path"); o padrão responde
 * vazio com 200. Nenhuma rede é tocada.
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
    const fullUrl = String(input);
    const url = fullUrl.split("?")[0];
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, fullUrl, body });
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

/** Abre o modal de settings e espera o loadModels automático terminar. */
async function openSettings(dom, { calls } = {}) {
  const doc = dom.window.document;
  doc.querySelector("#btn-settings").click();
  await waitFor(() => !doc.querySelector("#modal-settings").hidden, {
    label: "modal de configurações abrir",
  });
  await waitFor(() => calls.some((c) => c.method === "GET" && c.url === "/api/models"), {
    label: "GET /api/models ao abrir as configurações",
  });
  // dá uma volta no event loop para o setOptions dos combos rodar
  await new Promise((r) => setTimeout(r, 20));
  return doc;
}

/** Abre a lista do combobox focando a busca (o foco abre e mostra a lista completa). */
function openCombo(doc, comboSel) {
  const search = doc.querySelector(`${comboSel} .combo-search`);
  search.dispatchEvent(new doc.defaultView.Event("focus", { bubbles: true }));
  return search;
}

function typeSearch(doc, comboSel, text) {
  const search = doc.querySelector(`${comboSel} .combo-search`);
  search.value = text;
  search.dispatchEvent(new doc.defaultView.Event("input", { bubbles: true }));
  return search;
}

function optionLabels(doc, comboSel) {
  return [...doc.querySelectorAll(`${comboSel} .combo-list li[data-value]`)].map(
    (li) => li.dataset.value,
  );
}

test("campos de modelo são comboboxes com busca e hidden com o name certo", async () => {
  const dom = loadApp();
  const doc = dom.window.document;

  for (const [comboSel, name] of [
    ["#combo-model", "llm_model"],
    ["#combo-validate-model", "llm_validate_model"],
  ]) {
    const combo = doc.querySelector(comboSel);
    assert.ok(combo, `${comboSel} deve existir`);
    const search = combo.querySelector(".combo-search");
    assert.ok(search, "campo de busca deve existir");
    assert.equal(search.getAttribute("role"), "combobox");
    assert.ok(combo.querySelector(".combo-caret"), "botão caret deve existir");
    const list = combo.querySelector(".combo-list");
    assert.ok(list, "lista dropdown deve existir");
    assert.equal(list.getAttribute("role"), "listbox");
    assert.ok(list.hidden, "lista começa fechada");
    // o valor fica num input hidden com o name que o form já usava
    const hidden = combo.querySelector(`input[type="hidden"][name="${name}"]`);
    assert.ok(hidden, `input hidden name=${name} deve existir`);
    // não existe mais input de texto livre para o modelo
    const textInputs = doc.querySelectorAll(
      `#form-settings input[name="${name}"]:not([type="hidden"])`,
    );
    assert.equal(textInputs.length, 0, `${name} não pode ser texto livre`);
  }

  // botão de recarregar os models do endpoint
  assert.ok(doc.querySelector("#btn-load-models"), "botão ↻ de recarregar deve existir");

  // deixa as chamadas de init (locale/projects/...) terminarem antes do close
  await new Promise((r) => setTimeout(r, 50));
});

test("abrir configurações chama GET /api/models e popula a lista dos comboboxes", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "GET /api/models": ENDPOINT_MODELS,
    },
  });
  const doc = await openSettings(dom, { calls });

  // o loadModels automático mandou o endpoint do form (base_url salvo)
  const modelsCall = calls.find((c) => c.method === "GET" && c.url === "/api/models");
  assert.ok(
    modelsCall.fullUrl.includes("base_url=") &&
      modelsCall.fullUrl.includes(encodeURIComponent(CONFIG_FIXTURE.llm.base_url)),
    `query deve levar o base_url do endpoint: ${modelsCall.fullUrl}`,
  );

  // abrindo a lista, as opções são as do endpoint + o valor salvo (que não
  // veio na lista, então é mantido no topo) + a opção "(não definido)"
  openCombo(doc, "#combo-model");
  const labels = optionLabels(doc, "#combo-model");
  for (const m of ENDPOINT_MODELS) {
    assert.ok(labels.includes(m), `opção "${m}" deve estar na lista`);
  }
  assert.ok(labels.includes("modelo-salvo"), "valor salvo deve permanecer na lista");
  assert.ok(labels.includes(""), 'opção "(not defined)" com value="" deve existir');

  // o valor atual aparece no campo de busca e no hidden
  const form = doc.querySelector("#form-settings");
  assert.equal(form.elements.llm_model.value, "modelo-salvo");
  assert.equal(
    doc.querySelector("#combo-model .combo-search").value,
    "modelo-salvo",
  );
});

test("digitar na busca filtra a lista; texto livre não seleciona nada", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "GET /api/models": ENDPOINT_MODELS,
    },
  });
  const doc = await openSettings(dom, { calls });

  // busca por "llama" mostra só o modelo correspondente
  typeSearch(doc, "#combo-model", "llama");
  const filtered = optionLabels(doc, "#combo-model");
  assert.deepEqual(filtered, ["llama-3.1-8b"]);

  // busca sem correspondência: mensagem de "nada corresponde" e valor intacto
  typeSearch(doc, "#combo-model", "zzz-inexistente");
  const list = doc.querySelector("#combo-model .combo-list");
  assert.equal(list.querySelectorAll("li[data-value]").length, 0);
  assert.match(
    list.textContent,
    /no models match/i,
    "deve avisar que nenhum modelo corresponde à busca",
  );
  // o valor continua sendo o escolhido — texto livre não vira seleção
  const form = doc.querySelector("#form-settings");
  assert.equal(form.elements.llm_model.value, "modelo-salvo");

  // fechar sem seleção devolve o valor escolhido ao campo de busca
  doc
    .querySelector("#combo-model .combo-search")
    .dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(doc.querySelector("#combo-model .combo-search").value, "modelo-salvo");
  assert.ok(doc.querySelector("#combo-model .combo-list").hidden, "lista fecha no Escape");
});

test("clicar numa opção define o valor no hidden e no campo de busca", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "GET /api/models": ENDPOINT_MODELS,
    },
  });
  const doc = await openSettings(dom, { calls });

  openCombo(doc, "#combo-model");
  const option = doc.querySelector('#combo-model .combo-list li[data-value="embeddings-nico"]');
  assert.ok(option, "opção do endpoint deve estar renderizada");
  option.click();

  const form = doc.querySelector("#form-settings");
  assert.equal(form.elements.llm_model.value, "embeddings-nico");
  assert.equal(doc.querySelector("#combo-model .combo-search").value, "embeddings-nico");
  assert.ok(doc.querySelector("#combo-model .combo-list").hidden, "lista fecha ao escolher");

  // o combobox de validação tem comportamento independente
  openCombo(doc, "#combo-validate-model");
  doc
    .querySelector('#combo-validate-model .combo-list li[data-value="llama-3.1-8b"]')
    .click();
  assert.equal(form.elements.llm_validate_model.value, "llama-3.1-8b");
  assert.equal(form.elements.llm_model.value, "embeddings-nico");
});

test("salvar envia o modelo escolhido no PUT /api/config", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "GET /api/models": ENDPOINT_MODELS,
      "PUT /api/config": (body) =>
        jsonResponse({ ...CONFIG_FIXTURE, llm: { ...CONFIG_FIXTURE.llm, ...body.llm } }),
    },
  });
  const doc = await openSettings(dom, { calls });

  // escolhe um model da lista carregada da API
  openCombo(doc, "#combo-model");
  doc.querySelector('#combo-model .combo-list li[data-value="qwen3-coder:latest"]').click();
  // e limpa o de validação escolhendo "(not defined)"
  openCombo(doc, "#combo-validate-model");
  doc.querySelector('#combo-validate-model .combo-list li[data-value=""]').click();

  const form = doc.querySelector("#form-settings");
  form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await waitFor(
    () => calls.some((c) => c.method === "PUT" && c.url === "/api/config"),
    { label: "PUT /api/config" },
  );

  const put = calls.find((c) => c.method === "PUT" && c.url === "/api/config");
  assert.equal(put.body.llm.model, "qwen3-coder:latest");
  assert.equal(put.body.llm.validate_model, "");

  // deixa o handler do submit (closeModal/toast) terminar antes do close
  await new Promise((r) => setTimeout(r, 50));
});

test("trocar base_url/api_key recarrega os models com os parâmetros do form", async () => {
  const calls = [];
  let modelsCalls = 0;
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      // primeira carga devolve os models do endpoint salvo; a segunda
      // (após a troca) devolve outros, para provar que a lista foi repovoada
      "GET /api/models": () => {
        modelsCalls += 1;
        return jsonResponse(
          modelsCalls === 1 ? ENDPOINT_MODELS : ["modelo-do-outro-endpoint"],
        );
      },
    },
  });
  const doc = await openSettings(dom, { calls });
  assert.equal(
    calls.filter((c) => c.url === "/api/models").length,
    1,
    "loadModels automático ao abrir",
  );

  // abre a lista do combobox para observar a repopulação em tempo real
  openCombo(doc, "#combo-model");
  assert.ok(optionLabels(doc, "#combo-model").includes("qwen3-coder:latest"));

  // usuário troca o endpoint no form (ainda não salvo)
  const form = doc.querySelector("#form-settings");
  form.elements.llm_base_url.value = "http://outro-endpoint:9999/v1";
  form.elements.llm_api_key.value = "chave-nova";
  form.elements.llm_base_url.dispatchEvent(
    new doc.defaultView.Event("change", { bubbles: true }),
  );

  // a lista é repovoada com os models do novo endpoint
  await waitFor(
    () => optionLabels(doc, "#combo-model").includes("modelo-do-outro-endpoint"),
    { label: "lista repovoada após trocar o endpoint" },
  );

  const last = [...calls].reverse().find((c) => c.url === "/api/models");
  assert.ok(
    last.fullUrl.includes(encodeURIComponent("http://outro-endpoint:9999/v1")),
    `query deve levar o novo base_url: ${last.fullUrl}`,
  );
  assert.ok(
    last.fullUrl.includes("api_key=chave-nova"),
    `query deve levar a api_key do form: ${last.fullUrl}`,
  );
});

test("botão ↻ recarrega os models e avisa quantos encontrou", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "GET /api/models": ENDPOINT_MODELS,
    },
  });
  const doc = await openSettings(dom, { calls });
  const before = calls.filter((c) => c.url === "/api/models").length;

  doc.querySelector("#btn-load-models").click();
  await waitFor(
    () => calls.filter((c) => c.url === "/api/models").length > before,
    { label: "novo GET /api/models após clicar no ↻" },
  );
  await waitFor(() => !doc.querySelector("#toast").hidden, { label: "toast de confirmação" });

  const toast = doc.querySelector("#toast");
  assert.match(
    toast.textContent,
    /3 model\(s\) found/,
    `toast deve informar a quantidade encontrada: "${toast.textContent}"`,
  );

  // deixa o timer do toast terminar antes do close
  await new Promise((r) => setTimeout(r, 50));
});

test("falha ao listar models mostra erro no combobox e não bloqueia o form", async () => {
  const calls = [];
  const dom = loadApp({
    calls,
    routes: {
      "GET /api/locale": { locale: "en-us" },
      "GET /api/config": CONFIG_FIXTURE,
      "GET /api/models": () => jsonResponse({ error: "endpoint fora do ar" }, 502),
    },
  });
  const doc = await openSettings(dom, { calls });

  openCombo(doc, "#combo-model");
  const list = doc.querySelector("#combo-model .combo-list");
  assert.match(
    list.textContent,
    /endpoint fora do ar|error/i,
    `erro do endpoint deve aparecer na lista: "${list.textContent}"`,
  );
  // mesmo com erro, o valor salvo permanece selecionável/salvável
  const form = doc.querySelector("#form-settings");
  assert.equal(form.elements.llm_model.value, "modelo-salvo");
});