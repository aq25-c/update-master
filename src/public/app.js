/* 程序更新大师 —— 原生 JS，无构建。软件 → 版本 → 文件 */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const ICONS = {
  logo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5c3.2 2 5.2 5.4 5.2 9.3L12 15l-5.2-3.2C6.8 7.9 8.8 4.5 12 2.5Z"/><path d="M8.6 14.4 6 19l4.4-1.6M15.4 14.4 18 19l-4.4-1.6"/><circle cx="12" cy="8.6" r="1.4"/></svg>',
  cloud: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18h9.5a3.5 3.5 0 0 0 .4-7 5.2 5.2 0 0 0-9.9-1.2A3.6 3.6 0 0 0 7 18Z"/></svg>',
  server: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3.5 7.8v8.4L12 21l8.5-4.8V7.8L12 3Z"/><path d="m3.5 7.8 8.5 4.9 8.5-4.9M12 12.7V21"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 2.8 20h18.4L12 3.5Z"/><path d="M12 9.5v4.6M12 17.3h.01"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5M4 19h16"/><path d="M8 19v-6M12 19V8M16 19v-9"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10"/><path d="m8 11 4 4 4-4"/><path d="M5 19h14"/></svg>',
  disk: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/></svg>',
};

const icon = (name) => `<span class="i">${ICONS[name] || ""}</span>`;

function hydrateIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => {
    const name = el.dataset.icon;
    if (ICONS[name]) el.innerHTML = ICONS[name];
  });
}

const state = {
  user: null,
  storages: [],
  software: [],
  currentSoftId: null,
  detail: null,
  version: null,
  config: null,
  quota: null,
  maxFileBytes: 2 * 1024 * 1024 * 1024,
  authMode: "login",
  view: "home",
  editingStore: null,
  license: null,
};

/* ---------------- 基础工具 ---------------- */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (v <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(v) / Math.log(1024)), units.length - 1);
  return `${(v / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function toast(message, type = "info", ms) {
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
  }, ms ?? (type === "err" ? 7000 : 3200));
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
    throw err;
  }
  return data || {};
}

function openOverlay(id) { $(id).classList.add("open"); }
function closeOverlay(id) { $(id).classList.remove("open"); }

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

async function copyText(text, okMessage = "已复制") {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      toast(okMessage, "ok");
      return;
    }
  } catch { /* 兜底 */ }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;left:-9999px;top:0";
  document.body.appendChild(ta);
  ta.select();
  let done = false;
  try { done = document.execCommand("copy"); } catch { done = false; }
  ta.remove();
  if (done) toast(okMessage, "ok");
  else window.prompt("复制失败，请手动复制：", text);
}

function storeLabel(s) {
  const suffix = s.kind === "local" ? "（本地）" : s.isPublic && !/公共/.test(s.name) ? "（公共）" : "";
  return `${s.name}${suffix}`;
}

function renderSkeleton() {
  return `<div class="skeleton"><i style="width:40%"></i><i style="width:70%"></i><i style="width:55%"></i></div>`;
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
    state.maxFileBytes = data.maxFileBytes || state.maxFileBytes;
    await enterApp();
    toast(state.authMode === "login" ? "登录成功" : "账号创建成功", "ok");
  } catch (err) {
    errBox.textContent = err.message;
    errBox.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = state.authMode === "login" ? "登录" : "创建账号";
  }
}

async function enterApp() {
  $("#auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#who-name").textContent = state.user.username;
  $("#who-role").textContent = state.user.role === "owner" ? "管理员" : "普通用户";
  $("#avatar").textContent = state.user.username.slice(0, 1).toUpperCase();
  ["#menu-users", "#menu-quotas", "#menu-audit"].forEach((sel) => {
    $(sel).classList.toggle("hidden", state.user.role !== "owner");
  });
  await refreshSoftwareList();
  renderSidebar();
  if (state.view === "software" && state.software.length) {
    await selectSoft(state.software[0].id);
  } else {
    renderContent();
  }
}

async function logout() {
  try { await api("/api/auth/logout", { method: "POST", body: {} }); } catch { /* 忽略 */ }
  location.reload();
}

async function boot() {
  try {
    const data = await api("/api/me");
    state.user = data.user;
    state.storages = data.storages || [];
    state.maxFileBytes = data.maxFileBytes || state.maxFileBytes;
    await enterApp();
  } catch {
    $("#auth").classList.remove("hidden");
    $("#app").classList.add("hidden");
  }
}

/* ---------------- 侧栏 ---------------- */
async function refreshSoftwareList() {
  try {
    const data = await api("/api/software");
    state.software = data.items || [];
  } catch {
    state.software = [];
  }
}

function renderSidebar() {
  $("#nav-home")?.classList.toggle("on", state.view === "home");
  $("#nav-software")?.classList.toggle("on", state.view === "software");
  $("#nav-storage")?.classList.toggle("on", state.view === "storage");
  $("#nav-license")?.classList.toggle("on", state.view === "license");
  $("#nav-docs")?.classList.toggle("on", state.view === "docs");
}

function currentSoft() {
  return state.software.find((s) => s.id === state.currentSoftId) || null;
}

async function selectSoft(id) {
  state.view = "software";
  state.currentSoftId = id;
  state.version = null;
  state.config = null;
  $("#sidebar").classList.remove("open");
  renderSidebar();
  $("#content").innerHTML = renderSkeleton();
  try {
    const detail = await api(`/api/software/${id}`);
    state.detail = detail;
    const versions = detail.versions || [];
    state.version = versions[0]?.version || null;
    await loadVersion();
  } catch (err) {
    $("#content").innerHTML = `<div class="card"><div class="empty"><div class="ico-big">${ICONS.alert}</div><p>${esc(err.message)}</p></div></div>`;
  }
}

async function loadVersion() {
  const soft = currentSoft();
  if (!soft || !state.version) { renderContent(); return; }
  try {
    const data = await api(`/api/software/${soft.id}/versions/${state.version}/config`);
    state.config = data.config;
    state.quota = data.quota;
    state.maxFileBytes = data.maxFileBytes || state.maxFileBytes;
  } catch (err) {
    toast(err.message, "err");
    state.config = null;
  }
  renderContent();
}

/* ---------------- 主内容 ---------------- */
function updateQuotaChip() {
  const q = state.quota;
  if (!q) {
    $("#quota-chip").innerHTML = `<span class="dot"></span> 私有库 · 不限`;
    return;
  }
  const percent = Math.min(100, q.percent || 0);
  $("#quota-chip").innerHTML = `<span class="dot"></span> ${percent}% · ${fmtBytes(q.usedBytes)} / ${fmtBytes(q.quotaBytes)}`;
}

function renderSoftwareList() {
  $("#page-title").textContent = "软件管理";
  $("#quota-chip").innerHTML = `<span class="dot"></span> 共 ${state.software.length} 个软件`;
  const lic = state.license;
  const licHint = lic && !lic.activated
    ? `<div class="doc-note warn" style="margin-bottom:14px"><span>未激活：最多 ${lic.limits?.software ?? 3} 个软件、每个软件 ${lic.limits?.versions ?? 2} 个版本。${state.user?.role === "owner" ? '<a href="#" id="go-license">去激活</a>，' : ""}激活后不限。</span></div>`
    : "";
  if (!state.software.length) {
    $("#content").innerHTML = `
      ${licHint}
      <div class="card empty-card"><div class="empty">
        <div class="ico-big">${ICONS.box}</div>
        <p>还没有软件<br><span style="font-size:12px">新建一个软件，选一个库，再从 1.0.0 开始发版本</span></p>
        <button class="btn btn-primary" id="empty-new-soft">新建第一个软件</button>
      </div></div>`;
    $("#empty-new-soft").onclick = openSoftModal;
    $("#go-license") && ($("#go-license").onclick = (e) => { e.preventDefault(); state.view = "license"; renderSidebar(); renderContent(); });
    return;
  }
  $("#content").innerHTML = `
    ${licHint}
    <div class="card">
      <div class="card-head">
        <div><div class="title">我的软件</div><div class="meta">点一行查看版本和文件</div></div>
        <div class="actions"><button class="btn btn-sm btn-primary" id="list-new-soft">＋ 新建软件</button></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>软件</th><th>存放的库</th><th>最高版本</th><th>版本数</th><th>程序标识</th></tr></thead>
        <tbody>${state.software.map((x) => `<tr data-open="${esc(x.id)}" style="cursor:pointer">
          <td>${esc(x.name)}${x.storageRevoked ? ' <span class="badge" style="color:var(--danger)">库不可用</span>' : ""}</td>
          <td>${esc(x.storageName || "-")}</td>
          <td class="mono">${esc(x.latestVersion || "-")}</td>
          <td class="mono">${x.versions}</td>
          <td><span class="code-chip">${esc(x.app_key)}</span></td>
        </tr>`).join("")}</tbody>
      </table></div>
    </div>`;
  $("#list-new-soft").onclick = openSoftModal;
  $("#go-license") && ($("#go-license").onclick = (e) => { e.preventDefault(); state.view = "license"; renderSidebar(); renderContent(); });
  $$("#content [data-open]").forEach((tr) => {
    tr.onclick = () => selectSoft(tr.dataset.open);
  });
}

function renderContent() {
  if (state.view === "home") { renderHome(); return; }
  if (state.view === "storage") { renderStoragePage(); return; }
  if (state.view === "license") { renderLicensePage(); return; }
  if (state.view === "docs") { renderDocs(); return; }
  const soft = currentSoft();
  if (!soft) { renderSoftwareList(); return; }
  const detail = state.detail;
  const versions = (detail?.versions || []).slice().sort((a, b) => compareVersionLocal(b.version, a.version));
  const q = state.quota;
  $("#page-title").textContent = soft.name;
  updateQuotaChip();

  const versionChips = versions
    .map((v) => `<button class="version-chip ${v.version === state.version ? "on" : ""}" data-ver="${esc(v.version)}">${esc(v.version)}</button>`)
    .join("");

  $("#content").innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="title">${esc(soft.name)}
            ${state.version ? `<span class="badge ok" style="margin-left:8px">当前 ${esc(state.version)}</span>` : ""}
          </div>
          <div class="meta">${esc(soft.storageName || "")} · <span class="code-chip" id="appkey-chip">${esc(soft.app_key)}</span></div>
          ${detail?.software?.storageRevoked ? `<div class="banner warn">当前库已不可用，客户端仍能下载旧版本；要发新版本请点「新建版本」选择新的库并重新上传。</div>` : ""}
        </div>
        <div class="actions">
          <button class="btn btn-sm btn-ghost" id="btn-back-soft">← 软件列表</button>
          <button class="btn btn-sm btn-primary" id="btn-new-version">＋ 新建版本</button>
          <button class="btn btn-sm btn-danger" id="btn-delete-soft">删除软件</button>
        </div>
      </div>
      <div class="card-body">
        <div class="version-bar">
          <span class="hint" style="flex-shrink:0">版本</span>
          <div class="version-list">${versionChips || '<span class="hint">还没有版本</span>'}</div>
          ${state.version ? '<button class="btn btn-sm" id="btn-del-version">删除当前版本</button>' : ""}
        </div>
        ${q ? `
        <div class="quota">
          <div class="line"><span>已用空间</span><span class="mono">${fmtBytes(q.usedBytes)} / ${fmtBytes(q.quotaBytes)}</span></div>
          <div class="bar"><div class="fill ${q.percent >= 100 ? "full" : q.percent >= 80 ? "warn" : ""}" style="width:${Math.min(100, q.percent || 0)}%"></div></div>
        </div>` : ""}
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head">
        <div>
          <div class="title" style="font-size:15px">${state.version ? `版本 ${esc(state.version)} 的文件` : "文件"}</div>
          <div class="meta">${state.config?.files?.length || 0} 个文件 · 客户端只下载“启用”的</div>
        </div>
        <div class="actions">
          <button class="btn btn-sm" id="btn-pick-file">上传文件</button>
          <button class="btn btn-sm" id="btn-pick-folder">上传文件夹</button>
        </div>
      </div>
      <div class="card-body" style="display:flex; flex-direction:column; gap:12px; min-height:320px">
        <div class="dropzone" id="drop-zone">
          <div><b>拖文件到这里上传</b></div>
          <div class="hint">${q ? `剩余 ${fmtBytes(Math.max(0, q.quotaBytes - q.usedBytes))} · 单文件最大 ${fmtBytes(Math.min(state.maxFileBytes, Math.max(0, q.quotaBytes - q.usedBytes)))}` : `私有库不限容量 · 单文件最大 ${fmtBytes(state.maxFileBytes)}`}</div>
          <input type="file" id="file-input" multiple hidden>
          <input type="file" id="folder-input" webkitdirectory directory multiple hidden>
        </div>
        <div id="upload-queue" class="queue hidden"></div>
        <div class="pub-table-wrap" id="files-box" style="border:0"></div>
      </div>
    </div>`;

  $("#appkey-chip").onclick = () => copyText(soft.app_key, "程序标识已复制");
  $("#btn-back-soft").onclick = () => { state.currentSoftId = null; renderContent(); };
  $("#btn-new-version").onclick = openVersionModal;
  $("#btn-delete-soft").onclick = deleteSoftware;
  if ($("#btn-del-version")) $("#btn-del-version").onclick = deleteVersion;
  $$(".version-chip").forEach((btn) => {
    btn.onclick = async () => {
      state.version = btn.dataset.ver;
      await loadVersion();
    };
  });
  $("#btn-pick-file").onclick = () => $("#file-input").click();
  $("#btn-pick-folder").onclick = () => $("#folder-input").click();
  $("#file-input").onchange = (e) => {
    const items = Array.from(e.target.files || []).map((file) => ({ file, dir: "" }));
    e.target.value = "";
    enqueueUploads(items);
  };
  $("#folder-input").onchange = (e) => {
    const items = Array.from(e.target.files || []).map((file) => {
      const rel = (file.webkitRelativePath || file.name).split("/").slice(1).join("/");
      return { file, dir: rel.split("/").slice(0, -1).join("/") };
    });
    e.target.value = "";
    enqueueUploads(items);
  };
  const drop = $("#drop-zone");
  ["dragenter", "dragover"].forEach((evt) =>
    drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.add("drag"); }),
  );
  ["dragleave", "drop"].forEach((evt) =>
    drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.remove("drag"); }),
  );
  drop.addEventListener("drop", (e) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) enqueueUploads(files.map((file) => ({ file, dir: "" })));
  });

  renderFiles();
}

function compareVersionLocal(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x - y;
  }
  return 0;
}

function renderFiles() {
  const box = $("#files-box");
  if (!box) return;
  const files = state.config?.files || [];
  if (!state.version) {
    box.innerHTML = `<div class="empty"><div class="ico-big">${ICONS.box}</div><p>先创建一个版本</p></div>`;
    return;
  }
  if (!files.length) {
    box.innerHTML = `<div class="empty"><div class="ico-big">${ICONS.box}</div><p>这个版本还没有文件，拖进来就能上传</p></div>`;
    return;
  }
  box.innerHTML = `<table>
    <thead><tr><th>文件名</th><th>存储名</th><th>大小</th><th>状态</th><th>自解压</th><th>操作</th></tr></thead>
    <tbody>${files.map((f, i) => {
      const isZip = (f.originalFileName || "").toLowerCase().endsWith(".zip");
      return `<tr>
        <td title="${esc(f.fileName)}">${esc(f.originalFileName)}</td>
        <td><span class="code-chip">${esc((f.fileName || "").split("/").pop().slice(0, 18))}</span></td>
        <td class="mono">${fmtBytes(f.size)}</td>
        <td><span class="badge ${f.active ? "ok" : "off"}">${f.active ? "启用" : "关闭"}</span></td>
        <td><button class="btn btn-sm ${!isZip ? "" : f.selfExtracting ? "btn-danger" : "btn-success"}" ${!isZip ? "disabled" : ""} data-zip="${i}">${f.selfExtracting ? "取消自解压" : "设为自解压"}</button></td>
        <td style="white-space:nowrap">
          <button class="btn btn-sm" data-toggle="${i}">${f.active ? "关闭" : "启用"}</button>
          <button class="btn btn-sm btn-danger" data-remove="${i}">删除</button>
        </td>
      </tr>`;
    }).join("")}</tbody></table>`;

  box.querySelectorAll("[data-toggle]").forEach((btn) => {
    btn.onclick = async () => {
      const i = Number(btn.dataset.toggle);
      try {
        await api(`/api/software/${state.currentSoftId}/versions/${state.version}/files/${i}`, {
          method: "PATCH",
          body: { active: !state.config.files[i].active },
        });
        await loadVersion();
      } catch (err) { toast(err.message, "err"); }
    };
  });
  box.querySelectorAll("[data-zip]").forEach((btn) => {
    btn.onclick = async () => {
      const i = Number(btn.dataset.zip);
      try {
        await api(`/api/software/${state.currentSoftId}/versions/${state.version}/files/${i}`, {
          method: "PATCH",
          body: { selfExtracting: !state.config.files[i].selfExtracting },
        });
        await loadVersion();
      } catch (err) { toast(err.message, "err"); }
    };
  });
  box.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.onclick = async () => {
      const i = Number(btn.dataset.remove);
      const file = state.config.files[i];
      const ok = await confirmDialog("删除文件", `确定删除「${file.originalFileName}」吗？没有其它版本引用时会同时删掉存储对象。`);
      if (!ok) return;
      try {
        await api(`/api/software/${state.currentSoftId}/versions/${state.version}/files/${i}`, { method: "DELETE" });
        toast("文件已删除", "ok");
        await loadVersion();
        await refreshMe();
      } catch (err) { toast(err.message, "err"); }
    };
  });
}

/* ---------------- MD5 / 上传 ---------------- */
const MD5_S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);

function md5Hex(buffer) {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  const bitLen = len * 8;
  const padded = (((len + 9) + 63) >> 6) << 6;
  const buf = new Uint8Array(padded);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padded - 8, bitLen >>> 0, true);
  dv.setUint32(padded - 4, Math.floor(bitLen / 4294967296) >>> 0, true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Array(16);
  for (let off = 0; off < padded; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const s = MD5_S[i];
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((v) => [0, 1, 2, 3].map((i) => ((v >>> (i * 8)) & 0xff).toString(16).padStart(2, "0")).join(""))
    .join("");
}

function enqueueUploads(items) {
  if (!items.length || !state.version) return;
  const queueEl = $("#upload-queue");
  queueEl.classList.remove("hidden");
  const limit = 5;
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await uploadOne(item);
    }
  };
  Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker)).then(async () => {
    await loadVersion();
    await refreshMe();
  });
}

async function uploadOne({ file, dir }) {
  const row = document.createElement("div");
  row.className = "queue-item";
  row.innerHTML = `<span class="qname">${esc(dir ? dir + "/" : "")}${esc(file.name)}</span>
    <span class="qstate">准备中</span><span class="qbar"><i></i></span>`;
  $("#upload-queue").appendChild(row);
  const statusEl = row.querySelector(".qstate");
  const bar = row.querySelector(".qbar i");
  let reservationId = "";
  try {
    if (file.size > state.maxFileBytes) throw new Error(`超过单文件上限 ${fmtBytes(state.maxFileBytes)}`);
    statusEl.textContent = "算 MD5";
    const md5 = md5Hex(await file.arrayBuffer());
    const base = `/api/software/${state.currentSoftId}/versions/${state.version}`;
    const init = await api(`${base}/files/init`, {
      method: "POST",
      body: { originalFileName: file.name, size: file.size, md5, dir: dir || "" },
    });
    reservationId = init.reservationId || "";
    statusEl.textContent = "上传中 0%";
    await putWithProgress(init.url, file, (percent) => {
      bar.style.width = percent + "%";
      statusEl.textContent = `上传中 ${Math.round(percent)}%`;
    });
    await api(`${base}/files/complete`, {
      method: "POST",
      body: {
        reservationId,
        storageKey: init.storageKey,
        fileName: init.fileName,
        originalFileName: file.name,
        size: file.size,
        md5,
      },
    });
    row.classList.add("done");
    bar.style.width = "100%";
    statusEl.textContent = "完成";
  } catch (err) {
    row.classList.add("err");
    statusEl.textContent = err.message;
    if (reservationId) {
      api(`/api/software/${state.currentSoftId}/versions/${state.version}/files/abort`, {
        method: "POST", body: { reservationId },
      }).catch(() => {});
    }
  }
}

function putWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress((e.loaded / e.total) * 100); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`上传失败：HTTP ${xhr.status}（检查桶的 CORS 是否允许 PUT）`));
    };
    xhr.onerror = () => reject(new Error("上传失败：网络错误或跨域被拦截（检查桶 CORS）"));
    xhr.send(file);
  });
}

async function refreshMe() {
  try {
    const data = await api("/api/me");
    state.storages = data.storages || [];
    state.maxFileBytes = data.maxFileBytes || state.maxFileBytes;
    await refreshSoftwareList();
    await loadLicense();
    renderSidebar();
    const soft = currentSoft();
    if (soft) {
      const store = state.storages.find((s) => s.id === soft.storage_id);
      state.quota = store ? store.quota : state.quota;
      updateQuotaChip();
    }
  } catch { /* 静默 */ }
}

/* ---------------- 新建软件 / 版本 ---------------- */
function openSoftModal() {
  const form = $("#soft-form");
  form.reset();
  $("#soft-error").style.display = "none";
  const select = $("#soft-storage");
  select.innerHTML = state.storages
    .map((s) => `<option value="${s.id}">${esc(storeLabel(s))}</option>`)
    .join("");
  if (!state.storages.length) {
    select.innerHTML = `<option value="">还没有可用的库，先去「库管理」新建</option>`;
  }
  openOverlay("#soft-modal");
  setTimeout(() => form.name.focus(), 50);
}

async function submitSoft(event) {
  event.preventDefault();
  const form = $("#soft-form");
  const btn = $("#soft-save");
  const errBox = $("#soft-error");
  btn.disabled = true;
  btn.textContent = "创建中…";
  errBox.style.display = "none";
  try {
    const data = await api("/api/software", {
      method: "POST",
      body: {
        name: form.name.value.trim(),
        version: form.version.value.trim(),
        storageId: Number(form.storageId.value),
        desc: form.desc.value.trim(),
        log: form.log.value.trim(),
      },
    });
    closeOverlay("#soft-modal");
    toast(`已创建 ${data.appKey}`, "ok");
    await refreshSoftwareList();
    await loadLicense();
    renderSidebar();
    await selectSoft(data.software.id);
  } catch (err) {
    errBox.textContent = err.message;
    errBox.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "创建";
  }
}

function openVersionModal() {
  const soft = currentSoft();
  if (!soft) return;
  const versions = (state.detail?.versions || []).slice().sort((a, b) => compareVersionLocal(b.version, a.version));
  const form = $("#version-form");
  form.reset();
  $("#version-error").style.display = "none";
  const select = form.copyFrom;
  select.innerHTML = `<option value="">全新版本（空）</option>` +
    versions.map((v) => `<option value="${esc(v.version)}">复制 ${esc(v.version)}</option>`).join("");
  if (versions.length) select.value = versions[0].version;

  const storeSelect = $("#version-storage");
  storeSelect.innerHTML = state.storages
    .map((s) => `<option value="${s.id}">${esc(storeLabel(s))}</option>`)
    .join("");
  const currentAccessible = state.storages.some((s) => s.id === soft.storage_id);
  if (currentAccessible) storeSelect.value = String(soft.storage_id);

  const syncCopy = () => {
    const same = Number(storeSelect.value) === soft.storage_id;
    select.disabled = !same;
    if (!same) select.value = "";
    $("#copy-hint").textContent = same
      ? "选一个旧版本会复制它的全部文件（共享存储对象，不重复占空间）"
      : "换了库：旧文件在新库里不存在，只能全新上传";
  };
  storeSelect.onchange = syncCopy;
  syncCopy();

  $("#version-hint").textContent = versions.length
    ? `当前最高版本 ${versions[0].version}，新版本必须更大${currentAccessible ? "" : "；当前库已不可用，请选择新的库"}`
    : "这是第一个版本，1.0.0 起步";
  openOverlay("#version-modal");
  setTimeout(() => form.version.focus(), 50);
}

async function submitVersion(event) {
  event.preventDefault();
  const form = $("#version-form");
  const btn = $("#version-save");
  const errBox = $("#version-error");
  btn.disabled = true;
  btn.textContent = "创建中…";
  errBox.style.display = "none";
  try {
    const data = await api(`/api/software/${state.currentSoftId}/versions`, {
      method: "POST",
      body: {
        version: form.version.value.trim(),
        copyFrom: form.copyFrom.value || "",
        storageId: Number(form.storageId.value) || undefined,
        log: form.log.value.trim(),
      },
    });
    closeOverlay("#version-modal");
    toast(`版本 ${data.version.version} 已创建`, "ok");
    state.detail = await api(`/api/software/${state.currentSoftId}`);
    state.version = data.version.version;
    await loadVersion();
    await refreshSoftwareList();
    await loadLicense();
    renderSidebar();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "创建版本";
  }
}

async function deleteVersion() {
  const soft = currentSoft();
  if (!soft || !state.version) return;
  const ok = await confirmDialog("删除版本", `确定删除版本 ${state.version} 吗？没有其它版本引用的文件会一起删掉。`);
  if (!ok) return;
  try {
    await api(`/api/software/${soft.id}/versions/${state.version}`, { method: "DELETE" });
    toast("版本已删除", "ok");
    state.detail = await api(`/api/software/${soft.id}`);
    state.version = state.detail.versions?.[0]?.version || null;
    await loadVersion();
    await refreshSoftwareList();
    await loadLicense();
    renderSidebar();
  } catch (err) { toast(err.message, "err"); }
}

async function deleteSoftware() {
  const soft = currentSoft();
  if (!soft) return;
  const ok = await confirmDialog("删除软件", `确定删除「${soft.name}」及其所有版本和文件吗？此操作不可恢复。`);
  if (!ok) return;
  try {
    await api(`/api/software/${soft.id}`, { method: "DELETE" });
    toast("软件已删除", "ok");
    state.currentSoftId = null;
    await refreshSoftwareList();
    await loadLicense();
    renderSidebar();
    renderContent();
  } catch (err) { toast(err.message, "err"); }
}

/* ---------------- 授权 ---------------- */
async function loadLicense() {
  try {
    const data = await api("/api/license");
    state.license = data.license;
  } catch {
    /* 未登录或接口异常时保持原值 */
  }
  return state.license;
}

function licTime(v) {
  if (!v) return "-";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("zh-CN", { hour12: false });
}

async function renderLicensePage() {
  $("#page-title").textContent = "授权";
  const st = state.license || (await loadLicense()) || {};
  const on = Boolean(st.activated);
  const isOwner = state.user?.role === "owner";
  $("#quota-chip").innerHTML = `<span class="dot"></span> ${on ? "已激活" : "未激活 · 限 3 个软件 / 2 个版本"}`;

  $("#content").innerHTML = `
    <div class="card" style="margin-bottom:16px">
      <div class="card-head">
        <div>
          <div class="title">${on ? "已激活" : "未激活"}</div>
          <div class="meta">${esc(st.label || "未激活")}${st.daysLeft !== null && st.daysLeft !== undefined ? ` · 剩余 ${st.daysLeft} 天` : ""}</div>
        </div>
        <div class="actions">
          ${isOwner && st.licenseNo ? `<button class="btn btn-sm" id="lic-check">立即检查</button>` : ""}
          ${isOwner && st.licenseNo ? `<button class="btn btn-sm btn-danger" id="lic-off">解除激活</button>` : ""}
        </div>
      </div>
      <div class="card-body">
        <div class="kv-grid">
          <div><div class="k">授权编号</div><div class="v mono">${esc(st.licenseNo || "-")}</div></div>
          <div><div class="k">到期时间</div><div class="v">${licTime(st.expiresAt)}</div></div>
          <div><div class="k">产品 / 模块编码</div><div class="v mono">${esc(st.productCode || "-")} / ${esc(st.moduleCode || "-")}</div></div>
          <div><div class="k">授权服务器</div><div class="v">${esc(st.serverUrl || "-")}</div></div>
          <div><div class="k">账号</div><div class="v">${esc(st.username || "-")}</div></div>
          <div><div class="k">设备 ID</div><div class="v mono" style="font-size:11px">${esc(st.deviceId || "-")}</div></div>
          <div><div class="k">上次检查</div><div class="v">${licTime(st.lastOkAt)}</div></div>
          <div><div class="k">额度</div><div class="v">${on ? "不限" : "3 个软件 · 每软件 2 个版本"}</div></div>
        </div>
        ${st.lastError ? `<div class="hint" style="color:var(--danger); margin-top:12px">${esc(st.lastError)}</div>` : ""}
        <div class="doc-note warn" style="margin-top:14px">
          <span>未激活时最多 3 个软件、每个软件 2 个版本，激活后不限。已发布的版本和客户端下载不受影响；连续 ${st.offlineGraceDays || 7} 天联系不上授权服务器会降回未激活。</span>
        </div>
      </div>
    </div>

    ${isOwner ? `
    <div class="card">
      <div class="card-head"><div><div class="title">登录授权系统激活</div><div class="meta">用授权系统的客户账号登录，自动绑定这台设备</div></div></div>
      <div class="card-body">
        <form id="lic-form">
          <div class="row2">
            <div class="field"><label>授权服务器</label><input name="serverUrl" placeholder="https://license.example.com" value="${esc(st.serverUrl || "")}" required></div>
            <div class="field"><label>账号</label><input name="username" placeholder="授权系统用户名" value="${esc(st.username || "")}" required></div>
          </div>
          <div class="row2">
            <div class="field"><label>密码</label><input name="password" type="password" placeholder="授权系统密码" required></div>
            <div class="field"><label>设备 ID（自动）</label><input value="${esc(st.deviceId || "")}" disabled></div>
          </div>
          <div class="row2">
            <div class="field"><label>产品编码</label><input name="productCode" value="${esc(st.productCode || "2")}" required></div>
            <div class="field"><label>模块编码</label><input name="moduleCode" value="${esc(st.moduleCode || "1")}" required></div>
          </div>
          <div id="lic-error" class="hint" style="display:none; color:var(--danger)"></div>
          <div style="display:flex; gap:10px; margin-top:6px">
            <button class="btn btn-primary" type="submit">${on ? "换账号重新激活" : "激活"}</button>
            <span class="hint" style="align-self:center">激活会占用该账号在这个产品下的一个设备席位</span>
          </div>
        </form>
      </div>
    </div>` : ""}`;

  $("#lic-check") && ($("#lic-check").onclick = async () => {
    const b = $("#lic-check"); b.disabled = true;
    try { await api("/api/license/heartbeat", { method: "POST", body: {} }); toast("已检查授权状态", "ok"); }
    catch (err) { toast(err.message, "err"); }
    b.disabled = false;
    await loadLicense(); renderLicensePage();
  });

  $("#lic-off") && ($("#lic-off").onclick = async () => {
    if (!confirm("解除激活？解除后回到 3 个软件 / 2 个版本的限额，已发布内容不受影响。")) return;
    try {
      await api("/api/license", { method: "DELETE" });
      toast("已解除激活", "ok");
      await loadLicense(); renderLicensePage();
    } catch (err) { toast(err.message, "err"); }
  });

  const form = $("#lic-form");
  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();
      const errBox = $("#lic-error");
      errBox.style.display = "none";
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      btn.textContent = "正在激活…";
      try {
        await api("/api/license/activate", {
          method: "POST",
          body: {
            serverUrl: form.serverUrl.value.trim(),
            username: form.username.value.trim(),
            password: form.password.value,
            productCode: form.productCode.value.trim(),
            moduleCode: form.moduleCode.value.trim(),
          },
        });
        toast("激活成功", "ok");
        await loadLicense();
        await refreshSoftwareList();
        renderLicensePage();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.style.display = "block";
        btn.disabled = false;
        btn.textContent = on ? "换账号重新激活" : "激活";
      }
    };
  }
}

/* ---------------- 接口说明 ---------------- */
function renderDocs() {
  $("#page-title").textContent = "接口说明";
  const host = location.origin;
  $("#quota-chip").innerHTML = `<span class="dot"></span> 只读文档`;
  $("#content").innerHTML = `
  <div class="doc">
    <div class="doc-tabs">
      <button class="doc-tab" data-doc="update">更新接口</button>
      <button class="doc-tab" data-doc="s3">S3 配置</button>
      <button class="doc-tab" data-doc="regions">服务域名 / Region</button>
    </div>

    <section class="card doc-section" id="doc-update">
      <div class="card-head"><div><div class="title">更新接口</div><div class="meta">客户端只需要调这一个接口</div></div></div>
      <div class="card-body">
        <p class="lead">按程序标识取某个软件的最新版本（或指定版本），返回版本信息、更新日志和每个文件的下载地址。不需要登录，不需要桶的公共读。</p>
        <div class="doc-code">GET ${host}/api/v1/update/{appKey}?version={version}</div>

        <h4 style="margin:16px 0 8px">请求参数</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>参数</th><th>位置</th><th>必填</th><th>说明</th></tr></thead>
          <tbody>
            <tr><td><code>appKey</code></td><td>路径</td><td>是</td><td>程序标识，格式 <code>库标识-软件ID</code>，例如 <code>lib-a3f9k2-S1001</code>。在软件详情顶部可直接复制。</td></tr>
            <tr><td><code>version</code></td><td>查询串</td><td>否</td><td>要查询的版本号，如 <code>1.0.0</code>。不传返回当前最高版本。</td></tr>
          </tbody>
        </table></div>

        <h4 style="margin:16px 0 8px">返回示例</h4>
        <pre class="doc-code">{
  "ok": true,
  "software": {
    "id": "S1001",
    "name": "H8海报大师",
    "version": "3.2.1",
    "log": "修复打印偏移",
    "styleType": 0
  },
  "files": [
    {
      "path": "bin/1710936000_a3b2c_d41d8cd98f",
      "name": "setup.exe",
      "size": 2048000,
      "md5": "d41d8cd98f00b204e9800998ecf8427e",
      "selfExtracting": false,
      "active": true,
      "url": "https://update.example.com/api/v1/download/eyJrIjoi...",
      "directUrl": "https://bucket.oss-cn-hangzhou.aliyuncs.com/UPdate/...&X-Amz-Signature=..."
    }
  ],
  "serverTime": "2026-11-29T02:37:40.882Z",
  "expiresIn": 7200
}</pre>

        <h4 style="margin:16px 0 8px">返回字段</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>字段</th><th>类型</th><th>说明</th></tr></thead>
          <tbody>
            <tr><td><code>ok</code></td><td>boolean</td><td>成功为 true；失败为 false 且带 <code>error</code>。</td></tr>
            <tr><td><code>software.id</code></td><td>string</td><td>软件 ID，如 <code>S1001</code>。</td></tr>
            <tr><td><code>software.name</code></td><td>string</td><td>软件名称。</td></tr>
            <tr><td><code>software.version</code></td><td>string</td><td>本次返回的版本号（默认最高版本）。</td></tr>
            <tr><td><code>software.log</code></td><td>string</td><td>该版本的更新日志，可直接展示给用户。</td></tr>
            <tr><td><code>software.styleType</code></td><td>number</td><td>更新器界面样式：<code>0</code> 进度条，<code>1</code> 表格。</td></tr>
            <tr><td><code>files[]</code></td><td>array</td><td>该版本启用的文件列表，已过滤掉关闭的文件。</td></tr>
            <tr><td><code>files[].path</code></td><td>string</td><td>相对路径（<code>/</code> 分隔），可用于还原目录结构。</td></tr>
            <tr><td><code>files[].name</code></td><td>string</td><td>原始文件名，如 <code>setup.exe</code>。</td></tr>
            <tr><td><code>files[].size</code></td><td>number</td><td>字节数。</td></tr>
            <tr><td><code>files[].md5</code></td><td>string</td><td>整文件 MD5，可用于下载后校验（可能为空）。</td></tr>
            <tr><td><code>files[].selfExtracting</code></td><td>boolean</td><td>是否自解压（仅 .zip 可标记），客户端下完自动解压。</td></tr>
            <tr><td><code>files[].active</code></td><td>boolean</td><td>是否启用；接口只返回启用的，这里恒为 true。</td></tr>
            <tr><td><code>files[].url</code></td><td>string</td><td><b>推荐使用</b>。服务端计数后跳转的下载地址，会统计下载次数。</td></tr>
            <tr><td><code>files[].directUrl</code></td><td>string</td><td>存储的预签名直链，有效期内可直接下载，不计入统计。</td></tr>
            <tr><td><code>serverTime</code></td><td>string</td><td>服务器时间（ISO 8601，UTC）。</td></tr>
            <tr><td><code>expiresIn</code></td><td>number</td><td>直链有效期秒数，默认 7200。</td></tr>
          </tbody>
        </table></div>

        <h4 style="margin:16px 0 8px">错误码</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>HTTP</th><th>code</th><th>含义</th></tr></thead>
          <tbody>
            <tr><td>404</td><td><code>BAD_APP_KEY</code></td><td>程序标识格式不对，应为 库标识-软件ID。</td></tr>
            <tr><td>404</td><td><code>APP_NOT_FOUND</code></td><td>标识不存在，或软件已删除。</td></tr>
            <tr><td>404</td><td><code>VERSION_NOT_FOUND</code></td><td>指定的 version 不存在。</td></tr>
            <tr><td>429</td><td><code>RATE_LIMITED</code></td><td>请求太快，按 IP 限流 120 次/分钟。</td></tr>
            <tr><td>502</td><td><code>STORAGE_ERROR</code></td><td>存储不可用（AK/网络/CORS 配置问题）。</td></tr>
          </tbody>
        </table></div>

        <div class="doc-note" style="margin-top:14px">
          <span>下载建议：用 <code>url</code> 拿计数统计；断点续传或 CDN 场景可用 <code>directUrl</code>。两个地址都会过期，过期后重新调本接口即可。</span>
        </div>

        <h4 style="margin:16px 0 8px">调用示例</h4>
        <pre class="doc-code">// JavaScript
const res = await fetch("${host}/api/v1/update/lib-a3f9k2-S1001");
const data = await res.json();
if (data.ok) {
  console.log(data.software.name, data.software.version);
  for (const f of data.files) download(f.url, f.name);
}

// curl
curl "${host}/api/v1/update/lib-a3f9k2-S1001?version=1.0.0"</pre>
      </div>
    </section>

    <section class="card doc-section" id="doc-s3">
      <div class="card-head"><div><div class="title">新建 S3 库要配置什么</div><div class="meta">桶不用开公共读，客户端只走上面那个接口</div></div></div>
      <div class="card-body">
        <h4 style="margin:0 0 8px">阿里云 OSS 照着做</h4>
        <ol style="margin:0 0 14px; padding-left:20px; color:var(--text-2); font-size:13px; line-height:1.9">
          <li><b>建 Bucket</b>：控制台 → Bucket 列表 → 创建。读写权限选 <b>私有</b>，地域记下来（如 <code class="inline">oss-cn-hangzhou</code>）。</li>
          <li><b>建 RAM 用户</b>：RAM 控制台 → 用户 → 创建，勾选「OpenAPI 调用访问」，保存 AccessKey ID / Secret。别用主账号 AK。</li>
          <li><b>给这个用户授权</b>：RAM → 权限策略 → 创建策略 → 脚本编辑，粘贴下面的 JSON（把 <code class="inline">my-bucket</code> 和账号 ID 换成自己的）。</li>
          <li><b>配 CORS</b>：Bucket → 左侧「内容安全」（部分版本叫「数据安全」）→「跨域设置」→ 创建规则；或者回本系统「存储管理 → CORS」一键写。</li>
          <li><b>回后台建库</b>：Endpoint 填 <code class="inline">https://oss-cn-hangzhou.aliyuncs.com</code>，Region 填 <code class="inline">oss-cn-hangzhou</code>，Bucket 填桶名，Path-Style 关掉。</li>
        </ol>
        <pre class="doc-code">{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "oss:GetObject",
        "oss:PutObject",
        "oss:DeleteObject",
        "oss:ListObjects",
        "oss:PutBucketCors",
        "oss:GetBucketCors"
      ],
      "Resource": [
        "acs:oss:*:1234567890123456:my-bucket",
        "acs:oss:*:1234567890123456:my-bucket/*"
      ]
    }
  ]
}</pre>
        <p class="lead" style="margin:8px 0 18px">只发版不删文件的，可以去掉 <code class="inline">oss:DeleteObject</code>；但后台删文件/删版本会失败。账号 ID 在 RAM 控制台右上角头像里能看到。</p>

        <h4 style="margin:0 0 8px">1. 桶权限</h4>
        <ul style="margin:0 0 14px; padding-left:20px; color:var(--text-2); font-size:13px; line-height:1.9">
          <li>保持 <b>私有</b>：不要开公共读、公共写，也不要绑公开的静态网站域名。</li>
          <li>AccessKey 需要这些权限（限定到这个桶即可）：S3 兼容存储在策略里写作
            <code class="inline">s3:GetObject</code>、<code class="inline">s3:PutObject</code>、
            <code class="inline">s3:DeleteObject</code>、<code class="inline">s3:ListBucket</code>；
            <b>阿里云 OSS 在 RAM 里写作 <code class="inline">oss:GetObject</code> 这种前缀</b>，直接抄上面那段 JSON 即可。</li>
          <li>只发布、不删除的账号可以去掉 <code class="inline">DeleteObject</code>，但后台删文件会失败。</li>
        </ul>

        <h4 style="margin:0 0 8px">2. CORS（浏览器直传必须）</h4>
        <p class="lead" style="margin-bottom:10px">后台是在浏览器里直接 PUT 到存储的，桶没配 CORS 会报“跨域被拦截”。按下面这张表填，和 MinIO / 阿里云 OSS / 腾讯云 COS 的控制台字段一一对应。</p>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>控制台字段</th><th>填什么</th><th>说明</th></tr></thead>
          <tbody>
            <tr><td>来源 / Origin</td><td><code>http://你的后台地址:端口</code></td><td>可以多行；临时测试可填 <code>*</code>，正式环境别用。</td></tr>
            <tr><td>允许 Methods</td><td><code>GET</code>、<code>POST</code>、<code>PUT</code>、<code>DELETE</code>、<code>HEAD</code></td><td>全勾最省事，浏览器预检一次就过。</td></tr>
            <tr><td>允许 Headers</td><td><code>*</code></td><td>上传会带 <code>content-type</code>、<code>x-amz-*</code> 等，用通配最稳。</td></tr>
            <tr><td>暴露 Headers / ExposeHeader</td><td><code>ETag</code>、<code>x-oss-request-id</code>（腾讯云用 <code>x-cos-request-id</code>）</td><td>上传完要读 ETag 校验；不支持通配符，一行一个。</td></tr>
            <tr><td>缓存时间（秒）</td><td><code>1</code></td><td>设 0 或 1。改完规则立刻生效，不会被浏览器缓存的预检结果挡住。</td></tr>
          </tbody>
        </table></div>

        <div class="doc-note" style="margin:10px 0 12px">
          <span><b>可以一键写：</b>存储管理 → 对应库 → 「CORS」按钮，会按上表把当前后台地址写进桶。需要 AccessKey 有 PutBucketCors 权限（阿里云 RAM：<code>oss:PutBucketCors</code>；AWS/MinIO：<code>s3:PutBucketCORS</code>）。报 AccessDenied 就按下面 XML 手工配一次。</span>
        </div>
        <pre class="doc-code">&lt;CORSConfiguration&gt;
  &lt;CORSRule&gt;
    &lt;AllowedOrigin&gt;http://192.168.1.10:8877&lt;/AllowedOrigin&gt;
    &lt;AllowedMethod&gt;GET&lt;/AllowedMethod&gt;
    &lt;AllowedMethod&gt;POST&lt;/AllowedMethod&gt;
    &lt;AllowedMethod&gt;PUT&lt;/AllowedMethod&gt;
    &lt;AllowedMethod&gt;DELETE&lt;/AllowedMethod&gt;
    &lt;AllowedMethod&gt;HEAD&lt;/AllowedMethod&gt;
    &lt;AllowedHeader&gt;*&lt;/AllowedHeader&gt;
    &lt;ExposeHeader&gt;ETag&lt;/ExposeHeader&gt;
    &lt;ExposeHeader&gt;x-oss-request-id&lt;/ExposeHeader&gt;
    &lt;MaxAgeSeconds&gt;1&lt;/MaxAgeSeconds&gt;
  &lt;/CORSRule&gt;
&lt;/CORSConfiguration&gt;</pre>
        <p class="lead" style="margin:10px 0 0">MinIO 用 mc 的话：<code class="inline">mc cors set myminio/updates cors.xml</code>（cors.xml 就是上面这段），或在控制台 Bucket → CORS 里加同样的规则。</p>

        <h4 style="margin:18px 0 8px">3. Endpoint / Region / Path-Style</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>存储</th><th>Endpoint 示例</th><th>Region</th><th>Path-Style</th></tr></thead>
          <tbody>
            <tr><td>阿里云 OSS</td><td><code>https://oss-cn-hangzhou.aliyuncs.com</code></td><td><code>oss-cn-hangzhou</code></td><td>关</td></tr>
            <tr><td>腾讯云 COS</td><td><code>https://cos.ap-guangzhou.myqcloud.com</code></td><td><code>ap-guangzhou</code></td><td>关</td></tr>
            <tr><td>MinIO / 自建</td><td><code>http://192.168.1.10:9000</code></td><td>随意，如 <code>us-east-1</code></td><td><b>开</b></td></tr>
          </tbody>
        </table></div>

        <h4 style="margin:18px 0 8px">4. 常见报错对照</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>现象</th><th>多半是</th></tr></thead>
          <tbody>
            <tr><td>测试连接 403 / AccessDenied</td><td>AK 没权限，或桶策略拒绝；确认给了 ListBucket。</td></tr>
            <tr><td>点 CORS 报 AccessDenied</td><td>阿里云 RAM 缺 <code>oss:PutBucketCors</code>（读规则还要 <code>oss:GetBucketCors</code>）。</td></tr>
            <tr><td>SignatureDoesNotMatch</td><td>SecretKey 填错，或 Region 与 Endpoint 地域不一致。</td></tr>
            <tr><td>上传报“跨域被拦截”</td><td>桶没配 CORS，或 AllowedOrigin 不是当前后台域名。</td></tr>
            <tr><td>上传 404 / NoSuchBucket</td><td>Bucket 名拼错，或 Endpoint 用了内网地址、服务端访问不到。</td></tr>
            <tr><td>下载 403</td><td>预签名过期（默认 2 小时），重新调更新接口。</td></tr>
          </tbody>
        </table></div>

        <div class="doc-note warn" style="margin-top:14px">
          <span>本地库不需要这些：文件存在服务器磁盘，上传下载都走本服务，同样只用上面的更新接口。</span>
        </div>
      </div>
    </section>

    <section class="card doc-section" id="doc-regions">
      <div class="card-head"><div><div class="title">服务域名 / Region ID</div><div class="meta">新建库时 Endpoint 和 Region 照这里填</div></div></div>
      <div class="card-body">
        <p class="lead">Endpoint 前面加 <code class="inline">https://</code>；Region 填「Region ID」这一列。下面都是外网地址，后台跑在本地电脑/NAS 上用外网；只有跟存储同地域的阿里云 ECS 才用内网地址。</p>

        <h4 style="margin:14px 0 8px">七牛云（S3 兼容）</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>存储区域</th><th>Region ID</th><th>Endpoint</th></tr></thead>
          <tbody>
            <tr><td>华东-浙江</td><td><code>cn-east-1</code></td><td><code>s3.cn-east-1.qiniucs.com</code></td></tr>
            <tr><td>华东-浙江2</td><td><code>cn-east-2</code></td><td><code>s3.cn-east-2.qiniucs.com</code></td></tr>
            <tr><td>华北-河北</td><td><code>cn-north-1</code></td><td><code>s3.cn-north-1.qiniucs.com</code></td></tr>
            <tr><td>华南-广东</td><td><code>cn-south-1</code></td><td><code>s3.cn-south-1.qiniucs.com</code></td></tr>
            <tr><td>北美-洛杉矶</td><td><code>us-north-1</code></td><td><code>s3.us-north-1.qiniucs.com</code></td></tr>
            <tr><td>亚太-新加坡</td><td><code>ap-southeast-1</code></td><td><code>s3.ap-southeast-1.qiniucs.com</code></td></tr>
            <tr><td>亚太-河内</td><td><code>ap-southeast-2</code></td><td><code>s3.ap-southeast-2.qiniucs.com</code></td></tr>
            <tr><td>亚太-胡志明</td><td><code>ap-southeast-3</code></td><td><code>s3.ap-southeast-3.qiniucs.com</code></td></tr>
          </tbody>
        </table></div>
        <p class="lead" style="margin:8px 0 16px">七牛先按默认（Path-Style 关）填；测试连接报错再打开 Path-Style 试一次。</p>

        <h4 style="margin:0 0 8px">阿里云 OSS · 中国内地 + 香港</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>地域</th><th>Region ID</th><th>外网 Endpoint</th></tr></thead>
          <tbody>
            <tr><td>华东1（杭州）</td><td><code>cn-hangzhou</code></td><td><code>oss-cn-hangzhou.aliyuncs.com</code></td></tr>
            <tr><td>华东2（上海）</td><td><code>cn-shanghai</code></td><td><code>oss-cn-shanghai.aliyuncs.com</code></td></tr>
            <tr><td>华北1（青岛）</td><td><code>cn-qingdao</code></td><td><code>oss-cn-qingdao.aliyuncs.com</code></td></tr>
            <tr><td>华北2（北京）</td><td><code>cn-beijing</code></td><td><code>oss-cn-beijing.aliyuncs.com</code></td></tr>
            <tr><td>华北3（张家口）</td><td><code>cn-zhangjiakou</code></td><td><code>oss-cn-zhangjiakou.aliyuncs.com</code></td></tr>
            <tr><td>华北5（呼和浩特）</td><td><code>cn-huhehaote</code></td><td><code>oss-cn-huhehaote.aliyuncs.com</code></td></tr>
            <tr><td>华北6（乌兰察布）</td><td><code>cn-wulanchabu</code></td><td><code>oss-cn-wulanchabu.aliyuncs.com</code></td></tr>
            <tr><td>华中1（武汉）</td><td><code>cn-wuhan-lr</code></td><td><code>oss-cn-wuhan-lr.aliyuncs.com</code></td></tr>
            <tr><td>华南1（深圳）</td><td><code>cn-shenzhen</code></td><td><code>oss-cn-shenzhen.aliyuncs.com</code></td></tr>
            <tr><td>华南2（河源）</td><td><code>cn-heyuan</code></td><td><code>oss-cn-heyuan.aliyuncs.com</code></td></tr>
            <tr><td>华南3（广州）</td><td><code>cn-guangzhou</code></td><td><code>oss-cn-guangzhou.aliyuncs.com</code></td></tr>
            <tr><td>西南1（成都）</td><td><code>cn-chengdu</code></td><td><code>oss-cn-chengdu.aliyuncs.com</code></td></tr>
            <tr><td>西北2（中卫）</td><td><code>cn-zhongwei</code></td><td><code>oss-cn-zhongwei.aliyuncs.com</code></td></tr>
            <tr><td>中国香港</td><td><code>cn-hongkong</code></td><td><code>oss-cn-hongkong.aliyuncs.com</code></td></tr>
            <tr><td>华东5（南京，关停中）</td><td><code>cn-nanjing</code></td><td><code>oss-cn-nanjing.aliyuncs.com</code></td></tr>
            <tr><td>华东6（福州，关停中）</td><td><code>cn-fuzhou</code></td><td><code>oss-cn-fuzhou.aliyuncs.com</code></td></tr>
          </tbody>
        </table></div>

        <h4 style="margin:18px 0 8px">阿里云 OSS · 海外</h4>
        <div class="table-wrap"><table class="doc-table">
          <thead><tr><th>地域</th><th>Region ID</th><th>外网 Endpoint</th></tr></thead>
          <tbody>
            <tr><td>日本（东京）</td><td><code>ap-northeast-1</code></td><td><code>oss-ap-northeast-1.aliyuncs.com</code></td></tr>
            <tr><td>韩国（首尔）</td><td><code>ap-northeast-2</code></td><td><code>oss-ap-northeast-2.aliyuncs.com</code></td></tr>
            <tr><td>新加坡</td><td><code>ap-southeast-1</code></td><td><code>oss-ap-southeast-1.aliyuncs.com</code></td></tr>
            <tr><td>马来西亚（吉隆坡）</td><td><code>ap-southeast-3</code></td><td><code>oss-ap-southeast-3.aliyuncs.com</code></td></tr>
            <tr><td>印度尼西亚（雅加达）</td><td><code>ap-southeast-5</code></td><td><code>oss-ap-southeast-5.aliyuncs.com</code></td></tr>
            <tr><td>菲律宾（马尼拉）</td><td><code>ap-southeast-6</code></td><td><code>oss-ap-southeast-6.aliyuncs.com</code></td></tr>
            <tr><td>泰国（曼谷）</td><td><code>ap-southeast-7</code></td><td><code>oss-ap-southeast-7.aliyuncs.com</code></td></tr>
            <tr><td>德国（法兰克福）</td><td><code>eu-central-1</code></td><td><code>oss-eu-central-1.aliyuncs.com</code></td></tr>
            <tr><td>英国（伦敦）</td><td><code>eu-west-1</code></td><td><code>oss-eu-west-1.aliyuncs.com</code></td></tr>
            <tr><td>法国（巴黎）</td><td><code>eu-west-2</code></td><td><code>oss-eu-west-2.aliyuncs.com</code></td></tr>
            <tr><td>美国（硅谷）</td><td><code>us-west-1</code></td><td><code>oss-us-west-1.aliyuncs.com</code></td></tr>
            <tr><td>美国（弗吉尼亚）</td><td><code>us-east-1</code></td><td><code>oss-us-east-1.aliyuncs.com</code></td></tr>
            <tr><td>墨西哥</td><td><code>na-south-1</code></td><td><code>oss-na-south-1.aliyuncs.com</code></td></tr>
            <tr><td>阿联酋（迪拜）</td><td><code>me-east-1</code></td><td><code>oss-me-east-1.aliyuncs.com</code></td></tr>
          </tbody>
        </table></div>

        <div class="doc-note" style="margin-top:14px">
          <span>内网 Endpoint 形如 <code>oss-cn-hangzhou-internal.aliyuncs.com</code>，只在同地域 ECS 里能用；后台跑在你电脑或 NAS 上就用外网地址。</span>
        </div>
      </div>
    </section>
  </div>`;
  bindDocTabs();
}

function bindDocTabs() {
  const keys = ["update", "s3", "regions"];
  const apply = (k) => {
    state.docTab = k;
    $$("#content .doc-tab").forEach((b) => b.classList.toggle("on", b.dataset.doc === k));
    keys.forEach((id) => {
      const el = $("#doc-" + id);
      if (el) el.hidden = id !== k;
    });
    $(".main")?.scrollTo?.(0, 0);
    window.scrollTo(0, 0);
  };
  $$("#content .doc-tab").forEach((b) => {
    b.onclick = () => {
      apply(b.dataset.doc);
      history.replaceState(null, "", "#docs/" + b.dataset.doc);
    };
  });
  const fromHash = (location.hash.match(/^#docs\/([a-z]+)/) || [])[1];
  apply(keys.includes(fromHash) ? fromHash : keys.includes(state.docTab) ? state.docTab : "update");
}

/* ---------------- 首页 ---------------- */
async function renderHome() {
  $("#page-title").textContent = "首页";
  $("#content").innerHTML = `<div class="stat-cards">
    ${[1, 2, 3, 4].map(() => `<div class="stat-card"><div class="skeleton"><i style="width:50%"></i><i style="width:70%"></i></div></div>`).join("")}
  </div>`;
  try {
    const stats = await api("/api/stats");
    state.stats = stats;
    renderHomeView(stats);
  } catch (err) {
    $("#content").innerHTML = `<div class="card"><div class="empty"><div class="ico-big">${ICONS.alert}</div><p>${esc(err.message)}</p></div></div>`;
  }
}

function renderHomeView(s) {
  const quotaText = s.quotaBytes > 0 ? `${fmtBytes(s.usedBytes)} / ${fmtBytes(s.quotaBytes)}` : `${fmtBytes(s.usedBytes)} · 不限`;
  const percent = s.quotaBytes > 0 ? Math.min(100, Math.round((s.usedBytes / s.quotaBytes) * 100)) : 0;
  $("#quota-chip").innerHTML = `<span class="dot"></span> ${percent}% · ${quotaText}`;

  const maxTrend = Math.max(1, ...s.trend.map((d) => d.count));
  const maxBytes = Math.max(1, ...s.softwares.map((x) => x.bytes));

  $("#content").innerHTML = `
    <div class="stat-cards">
      <div class="stat-card">
        <div class="top"><span>软件数量</span><span class="i">${ICONS.box}</span></div>
        <div class="num">${s.softwareCount}</div>
        <div class="sub">共 ${s.versionCount} 个版本</div>
      </div>
      <div class="stat-card">
        <div class="top"><span>7 天下载</span><span class="i">${ICONS.download}</span></div>
        <div class="num">${s.download7d}</div>
        <div class="sub">累计 ${s.downloadTotal} 次</div>
      </div>
      <div class="stat-card">
        <div class="top"><span>占用空间</span><span class="i">${ICONS.disk}</span></div>
        <div class="num">${fmtBytes(s.usedBytes)}</div>
        <div class="sub">${s.quotaBytes > 0 ? `配额 ${fmtBytes(s.quotaBytes)}（${percent}%）` : "不限容量"}</div>
        ${s.quotaBytes > 0 ? `<div class="mini-bar"><i style="width:${percent}%"></i></div>` : ""}
      </div>
      <div class="stat-card">
        <div class="top"><span>文件数量</span><span class="i">${ICONS.chart}</span></div>
        <div class="num">${s.fileCount}</div>
        <div class="sub">分布在 ${s.versionCount} 个版本</div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head"><div><div class="title" style="font-size:15px">最近 7 天下载</div><div class="meta">客户端通过更新接口下载会记一次</div></div></div>
      <div class="card-body">
        <div class="spark">
          ${s.trend.map((d) => `<div class="col">
            <span class="val">${d.count || ""}</span>
            <div class="bar" style="height:${Math.max(3, (d.count / maxTrend) * 80)}%"></div>
            <span class="lbl">${d.date.slice(5)}</span>
          </div>`).join("")}
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-head"><div><div class="title" style="font-size:15px">软件占用</div><div class="meta">按占用空间排序，点一行进入发布</div></div></div>
      ${s.softwares.length ? `<div class="table-wrap"><table>
        <thead><tr><th>软件</th><th>版本</th><th>文件</th><th>占用</th><th>下载</th></tr></thead>
        <tbody>${s.softwares.map((x) => `<tr data-open="${esc(x.id)}" style="cursor:pointer">
          <td>${esc(x.name)}<div class="sub">${esc(x.appKey)} · ${esc(x.storageName)}</div></td>
          <td class="mono">${x.versionCount}</td>
          <td class="mono">${x.fileCount}</td>
          <td><div style="display:flex; align-items:center; gap:8px"><div class="mini-bar" style="width:90px"><i style="width:${Math.round((x.bytes / maxBytes) * 100)}%"></i></div><span class="mono" style="font-size:12px">${fmtBytes(x.bytes)}</span></div></td>
          <td class="mono">${x.downloads}</td>
        </tr>`).join("")}</tbody></table></div>`
        : `<div class="empty"><div class="ico-big">${ICONS.box}</div><p>还没有软件</p><button class="btn btn-primary" onclick="openSoftModal()">新建软件</button></div>`}
    </div>`;

  $$("#content [data-open]").forEach((tr) => {
    tr.onclick = () => selectSoft(tr.dataset.open);
  });
}

/* ---------------- 存储管理 ---------------- */
function renderStoragePage() {
  $("#page-title").textContent = "存储管理";
  $("#quota-chip").innerHTML = `<span class="dot"></span> 共 ${state.storages.length} 个库`;
  const rows = state.storages.map((s) => {
    const access = s.access === "owner" ? "我的" : s.access === "granted" ? "已授权" : s.isPublic ? "公共" : "-";
    const canManage = s.access === "owner" || (s.isPublic && state.user?.role === "owner");
    return `<tr>
      <td>${esc(s.name)}<div class="sub">${esc(s.slug)}</div></td>
      <td>${esc(s.bucket)}</td>
      <td><span class="badge ${s.isPublic ? "pub" : ""}">${s.kind === "local" ? "本地" : s.isPublic ? "公共" : access}</span></td>
      <td class="mono">${s.quota?.unlimited ? "不限" : `${fmtBytes(s.quota?.usedBytes || 0)} / ${fmtBytes(s.quota?.quotaBytes || 0)}`}</td>
      <td style="white-space:nowrap">
        <button class="btn btn-sm" data-test="${s.id}">测试</button>
        ${canManage && s.kind !== "local" ? `<button class="btn btn-sm" data-cors="${s.id}" title="把当前后台地址写进桶的 CORS">CORS</button>` : ""}
        ${canManage && !s.isPublic ? `<button class="btn btn-sm" data-grant="${s.id}">授权用户</button>` : ""}
        ${canManage ? `<button class="btn btn-sm" data-edit="${s.id}">编辑</button><button class="btn btn-sm btn-danger" data-del="${s.id}">删除</button>` : ""}
      </td>
    </tr>`;
  }).join("");

  $("#content").innerHTML = `
    <div class="card">
      <div class="card-head">
        <div><div class="title">我的存储</div><div class="meta">公共库所有人可用；私有库可授权给指定用户</div></div>
        <div class="actions"><button class="btn btn-sm btn-primary" id="storage-add">＋ 新建库</button></div>
      </div>
      ${rows.length ? `<div class="table-wrap"><table>
        <thead><tr><th>名称</th><th>Bucket</th><th>类型</th><th>配额</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : `<div class="empty"><div class="ico-big">${ICONS.cloud}</div><p>还没有库，先新建一个</p></div>`}
    </div>`;

  $("#storage-add").onclick = () => openStoreModal();
  $$("#content [data-test]").forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const res = await api(`/api/storages/${b.dataset.test}/test`, { method: "POST", body: {} });
        if (res.connected) toast(`连接正常（${res.ms}ms）`, "ok");
        else toast(`连接失败：${res.message}`, "err");
      } catch (err) { toast(err.message, "err"); }
      b.disabled = false;
    };
  });
  $$("#content [data-cors]").forEach((b) => {
    b.onclick = async () => {
      const origin = location.origin;
      if (!confirm(`把 CORS 规则写进这个桶？\n\n来源：${origin}\n方法：GET / PUT / HEAD\n暴露：ETag`)) return;
      b.disabled = true;
      try {
        await api(`/api/storages/${b.dataset.cors}/cors`, { method: "POST", body: { origin } });
        toast("CORS 已写入桶", "ok");
      } catch (err) {
        toast(err.message || "自动设置 CORS 失败，需要手动设置", "err", 6000);
      }
      b.disabled = false;
    };
  });
  $$("#content [data-grant]").forEach((b) => {
    b.onclick = () => openGrants(state.storages.find((s) => String(s.id) === b.dataset.grant));
  });
  $$("#content [data-edit]").forEach((b) => {
    b.onclick = () => openStoreModal(state.storages.find((s) => String(s.id) === b.dataset.edit));
  });
  $$("#content [data-del]").forEach((b) => {
    b.onclick = async () => {
      const store = state.storages.find((s) => String(s.id) === b.dataset.del);
      const ok = await confirmDialog("删除库", `确定删除「${store.name}」吗？库里有软件时不能删除。`);
      if (!ok) return;
      try {
        await api(`/api/storages/${store.id}`, { method: "DELETE" });
        toast("库已删除", "ok");
        const me = await api("/api/me");
        state.storages = me.storages || [];
        renderStoragePage();
      } catch (err) { toast(err.message, "err"); }
    };
  });
}

async function openGrants(store) {
  if (!store) return;
  const body = $("#grant-body");
  $("#grant-title").textContent = `授权「${store.name}」给用户`;
  body.innerHTML = renderSkeleton();
  openOverlay("#grant-modal");
  try {
    const data = await api(`/api/admin/storages/${store.id}/grants`);
    const gb = (bytes) => (bytes === null || bytes === undefined ? "" : (bytes / 1024 / 1024 / 1024).toFixed(2));
    body.innerHTML = `
      <p class="hint" style="margin-top:0">勾选后该用户可以使用这个库；配额留空表示不限。取消授权后，用这个库的软件不能发新版本，已上传的文件仍可下载。</p>
      <div class="table-wrap"><table>
        <thead><tr><th>用户</th><th>已用</th><th>配额（GB）</th><th>授权</th></tr></thead>
        <tbody>${data.users.map((u) => `<tr>
          <td>${esc(u.username)}</td>
          <td class="mono">${fmtBytes(u.usedBytes || 0)}</td>
          <td><input type="number" min="0" step="0.5" placeholder="不限" value="${gb(u.quotaBytes)}" data-grant-quota="${u.userId}" ${u.granted ? "" : "disabled"} style="width:96px; padding:4px 8px; border:1px solid var(--border); border-radius:8px; background:var(--bg-elev)"></td>
          <td><input type="checkbox" data-grant-user="${u.userId}" ${u.granted ? "checked" : ""}></td>
        </tr>`).join("")}</tbody></table></div>`;
    const sendGrant = async (userId, granted, quotaInput) => {
      const raw = quotaInput.value.trim();
      const body = { userId, granted };
      if (raw !== "") body.quotaBytes = Math.round(Number(raw) * 1024 * 1024 * 1024);
      await api(`/api/admin/storages/${store.id}/grants`, { method: "POST", body });
    };
    body.querySelectorAll("[data-grant-user]").forEach((cb) => {
      const userId = Number(cb.dataset.grantUser);
      const quotaInput = body.querySelector(`[data-grant-quota="${userId}"]`);
      cb.onchange = async () => {
        quotaInput.disabled = !cb.checked;
        try {
          await sendGrant(userId, cb.checked, quotaInput);
          toast(cb.checked ? "已授权" : "已取消授权", "ok");
          const me = await api("/api/me");
          state.storages = me.storages || [];
        } catch (err) {
          cb.checked = !cb.checked;
          quotaInput.disabled = !cb.checked;
          toast(err.message, "err");
        }
      };
      quotaInput.onchange = async () => {
        if (!cb.checked) return;
        try {
          await sendGrant(userId, true, quotaInput);
          toast("配额已更新", "ok");
        } catch (err) {
          toast(err.message, "err");
        }
      };
    });
  } catch (err) {
    body.innerHTML = `<div class="empty"><p>${esc(err.message)}</p></div>`;
  }
}

/* ---------------- 库管理（弹窗，兼容旧入口） ---------------- */
async function openLibraries() {
  $("#user-menu").classList.add("hidden");
  const body = $("#libs-body");
  body.innerHTML = renderSkeleton();
  openOverlay("#libs-modal");
  try {
    const data = await api("/api/me");
    state.storages = data.storages || [];
    if (!state.storages.length) {
      body.innerHTML = `<div class="empty"><p>还没有库，点右上角「新建库」</p></div>`;
      return;
    }
    body.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>名称</th><th>Bucket</th><th>类型</th><th>配额</th><th>操作</th></tr></thead>
      <tbody>${state.storages.map((s) => `<tr>
        <td>${esc(s.name)}<div class="sub">${esc(s.slug)}</div></td>
        <td>${esc(s.bucket)}</td>
        <td>${s.isPublic ? '<span class="badge pub">公共</span>' : '<span class="badge">私有</span>'}</td>
        <td class="mono">${s.quota?.unlimited ? "不限" : `${fmtBytes(s.quota?.usedBytes || 0)} / ${fmtBytes(s.quota?.quotaBytes || 0)}`}</td>
        <td style="white-space:nowrap">
          <button class="btn btn-sm" data-test="${s.id}">测试</button>
        ${canManage && s.kind !== "local" ? `<button class="btn btn-sm" data-cors="${s.id}" title="把当前后台地址写进桶的 CORS">CORS</button>` : ""}
          <button class="btn btn-sm" data-default="${s.id}">设为默认</button>
          ${s.isPublic ? "" : `<button class="btn btn-sm" data-edit="${s.id}">编辑</button><button class="btn btn-sm btn-danger" data-del="${s.id}">删除</button>`}
        </td></tr>`).join("")}</tbody></table></div>`;

    body.querySelectorAll("[data-test]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const res = await api(`/api/storages/${b.dataset.test}/test`, { method: "POST", body: {} });
          if (res.connected) toast(`连接正常（${res.ms}ms）`, "ok");
          else toast(`连接失败：${res.message}`, "err");
        } catch (err) { toast(err.message, "err"); }
        b.disabled = false;
      };
    });
    body.querySelectorAll("[data-default]").forEach((b) => {
      b.onclick = async () => {
        try {
          await api(`/api/storages/${b.dataset.default}/default`, { method: "POST", body: {} });
          toast("已设为默认库", "ok");
        } catch (err) { toast(err.message, "err"); }
      };
    });
    body.querySelectorAll("[data-edit]").forEach((b) => {
      b.onclick = () => {
        const store = state.storages.find((s) => String(s.id) === b.dataset.edit);
        closeOverlay("#libs-modal");
        openStoreModal(store);
      };
    });
    body.querySelectorAll("[data-del]").forEach((b) => {
      b.onclick = async () => {
        const store = state.storages.find((s) => String(s.id) === b.dataset.del);
        const ok = await confirmDialog("删除库", `确定删除「${store.name}」吗？库里有软件时不能删除。`);
        if (!ok) return;
        try {
          await api(`/api/storages/${store.id}`, { method: "DELETE" });
          toast("库已删除", "ok");
          await openLibraries();
        } catch (err) { toast(err.message, "err"); }
      };
    });
  } catch (err) {
    body.innerHTML = `<div class="empty"><p>${esc(err.message)}</p></div>`;
  }
}

function openStoreModal(store = null) {
  state.editingStore = store;
  $("#store-modal-title").textContent = store ? "编辑库" : "新建库";
  const form = $("#store-form");
  form.reset();
  $("#store-error").style.display = "none";
  const publicRow = $("#store-public-row");
  publicRow.style.display = !store && state.user?.role === "owner" ? "flex" : "none";

  const kindSel = $("#store-kind");
  $("#store-kind-local").style.display = state.user?.role === "owner" ? "" : "none";
  kindSel.value = store?.kind || "s3";
  const syncKind = () => {
    const local = kindSel.value === "local";
    $("#store-local-row").style.display = local ? "" : "none";
    $("#store-s3-fields").style.display = local ? "none" : "";
    form.endpoint.required = !local;
    form.bucket.required = !local;
    form.accessKey.required = !local;
    form.secretKey.required = !local && !store;
    form.name.placeholder = local ? "例如：本地发布库" : "例如：我的阿里云 OSS";
    publicRow.style.display = !local && !store && state.user?.role === "owner" ? "flex" : "none";
  };
  kindSel.onchange = syncKind;
  form.maxBytesGb.value = store?.maxBytes ? (store.maxBytes / 1024 / 1024 / 1024).toFixed(2) : "5";
  syncKind();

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
  const kind = form.kind.value === "local" ? "local" : "s3";
  const payload = {
    name: form.name.value.trim(),
    kind,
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
  if (!state.editingStore && state.user?.role === "owner") payload.isPublic = form.isPublic.checked;
  if (kind === "local") {
    payload.maxBytes = Math.round(Number(form.maxBytesGb.value || 5) * 1024 * 1024 * 1024);
    delete payload.endpoint;
    delete payload.bucket;
    delete payload.accessKey;
    delete payload.secretKey;
    delete payload.isPublic;
  }
  btn.disabled = true;
  btn.textContent = "保存中…";
  errBox.style.display = "none";
  try {
    if (state.editingStore) {
      await api(`/api/storages/${state.editingStore.id}`, { method: "PATCH", body: payload });
    } else {
      await api("/api/storages", { method: "POST", body: payload });
    }
    closeOverlay("#store-modal");
    toast(state.editingStore ? "已保存" : "库已创建", "ok");
    const me = await api("/api/me");
    state.storages = me.storages || [];
    if (state.view === "storage") renderStoragePage();
    else await openLibraries();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.style.display = "block";
  } finally {
    btn.disabled = false;
    btn.textContent = "保存";
  }
}

/* ---------------- 用户 / 配额 / 审计 ---------------- */
async function openUsers() {
  $("#user-menu").classList.add("hidden");
  const body = $("#users-body");
  body.innerHTML = renderSkeleton();
  openOverlay("#users-modal");
  try {
    const data = await api("/api/admin/users");
    body.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>用户名</th><th>角色</th><th>状态</th><th>注册时间</th><th></th></tr></thead>
      <tbody>${(data.users || []).map((u) => `<tr>
        <td>${esc(u.username)}</td>
        <td>${u.role === "owner" ? "管理员" : "普通用户"}</td>
        <td>${u.status === "active" ? '<span class="badge pub">正常</span>' : '<span class="badge" style="color:var(--danger)">已停用</span>'}</td>
        <td class="mono" style="font-size:12px">${esc((u.createdAt || "").slice(0, 10))}</td>
        <td>${u.id === state.user.id ? "" : `<button class="btn btn-sm ${u.status === "active" ? "btn-danger" : ""}" data-user="${u.id}" data-status="${u.status}">${u.status === "active" ? "停用" : "恢复"}</button>`}</td>
      </tr>`).join("")}</tbody></table></div>`;
    body.querySelectorAll("[data-user]").forEach((btn) => {
      btn.onclick = async () => {
        const next = btn.dataset.status === "active" ? "suspended" : "active";
        try {
          await api(`/api/admin/users/${btn.dataset.user}`, { method: "PATCH", body: { status: next } });
          toast(next === "active" ? "已恢复" : "已停用", "ok");
          openUsers();
        } catch (err) { toast(err.message, "err"); }
      };
    });
  } catch (err) {
    body.innerHTML = `<div class="empty"><p>${esc(err.message)}</p></div>`;
  }
}

const ACTION_LABELS = {
  "user.register": "注册", "user.login": "登录",
  "storage.create": "新建库", "storage.update": "修改库", "storage.delete": "删除库",
  "software.create": "新建软件", "software.delete": "删除软件",
  "version.create": "新建版本", "version.update": "修改版本", "version.delete": "删除版本",
  "file.upload": "上传文件", "file.delete": "删除文件",
  "quota.set": "调整配额", "quota.reconcile": "对账",
  "admin.user_status": "封禁/恢复账号",
};

async function openQuotas() {
  $("#user-menu").classList.add("hidden");
  const body = $("#quota-body");
  body.innerHTML = renderSkeleton();
  openOverlay("#quota-modal");
  try {
    const data = await api("/api/admin/quotas");
    if (!data.storages.length) {
      body.innerHTML = `<div class="empty"><div class="ico-big">${ICONS.cloud}</div><p>还没有公共库，先在「库管理」里新建并勾选公共库</p></div>`;
      return;
    }
    body.innerHTML = `
      <div class="field"><label>公共库</label><select id="quota-store">${data.storages.map((s) => `<option value="${s.id}">${esc(s.name)}（${esc(s.slug)}）</option>`).join("")}</select></div>
      <div id="quota-table"></div>`;
    $("#quota-store").onchange = () => renderQuotaTable(data.storages.find((s) => String(s.id) === $("#quota-store").value));
    renderQuotaTable(data.storages[0]);
  } catch (err) {
    body.innerHTML = `<div class="empty"><p>${esc(err.message)}</p></div>`;
  }
}

function renderQuotaTable(store) {
  const box = $("#quota-table");
  if (!store) return;
  const gb = (bytes) => (bytes / 1024 / 1024 / 1024).toFixed(2);
  box.innerHTML = `
    <div style="display:flex; align-items:flex-end; gap:10px; padding:12px; background:var(--bg-soft); border-radius:10px; margin-bottom:12px">
      <div class="field" style="margin:0; flex:1">
        <label>默认配额（GB，新用户按这个）</label>
        <input id="quota-default" type="number" min="0" step="0.5" value="${gb(store.defaultQuotaBytes)}">
      </div>
      <button class="btn btn-primary btn-sm" id="quota-save-default">保存默认</button>
    </div>
    <div class="table-wrap"><table>
      <thead><tr><th>用户</th><th>已用</th><th>配额（GB）</th><th>操作</th></tr></thead>
      <tbody>${store.users.map((u) => `<tr>
        <td>${esc(u.username)}${u.status !== "active" ? ' <span class="badge" style="color:var(--danger)">已停用</span>' : ""}</td>
        <td class="mono">${fmtBytes(u.usedBytes)}</td>
        <td><input type="number" min="0" step="0.5" value="${gb(u.quotaBytes)}" data-quota-input="${u.userId}" style="width:110px; padding:5px 8px; border:1px solid var(--border); border-radius:8px; background:var(--bg-elev)"></td>
        <td><button class="btn btn-sm" data-quota-save="${u.userId}">保存</button></td>
      </tr>`).join("")}</tbody></table></div>`;

  $("#quota-save-default").onclick = () => saveQuota(store.id, 0, Number($("#quota-default").value), openQuotas);
  box.querySelectorAll("[data-quota-save]").forEach((btn) => {
    btn.onclick = () => {
      const uid = Number(btn.dataset.quotaSave);
      const input = box.querySelector(`[data-quota-input="${uid}"]`);
      saveQuota(store.id, uid, Number(input.value), openQuotas);
    };
  });
}

async function saveQuota(storageId, userId, gbValue, after) {
  if (!(gbValue >= 0)) return toast("配额不能为负数", "err");
  try {
    await api("/api/admin/quotas", {
      method: "PATCH",
      body: { storageId, userId, quotaBytes: Math.round(gbValue * 1024 * 1024 * 1024) },
    });
    toast(userId === 0 ? "默认配额已更新" : "配额已更新", "ok");
    if (after) await after();
  } catch (err) { toast(err.message, "err"); }
}

let auditCursor = null;

function auditTarget(r) {
  if (r.action === "quota.set" && r.detail) {
    const who = r.detail.userId === "default" ? "默认配额" : `用户 ${r.detail.userId}`;
    return `${r.detail.storage || ""} · ${who}`;
  }
  return r.targetId || "-";
}

async function openAudit() {
  $("#user-menu").classList.add("hidden");
  auditCursor = null;
  $("#audit-body").innerHTML = renderSkeleton();
  $("#audit-more").classList.remove("hidden");
  openOverlay("#audit-modal");
  await loadAudit(true);
}

async function loadAudit(reset) {
  const body = $("#audit-body");
  try {
    const q = auditCursor ? `?before=${auditCursor}&limit=50` : "?limit=50";
    const data = await api(`/api/admin/audit${q}`);
    const items = data.items || [];
    if (reset) body.innerHTML = "";
    if (!items.length) {
      if (reset) body.innerHTML = `<div class="empty"><p>还没有记录</p></div>`;
      $("#audit-more").classList.add("hidden");
      return;
    }
    const rows = items.map((r) => `<tr>
      <td class="mono" style="font-size:11px; white-space:nowrap">${esc(new Date(r.at).toLocaleString("zh-CN", { hour12: false }))}</td>
      <td>${esc(r.actorName || "-")}</td>
      <td><span class="badge">${esc(ACTION_LABELS[r.action] || r.action)}</span></td>
      <td style="font-size:11px; color:var(--text-2)">${esc(auditTarget(r))}</td>
      <td class="mono" style="font-size:11px">${esc(r.ip || "-")}</td>
    </tr>`).join("");
    if (reset) {
      body.innerHTML = `<div class="table-wrap"><table>
        <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>IP</th></tr></thead>
        <tbody>${rows}</tbody></table></div>`;
    } else {
      body.querySelector("tbody")?.insertAdjacentHTML("beforeend", rows);
    }
    auditCursor = items[items.length - 1].id;
    $("#audit-more").classList.toggle("hidden", items.length < 50);
  } catch (err) {
    body.innerHTML = `<div class="empty"><p>${esc(err.message)}</p></div>`;
  }
}

/* ---------------- 主题 / 事件 ---------------- */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("um-theme", theme);
}

function bind() {
  $("#tab-login").onclick = () => setAuthMode("login");
  $("#tab-register").onclick = () => setAuthMode("register");
  $("#auth-form").onsubmit = submitAuth;
  $("#soft-form").onsubmit = submitSoft;
  $("#version-form").onsubmit = submitVersion;
  $("#libs-add").onclick = () => { closeOverlay("#libs-modal"); openStoreModal(); };
  $("#store-form").onsubmit = submitStore;
  $("#menu-libs").onclick = () => { $("#user-menu").classList.add("hidden"); state.view = "storage"; renderSidebar(); renderContent(); };
  $("#nav-home").onclick = () => { state.view = "home"; renderSidebar(); renderContent(); };
  $("#nav-software").onclick = () => { state.view = "software"; state.currentSoftId = null; renderSidebar(); renderContent(); };
  $("#nav-storage").onclick = () => { state.view = "storage"; renderSidebar(); renderContent(); };
  $("#nav-license").onclick = () => { state.view = "license"; renderSidebar(); renderContent(); };
  $("#nav-docs").onclick = () => { state.view = "docs"; renderSidebar(); $("#content").scrollTop = 0; renderContent(); };
  $("#store-docs-link").onclick = () => { closeOverlay("#store-modal"); state.view = "docs"; state.docTab = "s3"; renderSidebar(); renderContent(); };
  $("#menu-users").onclick = openUsers;
  $("#menu-quotas").onclick = openQuotas;
  $("#menu-audit").onclick = openAudit;
  $("#audit-more").onclick = () => loadAudit(false);
  $("#menu-logout").onclick = logout;
  $("#btn-menu").onclick = (e) => {
    e.stopPropagation();
    $("#user-menu").classList.toggle("hidden");
  };
  $("#menu-theme").onclick = () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    $("#user-menu").classList.add("hidden");
  };
  $("#btn-sidebar").onclick = () => $("#sidebar").classList.toggle("open");

  $$("[data-close]").forEach((btn) => {
    btn.onclick = () => btn.closest(".overlay")?.classList.remove("open");
  });
  $$(".overlay").forEach((ov) => {
    ov.addEventListener("click", (e) => { if (e.target === ov) ov.classList.remove("open"); });
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#user-menu") && !e.target.closest("#btn-menu")) {
      $("#user-menu").classList.add("hidden");
    }
  });

  const mq = window.matchMedia("(max-width: 900px)");
  const sync = () => { $("#btn-sidebar").style.display = mq.matches ? "" : "none"; };
  mq.addEventListener("change", sync);
  sync();
}

hydrateIcons();
applyTheme(localStorage.getItem("um-theme") || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
bind();
boot();
