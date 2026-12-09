"use strict";

const state = {
  projects: [],
  currentProjectId: null,
  tickets: [],
  config: null,
  dragTicketId: null,
  detailTicketId: null,
  autoplay: null,
  questions: [],
  currentQuestionId: null,
  questionDismissed: false,
  // "mostrar todos" nas colunas Done/Failed (revela tickets com mais de 14 dias)
  showOld: { done: false, failed: false },
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// ---------- i18n ----------

// Dicionários de tradução. "en-us" é o padrão; chaves ausentes caem nele.
const I18N = {
  "en-us": {
    "sidebar.projects": "Projects",
    "btn.addProject": "+ Project",
    "btn.autoplay": "▶▶ Autoplay",
    "btn.autoplay.title": "The LLM picks and runs To Do tasks automatically, respecting the concurrent task limit",
    "btn.autoplayStop": "⏹ Stop autoplay",
    "btn.autoplayStop.title": "Interrupts the current task (back to To Do) and disables autoplay",
    "btn.worktrees": "🌳 Worktrees",
    "btn.worktrees.title": "View and remove the worktrees created by tasks",
    "btn.settings": "⚙ Settings",
    "project.select": "Select a project",
    "project.edit": "✎ Edit project",
    "project.delete": "🗑 Delete",
    "project.autoplay": "▶▶ Project autoplay",
    "project.autoplay.title": "Runs this project's To Do tasks in sequence, chosen by the LLM",
    "ticket.add": "+ Task",
    "col.todo": "To Do",
    "col.doing": "Doing",
    "col.validating": "Validating",
    "col.done": "Done",
    "col.failed": "Failed",
    "col.showAll": "show all ({n})",
    "col.showAll.title": "Show {n} ticket(s) older than {days} days in {column}",
    "col.hideOld": "hide old",
    "col.hideOld.title": "Hide tickets older than {days} days in {column}",
    "empty.state": "Register a project in the sidebar to get started.",
    "common.optional": "(optional)",
    "common.cancel": "Cancel",
    "common.save": "Save",
    "common.close": "Close",
    "common.loading": "loading…",
    "common.error": "error: {msg}",
    "project.field.name": "Name",
    "project.field.name.placeholder": "My project",
    "project.field.path": "Repository path",
    "project.field.path.placeholder": "/home/user/Projects/my-app",
    "project.field.path.browse": "Browse directories",
    "project.field.baseBranch": "Base branch",
    "project.field.wip": "WIP limit",
    "project.field.wip.hint": "(max tasks in Doing; 0 = no limit)",
    "modal.project.new": "New project",
    "modal.project.edit": "Edit project",
    "confirm.deleteProject": "Delete the project \"{name}\" and all its tasks?",
    "toast.projectCreated": "Project created",
    "toast.projectUpdated": "Project updated",
    "toast.projectDeleted": "Project deleted",
    "ticket.field.title": "Title",
    "ticket.field.title.placeholder": "e.g. Add JWT authentication",
    "ticket.field.description": "Description",
    "ticket.field.description.hint": "(prompt for the agent)",
    "ticket.field.description.placeholder": "Describe the task in detail. The agent will receive this text as instruction.",
    "modal.ticket.new": "New task",
    "modal.ticket.edit": "Edit task",
    "toast.taskCreated": "Task created",
    "toast.taskUpdated": "Task updated",
    "toast.taskDeleted": "Task deleted",
    "toast.taskSent": "Task sent to the harness",
    "toast.taskCancelled": "Execution interrupted; the task went back to To Do",
    "badge.running": "⚙ running",
    "badge.question": "❓ question",
    "badge.question.title": "The agent asked a question; click to answer",
    "badge.attempts": "attempt {n}/3",
    "badge.time.title": "time in Doing + Validating",
    "badge.entered": "entered the current column at {time}",
    "card.play.title": "Play",
    "card.cancel.title": "Interrupt execution",
    "detail.runs": "Runs",
    "detail.timeline": "Timeline",
    "detail.delete": "Delete task",
    "detail.cancel": "⏹ Interrupt",
    "detail.edit": "Edit",
    "detail.play": "▶ Play",
    "detail.reprocess": "↻ Reprocess",
    "detail.noDescription": "(no description)",
    "detail.attempts": "{n} attempt(s)",
    "detail.noTime": "no time recorded",
    "detail.noRuns": "no runs yet",
    "detail.noOutput": "(no output)",
    "confirm.deleteTicket": "Delete this task?",
    "autoplay.start": "▶▶ Autoplay",
    "autoplay.resume": "▶ Resume autoplay",
    "autoplay.pause": "⏸ Pause autoplay",
    "autoplay.paused": "⏸ autoplay paused",
    "autoplay.runningTasks": "🤖 running {n} task(s): {ids}",
    "autoplay.choosing": "🤖 choosing next tasks…",
    "toast.autoplayStarted": "Autoplay started: the LLM will choose the next tasks",
    "toast.autoplayResumed": "Autoplay resumed",
    "toast.autoplayPaused": "Autoplay paused; running tasks were interrupted",
    "toast.autoplayStopped": "Autoplay stopped; running tasks were interrupted and went back to To Do",
    "toast.autoplayProject": "Autoplay started for this project",
    "worktrees.title": "Active worktrees",
    "worktrees.empty": "no worktree created yet. They are created when a task runs.",
    "worktrees.remove": "🗑 Remove",
    "worktrees.remove.disabledTitle": "interrupt the task before removing",
    "confirm.removeWorktree": "Remove this task's worktree? The working branch will be kept.",
    "toast.worktreeRemoved": "Worktree removed",
    "questions.title": "❓ The task needs your decision",
    "questions.freeAnswer": "Free answer",
    "questions.freeAnswer.placeholder": "Or write your answer…",
    "questions.later": "Answer later",
    "questions.answer": "Answer",
    "questions.banner": "❓ {n} question(s) waiting for an answer — click to open",
    "questions.noneForTicket": "No pending question for this task",
    "questions.emptyAnswer": "Write an answer or choose an option",
    "toast.answerSent": "Answer sent; the task will continue",
    "fs.title": "Select directory",
    "fs.select": "Select this directory",
    "fs.empty": "no subdirectories",
    "settings.title": "Settings",
    "settings.interface": "Interface",
    "settings.locale": "Language",
    "settings.harness": "Harness",
    "settings.harnessDefault": "Default harness",
    "settings.maxConcurrent": "Max concurrent tasks",
    "settings.maxConcurrent.hint": "how many tasks the runner executes at the same time",
    "settings.llm": "LLM (OpenAI-compatible / llama.cpp)",
    "settings.baseUrl": "Base URL",
    "settings.apiKey": "API key",
    "settings.model": "Model (coding)",
    "settings.validateModel": "Model (validation)",
    "settings.validateModel.hint": "(empty = same)",
    "settings.maxRetries": "Max fix retries",
    "settings.listModels": "List models",
    "settings.listModels.title": "List the models available on the selected endpoint",
    "settings.notDefined": "(not set)",
    "settings.model.search": "Search model…",
    "settings.model.none": "no models returned by the endpoint",
    "settings.model.noMatch": "no models match the search",
    "toast.modelsFound": "{n} model(s) found",
    "toast.configSaved": "Settings saved",
  },
  "pt-br": {
    "sidebar.projects": "Projetos",
    "btn.addProject": "+ Projeto",
    "btn.autoplay": "▶▶ Autoplay",
    "btn.autoplay.title": "O LLM escolhe e executa as tarefas To Do automaticamente, respeitando o limite de tarefas simultâneas",
    "btn.autoplayStop": "⏹ Parar autoplay",
    "btn.autoplayStop.title": "Interrompe a tarefa atual (volta para To Do) e desativa o autoplay",
    "btn.worktrees": "🌳 Worktrees",
    "btn.worktrees.title": "Ver e remover os worktrees criados pelas tarefas",
    "btn.settings": "⚙ Configurações",
    "project.select": "Selecione um projeto",
    "project.edit": "✎ Editar projeto",
    "project.delete": "🗑 Excluir",
    "project.autoplay": "▶▶ Autoplay projeto",
    "project.autoplay.title": "Executa as tarefas To Do deste projeto em sequência, escolhidas pelo LLM",
    "ticket.add": "+ Tarefa",
    "col.todo": "To Do",
    "col.doing": "Doing",
    "col.validating": "Validating",
    "col.done": "Done",
    "col.failed": "Failed",
    "col.showAll": "mostrar todos ({n})",
    "col.showAll.title": "Mostrar {n} ticket(s) com mais de {days} dias em {column}",
    "col.hideOld": "ocultar antigos",
    "col.hideOld.title": "Ocultar tickets com mais de {days} dias em {column}",
    "empty.state": "Cadastre um projeto na barra lateral para começar.",
    "common.optional": "(opcional)",
    "common.cancel": "Cancelar",
    "common.save": "Salvar",
    "common.close": "Fechar",
    "common.loading": "carregando…",
    "common.error": "erro: {msg}",
    "project.field.name": "Nome",
    "project.field.name.placeholder": "Meu projeto",
    "project.field.path": "Path do repositório",
    "project.field.path.placeholder": "/home/user/Projects/meu-app",
    "project.field.path.browse": "Navegar nos diretórios",
    "project.field.baseBranch": "Branch base",
    "project.field.wip": "Limite WIP",
    "project.field.wip.hint": "(máx. de tarefas em Doing; 0 = sem limite)",
    "modal.project.new": "Novo projeto",
    "modal.project.edit": "Editar projeto",
    "confirm.deleteProject": "Excluir o projeto \"{name}\" e todas as suas tarefas?",
    "toast.projectCreated": "Projeto criado",
    "toast.projectUpdated": "Projeto atualizado",
    "toast.projectDeleted": "Projeto excluído",
    "ticket.field.title": "Título",
    "ticket.field.title.placeholder": "Ex.: Adicionar autenticação JWT",
    "ticket.field.description": "Descrição",
    "ticket.field.description.hint": "(prompt para o agente)",
    "ticket.field.description.placeholder": "Descreva a tarefa em detalhes. O agente receberá este texto como instrução.",
    "modal.ticket.new": "Nova tarefa",
    "modal.ticket.edit": "Editar tarefa",
    "toast.taskCreated": "Tarefa criada",
    "toast.taskUpdated": "Tarefa atualizada",
    "toast.taskDeleted": "Tarefa excluída",
    "toast.taskSent": "Tarefa enviada para o harness",
    "toast.taskCancelled": "Execução interrompida; a tarefa voltou para To Do",
    "badge.running": "⚙ rodando",
    "badge.question": "❓ pergunta",
    "badge.question.title": "O agente fez uma pergunta; clique para responder",
    "badge.attempts": "tentativa {n}/3",
    "badge.time.title": "tempo em Doing + Validating",
    "badge.entered": "entrou na coluna atual em {time}",
    "card.play.title": "Play",
    "card.cancel.title": "Interromper execução",
    "detail.runs": "Execuções",
    "detail.timeline": "Linha do tempo",
    "detail.delete": "Excluir tarefa",
    "detail.cancel": "⏹ Interromper",
    "detail.edit": "Editar",
    "detail.play": "▶ Play",
    "detail.reprocess": "↻ Reprocessar",
    "detail.noDescription": "(sem descrição)",
    "detail.attempts": "{n} tentativa(s)",
    "detail.noTime": "sem tempo registrado",
    "detail.noRuns": "nenhuma execução ainda",
    "detail.noOutput": "(sem saída)",
    "confirm.deleteTicket": "Excluir esta tarefa?",
    "autoplay.start": "▶▶ Autoplay",
    "autoplay.resume": "▶ Retomar autoplay",
    "autoplay.pause": "⏸ Pausar autoplay",
    "autoplay.paused": "⏸ autoplay pausado",
    "autoplay.runningTasks": "🤖 rodando {n} tarefa(s): {ids}",
    "autoplay.choosing": "🤖 escolhendo próximas tarefas…",
    "toast.autoplayStarted": "Autoplay iniciado: o LLM vai escolher as próximas tarefas",
    "toast.autoplayResumed": "Autoplay retomado",
    "toast.autoplayPaused": "Autoplay pausado; as tarefas em execução foram interrompidas",
    "toast.autoplayStopped": "Autoplay parado; as tarefas em execução foram interrompidas e voltaram para To Do",
    "toast.autoplayProject": "Autoplay iniciado para este projeto",
    "worktrees.title": "Worktrees ativos",
    "worktrees.empty": "nenhum worktree criado ainda. Eles são criados quando uma tarefa é executada.",
    "worktrees.remove": "🗑 Remover",
    "worktrees.remove.disabledTitle": "interrompa a tarefa antes de remover",
    "confirm.removeWorktree": "Remover o worktree desta tarefa? A branch de trabalho será mantida.",
    "toast.worktreeRemoved": "Worktree removido",
    "questions.title": "❓ A tarefa precisa da sua decisão",
    "questions.freeAnswer": "Resposta livre",
    "questions.freeAnswer.placeholder": "Ou escreva sua resposta…",
    "questions.later": "Responder depois",
    "questions.answer": "Responder",
    "questions.banner": "❓ {n} pergunta(s) aguardando resposta — clique para abrir",
    "questions.noneForTicket": "Nenhuma pergunta pendente para esta tarefa",
    "questions.emptyAnswer": "Escreva uma resposta ou escolha uma opção",
    "toast.answerSent": "Resposta enviada; a tarefa vai continuar",
    "fs.title": "Selecionar diretório",
    "fs.select": "Selecionar este diretório",
    "fs.empty": "nenhum subdiretório",
    "settings.title": "Configurações",
    "settings.interface": "Interface",
    "settings.locale": "Idioma",
    "settings.harness": "Harness",
    "settings.harnessDefault": "Harness padrão",
    "settings.maxConcurrent": "Máx. tarefas simultâneas",
    "settings.maxConcurrent.hint": "quantas tarefas o runner executa ao mesmo tempo",
    "settings.llm": "LLM (OpenAI-compatible / llama.cpp)",
    "settings.baseUrl": "Base URL",
    "settings.apiKey": "API key",
    "settings.model": "Modelo (codificação)",
    "settings.validateModel": "Modelo (validação)",
    "settings.validateModel.hint": "(vazio = mesmo)",
    "settings.maxRetries": "Máx. tentativas de correção",
    "settings.listModels": "Listar modelos",
    "settings.listModels.title": "Lista os modelos disponíveis no endpoint selecionado",
    "settings.notDefined": "(não definido)",
    "settings.model.search": "Buscar modelo…",
    "settings.model.none": "nenhum modelo retornado pelo endpoint",
    "settings.model.noMatch": "nenhum modelo corresponde à busca",
    "toast.modelsFound": "{n} modelo(s) encontrado(s)",
    "toast.configSaved": "Configurações salvas",
  },
};

let locale = "en-us";

// Locale BCP-47 usado nas formatações de data (Intl).
const DATE_LOCALES = { "en-us": "en-US", "pt-br": "pt-BR" };

/** Locale BCP-47 para formatação de datas. */
function dateLocale() {
  return DATE_LOCALES[locale] || "en-US";
}

/** Traduz uma chave; `{var}` é substituído por `vars.var`. */
function t(key, vars = {}) {
  const dict = I18N[locale] || I18N["en-us"];
  let s = dict[key] ?? I18N["en-us"][key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/** Aplica as traduções ao markup estático (data-i18n / -title / -placeholder / -aria). */
function applyI18n() {
  $$("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  $$("[data-i18n-title]").forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  $$("[data-i18n-placeholder]").forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  $$("[data-i18n-aria]").forEach((el) => { el.setAttribute("aria-label", t(el.dataset.i18nAria)); });
}

/** Troca o idioma ativo e reaplica as traduções. */
function setLocale(loc) {
  locale = String(loc || "en-us").toLowerCase();
  if (!I18N[locale]) locale = "en-us";
  document.documentElement.lang = dateLocale();
  applyI18n();
}

/** Carrega o idioma configurado no servidor (best-effort; padrão en-us). */
async function initI18n() {
  try {
    const d = await api("/api/locale");
    setLocale(d.locale);
  } catch {
    setLocale("en-us");
  }
}

// ---------- helpers ----------

async function api(path, method = "GET", body = null) {
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(path, opts);
  if (resp.status === 204) return null;
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    throw new Error((data && data.error) || `HTTP ${resp.status}`);
  }
  return data;
}

let toastTimer = null;
function toast(msg, isError = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.className = "toast" + (isError ? " error" : "");
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

function fmtDuration(secs) {
  if (!secs || secs <= 0) return "0s";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function fmtTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString(dateLocale(), {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

/** Data + hora (sem segundos), para o badge do card. */
function fmtDateTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString(dateLocale(), {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });
}

/** Colunas terminais: ordenação por data de entrada e filtro de tickets antigos. */
const TERMINAL_STATUSES = ["done", "failed"];
const OLD_COLUMN_DAYS = 14;
const OLD_COLUMN_MS = OLD_COLUMN_DAYS * 24 * 60 * 60 * 1000;

/** Data (ms since epoch) em que o ticket entrou na coluna atual; null se desconhecida. */
function enteredAtMs(t) {
  const ms = new Date(t.status_changed_at || t.updated_at || t.created_at).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function openModal(id) { $(id).hidden = false; syncRoute(); }
function closeModal(id) {
  $(id).hidden = true;
  if (id === "#modal-detail") state.detailTicketId = null;
  syncRoute();
}

// ---------- routing (hash-based, survives refresh) ----------
// hash format: #p/<projectId>/t/<ticketId>/config/worktrees (any subset, in order)

function modalHash() {
  const parts = [];
  if (state.currentProjectId !== null) parts.push(`p/${state.currentProjectId}`);
  if (!$("#modal-detail").hidden && state.detailTicketId !== null) {
    parts.push(`t/${state.detailTicketId}`);
  }
  if (!$("#modal-settings").hidden) parts.push("config");
  if (!$("#modal-worktrees").hidden) parts.push("worktrees");
  return parts.length ? "#" + parts.join("/") : "";
}

function syncRoute() {
  const h = modalHash();
  if (location.hash === h) return;
  const base = location.pathname + location.search;
  history.replaceState(null, "", h ? base + h : base);
}

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const route = { projectId: null, ticketId: null, settings: false, worktrees: false };
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === "p" && parts[i + 1] !== undefined) {
      route.projectId = Number(parts[++i]);
    } else if (parts[i] === "t" && parts[i + 1] !== undefined) {
      route.ticketId = Number(parts[++i]);
    } else if (parts[i] === "config") {
      route.settings = true;
    } else if (parts[i] === "worktrees") {
      route.worktrees = true;
    }
  }
  return route;
}

// ---------- projects ----------

async function loadProjects() {
  state.projects = await api("/api/projects");
  renderProjectList();
  if (state.currentProjectId === null && state.projects.length > 0) {
    selectProject(state.projects[0].id);
  }
  if (state.currentProjectId !== null &&
      !state.projects.some((p) => p.id === state.currentProjectId)) {
    // project no longer exists (e.g. deleted or stale hash): fall back to the first one
    state.currentProjectId = state.projects.length > 0 ? state.projects[0].id : null;
    selectProject(state.currentProjectId);
  }
}

function renderProjectList() {
  const ul = $("#project-list");
  ul.innerHTML = "";
  for (const p of state.projects) {
    const li = document.createElement("li");
    li.className = p.id === state.currentProjectId ? "active" : "";
    li.innerHTML = `
      <span class="proj-name" title="${escapeHtml(p.path)}">${escapeHtml(p.name)}</span>
      <span class="proj-count">${p.ticket_count}</span>`;
    li.addEventListener("click", () => selectProject(p.id));
    ul.appendChild(li);
  }
}

function selectProject(id) {
  state.currentProjectId = id;
  renderProjectList();
  const project = state.projects.find((p) => p.id === id);
  $("#project-title").textContent = project ? project.name : t("project.select");
  $("#project-meta").textContent = project ? project.path : "";
  const has = !!project;
  $("#btn-add-ticket").hidden = !has;
  $("#btn-edit-project").hidden = !has;
  $("#btn-delete-project").hidden = !has;
  $("#btn-autoplay-project").hidden = !has;
  $("#board").style.display = has ? "flex" : "none";
  $("#empty-state").hidden = has;
  syncRoute();
  if (has) loadBoard();
}

// ---------- board ----------

async function loadBoard() {
  if (state.currentProjectId === null) return;
  try {
    state.tickets = await api(`/api/projects/${state.currentProjectId}/board`);
    renderBoard();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderBoard() {
  const project = state.projects.find((p) => p.id === state.currentProjectId);
  for (const status of ["todo", "doing", "validating", "done", "failed"]) {
    const body = document.querySelector(`[data-drop="${status}"]`);
    body.innerHTML = "";
    let tickets = state.tickets.filter((t) => t.status === status);
    const countEl = document.querySelector(`[data-count="${status}"]`);
    countEl.classList.remove("wip-full");

    if (TERMINAL_STATUSES.includes(status)) {
      // Done/Failed: mais recentes primeiro (data de entrada na coluna, DESC);
      // tickets com mais de OLD_COLUMN_DAYS dias ficam ocultos até "mostrar todos"
      tickets.sort((a, b) => {
        const ma = enteredAtMs(a);
        const mb = enteredAtMs(b);
        if (ma === null && mb === null) return 0;
        if (ma === null) return 1; // data desconhecida vai para o fim
        if (mb === null) return -1;
        return mb - ma;
      });
      const cutoff = Date.now() - OLD_COLUMN_MS;
      const recent = tickets.filter((t) => {
        const ms = enteredAtMs(t);
        return ms === null || ms >= cutoff;
      });
      renderColumnToggle(status, tickets.length - recent.length);
      if (!state.showOld[status]) tickets = recent;
    }

    countEl.textContent = tickets.length;
    if (status === "doing" && project && project.wip_limit > 0) {
      // show the WIP limit next to the Doing count (e.g. "1/2")
      countEl.textContent = `${tickets.length}/${project.wip_limit}`;
      countEl.classList.toggle("wip-full", tickets.length >= project.wip_limit);
    }
    for (const t of tickets) body.appendChild(renderCard(t));
  }
}

/** Botão "mostrar todos (N)" / "ocultar antigos" no header das colunas Done/Failed. */
function renderColumnToggle(status, hiddenOldCount) {
  const btn = document.querySelector(`[data-toggle="${status}"]`);
  if (!btn) return;
  const label = t(`col.${status}`);
  if (state.showOld[status]) {
    btn.hidden = false;
    btn.textContent = t("col.hideOld");
    btn.title = t("col.hideOld.title", { days: OLD_COLUMN_DAYS, column: label });
  } else if (hiddenOldCount > 0) {
    btn.hidden = false;
    btn.textContent = t("col.showAll", { n: hiddenOldCount });
    btn.title = t("col.showAll.title", { n: hiddenOldCount, days: OLD_COLUMN_DAYS, column: label });
  } else {
    btn.hidden = true;
  }
}

function setupColumnToggles() {
  $$("[data-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const status = btn.dataset.toggle;
      state.showOld[status] = !state.showOld[status];
      renderBoard();
    });
  });
}

function renderCard(ticket) {
  const card = document.createElement("div");
  card.className = "card" + (ticket.running ? " running" : "");
  card.draggable = true;
  card.dataset.id = ticket.id;

  const badges = [];
  if (ticket.running) badges.push(`<span class="badge badge-running">${t("badge.running")}</span>`);
  if (ticket.pending_question) {
    badges.push(`<span class="badge badge-question" title="${escapeHtml(t("badge.question.title"))}">${t("badge.question")}</span>`);
  }
  if (ticket.attempts > 0) {
    badges.push(`<span class="badge badge-attempts">${t("badge.attempts", { n: ticket.attempts + (ticket.status === "failed" ? 0 : 1) })}</span>`);
  }
  if (ticket.status === "doing" || ticket.status === "validating") {
    const workSecs = (ticket.durations.doing || 0) + (ticket.durations.validating || 0);
    badges.push(`<span class="badge badge-time" title="${escapeHtml(t("badge.time.title"))}">⏱ ${fmtDuration(workSecs)}</span>`);
  }
  const sinceIso = ticket.status_changed_at || ticket.updated_at;
  if (sinceIso) {
    badges.push(
      `<span class="badge badge-datetime" title="${escapeHtml(t("badge.entered", { time: fmtTime(sinceIso) }))}">📅 ${fmtDateTime(sinceIso)}</span>`,
    );
  }
  if (ticket.branch) {
    badges.push(`<span class="badge badge-branch" title="${escapeHtml(ticket.branch)}">⎇ ${escapeHtml(ticket.branch)}</span>`);
  }

  const canPlay = ticket.status === "todo" || ticket.status === "failed";
  card.innerHTML = `
    <div class="card-head">
      <span class="card-id">#${ticket.id}</span>
      <div class="card-title">${escapeHtml(ticket.title)}</div>
    </div>
    <div class="card-meta">
      ${badges.join("")}
      ${ticket.running ? `<button class="card-cancel" title="${escapeHtml(t("card.cancel.title"))}">⏹</button>` : ""}
      ${canPlay ? `<button class="card-play" title="${escapeHtml(t("card.play.title"))}">▶</button>` : ""}
    </div>`;

  const playBtn = card.querySelector(".card-play");
  if (playBtn) {
    playBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await api(`/api/tickets/${ticket.id}/play`, "POST");
        toast(t("toast.taskSent"));
        loadBoard();
        loadProjects();
      } catch (e) {
        toast(e.message, true);
      }
    });
  }

  const cancelBtn = card.querySelector(".card-cancel");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await api(`/api/tickets/${ticket.id}/cancel`, "POST");
        toast(t("toast.taskCancelled"));
        loadBoard();
        loadProjects();
        loadAutoplay();
      } catch (e) {
        toast(e.message, true);
      }
    });
  }

  const qBadge = card.querySelector(".badge-question");
  if (qBadge) {
    qBadge.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openQuestionForTicket(ticket.id);
    });
  }

  card.addEventListener("click", () => openDetail(ticket.id));
  card.addEventListener("dragstart", (ev) => {
    state.dragTicketId = ticket.id;
    card.classList.add("dragging");
    ev.dataTransfer.effectAllowed = "move";
  });
  card.addEventListener("dragend", () => {
    card.classList.remove("dragging");
    state.dragTicketId = null;
  });
  return card;
}

function setupDropZones() {
  $$(".column-body").forEach((zone) => {
    zone.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      zone.classList.add("drag-over");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("drag-over"));
    zone.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      zone.classList.remove("drag-over");
      const status = zone.dataset.drop;
      const id = state.dragTicketId;
      if (id === null) return;
      try {
        if (status === "doing") {
          await api(`/api/tickets/${id}/play`, "POST");
          toast(t("toast.taskSent"));
        } else {
          await api(`/api/tickets/${id}/move`, "POST", { status });
        }
        loadBoard();
        loadProjects();
      } catch (e) {
        toast(e.message, true);
        loadBoard();
        loadProjects();
      }
    });
  });
}

// ---------- ticket modal ----------

function openTicketModal(ticket = null) {
  const form = $("#form-ticket");
  form.reset();
  form.elements.id.value = ticket ? ticket.id : "";
  form.elements.title.value = ticket ? ticket.title : "";
  form.elements.description.value = ticket ? ticket.description : "";
  $("#modal-ticket-title").textContent = ticket ? t("modal.ticket.edit") : t("modal.ticket.new");
  openModal("#modal-ticket");
}

$("#form-ticket").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const id = form.elements.id.value;
  const body = {
    project_id: state.currentProjectId,
    title: form.elements.title.value,
    description: form.elements.description.value,
  };
  try {
    if (id) {
      await api(`/api/tickets/${id}`, "PUT", body);
    } else {
      await api("/api/tickets", "POST", body);
    }
    closeModal("#modal-ticket");
    toast(id ? t("toast.taskUpdated") : t("toast.taskCreated"));
    loadBoard();
    loadProjects();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#btn-add-ticket").addEventListener("click", () => openTicketModal());

// ---------- detail modal ----------

async function openDetail(id) {
  state.detailTicketId = id;
  try {
    const d = await api(`/api/tickets/${id}/detail`);
    $("#detail-title").textContent = d.title;
    $("#detail-description").textContent = d.description || t("detail.noDescription");

    const badges = [];
    badges.push(`<span class="badge">${t(`col.${d.status}`)}</span>`);
    if (d.running) badges.push(`<span class="badge badge-running">${t("badge.running")}</span>`);
    if (d.attempts > 0) badges.push(`<span class="badge badge-attempts">${t("detail.attempts", { n: d.attempts })}</span>`);
    if (d.branch) badges.push(`<span class="badge badge-branch" title="${escapeHtml(d.branch)}">⎇ ${escapeHtml(d.branch)}</span>`);
    $("#detail-badges").innerHTML = badges.join("");

    $("#detail-durations").innerHTML = Object.entries(d.durations)
      .filter(([, secs]) => secs > 0)
      .map(([status, secs]) =>
        `<span class="badge badge-time">${t(`col.${status}`)}: ${fmtDuration(secs)}</span>`)
      .join("") || `<span class="muted">${t("detail.noTime")}</span>`;

    $("#detail-runs").innerHTML = d.runs.length
      ? d.runs.map((r, i) => `
        <div class="run-item">
          <div class="run-summary" onclick="this.nextElementSibling.hidden = !this.nextElementSibling.hidden">
            <strong>#${d.runs.length - i}</strong>
            <span class="badge">${escapeHtml(r.harness)}</span>
            <span class="badge">${r.status}${r.exit_code !== null ? ` (exit ${r.exit_code})` : ""}</span>
            <span class="muted">${fmtTime(r.started_at)}</span>
          </div>
          <div class="run-output" hidden>${escapeHtml(r.output || t("detail.noOutput"))}</div>
        </div>`).join("")
      : `<div class="muted">${t("detail.noRuns")}</div>`;

    $("#detail-events").innerHTML = d.events.map((e) => `
      <li>
        ${e.from_status ? `${e.from_status} → ` : ""}<strong>${e.to_status}</strong>
        <span class="muted">(${e.kind})</span>
        <span class="tl-time">${fmtTime(e.created_at)}</span>
        ${e.detail ? `<span class="tl-detail">${escapeHtml(e.detail)}</span>` : ""}
      </li>`).join("");

    const playBtn = $("#detail-play");
    const playable = d.status === "todo" || d.status === "failed";
    playBtn.hidden = !playable || d.running;
    playBtn.textContent = d.status === "failed" ? t("detail.reprocess") : t("detail.play");
    $("#detail-cancel").hidden = !d.running;

    openModal("#modal-detail");
  } catch (e) {
    toast(e.message, true);
  }
}

$("#detail-play").addEventListener("click", async () => {
  try {
    await api(`/api/tickets/${state.detailTicketId}/play`, "POST");
    closeModal("#modal-detail");
    toast(t("toast.taskSent"));
    loadBoard();
    loadProjects();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#detail-cancel").addEventListener("click", async () => {
  try {
    await api(`/api/tickets/${state.detailTicketId}/cancel`, "POST");
    closeModal("#modal-detail");
    toast(t("toast.taskCancelled"));
    loadBoard();
    loadProjects();
    loadAutoplay();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#detail-edit").addEventListener("click", async () => {
  const t = state.tickets.find((x) => x.id === state.detailTicketId);
  closeModal("#modal-detail");
  if (t) openTicketModal(t);
});

$("#detail-delete").addEventListener("click", async () => {
  if (!confirm(t("confirm.deleteTicket"))) return;
  try {
    await api(`/api/tickets/${state.detailTicketId}`, "DELETE");
    closeModal("#modal-detail");
    toast(t("toast.taskDeleted"));
    loadBoard();
    loadProjects();
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- project modal ----------

$("#btn-add-project").addEventListener("click", () => openProjectModal());
$("#btn-edit-project").addEventListener("click", () => {
  const p = state.projects.find((x) => x.id === state.currentProjectId);
  if (p) openProjectModal(p);
});

function openProjectModal(project = null) {
  const form = $("#form-project");
  form.reset();
  form.elements.id.value = project ? project.id : "";
  form.elements.name.value = project ? project.name : "";
  form.elements.path.value = project ? project.path : "";
  form.elements.base_branch.value = project ? project.base_branch : "";
  form.elements.wip_limit.value = project ? project.wip_limit : 0;
  $("#modal-project-title").textContent = project ? t("modal.project.edit") : t("modal.project.new");
  openModal("#modal-project");
}

$("#form-project").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const id = form.elements.id.value;
  const body = {
    name: form.elements.name.value,
    path: form.elements.path.value,
    base_branch: form.elements.base_branch.value,
    wip_limit: Math.max(0, parseInt(form.elements.wip_limit.value, 10) || 0),
  };
  try {
    if (id) {
      await api(`/api/projects/${id}`, "PUT", body);
    } else {
      const created = await api("/api/projects", "POST", body);
      state.currentProjectId = created.id;
    }
    closeModal("#modal-project");
    toast(id ? t("toast.projectUpdated") : t("toast.projectCreated"));
    await loadProjects();
    loadBoard();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#btn-delete-project").addEventListener("click", async () => {
  const p = state.projects.find((x) => x.id === state.currentProjectId);
  if (!p || !confirm(t("confirm.deleteProject", { name: p.name }))) return;
  try {
    await api(`/api/projects/${p.id}`, "DELETE");
    state.currentProjectId = null;
    toast(t("toast.projectDeleted"));
    await loadProjects();
    selectProject(state.projects.length ? state.projects[0].id : null);
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- autoplay ----------

async function loadAutoplay() {
  try {
    state.autoplay = await api("/api/autoplay");
    renderAutoplay();
  } catch (e) {
    // status é best-effort; não incomoda o usuário
  }
}

function renderAutoplay() {
  const ap = state.autoplay;
  if (!ap) return;
  const btn = $("#btn-autoplay");
  const stopBtn = $("#btn-autoplay-stop");
  const status = $("#autoplay-status");
  if (!ap.active) {
    btn.textContent = t("autoplay.start");
    btn.classList.remove("autoplay-on");
    stopBtn.hidden = true;
    status.hidden = true;
    return;
  }
  btn.classList.add("autoplay-on");
  stopBtn.hidden = false;
  if (ap.paused) {
    btn.textContent = t("autoplay.resume");
    status.hidden = false;
    status.className = "autoplay-status paused";
    status.textContent = t("autoplay.paused");
  } else {
    btn.textContent = t("autoplay.pause");
    status.hidden = false;
    status.className = "autoplay-status running";
    const running = ap.running_tickets || [];
    status.textContent = running.length
      ? t("autoplay.runningTasks", { n: running.length, ids: running.map((id) => `#${id}`).join(", ") })
      : t("autoplay.choosing");
  }
}

$("#btn-autoplay").addEventListener("click", async () => {
  try {
    const ap = state.autoplay;
    if (!ap || !ap.active) {
      state.autoplay = await api("/api/autoplay/start", "POST", {});
      toast(t("toast.autoplayStarted"));
    } else if (ap.paused) {
      state.autoplay = await api("/api/autoplay/resume", "POST");
      toast(t("toast.autoplayResumed"));
    } else {
      state.autoplay = await api("/api/autoplay/pause", "POST");
      toast(t("toast.autoplayPaused"));
    }
    renderAutoplay();
    loadBoard();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#btn-autoplay-stop").addEventListener("click", async () => {
  try {
    state.autoplay = await api("/api/autoplay/stop", "POST");
    toast(t("toast.autoplayStopped"));
    renderAutoplay();
    loadBoard();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#btn-autoplay-project").addEventListener("click", async () => {
  if (state.currentProjectId === null) return;
  try {
    state.autoplay = await api("/api/autoplay/start", "POST", {
      project_id: state.currentProjectId,
    });
    toast(t("toast.autoplayProject"));
    renderAutoplay();
    loadBoard();
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- worktrees ----------

$("#btn-worktrees").addEventListener("click", async () => {
  openModal("#modal-worktrees");
  await loadWorktrees();
});

async function loadWorktrees() {
  const list = $("#worktree-list");
  list.innerHTML = `<div class="muted">${t("common.loading")}</div>`;
  try {
    const entries = await api("/api/worktrees");
    if (!entries.length) {
      list.innerHTML = `<div class="muted">${t("worktrees.empty")}</div>`;
      return;
    }
    const statusLabel = (s) => t(`col.${s}`);
    list.innerHTML = entries.map((w) => `
      <div class="worktree-item" data-id="${w.ticket_id}">
        <div class="worktree-info">
          <div class="worktree-title">#${w.ticket_id} ${escapeHtml(w.title)}</div>
          <div class="worktree-meta">
            <span class="badge badge-${escapeHtml(w.status)}">${escapeHtml(statusLabel(w.status))}</span>
            ${w.running ? `<span class="badge badge-running">${t("badge.running")}</span>` : ""}
            <span class="badge badge-branch" title="${escapeHtml(w.branch)}">⎇ ${escapeHtml(w.branch)}</span>
            <span class="muted worktree-path" title="${escapeHtml(w.path)}">${escapeHtml(w.path)}</span>
          </div>
        </div>
        <div class="worktree-actions">
          <span class="muted worktree-project">${escapeHtml(w.project_name)}</span>
          <button class="btn btn-danger-ghost btn-sm worktree-delete" ${w.running ? `disabled title="${escapeHtml(t("worktrees.remove.disabledTitle"))}"` : ""}>${t("worktrees.remove")}</button>
        </div>
      </div>`).join("");

    list.querySelectorAll(".worktree-delete").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = btn.closest(".worktree-item");
        const id = item.dataset.id;
        if (!confirm(t("confirm.removeWorktree"))) return;
        try {
          await api(`/api/tickets/${id}/worktree`, "DELETE");
          toast(t("toast.worktreeRemoved"));
          await loadWorktrees();
        } catch (e) {
          toast(e.message, true);
        }
      });
    });
  } catch (e) {
    list.innerHTML = `<div class="muted">${t("common.error", { msg: escapeHtml(e.message) })}</div>`;
  }
}

// ---------- human gate (perguntas do agente ao usuário) ----------

async function loadQuestions() {
  try {
    state.questions = await api("/api/questions/pending");
  } catch (e) {
    return; // best-effort: não incomoda o usuário
  }
  renderQuestions();
}

function renderQuestions() {
  const qs = state.questions;
  const modal = $("#modal-question");
  const banner = $("#question-banner");
  if (!qs.length) {
    banner.hidden = true;
    modal.hidden = true;
    state.currentQuestionId = null;
    state.questionDismissed = false;
    return;
  }
  const q = qs[0];
  fillQuestionModal(q);
  if (modal.hidden) {
    if (state.questionDismissed) {
      banner.hidden = false;
      banner.textContent = t("questions.banner", { n: qs.length });
    } else {
      modal.hidden = false; // nova pergunta: abre o dialog automaticamente
      banner.hidden = true;
    }
  } else {
    banner.hidden = true;
  }
}

function fillQuestionModal(q) {
  if (state.currentQuestionId === q.id) return; // já exibida, não apaga a digitação
  state.currentQuestionId = q.id;
  $("#question-ticket").textContent = `#${q.ticket_id} · ${q.ticket_title}`;
  $("#question-text").textContent = q.question;
  const opts = $("#question-options");
  opts.innerHTML = "";
  for (const opt of q.options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn question-option";
    btn.textContent = opt;
    btn.addEventListener("click", () => submitAnswer(q.id, opt));
    opts.appendChild(btn);
  }
  $("#question-answer").value = "";
}

async function submitAnswer(qid, answer) {
  try {
    await api(`/api/questions/${qid}/answer`, "POST", { answer });
    toast(t("toast.answerSent"));
    state.currentQuestionId = null;
    await loadQuestions();
    loadBoard();
  } catch (e) {
    toast(e.message, true);
    await loadQuestions();
  }
}

function openQuestionForTicket(ticketId) {
  const q = state.questions.find((x) => x.ticket_id === ticketId);
  if (!q) {
    toast(t("questions.noneForTicket"));
    return;
  }
  state.currentQuestionId = null; // força recarregar o conteúdo
  fillQuestionModal(q);
  $("#modal-question").hidden = false;
}

$("#question-submit").addEventListener("click", () => {
  const answer = $("#question-answer").value.trim();
  if (!answer) {
    toast(t("questions.emptyAnswer"), true);
    return;
  }
  if (state.currentQuestionId !== null) submitAnswer(state.currentQuestionId, answer);
});

$("#question-later").addEventListener("click", () => {
  state.questionDismissed = true;
  $("#modal-question").hidden = true;
  renderQuestions();
});

$("#question-banner").addEventListener("click", () => {
  state.questionDismissed = false;
  renderQuestions();
});

// ---------- fs browser ----------

const fsState = { current: null };

$("#btn-browse-path").addEventListener("click", () => {
  const input = $("#form-project").elements.path;
  fsState.current = input.value.trim() || null;
  openModal("#modal-fs");
  fsBrowse(fsState.current);
});

async function fsBrowse(path) {
  const list = $("#fs-list");
  list.innerHTML = `<div class="muted">${t("common.loading")}</div>`;
  try {
    const q = path ? `?path=${encodeURIComponent(path)}` : "";
    const data = await api(`/api/fs/browse${q}`);
    fsState.current = data.current;
    $("#fs-current").textContent = data.current;

    const rows = [];
    if (data.parent) {
      rows.push(`<div class="fs-item fs-up" data-path="${escapeHtml(data.parent)}">📁 ..</div>`);
    }
    if (data.home && data.home !== data.current) {
      rows.push(`<div class="fs-item fs-home" data-path="${escapeHtml(data.home)}">🏠 ~ (${escapeHtml(data.home)})</div>`);
    }
    for (const d of data.dirs) {
      rows.push(`<div class="fs-item" data-path="${escapeHtml(d.path)}">📁 ${escapeHtml(d.name)}</div>`);
    }
    list.innerHTML = rows.length
      ? rows.join("")
      : `<div class="muted">${t("fs.empty")}</div>`;

    list.querySelectorAll(".fs-item").forEach((el) => {
      el.addEventListener("click", () => fsBrowse(el.dataset.path));
    });
  } catch (e) {
    list.innerHTML = `<div class="muted">${t("common.error", { msg: escapeHtml(e.message) })}</div>`;
  }
}

$("#fs-select").addEventListener("click", () => {
  if (!fsState.current) return;
  $("#form-project").elements.path.value = fsState.current;
  closeModal("#modal-fs");
});

// ---------- settings ----------

/**
 * Combobox de modelo: um campo de busca que filtra uma lista dropdown com os
 * models disponíveis no endpoint selecionado (carregados de GET /api/models,
 * a API do harness LLM configurado). O valor escolhido fica num input hidden
 * (mesmo name do antigo <select>), então o form de settings continua igual.
 * O valor só vem da lista — não é texto livre.
 */
function initModelCombo(root) {
  const search = root.querySelector(".combo-search");
  const caret = root.querySelector(".combo-caret");
  const list = root.querySelector(".combo-list");
  const hidden = root.querySelector('input[type="hidden"]');

  let options = [];    // ids dos models retornados pelo endpoint
  let selected = "";   // valor atual ("" = não definido)
  let shown = [];      // opções renderizadas na lista no momento
  let active = -1;     // índice destacado pelo teclado
  let status = null;   // { kind: "loading"|"error", msg } durante carregamento
  let filter = "";     // texto de busca aplicado à lista

  function allOptions() {
    return [{ value: "", label: t("settings.notDefined") }].concat(
      options.map((m) => ({ value: m, label: m })),
    );
  }

  function render(query) {
    filter = String(query || "").trim().toLowerCase();
    const all = allOptions();
    shown = filter ? all.filter((o) => o.label.toLowerCase().includes(filter)) : all;
    if (active >= shown.length) active = shown.length - 1;

    const rows = [];
    if (status) {
      rows.push(
        `<li class="combo-msg${status.kind === "error" ? " error" : ""}" aria-disabled="true">${escapeHtml(status.msg)}</li>`,
      );
    } else if (shown.length === 0) {
      const key = options.length ? "settings.model.noMatch" : "settings.model.none";
      rows.push(`<li class="combo-msg" aria-disabled="true">${escapeHtml(t(key))}</li>`);
    } else {
      shown.forEach((o, i) => {
        rows.push(
          `<li role="option" data-value="${escapeHtml(o.value)}" aria-selected="${o.value === selected}"${i === active ? ' class="active"' : ""}>${escapeHtml(o.label)}</li>`,
        );
      });
    }
    list.innerHTML = rows.join("");
    list.querySelectorAll("li[role=option]").forEach((li) => {
      li.addEventListener("click", () => select(li.dataset.value));
    });
  }

  function open() {
    if (!list.hidden) return;
    list.hidden = false;
    search.setAttribute("aria-expanded", "true");
  }

  function close() {
    if (list.hidden) return;
    list.hidden = true;
    active = -1;
    filter = "";
    search.setAttribute("aria-expanded", "false");
    // fecha sem seleção: o campo volta a exibir o valor escolhido
    search.value = selected;
  }

  function select(value) {
    selected = value;
    hidden.value = value;
    search.value = value;
    close();
  }

  function move(delta) {
    if (shown.length === 0) return;
    active = active < 0
      ? (delta > 0 ? 0 : shown.length - 1)
      : Math.min(shown.length - 1, Math.max(0, active + delta));
    render(filter);
  }

  search.addEventListener("focus", () => {
    open();
    render("");
  });
  search.addEventListener("input", () => {
    open();
    render(search.value);
  });
  search.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (list.hidden) {
        open();
        render("");
        move(ev.key === "ArrowDown" ? 1 : -1);
        return;
      }
      move(ev.key === "ArrowDown" ? 1 : -1);
    } else if (ev.key === "Enter") {
      if (list.hidden) return;
      ev.preventDefault();
      if (active >= 0 && active < shown.length) select(shown[active].value);
      else if (shown.length === 1) select(shown[0].value);
    } else if (ev.key === "Escape") {
      if (!list.hidden) {
        ev.preventDefault();
        close();
      }
    }
  });
  caret.addEventListener("click", () => {
    if (list.hidden) {
      open();
      render("");
    } else {
      close();
    }
  });
  // clique fora fecha a lista (cliques dentro, inclusive nas opções, não)
  document.addEventListener("click", (ev) => {
    if (!root.contains(ev.target)) close();
  });

  return {
    root,
    getValue: () => selected,
    /** Define o valor atual sem alterar as opções disponíveis. */
    setValue(value) {
      selected = value || "";
      hidden.value = selected;
      search.value = selected;
      if (!list.hidden) render(filter);
    },
    /** Atualiza a lista com os models do endpoint; mantém o atual se ausente. */
    setOptions(models) {
      options = (Array.isArray(models) ? models : []).filter(
        (m) => typeof m === "string" && m.length > 0,
      );
      if (selected && !options.includes(selected)) options.unshift(selected);
      status = null;
      if (!list.hidden) render(filter);
    },
    setLoading() {
      status = { kind: "loading", msg: t("common.loading") };
      if (!list.hidden) render(filter);
    },
    setError(msg) {
      status = { kind: "error", msg: t("common.error", { msg }) };
      if (!list.hidden) render(filter);
    },
  };
}

const modelCombos = {
  model: initModelCombo($("#combo-model")),
  validateModel: initModelCombo($("#combo-validate-model")),
};

/**
 * Carrega os models disponíveis no endpoint selecionado no form (a API do
 * harness LLM) e popula os dois comboboxes. O endpoint vem do form — pode ser
 * um endpoint ainda não salvo — e cai no configurado quando o form estiver vazio.
 */
async function loadModels(manual = false) {
  const form = $("#form-settings");
  const params = new URLSearchParams();
  const baseUrl = form.elements.llm_base_url.value.trim();
  const apiKey = form.elements.llm_api_key.value;
  if (baseUrl) params.set("base_url", baseUrl);
  if (apiKey) params.set("api_key", apiKey);
  const qs = params.toString();
  Object.values(modelCombos).forEach((c) => c.setLoading());
  try {
    const models = await api("/api/models" + (qs ? `?${qs}` : ""));
    Object.values(modelCombos).forEach((c) => c.setOptions(models));
    if (manual) toast(t("toast.modelsFound", { n: models.length }));
  } catch (e) {
    Object.values(modelCombos).forEach((c) => c.setError(e.message));
    if (manual) toast(e.message, true);
  }
}

$("#btn-load-models").addEventListener("click", () => loadModels(true));

// endpoint alterado no form -> recarrega os models disponíveis nele
$("#form-settings").elements.llm_base_url.addEventListener("change", () => loadModels());
$("#form-settings").elements.llm_api_key.addEventListener("change", () => loadModels());

$("#btn-settings").addEventListener("click", async () => {
  try {
    state.config = await api("/api/config");
    fillSettingsForm(state.config);
    openModal("#modal-settings");
    loadModels(); // carrega os models do endpoint selecionado (best-effort)
  } catch (e) {
    toast(e.message, true);
  }
});

function fillSettingsForm(cfg) {
  const form = $("#form-settings");
  const harnessSelect = $("#settings-harness");
  harnessSelect.innerHTML = Object.keys(cfg.harness.defs)
    .map((k) => `<option value="${k}">${k}</option>`)
    .join("");
  harnessSelect.value = cfg.harness.default;
  form.elements.locale.value = (cfg.locale || "en-us").toLowerCase();
  form.elements.max_concurrent_tasks.value = cfg.max_concurrent_tasks;
  form.elements.llm_base_url.value = cfg.llm.base_url;
  form.elements.llm_api_key.value = cfg.llm.api_key;
  form.elements.llm_max_retries.value = cfg.llm.max_retries;
  modelCombos.model.setValue(cfg.llm.model || "");
  modelCombos.validateModel.setValue(cfg.llm.validate_model || "");
}

$("#form-settings").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const cfg = {
    port: state.config ? state.config.port : 9728,
    max_concurrent_tasks: parseInt(form.elements.max_concurrent_tasks.value, 10),
    locale: form.elements.locale.value,
    harness: {
      default: form.elements.harness_default.value,
      defs: state.config ? state.config.harness.defs : {},
    },
    llm: {
      base_url: form.elements.llm_base_url.value.trim(),
      api_key: form.elements.llm_api_key.value,
      model: form.elements.llm_model.value,
      validate_model: form.elements.llm_validate_model.value,
      max_retries: parseInt(form.elements.llm_max_retries.value, 10),
    },
  };
  try {
    state.config = await api("/api/config", "PUT", cfg);
    closeModal("#modal-settings");
    setLocale(cfg.locale);
    toast(t("toast.configSaved"));
  } catch (e) {
    toast(e.message, true);
  }
});

// ---------- generic ----------

$$("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => {
    closeModal("#" + btn.closest(".modal-backdrop").id);
  });
});
$$(".modal-backdrop").forEach((backdrop) => {
  backdrop.addEventListener("click", (ev) => {
    // o dialog de human gate só fecha pelo botão "Responder depois"
    if (backdrop.id === "modal-question") return;
    if (ev.target === backdrop) closeModal("#" + backdrop.id);
  });
});

function escapeHtml(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// ---------- init ----------

setupDropZones();
setupColumnToggles();

const route = parseRoute();
if (route.projectId !== null && !Number.isNaN(route.projectId)) {
  state.currentProjectId = route.projectId;
}
initI18n()
  .then(loadProjects)
  .then(() => {
    // ensure the restored (or fallen-back) project is actually selected:
    // loadProjects only calls selectProject for null/invalid ids, so without
    // this the board stays empty after a refresh with #p/<id> in the hash
    if (state.currentProjectId !== null) {
      selectProject(state.currentProjectId);
    }
    if (route.ticketId !== null && !Number.isNaN(route.ticketId)) {
      return openDetail(route.ticketId);
    }
  })
  .catch((e) => toast(e.message, true));
if (route.settings) $("#btn-settings").click();
if (route.worktrees) $("#btn-worktrees").click();
loadAutoplay();

// poll board + autoplay status to reflect harness/validation progress
setInterval(() => {
  loadAutoplay();
  loadQuestions();
  // keep the sidebar counters in sync with harness-driven status changes
  loadProjects().catch(() => {});
  if (state.currentProjectId !== null && $("#modal-detail").hidden) {
    loadBoard();
  }
  if (!$("#modal-worktrees").hidden) {
    loadWorktrees();
  }
}, 4000);
loadQuestions();