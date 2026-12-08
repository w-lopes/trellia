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
  return d.toLocaleString("pt-BR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
}

/** Data + hora (sem segundos), para o badge do card. */
function fmtDateTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString("pt-BR", {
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
  $("#project-title").textContent = project ? project.name : "Selecione um projeto";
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
  const label = status === "done" ? "Done" : "Failed";
  if (state.showOld[status]) {
    btn.hidden = false;
    btn.textContent = "ocultar antigos";
    btn.title = `Ocultar tickets com mais de ${OLD_COLUMN_DAYS} dias em ${label}`;
  } else if (hiddenOldCount > 0) {
    btn.hidden = false;
    btn.textContent = `mostrar todos (${hiddenOldCount})`;
    btn.title = `Mostrar ${hiddenOldCount} ticket(s) com mais de ${OLD_COLUMN_DAYS} dias em ${label}`;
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

function renderCard(t) {
  const card = document.createElement("div");
  card.className = "card" + (t.running ? " running" : "");
  card.draggable = true;
  card.dataset.id = t.id;

  const badges = [];
  if (t.running) badges.push('<span class="badge badge-running">⚙ rodando</span>');
  if (t.pending_question) {
    badges.push('<span class="badge badge-question" title="O agente fez uma pergunta; clique para responder">❓ pergunta</span>');
  }
  if (t.attempts > 0) {
    badges.push(`<span class="badge badge-attempts">tentativa ${t.attempts + (t.status === "failed" ? 0 : 1)}/3</span>`);
  }
  if (t.status === "doing" || t.status === "validating") {
    const workSecs = (t.durations.doing || 0) + (t.durations.validating || 0);
    badges.push(`<span class="badge badge-time" title="tempo em Doing + Validating">⏱ ${fmtDuration(workSecs)}</span>`);
  }
  const sinceIso = t.status_changed_at || t.updated_at;
  if (sinceIso) {
    badges.push(
      `<span class="badge badge-datetime" title="entrou na coluna atual em ${fmtTime(sinceIso)}">📅 ${fmtDateTime(sinceIso)}</span>`,
    );
  }
  if (t.branch) {
    badges.push(`<span class="badge badge-branch" title="${escapeHtml(t.branch)}">⎇ ${escapeHtml(t.branch)}</span>`);
  }

  const canPlay = t.status === "todo" || t.status === "failed";
  card.innerHTML = `
    <div class="card-head">
      <span class="card-id">#${t.id}</span>
      <div class="card-title">${escapeHtml(t.title)}</div>
    </div>
    <div class="card-meta">
      ${badges.join("")}
      ${t.running ? '<button class="card-cancel" title="Interromper execução">⏹</button>' : ""}
      ${canPlay ? '<button class="card-play" title="Play">▶</button>' : ""}
    </div>`;

  const playBtn = card.querySelector(".card-play");
  if (playBtn) {
    playBtn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await api(`/api/tickets/${t.id}/play`, "POST");
        toast("Tarefa enviada para o harness");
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
        await api(`/api/tickets/${t.id}/cancel`, "POST");
        toast("Execução interrompida; a tarefa voltou para To Do");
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
      openQuestionForTicket(t.id);
    });
  }

  card.addEventListener("click", () => openDetail(t.id));
  card.addEventListener("dragstart", (ev) => {
    state.dragTicketId = t.id;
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
          toast("Tarefa enviada para o harness");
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
  $("#modal-ticket-title").textContent = ticket ? "Editar tarefa" : "Nova tarefa";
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
    toast(id ? "Tarefa atualizada" : "Tarefa criada");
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
    $("#detail-description").textContent = d.description || "(sem descrição)";

    const badges = [];
    badges.push(`<span class="badge">${d.status}</span>`);
    if (d.running) badges.push('<span class="badge badge-running">⚙ rodando</span>');
    if (d.attempts > 0) badges.push(`<span class="badge badge-attempts">${d.attempts} tentativa(s)</span>`);
    if (d.branch) badges.push(`<span class="badge badge-branch" title="${escapeHtml(d.branch)}">⎇ ${escapeHtml(d.branch)}</span>`);
    $("#detail-badges").innerHTML = badges.join("");

    const durLabels = { todo: "To Do", doing: "Doing", validating: "Validating", done: "Done", failed: "Failed" };
    $("#detail-durations").innerHTML = Object.entries(d.durations)
      .filter(([, secs]) => secs > 0)
      .map(([status, secs]) =>
        `<span class="badge badge-time">${durLabels[status] || status}: ${fmtDuration(secs)}</span>`)
      .join("") || '<span class="muted">sem tempo registrado</span>';

    $("#detail-runs").innerHTML = d.runs.length
      ? d.runs.map((r, i) => `
        <div class="run-item">
          <div class="run-summary" onclick="this.nextElementSibling.hidden = !this.nextElementSibling.hidden">
            <strong>#${d.runs.length - i}</strong>
            <span class="badge">${escapeHtml(r.harness)}</span>
            <span class="badge">${r.status}${r.exit_code !== null ? ` (exit ${r.exit_code})` : ""}</span>
            <span class="muted">${fmtTime(r.started_at)}</span>
          </div>
          <div class="run-output" hidden>${escapeHtml(r.output || "(sem saída)")}</div>
        </div>`).join("")
      : '<div class="muted">nenhuma execução ainda</div>';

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
    playBtn.textContent = d.status === "failed" ? "↻ Reprocessar" : "▶ Play";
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
    toast("Tarefa enviada para o harness");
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
    toast("Execução interrompida; a tarefa voltou para To Do");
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
  if (!confirm("Excluir esta tarefa?")) return;
  try {
    await api(`/api/tickets/${state.detailTicketId}`, "DELETE");
    closeModal("#modal-detail");
    toast("Tarefa excluída");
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
  $("#modal-project-title").textContent = project ? "Editar projeto" : "Novo projeto";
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
    toast(id ? "Projeto atualizado" : "Projeto criado");
    await loadProjects();
    loadBoard();
  } catch (e) {
    toast(e.message, true);
  }
});

$("#btn-delete-project").addEventListener("click", async () => {
  const p = state.projects.find((x) => x.id === state.currentProjectId);
  if (!p || !confirm(`Excluir o projeto "${p.name}" e todas as suas tarefas?`)) return;
  try {
    await api(`/api/projects/${p.id}`, "DELETE");
    state.currentProjectId = null;
    toast("Projeto excluído");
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
    btn.textContent = "▶▶ Autoplay";
    btn.classList.remove("autoplay-on");
    stopBtn.hidden = true;
    status.hidden = true;
    return;
  }
  btn.classList.add("autoplay-on");
  stopBtn.hidden = false;
  if (ap.paused) {
    btn.textContent = "▶ Retomar autoplay";
    status.hidden = false;
    status.className = "autoplay-status paused";
    status.textContent = "⏸ autoplay pausado";
  } else {
    btn.textContent = "⏸ Pausar autoplay";
    status.hidden = false;
    status.className = "autoplay-status running";
    const running = ap.running_tickets || [];
    status.textContent = running.length
      ? `🤖 rodando ${running.length} tarefa(s): ${running.map((id) => `#${id}`).join(", ")}`
      : "🤖 escolhendo próximas tarefas…";
  }
}

$("#btn-autoplay").addEventListener("click", async () => {
  try {
    const ap = state.autoplay;
    if (!ap || !ap.active) {
      state.autoplay = await api("/api/autoplay/start", "POST", {});
      toast("Autoplay iniciado: o LLM vai escolher as próximas tarefas");
    } else if (ap.paused) {
      state.autoplay = await api("/api/autoplay/resume", "POST");
      toast("Autoplay retomado");
    } else {
      state.autoplay = await api("/api/autoplay/pause", "POST");
      toast("Autoplay pausado; as tarefas em execução foram interrompidas");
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
    toast("Autoplay parado; as tarefas em execução foram interrompidas e voltaram para To Do");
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
    toast("Autoplay iniciado para este projeto");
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
  list.innerHTML = '<div class="muted">carregando…</div>';
  try {
    const entries = await api("/api/worktrees");
    if (!entries.length) {
      list.innerHTML = '<div class="muted">nenhum worktree criado ainda. Eles são criados quando uma tarefa é executada.</div>';
      return;
    }
    const statusLabels = { todo: "To Do", doing: "Doing", validating: "Validating", done: "Done", failed: "Failed" };
    list.innerHTML = entries.map((w) => `
      <div class="worktree-item" data-id="${w.ticket_id}">
        <div class="worktree-info">
          <div class="worktree-title">#${w.ticket_id} ${escapeHtml(w.title)}</div>
          <div class="worktree-meta">
            <span class="badge badge-${escapeHtml(w.status)}">${escapeHtml(statusLabels[w.status] || w.status)}</span>
            ${w.running ? '<span class="badge badge-running">⚙ rodando</span>' : ""}
            <span class="badge badge-branch" title="${escapeHtml(w.branch)}">⎇ ${escapeHtml(w.branch)}</span>
            <span class="muted worktree-path" title="${escapeHtml(w.path)}">${escapeHtml(w.path)}</span>
          </div>
        </div>
        <div class="worktree-actions">
          <span class="muted worktree-project">${escapeHtml(w.project_name)}</span>
          <button class="btn btn-danger-ghost btn-sm worktree-delete" ${w.running ? "disabled title=\"interrompa a tarefa antes de remover\"" : ""}>🗑 Remover</button>
        </div>
      </div>`).join("");

    list.querySelectorAll(".worktree-delete").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const item = btn.closest(".worktree-item");
        const id = item.dataset.id;
        if (!confirm("Remover o worktree desta tarefa? A branch de trabalho será mantida.")) return;
        try {
          await api(`/api/tickets/${id}/worktree`, "DELETE");
          toast("Worktree removido");
          await loadWorktrees();
        } catch (e) {
          toast(e.message, true);
        }
      });
    });
  } catch (e) {
    list.innerHTML = `<div class="muted">erro: ${escapeHtml(e.message)}</div>`;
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
      banner.textContent =
        `❓ ${qs.length} pergunta(s) aguardando resposta — clique para abrir`;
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
    toast("Resposta enviada; a tarefa vai continuar");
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
    toast("Nenhuma pergunta pendente para esta tarefa");
    return;
  }
  state.currentQuestionId = null; // força recarregar o conteúdo
  fillQuestionModal(q);
  $("#modal-question").hidden = false;
}

$("#question-submit").addEventListener("click", () => {
  const answer = $("#question-answer").value.trim();
  if (!answer) {
    toast("Escreva uma resposta ou escolha uma opção", true);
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
  list.innerHTML = '<div class="muted">carregando…</div>';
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
      : '<div class="muted">nenhum subdiretório</div>';

    list.querySelectorAll(".fs-item").forEach((el) => {
      el.addEventListener("click", () => fsBrowse(el.dataset.path));
    });
  } catch (e) {
    list.innerHTML = `<div class="muted">erro: ${escapeHtml(e.message)}</div>`;
  }
}

$("#fs-select").addEventListener("click", () => {
  if (!fsState.current) return;
  $("#form-project").elements.path.value = fsState.current;
  closeModal("#modal-fs");
});

// ---------- settings ----------

$("#btn-settings").addEventListener("click", async () => {
  try {
    state.config = await api("/api/config");
    fillSettingsForm(state.config);
    openModal("#modal-settings");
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
  form.elements.max_concurrent_tasks.value = cfg.max_concurrent_tasks;
  form.elements.llm_base_url.value = cfg.llm.base_url;
  form.elements.llm_api_key.value = cfg.llm.api_key;
  form.elements.llm_max_retries.value = cfg.llm.max_retries;

  fillModelSelect($("#settings-model"), cfg.llm.model);
  fillModelSelect($("#settings-validate-model"), cfg.llm.validate_model);
}

function fillModelSelect(select, current) {
  const opts = select.dataset.models
    ? JSON.parse(select.dataset.models)
    : [];
  const all = current && !opts.includes(current) ? [current, ...opts] : opts;
  select.innerHTML = '<option value="">(não definido)</option>' +
    all.map((m) => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join("");
  select.value = current || "";
}

$("#btn-load-models").addEventListener("click", async () => {
  try {
    const models = await api("/api/models");
    $("#settings-model").dataset.models = JSON.stringify(models);
    $("#settings-validate-model").dataset.models = JSON.stringify(models);
    const curModel = $("#form-settings").elements.llm_model.value;
    const curValidate = $("#form-settings").elements.llm_validate_model.value;
    fillModelSelect($("#settings-model"), curModel);
    fillModelSelect($("#settings-validate-model"), curValidate);
    toast(`${models.length} modelo(s) encontrado(s)`);
  } catch (e) {
    toast(e.message, true);
  }
});

$("#form-settings").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const cfg = {
    port: state.config ? state.config.port : 9728,
    max_concurrent_tasks: parseInt(form.elements.max_concurrent_tasks.value, 10),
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
    toast("Configurações salvas");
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
loadProjects()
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