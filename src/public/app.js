/* 程序更新大师 v0.1.0 —— 原生 JS，无构建 */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const ICONS = {
  logo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5c3.2 2 5.2 5.4 5.2 9.3L12 15l-5.2-3.2C6.8 7.9 8.8 4.5 12 2.5Z"/><path d="M8.6 14.4 6 19l4.4-1.6M15.4 14.4 18 19l-4.4-1.6"/><circle cx="12" cy="8.6" r="1.4"/></svg>',
  cloud: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18h9.5a3.5 3.5 0 0 0 .4-7 5.2 5.2 0 0 0-9.9-1.2A3.6 3.6 0 0 0 7 18Z"/></svg>',
  server: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3.5 7.8v8.4L12 21l8.5-4.8V7.8L12 3Z"/><path d="m3.5 7.8 8.5 4.9 8.5-4.9M12 12.7V21"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 2.8 20h18.4L12 3.5Z"/><path d="M12 9.5v4.6M12 17.3h.01"/></svg>',
};

const icon = (name, cls = "") => `<span class="i ${cls}" aria-hidden="true">${ICONS[name] || ""}</span>`;

/** 把 data-icon 占位符替换成内联 SVG（不依赖系统 emoji 字体） */
function hydrateIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => {
    const name = el.dataset.icon;
    if (ICONS[name]) el.innerHTML = ICONS[name];
  });
}

const state = {
  user: null,
  storages: [],
  currentId: null,
  software: [],
  loading: false,
  authMode: "login",
  editing: null,
  maxFileBytes: 2 * 1024 * 1024 * 1024,
};

/* ---------------- 基础工具 ---------------- */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** 复制文本：http 下 navigator.clipboard 不可用，退回 execCommand */
async function copyText(text, okMessage = "已复制") {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast(okMessage, "ok");
      return;
    }
  } catch {
    /* 继续兜底 */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;left:-9999px;top:0";
  document.body.appendChild(ta);
  ta.select();
  let done = false;
  try {
    done = document.execCommand("copy");
  } catch {
    done = false;
  }
  ta.remove();
  if (done) toast(okMessage, "ok");
  else window.prompt("复制失败，请手动复制：", text);
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (v <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(v) / Math.log(1024)), units.length - 1);
  return `${(v / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("um-theme", theme);
}

function toast(message, type = "info") {
  const wrap = $("#toasts");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.innerHTML = `<span class="ico">${type === "ok" ? "✓" : type === "err" ? "!" : "i"}</span><span>${esc(message)}</span>`;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = "opacity .2s, transform .2s";
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    setTimeout(() => el.remove(), 220);
  }, type === "err" ? 5200 : 3200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error(data?.error?.message || `请求失败（${res.status}）`);
    err.code = data?.error?.code;
    err.status = res.status;
    throw err;
  }
  return data || {};
}

function openOverlay(id) {
  $(id).classList.add("open");
}
function closeOverlay(id) {
  $(id).classList.remove("open");
}

function confirmDialog(title, text, okText = "确认删除") {
  return new Promise((resolve) => {
    $("#confirm-title").textContent = title;
    $("#confirm-text").textContent = text;
    $("#confirm-yes").textContent = okText;
    openOverlay("#confirm-modal");
    const done = (value) => {
      closeOverlay("#confirm-modal");
      $("#confirm-yes").onclick = null;
      $$("#confirm-modal [data-close]").forEach((b) => (b.onclick = null));
      resolve(value);
    };
    $("#confirm-yes").onclick = () => done(true);
    $$("#confirm-modal [data-close]").forEach((b) => (b.onclick = () => done(false)));
  });
}

/* ---------------- 鉴权 ---------------- */
function setAuthMode(mode) {
  state.authMode = mode;
  const isLogin = mode === "login";
  $("#tab-login").classList.toggle("on", isLogin);
  $("#tab-register").classList.toggle("on", !isLogin);
  $("#auth-title").textContent = isLogin ? "登录" : "注册";
  $("#auth-sub").textContent = isLogin ? "用你的账号继续" : "30 秒开一个账号，公共库默认可用";
  $("#auth-submit").textContent = isLogin ? "登录" : "创建账号";
  $("#password").autocomplete = isLogin ? "current-password" : "new-password";
  $("#auth-error").style.display = "none";
}

async function submitAuth(event) {
  event.preventDefault();
  const username = $("#username").value.trim();
  const password = $("#password").value;
  const btn = $("#auth-submit");
  const errBox = $("#auth-error");
  errBox.style.display = "none";
  btn.disabled = true;
  btn.textContent = state.authMode === "login" ? "登录中…" : "创建中…";
  try {
    const path = state.authMode === "login" ? "/api/auth/login" : "/api/auth/register";
    const data = await api(path, { method: "POST", body: { username, password } });
    state.user = data.user;
    state.storages = data.storages || [];
    state.currentId = data.defaultStorageId || (state.storages[0]?.id ?? null);
    enterApp();
    toast(state.authMode === "login" ? "登录成功" : "账号创建成功", "ok");
  } catch (err) {
    errBox.textContent = err.message;
    errBox.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = state.authMode === "login" ? "登录" : "创建账号";
  }
}

function enterApp() {
  $("#auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#who-name").textContent = state.user.username;
  $("#who-role").textContent = state.user.role === "owner" ? "管理员" : "普通用户";
  $("#avatar").textContent = state.user.username.slice(0, 1).toUpperCase();
  $("#menu-users").classList.toggle("hidden", state.user.role !== "owner");
  renderSidebar();
  if (state.currentId === null && state.storages.length) state.currentId = state.storages[0].id;
  renderContent();
}

async function logout() {
  try {
    await api("/api/auth/logout", { method: "POST", body: {} });
  } catch {
    /* 忽略 */
  }
  state.user = null;
  location.reload();
}

async function boot() {
  try {
    const data = await api("/api/me");
    state.user = data.user;
    state.storages = data.storages || [];
    state.maxFileBytes = data.maxFileBytes || state.maxFileBytes;
    state.currentId = data.defaultStorageId || (state.storages[0]?.id ?? null);
    enterApp();
  } catch {
    $("#auth").classList.remove("hidden");
    $("#app").classList.add("hidden");
  }
}

/* ---------------- 侧栏 ---------------- */
function renderSidebar() {
  const list = $("#store-list");
  list.innerHTML = "";
  if (!state.storages.length) {
    list.innerHTML = "";
    return;
  }
  for (const store of state.storages) {
    const item = document.createElement("div");
    item.className = "store-item" + (store.id === state.currentId ? " on" : "");
    item.innerHTML = `
      <span class="ico">${ICONS[store.isPublic ? "cloud" : "server"]}</span>
      <span class="name">${esc(store.name)}</span>
      ${store.isPublic ? '<span class="badge pub">公共</span>' : ""}
    `;
    item.onclick = () => selectStorage(store.id);
    list.appendChild(item);
  }
}

function currentStore() {
  return state.storages.find((s) => s.id === state.currentId) || null;
}

function selectStorage(id) {
  state.currentId = id;
  $("#sidebar").classList.remove("open");
  renderSidebar();
  renderContent();
}

/* ---------------- 主内容 ---------------- */
function renderContent() {
  const content = $("#content");
  const store = currentStore();

  if (!store) {
    $("#page-title").textContent = "概览";
    $("#quota-chip").innerHTML = '<span class="dot"></span> 还没有库';
    content.innerHTML = `
      <div class="card empty-card"><div class="empty">
        <div class="ico-big">${ICONS.box}</div>
        <p>还没有可用的库<br><span style="font-size:12px">新建一个自己的 S3 库，或等管理员分配公共库</span></p>
        <button class="btn btn-primary" onclick="openStoreModal()">新建第一个库</button>
      </div></div>`;
    return;
  }

  $("#page-title").textContent = store.isPublic ? "公共库" : "我的库";
  const q = store.quota || { quotaBytes: 0, usedBytes: 0, percent: 0 };
  const percent = Math.min(100, q.percent || 0);
  const fillClass = percent >= 100 ? "full" : percent >= 80 ? "warn" : "";
  $("#quota-chip").innerHTML = `<span class="dot"></span> ${percent}% · ${fmtBytes(q.usedBytes)} / ${fmtBytes(q.quotaBytes)}`;

  content.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="title">${esc(store.name)} ${store.isPublic ? '<span class="badge pub">公共</span>' : ""}</div>
          <div class="meta">${esc(store.bucket)} · ${esc(store.endpoint)}</div>
        </div>
        <div class="actions">
          <button class="btn btn-sm" id="btn-test">测试连接</button>
          <button class="btn btn-sm" id="btn-default">设为默认</button>
          ${store.isPublic ? "" : '<button class="btn btn-sm" id="btn-edit">编辑</button><button class="btn btn-sm btn-danger" id="btn-delete">删除</button>'}
        </div>
      </div>
      <div class="card-body">
        <div class="quota">
          <div class="line"><span>已用空间</span><span class="mono">${fmtBytes(q.usedBytes)} / ${fmtBytes(q.quotaBytes)}</span></div>
          <div class="bar"><div class="fill ${fillClass}" style="width:${percent}%"></div></div>
        </div>
        <div class="stat-grid">
          <div class="stat"><div class="k">Region</div><div class="v" style="font-size:14px">${esc(store.region)}</div></div>
          <div class="stat"><div class="k">路径前缀</div><div class="v" style="font-size:14px">${esc(store.prefix || "（根目录）")}</div></div>
          <div class="stat"><div class="k">公开地址</div><div class="v" style="font-size:12px; word-break:break-all">${esc(store.publicUrl || "-")}</div></div>
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head">
        <div><div class="title" style="font-size:15px">软件列表</div><div class="meta">读取该库下的 software-list.json</div></div>
        <div class="actions"><button class="btn btn-sm" id="btn-reload">刷新</button></div>
      </div>
      <div id="software-body">${renderSkeleton()}</div>
    </div>`;

  $("#btn-test").onclick = (e) => testStorage(store, e.currentTarget);
  $("#btn-default").onclick = () => setDefault(store.id);
  $("#btn-reload").onclick = () => loadSoftware(store.id);
  if (!store.isPublic) {
    $("#btn-edit").onclick = () => openStoreModal(store);
    $("#btn-delete").onclick = () => deleteStorage(store);
  }
  loadSoftware(store.id);
}

function renderSkeleton() {
  return `<div class="skeleton"><i style="width:40%"></i><i style="width:70%"></i><i style="width:55%"></i></div>`;
}

async function loadSoftware(storageId) {
  const box = $("#software-body");
  if (!box) return;
  const store = state.storages.find((s) => s.id === storageId);
  if (!store) return;
  box.innerHTML = renderSkeleton();
  try {
    const data = await api(`/api/storages/${storageId}/software`);
    if (state.currentId !== storageId) return;
    state.software = data.items || [];
    if (!state.software.length) {
      box.innerHTML = `<div class="empty"><div class="ico-big">${ICONS.box}</div><p>${data.corrupt ? "software-list.json 解析失败，请检查文件内容" : "这个库还没有发布软件"}</p><p style="font-size:12px">发布与上传功能在下一阶段接入</p></div>`;
      return;
    }
    box.innerHTML = `
      <div class="table-wrap"><table>
        <thead><tr><th>程序标识</th><th>名称</th><th>版本</th><th>配置</th><th></th></tr></thead>
        <tbody>${state.software
          .map((s) => {
            const appKey = `${store.slug}-${s.id}`;
            return `<tr>
              <td class="mono">${esc(appKey)}</td>
              <td>${esc(s.name)}</td>
              <td class="mono">${esc(s.version || "-")}</td>
              <td><span class="sub">${esc(s.configUrl || "-")}</span></td>
              <td><button class="btn btn-sm" data-copy="${esc(appKey)}">复制标识</button></td>
            </tr>`;
          })
          .join("")}</tbody>
      </table></div>`;
    box.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.onclick = () => copyText(btn.dataset.copy, "程序标识已复制");
    });
  } catch (err) {
    box.innerHTML = `<div class="empty"><div class="ico-big">${ICONS.alert}</div><p>${esc(err.message)}</p><button class="btn btn-sm" onclick="loadSoftware(${storageId})">重试</button></div>`;
  }
}

async function testStorage(store, btn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = "测试中…";
  try {
    const res = await api(`/api/storages/${store.id}/test`, { method: "POST", body: {} });
    if (res.connected) toast(`连接正常（${res.ms}ms，${res.objects} 个对象可见）`, "ok");
    else toast(`连接失败：${res.message}`, "err");
  } catch (err) {
    toast(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function setDefault(id) {
  try {
    await api(`/api/storages/${id}/default`, { method: "POST", body: {} });
    toast("已设为默认库", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
}

/* ---------------- 库表单 ---------------- */
function openStoreModal(store = null) {
  state.editing = store;
  $("#store-modal-title").textContent = store ? "编辑库" : "新建库";
  const form = $("#store-form");
  form.reset();
  $("#store-error").style.display = "none";
  if (store) {
    form.name.value = store.name;
    form.endpoint.value = store.endpoint;
    form.region.value = store.region;
    form.bucket.value = store.bucket;
    form.accessKey.value = store.accessKey;
    form.secretKey.value = "";
    form.secretKey.required = false;
    form.secretKey.placeholder = "留空表示不修改";
    form.prefix.value = store.prefix || "";
    form.publicUrl.value = store.publicUrl || "";
    form.forcePathStyle.checked = !!store.forcePathStyle;
  } else {
    form.secretKey.required = true;
    form.secretKey.placeholder = "";
  }
  openOverlay("#store-modal");
  setTimeout(() => form.name.focus(), 50);
}

async function submitStore(event) {
  event.preventDefault();
  const form = $("#store-form");
  const errBox = $("#store-error");
  const btn = $("#store-save");
  const payload = {
    name: form.name.value.trim(),
    endpoint: form.endpoint.value.trim(),
    region: form.region.value.trim() || "us-east-1",
    bucket: form.bucket.value.trim(),
    accessKey: form.accessKey.value.trim(),
    secretKey: form.secretKey.value,
    prefix: form.prefix.value.trim(),
    publicUrl: form.publicUrl.value.trim(),
    forcePathStyle: form.forcePathStyle.checked,
  };
  if (!payload.secretKey) delete payload.secretKey;
  btn.disabled = true;
  btn.textContent = "保存中…";
  errBox.style.display = "none";
  try {
    const editing = state.editing;
    if (editing) {
      const data = await api(`/api/storages/${editing.id}`, { method: "PATCH", body: payload });
      const idx = state.storages.findIndex((s) => s.id === editing.id);
      if (idx >= 0) state.storages[idx] = data.storage;
    } else {
      const data = await api("/api/storages", { method: "POST", body: payload });
      state.storages.push(data.storage);
      state.currentId = data.storage.id;
    }
    closeOverlay("#store-modal");
    renderSidebar();
    renderContent();
    toast(editing ? "已保存" : "库已创建", "ok");
  } catch (err) {
    errBox.textContent = err.message;
    errBox.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "保存";
  }
}

async function deleteStorage(store) {
  const ok = await confirmDialog("删除库", `确定删除「${store.name}」吗？库里有软件时不能删除。`);
  if (!ok) return;
  try {
    await api(`/api/storages/${store.id}`, { method: "DELETE" });
    state.storages = state.storages.filter((s) => s.id !== store.id);
    if (state.currentId === store.id) state.currentId = state.storages[0]?.id ?? null;
    renderSidebar();
    renderContent();
    toast("库已删除", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
}

/* ---------------- 用户管理 ---------------- */
async function openUsers() {
  $("#user-menu").classList.add("hidden");
  const body = $("#users-body");
  body.innerHTML = renderSkeleton();
  openOverlay("#users-modal");
  try {
    const data = await api("/api/admin/users");
    body.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>用户名</th><th>角色</th><th>状态</th><th>注册时间</th><th></th></tr></thead>
      <tbody>${(data.users || [])
        .map(
          (u) => `<tr>
            <td>${esc(u.username)}</td>
            <td>${u.role === "owner" ? "管理员" : "普通用户"}</td>
            <td>${u.status === "active" ? '<span class="badge pub">正常</span>' : '<span class="badge" style="color:var(--danger)">已停用</span>'}</td>
            <td class="mono" style="font-size:12px">${esc((u.createdAt || "").slice(0, 10))}</td>
            <td>${u.id === state.user.id ? "" : `<button class="btn btn-sm ${u.status === "active" ? "btn-danger" : ""}" data-user="${u.id}" data-status="${u.status}">${u.status === "active" ? "停用" : "恢复"}</button>`}</td>
          </tr>`,
        )
        .join("")}</tbody></table></div>`;
    body.querySelectorAll("[data-user]").forEach((btn) => {
      btn.onclick = async () => {
        const id = Number(btn.dataset.user);
        const next = btn.dataset.status === "active" ? "suspended" : "active";
        try {
          await api(`/api/admin/users/${id}`, { method: "PATCH", body: { status: next } });
          toast(next === "active" ? "已恢复" : "已停用", "ok");
          openUsers();
        } catch (err) {
          toast(err.message, "err");
        }
      };
    });
  } catch (err) {
    body.innerHTML = `<div class="empty"><p>${esc(err.message)}</p></div>`;
  }
}

/* ---------------- 事件绑定 ---------------- */
function bind() {
  $("#tab-login").onclick = () => setAuthMode("login");
  $("#tab-register").onclick = () => setAuthMode("register");
  $("#auth-form").onsubmit = submitAuth;
  $("#btn-add-store").onclick = () => openStoreModal();
  $("#store-form").onsubmit = submitStore;
  $("#btn-menu").onclick = (e) => {
    e.stopPropagation();
    $("#user-menu").classList.toggle("hidden");
  };
  $("#menu-logout").onclick = logout;
  $("#menu-theme").onclick = () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next);
    $("#user-menu").classList.add("hidden");
  };
  $("#menu-users").onclick = openUsers;
  $("#btn-sidebar").onclick = () => $("#sidebar").classList.toggle("open");

  $$("[data-close]").forEach((btn) => {
    btn.onclick = () => btn.closest(".overlay")?.classList.remove("open");
  });
  $$(".overlay").forEach((ov) => {
    ov.addEventListener("click", (e) => {
      if (e.target === ov) ov.classList.remove("open");
    });
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#user-menu") && !e.target.closest("#btn-menu")) {
      $("#user-menu").classList.add("hidden");
    }
  });

  const mq = window.matchMedia("(max-width: 900px)");
  const syncSidebarBtn = () => ($("#btn-sidebar").style.display = mq.matches ? "" : "none");
  mq.addEventListener("change", syncSidebarBtn);
  syncSidebarBtn();
}

hydrateIcons();
applyTheme(localStorage.getItem("um-theme") || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
bind();
boot();
window.openStoreModal = openStoreModal;
window.loadSoftware = loadSoftware;
