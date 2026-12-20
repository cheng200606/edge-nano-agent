/**
 * Device Agent 控制台（零依赖手写 SPA）。
 *
 * 设计约束（老师指南 10-Web控制台.md）：
 *   - 九个 workspace 页面共用一个 Shell，切换不重建外壳；
 *   - POST + SSE 不能用 EventSource，这里用 fetch + ReadableStream 手动分帧；
 *   - 选择态（产品、主题）进 localStorage；流式文本只放组件内部，不进全局缓存；
 *   - 401 统一跳登录，登录后回到原路径。
 *
 * M9 补齐（本文件）：
 *   - 产品 PATCH / DELETE / publish；设备期望状态与标签（含批量降级）；
 *   - 工作流 POST / PUT / DELETE + 400 issues 逐条定位；
 *   - 定时任务 PATCH / DELETE + /api/timers/events SSE（指数退避、100ms 批量渲染、去重）；
 *   - 日志下载、监控快捷动作、手写 SVG 遥测折线图、任务时区显示。
 *   不引任何第三方库；所有写操作成功/失败都有 toast，失败提示含后端 code。
 */
(() => {
  "use strict";

  const API = "/api";
  const THEME_KEY = "device-agent-theme";
  const PRODUCT_KEY = "device-agent-product";
  const DEVICE_KEY = "device-agent-device";
  const SSE_MAX_ATTEMPTS = 5;
  const SSE_BATCH_MS = 100;
  const SSE_FEED_MAX = 200;
  const CHART_LIMIT = 60;
  const PAGES = {
    "/workspace/monitoring": ["实时监控", "设备状态、遥测曲线、事件流与对话"],
    "/workspace/devices": ["模型与设备", "管理设备模型、版本和接入设备"],
    "/workspace/create": ["创建设备模型", "定义设备属性、事件和可执行命令"],
    "/workspace/tools": ["工具与技能", "白名单开关与当前作用域真实装配目录"],
    "/workspace/workflows": ["工作流", "画布 / 表单 / 启停 / 运行记录"],
    "/workspace/schedules": ["定时任务", "Cron / Interval / Once、修改、暂停与实时事件"],
    "/workspace/logs": ["运行日志", "JSONL 日志文件、尾部查看与下载"],
    "/workspace/settings": ["设置", "Agent 模型 / MQTT / 语音 / 权限（保存需重启）"],
    "/workspace/a2a": ["A2A", "与其他 Agent 的协作"],
    "/workspace/about": ["关于", "版本、健康检查与运行态诊断"],
  };

  const WORKFLOW_TRIGGER_KINDS = [
    "telemetry",
    "device_event",
    "device_online",
    "device_offline",
    "command_result",
  ];
  const WORKFLOW_EVENT_TYPES = ["info", "alert", "warn", "error"];
  const SAMPLE_ACTION = {
    type: "log_event",
    eventType: "info",
    message: "工作流触发：{{eventName}}",
  };
  const SAMPLE_FLOW = {
    steps: [
      {
        id: "notify",
        type: "action",
        action: {
          type: "log_event",
          eventType: "info",
          message: "工作流触发：{{eventName}}",
        },
      },
    ],
    edges: [{ from: "trigger", to: "notify" }],
  };

  const state = {
    user: null,
    products: [],
    productId: null,
    devices: [],
    deviceId: null,
    sessionId: null,
    promptKind: "none",
    timers: [],
    timersSse: null,
    sseFeed: null,
    eventsSse: null,
    chatController: null,
  };
  let pollTimer = null;
  let clockTimer = null;
  let chartTimer = null;
  let chartVisibleHandler = null;
  let logTimer = null;
  let modalEl = null;
  let modalResolve = null;
  let modalFocus = null;

  // ------------------------------------------------------------------ 基础工具

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  function fmtLocal(ms) {
    if (!ms) return "—";
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return "—";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtTime(ms) {
    return fmtLocal(ms);
  }

  function fmtZoned(ms, timeZone, withSeconds = false) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return "—";
    const tz = String(timeZone || "").trim();
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
        ...(tz ? { timeZone: tz } : {}),
      }).formatToParts(new Date(value));
      const map = {};
      for (const part of parts) map[part.type] = part.value;
      const base = `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}`;
      return withSeconds ? `${base}:${map.second}` : base;
    } catch {
      // 非法 IANA 时区：退回浏览器本地时间，由调用方补 (时区) 标签
      return fmtLocal(value);
    }
  }

  function timerNextText(timer) {
    if (!timer || !timer.nextRunAt) {
      return timer && timer.status === "paused" ? "—（已暂停）" : "—";
    }
    const tz = timer.timezone || "UTC";
    return `${fmtZoned(timer.nextRunAt, tz)} (${tz})`;
  }

  function fmtClock(ms, withMillis = false) {
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return "—";
    const base = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    return withMillis ? `${base}.${String(d.getMilliseconds()).padStart(3, "0")}` : base;
  }

  function fmtAgo(ms) {
    if (!ms) return "—";
    const diff = Date.now() - ms;
    if (diff < 0) return "刚刚";
    if (diff < 60_000) return `${Math.max(1, Math.round(diff / 1000))} 秒前`;
    if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
    return `${Math.round(diff / 86_400_000)} 天前`;
  }

  function short(value, max = 80) {
    const text = String(value ?? "");
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }

  function fmtBytes(size) {
    const n = Number(size) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function fmtNumber(value) {
    if (!Number.isFinite(value)) return "—";
    if (Math.abs(value) >= 1000) return value.toFixed(0);
    if (Math.abs(value) >= 1) return String(Math.round(value * 100) / 100);
    return String(Math.round(value * 10000) / 10000);
  }

  function asArray(value) {
    return Array.isArray(value) ? value : [];
  }

  function objectValue(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
  }

  class ApiError extends Error {
    constructor(status, code, message, details, issues) {
      super(code === "SIMULATION_IN_USE" ? "请先在模拟面板拔出此模型的所有实例，再重试。" : message || code);
      this.name = "ApiError";
      this.status = status;
      this.code = code;
      this.details = details;
      this.issues = issues || [];
    }
  }

  class InputIssue extends Error {
    constructor(code, path, message, position) {
      super(message);
      this.name = "InputIssue";
      this.code = code;
      this.path = path;
      this.position = position;
    }
  }

  function pathFromRaw(raw) {
    if (typeof raw === "string") return raw;
    if (!Array.isArray(raw)) return "<root>";
    let out = "";
    for (const segment of raw) {
      if (typeof segment === "number") {
        out += `[${segment}]`;
        continue;
      }
      const name = String(segment);
      if (!out) out = name;
      else if (out.endsWith("]")) out += `[${name}]`;
      else out += `.${name}`;
    }
    return out || "<root>";
  }

  function normalizeIssues(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      out.push({
        path: pathFromRaw(item.path),
        code: typeof item.code === "string" ? item.code : "VALIDATION_FAILED",
        message: typeof item.message === "string" ? item.message : "invalid value",
        nodeId: typeof item.nodeId === "string" ? item.nodeId : undefined,
        position: Number.isInteger(item.position) ? item.position : undefined,
      });
    }
    return out;
  }

  async function api(path, options = {}) {
    const { body, headers, acceptDegradedHealth, ...rest } = options;
    const init = { credentials: "include", ...rest };
    if (body !== undefined) {
      if (typeof body === "string") {
        init.body = body;
      } else {
        init.body = JSON.stringify(body);
        init.headers = { "content-type": "application/json", ...(headers || {}) };
      }
    } else if (headers) {
      init.headers = { ...(init.headers || {}), ...headers };
    }
    const res = await fetch(`${API}${path}`, init);
    if (res.status === 401 && !path.startsWith("/auth/")) {
      goLogin();
      throw new ApiError(401, "UNAUTHORIZED", "登录已失效");
    }
    const text = await res.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (!res.ok && !(acceptDegradedHealth && res.status === 503 && payload?.checks)) {
      const bodyObject = payload && typeof payload === "object" ? payload : {};
      const details = bodyObject.details;
      const issues = normalizeIssues(
        (details && details.issues) || bodyObject.issues || bodyObject.details?.issues,
      );
      throw new ApiError(
        res.status,
        bodyObject.code || `HTTP_${res.status}`,
        bodyObject.message || res.statusText,
        details,
        issues,
      );
    }
    return payload;
  }

  function goLogin() {
    if (location.pathname === "/login") return;
    const next = `${location.pathname}${location.search}`;
    location.replace(`/login?next=${encodeURIComponent(next)}`);
  }

  function status(text) {
    const node = document.querySelector("#status-msg");
    if (node) node.textContent = text;
  }

  let toastRoot = null;
  function ensureToasts() {
    if (toastRoot && document.body.contains(toastRoot)) return toastRoot;
    toastRoot = document.querySelector("#toasts");
    if (!toastRoot) {
      toastRoot = document.createElement("div");
      toastRoot.id = "toasts";
      toastRoot.className = "toasts";
      document.body.appendChild(toastRoot);
    }
    return toastRoot;
  }

  function toast(text, kind = "info") {
    const root = ensureToasts();
    const node = document.createElement("div");
    node.className = `toast ${kind}`;
    const icon = kind === "success" ? "✓" : kind === "error" ? "✕" : "i";
    node.innerHTML = `<span class="toast-ico">${icon}</span><span class="toast-text">${esc(text)}</span>`;
    node.addEventListener("click", () => node.remove());
    root.appendChild(node);
    while (root.children.length > 4) root.firstElementChild.remove();
    setTimeout(() => {
      node.classList.add("out");
      setTimeout(() => node.remove(), 260);
    }, kind === "error" ? 6500 : 4200);
    status(String(text));
  }

  function failToast(error) {
    const code = error instanceof ApiError ? error.code : "UNEXPECTED_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    toast(`${code}: ${message}`, "error");
  }

  function errorBox(error) {
    const code = error instanceof ApiError ? error.code : "UNEXPECTED_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    const issues = error instanceof ApiError ? error.issues : [];
    return `<div class="error-box"><div class="error-line"><span class="badge-code">${esc(code)}</span> <span>${esc(message)}</span></div>${issueListHtml(issues)}</div>`;
  }

  function issueListHtml(issues) {
    if (!Array.isArray(issues) || issues.length === 0) return "";
    return `<div class="issue-list">${issues
      .map(
        (issue) =>
          `<button type="button" class="issue" data-issue-path="${esc(issue.path || "<root>")}" data-issue-node="${esc(issue.nodeId || "")}" data-issue-pos="${Number.isInteger(issue.position) ? issue.position : ""}" title="点击定位到对应字段">
            <span class="issue-code">${esc(issue.code)}</span>
            <span class="issue-path mono">${esc(issue.path || "<root>")}</span>
            <span class="issue-msg">${esc(issue.message)}</span>
          </button>`,
      )
      .join("")}</div>`;
  }

  function empty(text) {
    return `<div class="empty">${esc(text)}</div>`;
  }

  function richEmpty(title, text, actionHtml = "") {
    return `<div class="empty rich"><div class="empty-title">${esc(title)}</div><div class="empty-text">${esc(text)}</div>${actionHtml ? `<div class="empty-action">${actionHtml}</div>` : ""}</div>`;
  }

  function panel(title, sub, body, options = {}) {
    const heading = options.heading === 3 ? "h3" : "h2";
    return `<section class="panel">
      <div class="panel-head"><div class="panel-title"><${heading}>${esc(title)}</${heading}>${sub ? `<div class="sub"${options.subId ? ` id="${esc(options.subId)}"` : ""}>${esc(sub)}</div>` : ""}</div><div class="panel-actions">${options.actions || ""}</div></div>
      <div class="panel-body${options.flush ? " flush" : ""}">${body}</div>
    </section>`;
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    document.querySelector("#theme-toggle")?.setAttribute("aria-pressed", String(theme === "dark"));
  }

  function applyTheme() {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "dark" || stored === "light") return setTheme(stored);
    const preference = window.matchMedia("(prefers-color-scheme: dark)");
    setTheme(preference.matches ? "dark" : "light");
    preference.addEventListener("change", (event) => {
      if (!localStorage.getItem(THEME_KEY)) setTheme(event.matches ? "dark" : "light");
    });
  }

  function flash(node) {
    if (!node) return;
    node.classList.remove("field-flash");
    // 强制重排让同一元素连续点击也能重新触发动画
    void node.offsetWidth;
    node.classList.add("field-flash");
    setTimeout(() => node.classList.remove("field-flash"), 1400);
  }

  function revealHidden(node) {
    let current = node;
    while (current && current !== document.body) {
      if (current.hasAttribute && current.hasAttribute("hidden")) current.removeAttribute("hidden");
      if (current.tagName === "DETAILS") current.open = true;
      current = current.parentElement;
    }
  }

  // ------------------------------------------------------------------ 弹窗

  function openModal(options) {
    closeModal();
    modalFocus = document.activeElement;
    const root = document.createElement("div");
    root.id = "modal";
    root.className = "modal";
    root.innerHTML = `<div class="modal-card" style="--modal-w:${Number(options.width) || 780}px" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div class="modal-head"><div class="modal-title"><h2 id="modal-title">${esc(options.title || "")}</h2>${options.sub ? `<div class="sub">${esc(options.sub)}</div>` : ""}</div><button type="button" class="icon-btn" data-modal-close title="关闭（Esc）">✕</button></div>
      <div class="modal-body">${options.body || ""}</div>
      ${options.footer ? `<div class="modal-foot">${options.footer}</div>` : ""}
    </div>`;
    document.body.appendChild(root);
    modalEl = root;
    document.querySelector("#app").inert = true;
    document.querySelector(".skip-link").inert = true;
    root.querySelectorAll("[data-modal-close]").forEach((node) => {
      node.addEventListener("click", () => closeModal());
    });
    root.addEventListener("click", (event) => {
      if (event.target === root) closeModal();
    });
    if (typeof options.onMount === "function") options.onMount(root);
    const focusTarget =
      root.querySelector("[autofocus]") ||
      root.querySelector("input:not([type=hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled])");
    (focusTarget || root.querySelector("[data-modal-close]")).focus();
    return root;
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.remove();
    modalEl = null;
    document.querySelector("#app").inert = false;
    document.querySelector(".skip-link").inert = false;
    modalFocus?.focus();
    modalFocus = null;
    if (modalResolve) {
      const resolve = modalResolve;
      modalResolve = null;
      resolve(false);
    }
  }

  function showModal(title, body, sub, width = 860) {
    openModal({
      title,
      sub,
      body,
      width,
      footer: '<button type="button" class="ghost" data-modal-close>关闭</button>',
    });
  }

  function confirmAction(options) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        modalResolve = null;
        resolve(value);
      };
      modalResolve = finish;
      const requireText = options.requireText || "";
      const root = openModal({
        title: options.title || "确认操作",
        sub: options.sub,
        width: 560,
        body: `<div class="confirm-body"><p>${esc(options.message || "确定执行该操作？")}</p>${options.detail ? `<div class="notice mono">${esc(options.detail)}</div>` : ""}${
          requireText
            ? `<label class="field"><span>输入 <strong class="mono">${esc(requireText)}</strong> 以确认</span><input id="confirm-text" autocomplete="off" autofocus placeholder="${esc(requireText)}" /></label><div class="form-error" id="confirm-error"></div>`
            : ""
        }</div>`,
        footer: `<button type="button" class="ghost" data-cancel>取消</button><button type="button" class="${options.danger === false ? "primary" : "danger"}" id="confirm-ok">${esc(options.confirmText || "确认")}</button>`,
      });
      const input = root.querySelector("#confirm-text");
      const errorNode = root.querySelector("#confirm-error");
      const ok = root.querySelector("#confirm-ok");
      const submit = () => {
        if (requireText && input && input.value.trim() !== requireText) {
          if (errorNode) errorNode.innerHTML = `<span class="badge-code">CONFIRM_MISMATCH</span> 输入不匹配`;
          if (input) input.focus();
          return;
        }
        finish(true);
        closeModal();
        if (modalResolve) {
          modalResolve = null;
        }
      };
      ok.addEventListener("click", submit);
      root.querySelectorAll("[data-cancel]").forEach((node) => {
        node.addEventListener("click", () => {
          finish(false);
          closeModal();
        });
      });
      if (input) {
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
        });
      }
    });
  }

  // ------------------------------------------------------------------ JSON 字段定位

  function tokenizePath(path) {
    const tokens = [];
    let buffer = "";
    for (let i = 0; i < path.length; i += 1) {
      const ch = path[i];
      if (ch === ".") {
        if (buffer) tokens.push(buffer);
        buffer = "";
        continue;
      }
      if (ch === "[") {
        if (buffer) tokens.push(buffer);
        buffer = "";
        const end = path.indexOf("]", i);
        if (end < 0) return null;
        const raw = path.slice(i + 1, end).trim();
        if (!/^\d+$/.test(raw)) return null;
        tokens.push(Number(raw));
        i = end;
        continue;
      }
      buffer += ch;
    }
    if (buffer) tokens.push(buffer);
    return tokens.length > 0 ? tokens : null;
  }

  /**
   * 极简 JSON 源码扫描器：只记录节点偏移，不做校验。
   * 用于把 `flow.steps[0].id` 这样的路径映射成 textarea 里的字符区间，
   * 点错误条目时能精确选中出问题的字段（而不是只弹一句失败）。
   */
  function scanJsonSource(text) {
    let index = 0;
    const length = text.length;
    const fail = (message) => {
      throw new Error(message);
    };
    const skipWhitespace = () => {
      while (index < length) {
        const ch = text[index];
        if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") index += 1;
        else break;
      }
    };
    const parseString = () => {
      const start = index;
      index += 1;
      while (index < length) {
        const ch = text[index];
        if (ch === "\\") {
          index += 2;
          continue;
        }
        if (ch === '"') {
          index += 1;
          try {
            return { value: JSON.parse(text.slice(start, index)), start, end: index };
          } catch {
            fail("bad string");
          }
        }
        index += 1;
      }
      fail("unterminated string");
    };
    const parseValue = (depth) => {
      if (depth > 200) fail("too deep");
      skipWhitespace();
      const start = index;
      const ch = text[index];
      if (ch === '"') {
        const parsed = parseString();
        return { kind: "scalar", start, end: parsed.end };
      }
      if (ch === "{") {
        index += 1;
        const entries = [];
        skipWhitespace();
        if (text[index] === "}") {
          index += 1;
          return { kind: "object", start, end: index, entries };
        }
        for (;;) {
          skipWhitespace();
          if (text[index] !== '"') fail("object key");
          const keyStart = index;
          const key = parseString();
          skipWhitespace();
          if (text[index] !== ":") fail("colon");
          index += 1;
          const value = parseValue(depth + 1);
          entries.push({ key: key.value, keyStart, keyEnd: key.end, value });
          skipWhitespace();
          const separator = text[index];
          if (separator === ",") {
            index += 1;
            continue;
          }
          if (separator === "}") {
            index += 1;
            break;
          }
          fail("object separator");
        }
        return { kind: "object", start, end: index, entries };
      }
      if (ch === "[") {
        index += 1;
        const items = [];
        skipWhitespace();
        if (text[index] === "]") {
          index += 1;
          return { kind: "array", start, end: index, items };
        }
        for (;;) {
          items.push(parseValue(depth + 1));
          skipWhitespace();
          const separator = text[index];
          if (separator === ",") {
            index += 1;
            continue;
          }
          if (separator === "]") {
            index += 1;
            break;
          }
          fail("array separator");
        }
        return { kind: "array", start, end: index, items };
      }
      const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
        text.slice(index),
      );
      if (!match) fail("value");
      index += match[0].length;
      return { kind: "scalar", start, end: index };
    };
    skipWhitespace();
    const root = parseValue(0);
    skipWhitespace();
    if (index < length) fail("trailing data");
    return root;
  }

  function selectJsonPath(textarea, path) {
    const tokens = tokenizePath(path);
    if (!tokens) return false;
    let root;
    try {
      root = scanJsonSource(textarea.value);
    } catch {
      return false;
    }
    let node = root;
    let parent = null;
    let lastEntry = null;
    let lastIndex = null;
    for (const token of tokens) {
      if (typeof token === "number" || (node.kind === "array" && /^\d+$/.test(String(token)))) {
        const idx = Number(token);
        if (node.kind !== "array" || !node.items[idx]) return false;
        parent = node;
        lastEntry = null;
        lastIndex = idx;
        node = node.items[idx];
        continue;
      }
      if (node.kind !== "object") return false;
      const entry = node.entries.find((item) => item.key === token);
      if (!entry) return false;
      parent = node;
      lastEntry = entry;
      lastIndex = null;
      node = entry.value;
    }
    let start;
    let end;
    if (lastEntry) {
      start = lastEntry.keyStart;
      end = lastEntry.value.end;
    } else if (parent && parent.kind === "array" && lastIndex !== null) {
      start = node.start;
      end = node.end;
    } else {
      start = node.start;
      end = node.end;
    }
    textarea.focus();
    try {
      textarea.setSelectionRange(start, end);
    } catch {
      return false;
    }
    const before = textarea.value.slice(0, start);
    const line = before.split("\n").length;
    const lineHeight = Number.parseFloat(getComputedStyle(textarea).lineHeight) || 18;
    textarea.scrollTop = Math.max(0, (line - 3) * lineHeight);
    return true;
  }

  function stripLastPath(path) {
    if (!path) return "";
    if (path.endsWith("]")) {
      const index = path.lastIndexOf("[");
      return index < 0 ? "" : path.slice(0, index);
    }
    const index = path.lastIndexOf(".");
    return index < 0 ? "" : path.slice(0, index);
  }

  function locateField(path, nodeId, position) {
    const root = modalEl || document;
    const fields = Array.from(root.querySelectorAll("[data-path]"));
    let hit = null;
    let remainder = "";
    const matchPath = (candidate) => {
      const found = fields.find((node) => node.dataset.path === candidate);
      if (!found) return false;
      hit = found;
      remainder = path === candidate ? "" : path.slice(candidate.length).replace(/^\./, "");
      return true;
    };
    if (nodeId) {
      const byNode = Array.from(root.querySelectorAll("[data-node-id]")).find(
        (node) => node.dataset.nodeId === nodeId,
      );
      if (byNode) hit = byNode;
    }
    if (!hit) {
      let candidate = path;
      while (candidate) {
        if (matchPath(candidate)) break;
        candidate = stripLastPath(candidate);
      }
    }
    if (!hit) {
      const last = path.split(/[.[\]]/).filter(Boolean).pop() || "";
      hit = fields.find((node) => node.dataset.path && node.dataset.path.endsWith(last)) || null;
    }
    if (!hit) {
      toast(`无法定位字段：${path}`, "warn");
      return false;
    }
    const section = hit.closest("[data-mode-section]");
    if (section && section.dataset.modeSection) {
      const radio = root.querySelector(
        `input[name="wf-mode"][value="${section.dataset.modeSection}"]`,
      );
      if (radio && !radio.checked) {
        radio.checked = true;
        radio.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    revealHidden(hit);
    hit.scrollIntoView({ block: "center", behavior: "smooth" });
    if (hit.tagName === "TEXTAREA") {
      if (Number.isInteger(position) && position >= 0) {
        hit.focus();
        try {
          hit.setSelectionRange(position, position);
        } catch {
          /* 忽略越界 */
        }
      } else if (remainder && selectJsonPath(hit, remainder)) {
        /* 已选中 JSON 中的字段 */
      } else {
        hit.focus();
      }
    } else {
      hit.focus({ preventScroll: true });
      if (hit.select && (hit.tagName === "INPUT" || hit.tagName === "TEXTAREA")) hit.select();
    }
    flash(hit);
    return true;
  }

  // ------------------------------------------------------------------ 登录

  function renderLogin() {
    const app = document.querySelector("#app");
    if (!app) return;
    app.hidden = true;
    const prev = document.querySelector("#login-root");
    if (prev) prev.remove();
    const root = document.createElement("div");
    root.id = "login-root";
    root.className = "login-view";
    const next = new URLSearchParams(location.search).get("next") || "/workspace/monitoring";
    document.querySelector(".skip-link").hidden = true;
    document.title = "登录 · Device Agent 控制台";
    root.innerHTML = `<form class="login-card" id="login-form">
      <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" width="23" height="23" fill="currentColor"><path d="M14 1 3 14h8l-1 9 11-13h-8z"/></svg></span>
      <h1>多场景用电安全与限电自治系统<br>控制台</h1>
      <p>登录后访问设备模型、场景节点、工作流与对话。会话 cookie 12 小时有效。</p>
      <div class="form">
        <label class="field"><span>账号</span><input name="username" value="admin" autocomplete="username" required /></label>
        <label class="field"><span>口令</span><input name="password" type="password" autocomplete="current-password" required autofocus /></label>
        <div id="login-error" role="alert"></div>
        <button class="primary" type="submit" id="login-submit">登录</button>
      </div>
    </form>`;
    document.body.appendChild(root);

    const form = root.querySelector("#login-form");
    const errorNode = root.querySelector("#login-error");
    const submit = root.querySelector("#login-submit");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      errorNode.innerHTML = "";
      submit.disabled = true;
      submit.textContent = "登录中…";
      try {
        const data = new FormData(form);
        await api("/auth/login", {
          method: "POST",
          body: { username: data.get("username"), password: data.get("password") },
        });
        let destination;
        try { destination = new URL(next, location.origin); } catch { /* 无效的回跳路径 */ }
        location.replace(
          destination?.origin === location.origin && Object.hasOwn(PAGES, destination.pathname)
            ? destination.href
            : "/workspace/monitoring",
        );
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        submit.disabled = false;
        submit.textContent = "登录";
      }
    });
  }

  // ------------------------------------------------------------------ Shell

  function renderShell() {
    const app = document.querySelector("#app");
    if (!app) return;
    app.hidden = false;
    const login = document.querySelector("#login-root");
    if (login) login.remove();

    document.querySelectorAll("#nav a").forEach((link) => {
      const active = link.getAttribute("href") === location.pathname;
      link.classList.toggle("active", active);
      if (active) {
        link.setAttribute("aria-current", "page");
        if (!bound || location.pathname !== link.closest("nav").dataset.path) {
          link.scrollIntoView({ block: "nearest", inline: "nearest" });
          link.closest("nav").dataset.path = location.pathname;
        }
      } else {
        link.removeAttribute("aria-current");
      }
    });
    const page = Object.hasOwn(PAGES, location.pathname) ? PAGES[location.pathname] : PAGES["/workspace/monitoring"];
    document.querySelector("#page-title").textContent = page[0];
    document.querySelector("#page-sub").textContent = page[1];
    document.title = `${page[0]} · 多场景用电安全与限电自治系统控制台`;

    bindOnce();
    renderProductSelect();
    renderDeviceSelect();
    status("就绪");
    if (clockTimer) return;
    const updateClock = () => {
      const clock = document.querySelector("#status-clock");
      if (clock) clock.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    };
    updateClock();
    clockTimer = setInterval(updateClock, 1000);
  }

  let bound = false;
  function bindOnce() {
    if (bound) return;
    bound = true;

    document.addEventListener("click", (event) => {
      const link = event.target.closest("a[href^='/workspace']");
      if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target === "_blank") return;
      event.preventDefault();
      navigate(link.getAttribute("href"));
    });

    document.addEventListener("click", (event) => {
      const issue = event.target.closest("[data-issue-path]");
      if (!issue) return;
      const positionRaw = issue.dataset.issuePos;
      locateField(
        issue.dataset.issuePath,
        issue.dataset.issueNode || undefined,
        positionRaw === "" ? undefined : Number(positionRaw),
      );
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && modalEl) closeModal();
    });

    document.querySelector("#theme-toggle").addEventListener("click", () => {
      const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      localStorage.setItem(THEME_KEY, theme);
      setTheme(theme);
    });

    document.querySelector("#logout").addEventListener("click", async () => {
      try {
        await api("/auth/logout", { method: "POST" });
      } catch {
        // 会话本来就失效时也直接回登录页
      }
      location.replace("/login");
    });

    document.querySelector("#new-scene").onclick = () => openCreation("scene");
    document.querySelector("#product-select").addEventListener("change", (event) => {
      state.productId = event.target.value || null;
      state.sessionId = null;
      state.deviceId = null;
      state.devices = [];
      if (state.productId) localStorage.setItem(PRODUCT_KEY, state.productId);
      else localStorage.removeItem(PRODUCT_KEY);
      localStorage.removeItem(DEVICE_KEY);
      renderRoute();
    });

    document.querySelector("#device-select").addEventListener("change", (event) => {
      state.deviceId = event.target.value || null;
      if (state.deviceId) localStorage.setItem(DEVICE_KEY, state.deviceId);
      else localStorage.removeItem(DEVICE_KEY);
      renderRoute();
    });

    window.addEventListener("popstate", renderRoute);
  }

  const simulationFields = `
    <div class="notice">
      <label><input type="checkbox" name="simulate"> 加入模拟用电器库</label>
      <div data-sim-fields hidden>
        <div class="row">
          <label class="field"><span>额定功率（W）</span><input type="number" name="rating" min="1" max="100000" step="1" placeholder="例如 1500"></label>
          <label class="field"><span>供电优先级</span><select name="supply">
            <option value="0">基础保障</option><option value="1">优先保障</option>
            <option value="2" selected>可调</option><option value="3">优先切除</option>
          </select></label>
        </div>
        <label data-consent><input type="checkbox" name="shed"> 允许超限时自动断开此类模拟用电器</label>
        <div class="muted">保存后，在模拟面板选择场景并接入。模拟器支持通断电与功率调节，其他自定义命令需另行实现。</div>
      </div>
    </div>`;
  function bindSimulation(form) {
    const { simulate, rating, supply, shed } = form.elements;
    function update() {
      const flexible = Number(supply.value) >= 2;
      form.querySelector("[data-sim-fields]").hidden = !simulate.checked;
      form.querySelector("[data-consent]").hidden = !flexible;
      rating.required = simulate.checked;
      rating.disabled = !simulate.checked;
      shed.checked = false;
      shed.required = simulate.checked && flexible;
    }
    simulate.onchange = supply.onchange = rating.oninput = update;
    update();
    function values(){
      return simulate.checked ? {rated:rating.valueAsNumber,priority:Number(supply.value)} : undefined;
    }
    return {
      fill(profile) {
        simulate.checked = !!profile;
        rating.value = profile?.rated ?? "";
        supply.value = String(profile?.priority ?? 2);
        update();
      },
      values,
      metadata() {
        return simulate.checked ? {powerSimulation:{...values(),allowShedding:shed.checked}} : undefined;
      }
    };
  }

  function openCreation(kind, initial = "") {
    const scene = kind === "scene";
    const title = scene ? "场景节点" : "设备模型";
    const sample = scene ? "创建 302 宿舍节点，编号 dorm-302" : "创建智能空调模型，额定功率 1500 W，优先级可调，编号 smart-ac";
    const root = openModal({
      title: "创建" + title,
      sub: scene ? "节点使用独立的模拟设备，通过 MQTT 上报功率。" : "设备模型定义一类设备的属性与命令，创建后可用于设备接入。",
      width: 620,
      body: `<form class="form" id="creation-form">
        <label class="field"><span>向 AI 描述你的需求</span><textarea name="question" maxlength="800" rows="2" autofocus placeholder="${sample}">${esc(initial)}</textarea></label>
        <div class="row"><button type="button" class="primary" id="creation-preview">生成草稿</button>
          <button type="button" class="ghost" id="creation-sample">使用示例</button>
          <button type="button" class="ghost" id="creation-other">改为创建${scene ? "设备模型" : "场景节点"}</button></div>
        <div role="status" id="creation-feedback" class="muted">也可以直接填写下方信息。</div>
        <div class="grid-2">
          <label class="field"><span>${title}名称</span><input name="label" maxlength="48" required placeholder="${scene ? "302 宿舍" : "温湿度传感器"}"></label>
          <label class="field"><span>唯一编号</span><input name="identifier" maxlength="48" required pattern="[a-zA-Z0-9][a-zA-Z0-9_\\-]{0,47}" placeholder="${scene ? "dorm-302" : "room-sensor"}"></label>
        </div>
        ${scene ? `<label class="field"><span>初始设备模板</span><select name="template">
          <option value="dorm-301">宿舍 · 照明、网络设备、学习桌、循环扇</option>
          <option value="classroom-201">教室 · 照明、教学投影、教学终端、循环扇</option>
          <option value="charging-01">充电区 · 照明、网络设备、充电终端</option>
        </select></label><div class="muted">只复制初始设备组合，后续按实际接入设备识别场景。</div>` :
        `${simulationFields}<label class="field"><span>模型定义（DeviceSpec）</span><textarea name="spec" rows="8" required placeholder="生成草稿后可在这里修改 JSON"></textarea></label>`}
        <div class="form-error" role="alert" id="creation-error"></div>
        <div class="row form-actions"><button type="submit" class="primary">确认创建${title}</button>
          <button type="button" data-modal-close class="ghost">取消</button></div>
      </form>`
    });
    const form = root.querySelector("form");
    const simulation = scene ? null : bindSimulation(form);
    const field = name => form.elements.namedItem(name);
    const feedback = root.querySelector("#creation-feedback");
    const error = root.querySelector("#creation-error");
    const preview = root.querySelector("#creation-preview");
    const submit = form.querySelector('[type="submit"]');
    function busy(value) {
      for (const el of form.elements) if (!el.hasAttribute("data-modal-close")) el.disabled = value || (el.name === "rating" && !field("simulate").checked);
    }
    async function generate() {
      const question = field("question").value.trim();
      if (!question) { field("question").focus(); return; }
      busy(true);
      error.textContent = "";
      feedback.textContent = "正在整理草稿…";
      const previous = preview.dataset.revise ? JSON.stringify(scene
        ? { label:field("label").value,deviceId:field("identifier").value,template:field("template").value }
        : { name:field("label").value,id:field("identifier").value,simulation:simulation.values(),deviceSpec:field("spec").value }) : undefined;
      try {
        const result = await api("/dorm-power/creation-preview", {method:"POST",body:{kind,question,previous}});
        const draft = result.draft;
        field("label").value = scene ? draft.label : draft.name;
        field("identifier").value = scene ? draft.deviceId : draft.id;
        if (scene) field("template").value = draft.template;
        else { field("spec").value = JSON.stringify(draft.deviceSpec, null, 2); simulation.fill(draft.simulation); }
        preview.dataset.revise = "1";
        preview.textContent = "继续修改草稿";
        field("question").value = "";
        field("question").placeholder = scene ? "例如：改成 303 教室，使用教室模板" : "例如：再增加一个电压属性";
        feedback.textContent = (result.source === "model" ? "AI 已生成草稿。" : "未获得可用的 AI 结果，已按本地模板填写。") + "请核对下方信息，确认后才会创建。";
      } catch (e) {
        feedback.textContent = "可以继续手动填写。";
        error.textContent = e.code === "REVISION_UNAVAILABLE" ? "当前模型未能修改草稿，已保留原内容。" : e.message;
      } finally { busy(false); }
    }
    preview.onclick = generate;
    root.querySelector("#creation-other").onclick = () => openCreation(scene ? "model" : "scene");
    root.querySelector("#creation-sample").onclick = () => { field("question").value = sample; generate(); };
    field("question").onkeydown = e => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); generate(); }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const name = field("label").value.trim();
      const id = field("identifier").value.trim();
      if (!name) { error.textContent = "请填写名称。"; return; }
      busy(true);
      error.textContent = "";
      try {
        if (scene) {
          await api("/dorm-power/scenes", {method:"POST",body:{label:name,deviceId:id,template:field("template").value}});
        } else {
          const deviceSpec = JSON.parse(field("spec").value);
          if (!deviceSpec || Array.isArray(deviceSpec) || typeof deviceSpec !== "object") throw new SyntaxError();
          deviceSpec.name = name;
          const validation = await api("/products/validate",{method:"POST",body:{deviceSpec}});
          if (!validation.ok) { renderSpecIssues(error,validation.issues || []); return; }
          await api("/products",{method:"POST",body:{id,name,deviceSpec,metadata:simulation.metadata()}});
        }
        toast(name + " 已创建", "success");
        if (!root.isConnected) return;
        closeModal();
        state.productId = scene ? "dorm-power" : id;
        state.deviceId = scene ? id : null;
        state.sessionId = null;
        localStorage.setItem(PRODUCT_KEY,state.productId);
        if (scene) localStorage.setItem(DEVICE_KEY,id);
        else localStorage.removeItem(DEVICE_KEY);
        navigate(scene ? "/workspace/monitoring" : "/workspace/devices");
      } catch (e) {
        error.textContent = e instanceof SyntaxError ? "请检查模型 JSON 格式。" : ({
          SCENE_EXISTS:"节点名称或编号已存在，请修改后重试。",
          SCENE_INPUT_INVALID:"请检查名称和编号，编号只能使用字母、数字、下划线和连字符。",
          PRODUCT_EXISTS:"模型编号已存在，请使用其他编号。",
          SCENE_LIMIT:"本机演示最多同时运行 32 个新增节点。",
          SCENE_SIMULATOR_UNAVAILABLE:"请用 bun run demo:power:all 启动模拟环境。"
        }[e.code] || e.message);
      } finally { busy(false); }
    };
    if (initial) generate();
  }


  function modelName(product) {
    if (product.id === "dorm-power" && (!product.name || product.name === "多场景用电安全与限电自治")) {
      return "用电监测与控制节点";
    }
    return product.name || product.id;
  }

  function nodeLabel(id) {
    if (state.productId !== "dorm-power") return id;
    const custom = state.devices.find(row => row.id === id)?.metadata?.powerScene?.label;
    if (typeof custom === "string") return custom;
    return new Map([["dorm-301", "301 宿舍"], ["classroom-201", "201 多媒体教室"], ["charging-01", "校园充电区"]]).get(id) || id;
  }

  function renderProductSelect() {
    const select = document.querySelector("#product-select");
    if (!select) return;
    document.querySelector("#new-scene").hidden = !state.products.some(product => product.id === "dorm-power");
    if (state.products.length === 0) {
      select.innerHTML = '<option value="">（无设备模型）</option>';
      select.disabled = true;
      return;
    }
    select.disabled = false;
    select.innerHTML = state.products
      .map(
        (product) =>
          `<option value="${esc(product.id)}"${product.id === state.productId ? " selected" : ""}>${esc(modelName(product))}</option>`,
      )
      .join("");
  }

  function renderDeviceSelect() {
    const select = document.querySelector("#device-select");
    const wrap = document.querySelector("#device-select-wrap");
    if (!select) return;
    const devices = Array.isArray(state.devices) ? state.devices : [];
    const deviceCount = document.querySelector("#status-devices");
    if (deviceCount) deviceCount.textContent = state.productId ? `设备：${devices.length}` : "设备：—";
    if (wrap) {
      wrap.hidden = false;
      wrap.querySelector("span").textContent = state.productId === "dorm-power" ? "场景节点" : "设备";
    }
    if (devices.length === 0) {
      select.innerHTML = '<option value="">（无设备）</option>';
      select.disabled = true;
      if (wrap) wrap.hidden = true;
      return;
    }
    select.disabled = false;
    select.innerHTML = devices
      .map(
        (device) =>
          `<option value="${esc(device.id)}"${device.id === state.deviceId ? " selected" : ""}>${esc(nodeLabel(device.id))}${device.status ? ` · ${esc(deviceStatusLabel(device.status))}` : ""}</option>`,
      )
      .join("");
  }

  function navigate(path) {
    if (path !== `${location.pathname}${location.search}`) history.pushState(null, "", path);
    renderRoute();
  }

  // ------------------------------------------------------------------ 路由

  const RENDERERS = {
    "/workspace/monitoring": renderMonitoring,
    "/workspace/devices": renderDevices,
    "/workspace/create": renderCreate,
    "/workspace/tools": renderTools,
    "/workspace/workflows": renderWorkflows,
    "/workspace/schedules": renderSchedules,
    "/workspace/logs": renderLogs,
    "/workspace/settings": renderSettings,
    "/workspace/a2a": renderA2a,
    "/workspace/about": renderAbout,
  };

  async function renderRoute() {
    if (!state.user) return;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (chartTimer) {
      clearInterval(chartTimer);
      chartTimer = null;
    }
    if (chartVisibleHandler) {
      document.removeEventListener("visibilitychange", chartVisibleHandler);
      chartVisibleHandler = null;
    }
    if (logTimer) {
      clearInterval(logTimer);
      logTimer = null;
    }
    if (state.sseFeed) {
      try {
        state.sseFeed.stop();
      } catch {
        /* ignore */
      }
      state.sseFeed = null;
      state.timersSse = null;
    }
    stopEventStream();
    state.chatController?.abort();
    closeModal();
    if (!Object.hasOwn(PAGES, location.pathname)) {
      history.replaceState(null, "", "/workspace/monitoring");
    }
    renderShell();
    const main = document.querySelector("#view");
    const view = document.createElement("div");
    view.className = "route-content";
    view.innerHTML = '<div class="panel empty" role="status"><span class="spinner"></span> 加载中…</div>';
    main.replaceChildren(view);
    const renderer = RENDERERS[location.pathname];
    try {
      await renderer(view);
    } catch (error) {
      if (view.isConnected) view.innerHTML = errorBox(error);
    }
  }

  async function loadProducts(view) {
    const data = await api("/products");
    if (view && !view.isConnected) return [];
    state.products = data.products || [];
    const stored = localStorage.getItem(PRODUCT_KEY);
    const found = state.products.find((product) => product.id === stored);
    state.productId = found ? found.id : state.products[0]?.id || null;
    if (state.productId) localStorage.setItem(PRODUCT_KEY, state.productId);
    return state.products;
  }

  async function loadDevices(view) {
    if (!state.productId) {
      state.devices = [];
      renderDeviceSelect();
      return [];
    }
    const productId = state.productId;
    const data = await api(`/products/${encodeURIComponent(productId)}/devices`);
    if ((view && !view.isConnected) || state.productId !== productId) return [];
    state.devices = data.devices || data.items || [];
    const stored = localStorage.getItem(DEVICE_KEY);
    const remembered = state.devices.find((device) => device.id === stored);
    if (remembered) {
      state.deviceId = remembered.id;
    } else if (!state.devices.some((device) => device.id === state.deviceId)) {
      state.deviceId = state.devices[0]?.id || null;
    }
    if (state.deviceId) localStorage.setItem(DEVICE_KEY, state.deviceId);
    else localStorage.removeItem(DEVICE_KEY);
    renderDeviceSelect();
    return state.devices;
  }

  // ------------------------------------------------------------------ 监控

  const powerStatusLabels = { online: "在线", offline: "离线", error: "异常" };
  const commandStatusLabels = { completed: "已执行", pending: "等待回执", failed: "执行失败", timeout: "回执超时" };

  function deviceStatusLabel(status) {
    return (state.productId === "dorm-power" && powerStatusLabels[status]) || status;
  }

  function updatePowerDeviceStatuses(view, rows) {
    const updates = new Map(rows.filter((row) => row.status).map((row) => [row.deviceId ?? row.id, row]));
    let changed = false;
    for (const device of state.devices) {
      const row = updates.get(device.id);
      if (!row) continue;
      changed ||= device.status !== row.status;
      device.status = row.status;
      device.lastSeenAt = row.lastSeenAt;
    }
    if (changed) renderDeviceSelect();
    for (const cell of view.querySelectorAll("[data-power-device-status]")) {
      const row = updates.get(cell.dataset.powerDeviceStatus);
      if (!row) continue;
      cell.textContent = deviceStatusLabel(row.status);
      cell.classList.toggle("ok", row.status === "online");
      cell.classList.toggle("warn", row.status !== "online");
      const lastSeen = cell.closest("tr").querySelector("[data-power-last-seen]");
      lastSeen.textContent = lastSeen.dataset.powerLastSeen === "relative" ? fmtAgo(row.lastSeenAt) : fmtTime(row.lastSeenAt);
    }
    const online = state.devices.filter((device) => device.status === "online").length;
    const offline = state.devices.length - online;
    const onlineBox = view.querySelector('[data-power-count="online"]');
    const offlineBox = view.querySelector('[data-power-count="offline"]');
    if (onlineBox) onlineBox.textContent = online;
    if (offlineBox) {
      offlineBox.textContent = offline;
      offlineBox.closest(".pill").classList.toggle("warn", offline > 0);
    }
  }

  function renderPowerAudit(target, decision) {
    const plan = decision?.reasoning;
    if (!plan) {
      if (target.innerHTML) target.replaceChildren();
      target.powerAuditMarkup = null;
      return;
    }
    const label = (entry) => decision.applianceLabels?.[entry.model] || entry.model;
    const reduced = new Map((plan.downgrades || []).map(item => [item.key,item.toWatts]));
    const targets = new Set(plan.targets || []);
    const selected = (plan.candidates || []).filter((entry) => targets.has(entry.key));
    const protectedLoads = (plan.protected || []).map((entry) => `${label(entry)} #${entry.key}`);
    const choices = (plan.candidates || []).map((entry) => `<li>${esc(label(entry))} #${esc(entry.key)} · ${esc(entry.watts)} W · ${targets.has(entry.key) ? "停用" : reduced.has(entry.key) ? "降至 "+esc(reduced.get(entry.key))+" W" : "保持"}</li>`);
    const receipt = decision.command;
    const audit = decision.verification;
    const auditLabels = { verified: "遥测复核通过", mismatch: "遥测与预计不符", interrupted: "复核期间负载发生变化" };
    const resolution = plan.outcome === "manual"
      ? "可切除功率不足，请人工处置"
      : `预计从 ${plan.total} W 降至 ${plan.projected} W，恢复预算 ${plan.budget} W`;
    const markup = `
      <h3>最近一次处置</h3>
      <p class="power-resolution">${esc(resolution)}</p>
      <dl class="power-audit">
        <dt>处置编号</dt><dd class="mono">${esc(decision.episodeId)}</dd>
        <dt>知识版本</dt><dd>${esc(plan.knowledgeVersion)}</dd>
        ${plan.strategyVersion ? `<dt>策略版本</dt><dd>${esc(plan.strategyVersion)}</dd>` : ""}
        <dt>停用负载</dt><dd>${esc(selected.map((entry) => `${label(entry)} #${entry.key}`).join("、") || "无")}</dd>
        <dt>保障负载</dt><dd>${esc(protectedLoads.join("、") || "无")}</dd>
        <dt>命令编号</dt><dd class="mono">${esc(receipt?.id || "—")}</dd>
        <dt>设备回执</dt><dd>${esc(receipt ? commandStatusLabels[receipt.status] || receipt.status : plan.outcome === "manual" ? "未下发" : "等待下发")}${receipt?.errorCode ? ` · ${esc(receipt.errorCode)}` : ""}</dd>
        <dt>遥测复核</dt><dd>${audit ? `${esc(auditLabels[audit.status] || audit.status)} · ${esc(audit.observed)} W · ${esc(fmtTime(audit.sampledAt))}` : receipt?.status === "completed" ? "等待遥测复核" : "暂无复核结果"}</dd>
      </dl>
      <details>
        <summary>候选负载与知识条目</summary>
        <p>在满足恢复预算的组合中，依次比较较高优先级设备停用数、总停用数和超额释放功率。</p>
        ${choices.length ? `<ul>${choices.join("")}</ul>` : "<p>无可切除候选负载</p>"}
        <p>${esc((plan.explanation?.knowledgeIds || []).join("、"))}</p>
      </details>`;
    if (target.powerAuditMarkup !== markup) {
      const wasOpen = target.querySelector("details")?.open ?? false;
      target.innerHTML = markup;
      target.querySelector("details").open = wasOpen;
      target.powerAuditMarkup = markup;
    }
  }

  function mountDormPanel(host) {
    const deviceId = state.deviceId || "dorm-301";
    const endpoint = "/dorm-power?deviceId=" + encodeURIComponent(deviceId);
    let profile, bank;
    let stale = true;
    const setText = (selector, text) => {
      const element = host.querySelector(selector);
      if (element.textContent !== text) element.textContent = text;
    };
    let switching = false;
    const switchStatus = text => setText("[data-switch-status]", text);
    const findUnit = key => bank?.units.find(unit => unit.key === key);
    async function switchUnit(unit, power, report = () => {}) {
      if (switching) return report("正在操作设备，请稍后再试。");
      const tell = text => { switchStatus(text); report(text); };
      if (!unit || !unit.instanceId || stale) return tell("设备不可用，请等待新遥测或重启演示服务。");
      const on = power === "on";
      const verb = on ? "接电" : "断电";
      const name = unit.label + " #" + unit.key;
      if (unit.on === on) return tell(name + (on ? " 已接电。" : " 已断电。"));
      if (on && unit.rated > bank.available) return tell("接电余量不足。需要 " + unit.rated + " W，当前可用 " + bank.available + " W。");
      switching = true;
      try {
        if (!(await confirmAction({
          title: "确认" + verb + " · " + name,
          message: (profile?.label || deviceId) + " · " + name + "，确定" + verb + "吗？",
          detail: on ? "额定功率 " + unit.rated + " W，当前余量 " + bank.available + " W。" :
            (unit.priority < 2 ? "这是保障负载，断电将中断其服务。" : "断电后设备仍保留在列表，可在余量充足时重新接电。"),
          confirmText: "确认" + verb, danger: !on
        }))) return tell("已取消，未下发命令。");
        if (!host.isConnected || stale || findUnit(unit.key)?.instanceId !== unit.instanceId)
          return tell("设备或场景已变化，请重新选择。");
        const path = "/products/dorm-power/devices/" + encodeURIComponent(deviceId) + "/commands";
        tell(name + " · 正在下发" + verb + "命令…");
        const sent = await api(path, {method:"POST",body:{ id:"set_appliance_power", input:{key:unit.key, instanceId:unit.instanceId, power}, timeoutMs:5000 }});
        if (!sent.ok || sent.status !== "completed" || !sent.requestId) {
          const reason = {POWER_CAPACITY_LOW:"接电余量不足",POWER_TARGET_INVALID:"设备已更换或状态已变",POWER_STATE_UNCHANGED:"设备已处于目标状态"}[sent.error];
          return tell(name + " · " + (reason || sent.error || sent.status) + "，请核对当前状态。");
        }
        tell(name + " · 设备已回执，等待遥测复核…");
        const until = Date.now() + 4500;
        while (host.isConnected && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve,250));
          const current = findUnit(unit.key);
          if (!stale && current?.lastSwitchCommandId === sent.requestId && current.on === on)
            return tell(name + " 已" + verb + " · 遥测复核通过，当前 " + current.watts + " W。");
        }
        tell("设备已回执，但尚未核实最新状态，请查看遥测。");
      } catch (error) { tell("操作未确认 · " + error.message); }
      finally { switching = false; }
    }
    host.querySelector("[data-units]").addEventListener("click", event => {
      const button = event.target.closest("[data-switch-key]");
      if (button && !button.disabled) switchUnit(findUnit(button.dataset.switchKey), button.dataset.power);
    });
    async function chatSwitch(message, add) {
      const answer = text => add("agent", text);
      if (stale || !bank) return answer("当前节点暂无可用的设备遥测。");
      const snapshot = bank.units;
      try {
        const intent = await api("/dorm-power/intelligence?deviceId=" + encodeURIComponent(deviceId), {
          method:"POST",body:{action:"switch-preview",question:message}
        });
        if (!host.isConnected) return;
        if (intent.reason === "AMBIGUOUS") return answer("有多台同名设备，请指定编号，例如“关闭 #" + intent.choices[0] + "”。候选编号：" + intent.choices.join("、"));
        const unit = snapshot.find(u => u.key === intent.key && u.modelId === intent.modelId);
        if (!unit || !["on","off"].includes(intent.power)) return answer("没有执行操作。请指定当前场景的一台设备，例如“关闭循环扇”或“接电 #4”。");
        await switchUnit(unit, intent.power, answer);
      } catch (error) {
        answer(error.code === "POWER_TELEMETRY_STALE" ? "遥测已过期，请等待设备上报。" : "无法解析设备操作，未下发命令。请尝试“关闭 #4”这样的明确指令。");
      }
    }
    function capacity() {
      const watts = Number(host.querySelector("[data-rating]").value);
      if (stale || !bank) {
        setText("[data-count]", "等待新遥测，暂不估算");
        setText("[data-reserve]", "—");
        setText("[data-slots]", "—");
      } else {
        setText("[data-count]", Number.isInteger(watts) && watts > 0 ? `可再接入 ${Math.min(bank.freeSlots, Math.floor(bank.available / watts))} 台` : "请输入正整数瓦数");
        setText("[data-reserve]", `${bank.available} W`);
        setText("[data-slots]", `${bank.freeSlots} 个`);
      }
    }

    host.querySelector("[data-rating]").addEventListener("input", capacity);
    host.querySelector(".power-nav").addEventListener("click", (event) => {
      const link = event.target.closest("a");
      if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const section = host.querySelector(link.hash);
      if (!section) return;
      event.preventDefault();
      section.focus({ preventScroll: true });
      section.scrollIntoView();
    });
    function showHealth(label, tone) {
      const health = host.querySelector("[data-health]");
      setText("[data-health]", label);
      health.dataset.tone = tone;
    }
    async function refresh() {
      if (!host.isConnected) return;
      try {
        const data = await api(endpoint);
        if (!host.isConnected) return;
        updatePowerDeviceStatuses(host.closest("#view"), data.overview);
        if (!profile) {
          profile = data.scene;
          setText("[data-scene]", profile.label + " · " + deviceId);
          setText("[data-policy]", "预警 " + profile.warning + " W · " + (profile.limit < profile.severe ? "降功率 " + profile.limit + " W · " : "") + "切除附加负载 " + profile.severe + " W · 连续 3 次采样");
          host.querySelector("[data-presets]").innerHTML = profile.loads.map(w => `<button class="ghost" data-watts="${Number(w)}">${Number(w)} W</button>`).join(" ");
        }
        const scenes = host.querySelector(".power-scenes");
        if (scenes.children.length !== data.overview.length) {
          scenes.innerHTML = data.overview.map(item => `<button data-scene-id="${esc(item.deviceId)}" aria-pressed="${item.deviceId === deviceId}">${esc(item.label)} <b></b></button>`).join("");
        }
        Array.from(scenes.children).forEach((button,i) => {
          const item = data.overview[i];
          button.querySelector("b").textContent = item.status === "online" && Number.isFinite(item.watts) ? item.watts + " W" : deviceStatusLabel(item.status) || "等待遥测";
        });
        const r = data.reported || {};
        stale = data.status !== "online" || !data.lastSeenAt || Date.now() - data.lastSeenAt > 5000;
        const staleLabel = data.status === "offline" ? "设备离线 · 遥测已过期" : deviceStatusLabel(data.status) || "等待新遥测";
        bank = r.inventory;
        const { totalPowerW } = bank || r;
        if (stale) showHealth(staleLabel, "stale");
        else if (totalPowerW >= (bank || profile).limit) showHealth(bank ? "超限处置" : "功率超限", "danger");
        else if (totalPowerW >= (bank || profile).warning) showHealth("功率预警", "warn");
        else if (bank) showHealth("正常用电", "ok");
        else if (r.capped || !r.flexEnabled) showHealth(r.capped ? "自动限功率中" : "附加支路已关闭", "warn");
        else showHealth("正常供电", "ok");
        const totalLabel = stale ? "最近上报功率" : "总功率";
        const protectedW = bank?.units.filter((unit) => unit.priority < 2).reduce((sum, unit) => sum + unit.watts, 0);
        const metrics = bank
          ? [[totalLabel, totalPowerW], ["优先保障", protectedW], ["可调负载", totalPowerW - protectedW]]
          : [[totalLabel, totalPowerW], ["基础支路", r.basePowerW], ["附加支路", r.flexPowerW]];
        host.querySelectorAll(".dorm-meters > div").forEach((meter, index) => {
          const [label, watts] = metrics[index];
          meter.querySelector("dt").textContent = label;
          meter.querySelector("b").textContent = Number.isFinite(watts) ? watts : "—";
        });
        host.querySelector("[data-application]").hidden = !bank;
        host.querySelector("[data-inventory]").hidden = !bank;
        host.querySelector("[data-capacity]").hidden = Boolean(bank) && !stale;
        if (bank) {
          setText("[data-scene]", `${profile.label} · ${deviceId}${bank.scene === profile.label ? "" : ` · 当前方案 ${bank.scene}`}`);
          setText("[data-policy]", "预警 "+bank.warning+" W · 超限 "+bank.limit+" W · 连续 3 次采样自动处置");
          const evidence = bank.evidence.length ? `识别依据为${bank.evidence.join("、")}。` : "暂无特征设备。";
          setText("[data-recognition]", evidence + (bank.ambiguous ? "证据不足或混合，使用保守预算。" : "已应用对应场景预算。"));
          setText("[data-budget]", `${bank.budget} W`);
          setText("[data-single]", `${bank.maxSingleW} W`);
          host.querySelector("[data-rating]").disabled = stale;
          capacity();
          const suggested=bank.recommendations.filter(m=>m.count>0).map(m=>m.label+" × "+m.count);
          const actions = [
            ...(bank.downgrades || []).map(item => "#" + item.key + " 拟降至 " + item.toWatts + " W"),
            ...bank.units.filter(u => bank.targets.includes(u.key)).map(u => "拟停用 " + u.label + " #" + u.key),
          ];
          setText("[data-advice]",stale ? "等候新遥测，接入建议待确认" : bank.totalPowerW >= bank.limit
            ? actions.length ? actions.join("、")+"，预计剩余 "+bank.projected+" W" : "可调功率不足，请人工调度"
            : suggested.length ? "单选一种设备时可新增："+suggested.join(" / ") : "建议暂缓新增负载");
          const rows=bank.units.map(u=>`<tr><td>${esc(u.label)} #${esc(u.key)}</td><td>${Number(u.watts)} / ${Number(u.rated)} W</td><td>${["基础保障","优先保障","可调","优先切除"][u.priority]}</td><td>${stale?"上次：":""}${u.on?(u.watts?"使用中":"空闲"):"已断电"}</td><td>${Number.isFinite(u.usedSeconds)?[Math.floor(u.usedSeconds/3600),Math.floor(u.usedSeconds/60)%60,u.usedSeconds%60].map(n=>String(n).padStart(2,"0")).join(":"):"—"}</td><td>${stale?"待遥测":esc(u.advice||"—")}</td><td><button type="button" class="power-toggle" data-switch-key="${esc(u.key)}" data-power="${u.on?"off":"on"}" aria-label="${esc(u.label)} #${esc(u.key)} ${u.on?"断电":"接电"}" ${stale||switching||!u.instanceId?"disabled":""}>${u.on?"断电":"接电"}</button></td></tr>`).join("");
          if(host.querySelector("[data-units]").innerHTML!==rows) host.querySelector("[data-units]").innerHTML=rows;
          setText("[data-admission]",bank.admission||"");
          setText("[data-capacity]", "当前余量待新遥测确认");
        } else {
          setText("[data-capacity]", stale ? "等待新遥测确认接入容量" : "当前节点仅上报支路功率");
        }
        host.querySelector("[data-controls]").hidden = !data.simulation || Boolean(bank);
        renderPowerAudit(host.querySelector("[data-audit]"), data.decision);
        setText("[data-decision]", data.decision?.reasoning ? "" : bank?.decision || "");
        host.querySelector("[data-audit-empty]").hidden = Boolean(data.decision?.reasoning || bank?.decision);
        host.querySelector("[data-ledger]").innerHTML = data.commands.map(c => `<div class="dorm-entry"><time>${esc(new Date(c.sentAt).toLocaleTimeString())}</time><div>${c.command === "set_appliance_power" ? "设备供电操作" : c.command === "apply_appliance_plan" ? "按方案调节负载" : c.command === "restore_flex_load" ? "恢复附加支路" : c.command === "cap_flex_load" ? "自动降低附加功率" : esc(c.command === "shed_flex_load" ? "自动停用附加支路" : c.command)} <code>${esc(c.id || "")}</code></div><strong class="pill ${c.status === "completed" ? "ok" : "warn"}">${esc(commandStatusLabels[c.status] || c.status)}</strong></div>`).join("") || '<p class="power-empty">暂无控制记录</p>';
      } catch (error) {
        stale = true;
        host.querySelectorAll("[data-switch-key]").forEach(button => { button.disabled = true; });
        host.querySelector("[data-rating]").disabled = true;
        capacity();
        host.querySelector("[data-capacity]").hidden = false;
        setText("[data-capacity]", "当前余量待新遥测确认");
        setText("[data-advice]", "刷新失败，接入建议待确认");
        showHealth("遥测刷新失败", "stale");
      }
      if (host.isConnected) setTimeout(refresh, 1000);
    }
    host.addEventListener("click", async event => {
      const button = event.target.closest("button[data-scene-id], button[data-watts], button[data-restore]");
      if (!button || button.disabled) return;
      if (button.dataset.sceneId) {
        state.deviceId = button.dataset.sceneId;
        localStorage.setItem(DEVICE_KEY, state.deviceId);
        renderRoute();
        return;
      }
      const controls = host.querySelectorAll(".power-scenes button, [data-controls] button");
      controls.forEach(b => { b.disabled = true; });
      try {
        if (button.hasAttribute("data-restore")) {
          const result = await api("/products/dorm-power/devices/" + encodeURIComponent(deviceId) + "/commands", { method: "POST", body: { id: "restore_flex_load", input: {}, timeoutMs: 5000 } });
          const reason = result.error === "DORM_RESTORE_BLOCKED"
            ? "预计恢复总功率需连续 3 次采样不超过 " + profile.recovery + " W"
            : result.error || result.status;
          setText("[data-result]", result.ok ? "设备已确认恢复供电" : "恢复未执行 · " + reason);
        } else {
          await api(endpoint, { method: "POST", body: { flexDemandW: Number(button.dataset.watts) } });
          setText("[data-result]", "附加负载需求已设为 " + button.dataset.watts + " W");
        }
      } catch (error) { setText("[data-result]", error.message); }
      finally { controls.forEach(b => { b.disabled = false; }); }
    });
    refresh();
    return chatSwitch;
  }

  function powerIntelligenceMarkup() {
    return `<section class="power-group" id="power-intelligence" tabindex="-1" aria-labelledby="power-intelligence-title">
      <header class="power-group-head"><h2 id="power-intelligence-title">智能分析与策略</h2></header>
      <section class="power-card">
        <header class="power-section-head"><h3>异常诊断与处置复盘</h3></header>
        <div class="power-card-body">
          <form id="power-intel-query" class="form">
            <label class="field"><span>向 AI 提问</span><input name="question" maxlength="1200" placeholder="刚才为什么超限？同时开两台循环扇和一台加热器会怎样？"></label>
            <div class="row">
              <button type="submit" name="action" value="ask" class="primary">分析问题</button>
              <label class="select-wrap">历史范围 <select name="hours"><option value="1">近 1 小时</option><option value="24" selected>近 24 小时</option><option value="168">近 7 天</option></select></label>
              <button type="submit" name="action" value="diagnose" class="ghost">异常诊断</button>
              <button type="submit" name="action" value="suggest" class="ghost">错峰建议</button>
              <button type="submit" name="action" value="report" class="ghost">处置复盘</button>
            </div>
          </form>
          <div class="power-intel-result" data-intel-query-result aria-live="polite"></div>
        </div>
      </section>
      <section class="power-card">
        <header class="power-section-head"><h3>接入前推演</h3></header>
        <div class="power-card-body">
          <form id="power-intel-sim" class="form">
            <div data-intel-loads></div>
            <div class="row"><button type="button" class="ghost" data-intel-add>再加一种设备</button><button type="submit" class="primary">比较同时启动与错峰</button></div>
          </form>
          <div class="power-intel-result" data-intel-sim-result aria-live="polite"></div>
        </div>
      </section>
      <section class="power-card">
        <header class="power-section-head"><h3>策略起草与历史回放</h3><p class="power-note" data-intel-active></p></header>
        <div class="power-card-body">
          <form id="power-intel-policy" class="form">
            <label class="field"><span>策略描述</span><input name="question" maxlength="1200" placeholder="每日 08:00 到 18:00 保留教学投影，优先调整循环扇"></label>
            <div class="row"><button type="submit" name="action" value="draft" class="ghost">用 AI 起草</button></div>
            <label class="field"><span>策略名称</span><input name="policyName" maxlength="80"></label>
        <label><input type="checkbox" name="allowDowngrade"> 允许可调设备降档，必要时与停用组合执行</label>
            <div class="grid-2">
              <label class="field"><span>生效开始（北京时间，可选）</span><input name="start" type="time"></label>
              <label class="field"><span>生效结束（北京时间，可选）</span><input name="end" type="time"></label>
            </div>
            <div class="grid-2">
              <fieldset class="onboarding-fields"><legend>额外保障设备</legend><div class="power-intel-options" data-intel-protected></div></fieldset>
              <fieldset class="onboarding-fields"><legend>优先停用设备</legend><div class="power-intel-options" data-intel-preferred></div></fieldset>
            </div>
            <div class="row">
              <button type="submit" name="action" value="replay" class="ghost">用历史超限记录回放</button>
              <label><input type="checkbox" name="reviewed" disabled> 我已核对回放结果</label>
              <button type="submit" name="action" value="activate" class="primary" disabled>启用已审核策略</button>
              <button type="button" data-intel-deactivate class="ghost" hidden>停用当前策略</button>
            </div>
          </form>
          <div class="power-intel-result" data-intel-policy-result aria-live="polite"></div>
        </div>
      </section>
    </section>`;
  }

  function powerIntelligenceResult(action, data) {
    const outcomes = { normal: "正常", warning: "进入预警", shed: "需限电", manual: "需人工处置" };
    const status = { verified: "遥测复核通过", mismatch: "遥测不符", interrupted: "复核中断", completed: "已回执，待复核", pending: "等待回执", failed: "执行失败", timeout: "回执超时", protected_overload: "仅余保障负载", appliance_overload: "暂无命令", power_decision_rejected: "输入被拒绝" };
    const label = (value) => esc(status[value] || value || "—");
    const valueW = (value) => Number.isFinite(value) ? `${value} W` : "—";
    const scope = data.start && data.end ? `<p class="power-note">${esc(fmtTime(data.start))} 至 ${esc(fmtTime(data.end))}${data.truncated ? " · 事件较多，仅显示查询上限内的记录" : ""}</p>` : "";
    const incident = (row) => {
      const summary = [row.previousWatts === null ? "" : `先前 ${valueW(row.previousWatts)}`, row.detectedWatts === null ? "" : `超限时 ${valueW(row.detectedWatts)}`, row.verification?.watts === undefined ? "" : `复核 ${valueW(row.verification.watts)}`].filter(Boolean).join(" → ");
      const evidence = [
        `事件 #${row.eventId}`,
        row.priorTelemetryId ? `先前遥测 #${row.priorTelemetryId}` : "",
        row.command?.id ? `命令 ${row.command.id}` : "",
        row.verification?.eventId ? `复核事件 #${row.verification.eventId}` : "",
      ].filter(Boolean).join(" · ");
      return `<li><strong>${esc(fmtTime(row.at))} · ${label(row.verification?.status || row.command?.status || row.event)}</strong>
        ${summary ? `<p>${esc(summary)}</p>` : ""}
        ${row.newLoads.length ? `<p>相邻遥测观察到新增 ${esc(row.newLoads.map((load) => `${load.label} #${load.key}`).join("、"))}</p>` : ""}
        ${row.reductions?.length ? `<p>拟降档 ${esc(row.reductions.map(item => "#" + item.key + " → " + item.toWatts + " W").join("、"))}</p>` : ""}
        ${row.selected.length ? `<p>拟停用 ${esc(row.selected.map((load) => `${load.label} #${load.key}`).join("、"))}</p>` : ""}
        <p class="power-note">${esc(evidence)}${row.reason && row.event === "power_decision_rejected" ? ` · ${esc(row.reason)}` : ""}${row.command?.errorCode ? ` · ${esc(row.command.errorCode)}` : ""}</p></li>`;
    };
    if (action === "diagnose") {
      return `${scope}<p>节点 ${esc(deviceStatusLabel(data.nodeStatus))} · 最近上报 ${esc(fmtTime(data.lastSeenAt))} · 观测峰值 ${valueW(data.metric?.maximum)}</p>
        ${data.downgradePreview ? `<p><strong>降档建议</strong> · 回放 ${esc(data.downgradePreview.compared)} 条已复核记录，预计可少停用 ${esc(data.downgradePreview.avoided)} 次设备。示例事件 #${esc(data.downgradePreview.examples.join("、#"))}。勾选允许降档后可回放确认，当前策略未改变。</p>` : ""}
        ${data.incident ? `<ul class="power-intel-list">${incident(data.incident)}</ul>` : '<p class="power-empty">该范围没有对应的超限或处置记录。</p>'}`;
    }
    if (action === "report") {
      const counts = Object.entries(data.counts).map(([key, count]) => `<span class="pill">${label(key)} ${esc(count)}</span>`).join("");
      const issues = data.issues.map((issue) => `${status[issue.code] || issue.code} ${issue.count} 次，事件 ${issue.eventIds.map((id) => `#${id}`).join("、")}`);
      return `${scope}${data.items.length ? `<div class="row">${counts}</div>${issues.length ? `<p>${esc(issues.join("；"))}</p>` : ""}<ul class="power-intel-list">${data.items.map(incident).join("")}</ul>` : '<p class="power-empty">该范围没有处置记录。</p>'}`;
    }
    if (action === "simulate") {
      const minute = (value) => esc(Number(value.toFixed(1)));
      const schedule = (name, item) => `<div><h3>${name}</h3><p class="power-intel-peak">${valueW(item.peakWatts)}</p><p>达到限额 ${minute(item.overLimitMinutes)} 分钟 · 预计 ${minute(item.durationMinutes)} 分钟完成</p><ul>${item.phases.map((phase) => `<li>第 ${minute(phase.start)}–${minute(phase.end)} 分钟 · ${valueW(phase.watts)} · ${esc(outcomes[phase.outcome])}${phase.targets.length ? ` · 拟停 ${esc(phase.targets.map((target) => target.label).join("、"))}` : ""}</li>`).join("")}</ul></div>`;
      return `<p class="power-note">以 ${esc(fmtTime(data.snapshotAt))} 的 ${valueW(data.baselineWatts)} 为基础，新增设备按额定功率计算。${data.extraProtected.length ? `本次推演额外保障 ${esc(data.extraProtected.join("、"))}。` : ""}</p><div class="grid-2 power-intel-comparison">${schedule("同时启动", data.simultaneous)}${schedule("逐台错峰", data.staggered)}</div>`;
    }
    if (action === "suggest") {
      return `${scope}${data.groups.length ? `<ul class="power-intel-list">${data.groups.map((group) => `<li><strong>${esc(group.labels.join("、"))}</strong><p>同现 ${esc(group.count)} 次 · 样本事件 #${esc(group.example)}${group.simultaneous !== null ? ` · 同时运行 ${valueW(group.simultaneous)}，逐台运行 ${valueW(group.staggered)}` : ""}</p></li>`).join("")}</ul>` : '<p class="power-empty">该范围没有两类或多台可调设备同时超限的记录。</p>'}`;
    }
    if (action === "replay") {
      const outcome = (plan) => `${esc(outcomes[plan.outcome])} · 预计 ${valueW(plan.projectedWatts)}${esc((plan.downgrades || []).map(item => " · " + item.label + " #" + item.key + " 降至 " + item.toWatts + " W").join(""))}${plan.targets.length ? ` · 停 ${esc(plan.targets.map((target) => target.label).join("、"))}` : ""}`;
      const saved = data.rows.reduce((n,row) => n + row.baseline.targets.length - row.proposed.targets.length,0);
      const risks = data.rows.filter(row => row.proposed.outcome === "manual" && row.baseline.outcome !== "manual").length;
      const summary = !data.rows.length ? "暂无可比较数据" : risks ? "新增 " + risks + " 次需人工处置，建议修改草稿" : "预计" + (saved >= 0 ? "减少 " : "增加 ") + Math.abs(saved) + " 次设备停用";
      return `${scope}<p><strong>${esc(summary)}</strong></p><p class="power-note">可回放 ${esc(data.rows.length)} 条 · 缺少快照或未能还原 ${esc(data.skipped)} 条</p>
        ${data.rows.length ? `<div class="power-table"><table><thead><tr><th>历史事件</th><th>当前策略试算</th><th>草稿策略试算</th></tr></thead><tbody>${data.rows.map((row) => `<tr><td>#${esc(row.eventId)} · ${esc(fmtTime(row.at))}</td><td>${outcome(row.baseline)}</td><td>${outcome(row.proposed)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="power-empty">没有可回放的快照。请先用本节点产生一次超限事件。</p>'}`;
    }
    return "";
  }

  async function mountPowerIntelligence(host, deviceId) {
    const path = `/dorm-power/intelligence?deviceId=${encodeURIComponent(deviceId)}`;
    const post = (body) => api(path, { method: "POST", body });
    const query = host.querySelector("#power-intel-query");
    const simulation = host.querySelector("#power-intel-sim");
    const policy = host.querySelector("#power-intel-policy");
    const rows = host.querySelector("[data-intel-loads]");
    const protect = host.querySelector("[data-intel-protected]");
    const prefer = host.querySelector("[data-intel-preferred]");
    const activate = policy.querySelector('[value="activate"]');
    const reviewed = policy.elements.namedItem("reviewed");
    const deactivate = host.querySelector("[data-intel-deactivate]");
    const queryResult = host.querySelector("[data-intel-query-result]");
    const simResult = host.querySelector("[data-intel-sim-result]");
    const policyResult = host.querySelector("[data-intel-policy-result]");
    const hours = () => Number(query.elements.namedItem("hours").value);
    let models = [];
    let reviewToken = null;
    const errorMessage = (error) => ({
      POWER_ANALYSIS_MODEL_JSON_REQUIRED: "当前模型没有返回可用的分析指令。请配置真实模型，或使用下方的直接分析功能。",
      POWER_ANALYSIS_MODEL_FAILED: "模型暂不可用。可以直接诊断、推演或回放。",
      POWER_ANALYSIS_PLAN_INVALID: "无法确定分析意图。请明确设备型号、数量或要查的时段。",
      POWER_ANALYSIS_FRESH_INVENTORY_REQUIRED: "等节点上报新的设备清单后再试算。",
      POWER_SIMULATION_SOCKET_LIMIT: "拟接入台数超过该节点剩余接口。",
      POWER_STRATEGY_REVIEW_REQUIRED: "策略或历史范围已变更，或回放已过期。请重新回放。",
      POWER_STRATEGY_MODEL_INVALID: "策略引用了未知型号，或把保障设备列为优先停用。",
      POWER_ANALYSIS_INPUT_INVALID: "请检查必填字段、数量和时间范围。",
    })[error.code] ?? error.message;
    const errorState = (target, error) => { target.textContent = errorMessage(error); };
    function resetReview() {
      reviewToken = null;
      reviewed.checked = false;
      reviewed.disabled = true;
      activate.disabled = true;
    }
    function markActive(active) {
      host.querySelector("[data-intel-active]").textContent = active ? `当前策略 ${active.name} · 版本 ${active.version}${active.window ? ` · ${active.window.start}–${active.window.end}` : " · 全天"}` : "当前使用默认保障规则";
      deactivate.hidden = !active;
    }
    function addLoad() {
      if (rows.children.length >= 8 || !models.length) return;
      rows.insertAdjacentHTML("beforeend", `<div class="power-intel-load">
        <label class="field"><span>设备型号</span><select name="model">${models.map((model) => `<option value="${esc(model.id)}">${esc(model.label)} · ${esc(model.rated)} W</option>`).join("")}</select></label>
        <label class="field"><span>台数</span><input name="count" type="number" min="1" max="12" value="1" required></label>
        <label class="field"><span>运行分钟</span><input name="minutes" type="number" min="1" max="120" value="15" required></label>
        <button type="button" class="ghost" data-intel-remove>移除</button>
      </div>`);
    }
    function strategyDraft() {
      const start = policy.elements.namedItem("start").value;
      const end = policy.elements.namedItem("end").value;
      const checked = (group) => [...group.querySelectorAll("input:checked")].map(({ value }) => value);
      return { allowDowngrade: policy.elements.namedItem("allowDowngrade").checked, name: policy.elements.namedItem("policyName").value, protectedModelIds: checked(protect), preferShedModelIds: checked(prefer), window: start || end ? { start, end } : null };
    }
    function fillStrategy(draft) {
      policy.elements.namedItem("allowDowngrade").checked = draft.allowDowngrade === true;
      policy.elements.namedItem("policyName").value = draft.name;
      policy.elements.namedItem("start").value = draft.window?.start || "";
      policy.elements.namedItem("end").value = draft.window?.end || "";
      for (const input of protect.querySelectorAll("input")) input.checked = draft.protectedModelIds.includes(input.value);
      for (const input of prefer.querySelectorAll("input")) input.checked = draft.preferShedModelIds.includes(input.value);
    }
    async function busy(button, target, work) {
      if (button.disabled) return;
      button.disabled = true;
      target.textContent = "正在分析…";
      try { await work(); }
      catch (error) { errorState(target, error); }
      finally { button.disabled = button === activate ? !(reviewToken && reviewed.checked) : false; }
    }
    query.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = event.submitter;
      if (!button) return;
      const action = button.value;
      await busy(button, queryResult, async () => {
        const body = action === "ask" ? { action, question: query.elements.namedItem("question").value } : { action, hours: hours() };
        const result = await post(body);
        queryResult.innerHTML = action === "ask" ? `${result.summary ? `<p class="power-intel-answer">${esc(result.summary)}</p>` : ""}${powerIntelligenceResult(result.analysis.action, result.evidence)}` : powerIntelligenceResult(action, result);
      });
    });
    host.querySelector("[data-intel-add]").addEventListener("click", addLoad);
    rows.addEventListener("click", (event) => {
      const button = event.target.closest("[data-intel-remove]");
      if (button && rows.children.length > 1) button.closest(".power-intel-load").remove();
    });
    simulation.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!rows.children.length || !event.submitter) return;
      await busy(event.submitter, simResult, async () => {
        const loads = [...rows.children].map((row) => ({
          modelId: row.querySelector("select").value, count: row.querySelector('[name="count"]').valueAsNumber,
          durationMinutes: row.querySelector('[name="minutes"]').valueAsNumber,
        }));
        simResult.innerHTML = powerIntelligenceResult("simulate", await post({ action: "simulate", loads }));
      });
    });
    query.elements.namedItem("hours").addEventListener("change", resetReview);
    policy.addEventListener("input", (event) => { if (event.target !== reviewed) resetReview(); });
    reviewed.addEventListener("change", () => { activate.disabled = !(reviewed.checked && reviewToken); });
    policy.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = event.submitter;
      if (!button) return;
      const action = button.value;
      if (action !== "activate") resetReview();
      await busy(button, policyResult, async () => {
        if (action === "draft") {
          const result = await post({ action, question: policy.elements.namedItem("question").value });
          fillStrategy(result.draft);
        }
        if (action === "replay" || action === "draft") {
          const strategy = strategyDraft();
          const period = hours();
          const result = await post({ action: "replay", hours: period, strategy });
          if (JSON.stringify(strategy) !== JSON.stringify(strategyDraft()) || period !== hours()) {
            resetReview();
            policyResult.textContent = "策略或时间范围已改变，请重新回放。";
            return;
          }
          policyResult.innerHTML = powerIntelligenceResult("replay", result);
          reviewToken = result.reviewToken;
          reviewed.disabled = !reviewToken;
        } else {
          const result = await post({ action, hours: hours(), strategy: strategyDraft(), reviewToken, confirmed: reviewed.checked });
          markActive(result.active);
          resetReview();
          policyResult.textContent = `已启用策略 ${result.active.name}。`;
        }
      });
    });
    deactivate.addEventListener("click", () => busy(deactivate, policyResult, async () => {
      const result = await post({ action: "deactivate", confirmed: true });
      markActive(result.active);
      resetReview();
      policyResult.textContent = "已恢复默认保障规则。";
    }));
    try {
      const data = await api(path);
      models = data.models;
      for (const [group, entries] of [[protect, models], [prefer, models.filter((model) => model.protection === "interruptible")]]) {
        group.innerHTML = entries.map((model) => `<label><input type="checkbox" value="${esc(model.id)}"> ${esc(model.label)}</label>`).join("");
      }
      addLoad();
      markActive(data.active);
      if (data.active) fillStrategy(data.active);
      const initial = await post({ action: "diagnose", hours: hours() });
      if (!queryResult.textContent && initial.incident) queryResult.innerHTML = powerIntelligenceResult("diagnose", initial);
    } catch (error) { errorState(queryResult, error); }
  }

  function powerIntelligenceMarkup() {
    return `<section class="power-group" id="power-intelligence" tabindex="-1" aria-labelledby="power-intelligence-title">
      <header class="power-group-head"><h2 id="power-intelligence-title">智能分析与策略</h2></header>
      <section class="power-card">
        <header class="power-section-head"><h3>异常诊断与处置复盘</h3></header>
        <div class="power-card-body">
          <form id="power-intel-query" class="form">
            <label class="field"><span>向 AI 提问</span><input name="question" maxlength="1200" placeholder="刚才为什么超限？同时开两台循环扇和一台加热器会怎样？"></label>
            <div class="row">
              <button type="submit" name="action" value="ask" class="primary">分析问题</button>
              <label class="select-wrap">历史范围 <select name="hours"><option value="1">近 1 小时</option><option value="24" selected>近 24 小时</option><option value="168">近 7 天</option></select></label>
              <button type="submit" name="action" value="diagnose" class="ghost">异常诊断</button>
              <button type="submit" name="action" value="suggest" class="ghost">错峰建议</button>
              <button type="submit" name="action" value="report" class="ghost">处置复盘</button>
            </div>
          </form>
          <div class="power-intel-result" data-intel-query-result aria-live="polite"></div>
        </div>
      </section>
      <section class="power-card">
        <header class="power-section-head"><h3>接入前推演</h3></header>
        <div class="power-card-body">
          <form id="power-intel-sim" class="form">
            <div data-intel-loads></div>
            <div class="row"><button type="button" class="ghost" data-intel-add>再加一种设备</button><button type="submit" class="primary">比较同时启动与错峰</button></div>
          </form>
          <div class="power-intel-result" data-intel-sim-result aria-live="polite"></div>
        </div>
      </section>
      <section class="power-card">
        <header class="power-section-head"><h3>策略起草与历史回放</h3><p class="power-note" data-intel-active></p></header>
        <div class="power-card-body">
          <form id="power-intel-policy" class="form">
            <label class="field"><span>策略描述</span><input name="question" maxlength="1200" placeholder="每日 08:00 到 18:00 保留教学投影，优先调整循环扇"></label>
            <div class="row"><button type="submit" name="action" value="draft" class="ghost">用 AI 起草</button></div>
            <label class="field"><span>策略名称</span><input name="policyName" maxlength="80"></label>
            <div class="grid-2">
              <label class="field"><span>生效开始（北京时间，可选）</span><input name="start" type="time"></label>
              <label class="field"><span>生效结束（北京时间，可选）</span><input name="end" type="time"></label>
            </div>
            <div class="grid-2">
              <fieldset class="onboarding-fields"><legend>额外保障设备</legend><div class="power-intel-options" data-intel-protected></div></fieldset>
              <fieldset class="onboarding-fields"><legend>优先停用设备</legend><div class="power-intel-options" data-intel-preferred></div></fieldset>
            </div>
            <div class="row">
              <button type="submit" name="action" value="replay" class="ghost">用历史超限记录回放</button>
              <label><input type="checkbox" name="reviewed" disabled> 我已核对回放结果</label>
              <button type="submit" name="action" value="activate" class="primary" disabled>启用已审核策略</button>
              <button type="button" data-intel-deactivate class="ghost" hidden>停用当前策略</button>
            </div>
          </form>
          <div class="power-intel-result" data-intel-policy-result aria-live="polite"></div>
        </div>
      </section>
    </section>`;
  }

  function powerIntelligenceResult(action, data) {
    const outcomes = { normal: "正常", warning: "进入预警", downgrade: "降档运行", shed: "需限电", manual: "需人工处置" };
    const status = { verified: "遥测复核通过", mismatch: "遥测不符", interrupted: "复核中断", completed: "已回执，待复核", pending: "等待回执", failed: "执行失败", timeout: "回执超时", protected_overload: "仅余保障负载", appliance_overload: "暂无命令", power_decision_rejected: "输入被拒绝" };
    const label = (value) => esc(status[value] || value || "—");
    const valueW = (value) => Number.isFinite(value) ? `${value} W` : "—";
    const scope = data.start && data.end ? `<p class="power-note">${esc(fmtTime(data.start))} 至 ${esc(fmtTime(data.end))}${data.truncated ? " · 事件较多，仅显示查询上限内的记录" : ""}</p>` : "";
    const incident = (row) => {
      const summary = [row.previousWatts === null ? "" : `先前 ${valueW(row.previousWatts)}`, row.detectedWatts === null ? "" : `超限时 ${valueW(row.detectedWatts)}`, row.verification?.watts === undefined ? "" : `复核 ${valueW(row.verification.watts)}`].filter(Boolean).join(" → ");
      const evidence = [
        `事件 #${row.eventId}`,
        row.priorTelemetryId ? `先前遥测 #${row.priorTelemetryId}` : "",
        row.command?.id ? `命令 ${row.command.id}` : "",
        row.verification?.eventId ? `复核事件 #${row.verification.eventId}` : "",
      ].filter(Boolean).join(" · ");
      return `<li><strong>${esc(fmtTime(row.at))} · ${label(row.verification?.status || row.command?.status || row.event)}</strong>
        ${summary ? `<p>${esc(summary)}</p>` : ""}
        ${row.newLoads.length ? `<p>相邻遥测观察到新增 ${esc(row.newLoads.map((load) => `${load.label} #${load.key}`).join("、"))}</p>` : ""}
        ${row.selected.length ? `<p>拟停用 ${esc(row.selected.map((load) => `${load.label} #${load.key}`).join("、"))}</p>` : ""}
        <p class="power-note">${esc(evidence)}${row.reason && row.event === "power_decision_rejected" ? ` · ${esc(row.reason)}` : ""}${row.command?.errorCode ? ` · ${esc(row.command.errorCode)}` : ""}</p></li>`;
    };
    if (action === "diagnose") {
      return `${scope}<p>节点 ${esc(deviceStatusLabel(data.nodeStatus))} · 最近上报 ${esc(fmtTime(data.lastSeenAt))} · 观测峰值 ${valueW(data.metric?.maximum)}</p>
        ${data.incident ? `<ul class="power-intel-list">${incident(data.incident)}</ul>` : '<p class="power-empty">该范围没有对应的超限或处置记录。</p>'}`;
    }
    if (action === "report") {
      const counts = Object.entries(data.counts).map(([key, count]) => `<span class="pill">${label(key)} ${esc(count)}</span>`).join("");
      const issues = data.issues.map((issue) => `${status[issue.code] || issue.code} ${issue.count} 次，事件 ${issue.eventIds.map((id) => `#${id}`).join("、")}`);
      return `${scope}${data.items.length ? `<div class="row">${counts}</div>${issues.length ? `<p>${esc(issues.join("；"))}</p>` : ""}<ul class="power-intel-list">${data.items.map(incident).join("")}</ul>` : '<p class="power-empty">该范围没有处置记录。</p>'}`;
    }
    if (action === "simulate") {
      const minute = (value) => esc(Number(value.toFixed(1)));
      const schedule = (name, item) => `<div><h3>${name}</h3><p class="power-intel-peak">${valueW(item.peakWatts)}</p><p>达到限额 ${minute(item.overLimitMinutes)} 分钟 · 预计 ${minute(item.durationMinutes)} 分钟完成</p><ul>${item.phases.map((phase) => `<li>第 ${minute(phase.start)}–${minute(phase.end)} 分钟 · ${valueW(phase.watts)} · ${esc(outcomes[phase.outcome])}${phase.targets.length ? ` · 拟停 ${esc(phase.targets.map((target) => target.label).join("、"))}` : ""}</li>`).join("")}</ul></div>`;
      return `<p class="power-note">以 ${esc(fmtTime(data.snapshotAt))} 的 ${valueW(data.baselineWatts)} 为基础，新增设备按额定功率计算。${data.extraProtected.length ? `本次推演额外保障 ${esc(data.extraProtected.join("、"))}。` : ""}</p><div class="grid-2 power-intel-comparison">${schedule("同时启动", data.simultaneous)}${schedule("逐台错峰", data.staggered)}</div>`;
    }
    if (action === "suggest") {
      return `${scope}${data.groups.length ? `<ul class="power-intel-list">${data.groups.map((group) => `<li><strong>${esc(group.labels.join("、"))}</strong><p>同现 ${esc(group.count)} 次 · 样本事件 #${esc(group.example)}${group.simultaneous !== null ? ` · 同时运行 ${valueW(group.simultaneous)}，逐台运行 ${valueW(group.staggered)}` : ""}</p></li>`).join("")}</ul>` : '<p class="power-empty">该范围没有两类或多台可调设备同时超限的记录。</p>'}`;
    }
    if (action === "replay") {
      const outcome = (plan) => `${esc(outcomes[plan.outcome])} · 预计 ${valueW(plan.projectedWatts)}${plan.targets.length ? ` · 停 ${esc(plan.targets.map((target) => target.label).join("、"))}` : ""}`;
      return `${scope}<p class="power-note">可回放 ${esc(data.rows.length)} 条 · 缺少快照或未能还原 ${esc(data.skipped)} 条</p>
        ${data.rows.length ? `<div class="power-table"><table><thead><tr><th>历史事件</th><th>当前策略试算</th><th>草稿策略试算</th></tr></thead><tbody>${data.rows.map((row) => `<tr><td>#${esc(row.eventId)} · ${esc(fmtTime(row.at))}</td><td>${outcome(row.baseline)}</td><td>${outcome(row.proposed)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="power-empty">没有可回放的快照。请先用本节点产生一次超限事件。</p>'}`;
    }
    return "";
  }

  async function mountPowerIntelligence(host, deviceId) {
    const path = `/dorm-power/intelligence?deviceId=${encodeURIComponent(deviceId)}`;
    const post = (body) => api(path, { method: "POST", body });
    const query = host.querySelector("#power-intel-query");
    const simulation = host.querySelector("#power-intel-sim");
    const policy = host.querySelector("#power-intel-policy");
    const rows = host.querySelector("[data-intel-loads]");
    const protect = host.querySelector("[data-intel-protected]");
    const prefer = host.querySelector("[data-intel-preferred]");
    const activate = policy.querySelector('[value="activate"]');
    const reviewed = policy.elements.namedItem("reviewed");
    const deactivate = host.querySelector("[data-intel-deactivate]");
    const queryResult = host.querySelector("[data-intel-query-result]");
    const simResult = host.querySelector("[data-intel-sim-result]");
    const policyResult = host.querySelector("[data-intel-policy-result]");
    const hours = () => Number(query.elements.namedItem("hours").value);
    let models = [];
    let reviewToken = null;
    const errorMessage = (error) => ({
      POWER_ANALYSIS_MODEL_JSON_REQUIRED: "当前模型没有返回可用的分析指令。请配置真实模型，或使用下方的直接分析功能。",
      POWER_ANALYSIS_MODEL_FAILED: "模型暂不可用。可以直接诊断、推演或回放。",
      POWER_ANALYSIS_PLAN_INVALID: "无法确定分析意图。请明确设备型号、数量或要查的时段。",
      POWER_ANALYSIS_FRESH_INVENTORY_REQUIRED: "等节点上报新的设备清单后再试算。",
      POWER_SIMULATION_SOCKET_LIMIT: "拟接入台数超过该节点剩余接口。",
      POWER_STRATEGY_REVIEW_REQUIRED: "策略或历史范围已变更，或回放已过期。请重新回放。",
      POWER_STRATEGY_MODEL_INVALID: "策略引用了未知型号，或把保障设备列为优先停用。",
      POWER_ANALYSIS_INPUT_INVALID: "请检查必填字段、数量和时间范围。",
    })[error.code] ?? error.message;
    const errorState = (target, error) => { target.textContent = errorMessage(error); };
    function resetReview() {
      reviewToken = null;
      reviewed.checked = false;
      reviewed.disabled = true;
      activate.disabled = true;
    }
    function markActive(active) {
      host.querySelector("[data-intel-active]").textContent = active ? `当前策略 ${active.name} · 版本 ${active.version}${active.window ? ` · ${active.window.start}–${active.window.end}` : " · 全天"}` : "当前使用默认保障规则";
      deactivate.hidden = !active;
    }
    function addLoad() {
      if (rows.children.length >= 8 || !models.length) return;
      rows.insertAdjacentHTML("beforeend", `<div class="power-intel-load">
        <label class="field"><span>设备型号</span><select name="model">${models.map((model) => `<option value="${esc(model.id)}">${esc(model.label)} · ${esc(model.rated)} W</option>`).join("")}</select></label>
        <label class="field"><span>台数</span><input name="count" type="number" min="1" max="12" value="1" required></label>
        <label class="field"><span>运行分钟</span><input name="minutes" type="number" min="1" max="120" value="15" required></label>
        <button type="button" class="ghost" data-intel-remove>移除</button>
      </div>`);
    }
    function strategyDraft() {
      const start = policy.elements.namedItem("start").value;
      const end = policy.elements.namedItem("end").value;
      const checked = (group) => [...group.querySelectorAll("input:checked")].map(({ value }) => value);
      return { name: policy.elements.namedItem("policyName").value, protectedModelIds: checked(protect), preferShedModelIds: checked(prefer), window: start || end ? { start, end } : null };
    }
    function fillStrategy(draft) {
      policy.elements.namedItem("policyName").value = draft.name;
      policy.elements.namedItem("start").value = draft.window?.start || "";
      policy.elements.namedItem("end").value = draft.window?.end || "";
      for (const input of protect.querySelectorAll("input")) input.checked = draft.protectedModelIds.includes(input.value);
      for (const input of prefer.querySelectorAll("input")) input.checked = draft.preferShedModelIds.includes(input.value);
    }
    async function busy(button, target, work) {
      if (button.disabled) return;
      button.disabled = true;
      target.textContent = "正在分析…";
      try { await work(); }
      catch (error) { errorState(target, error); }
      finally { button.disabled = button === activate ? !(reviewToken && reviewed.checked) : false; }
    }
    query.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = event.submitter;
      if (!button) return;
      const action = button.value;
      await busy(button, queryResult, async () => {
        const body = action === "ask" ? { action, question: query.elements.namedItem("question").value } : { action, hours: hours() };
        const result = await post(body);
        queryResult.innerHTML = action === "ask" ? `${result.summary ? `<p class="power-intel-answer">${esc(result.summary)}</p>` : ""}${powerIntelligenceResult(result.analysis.action, result.evidence)}` : powerIntelligenceResult(action, result);
      });
    });
    host.querySelector("[data-intel-add]").addEventListener("click", addLoad);
    rows.addEventListener("click", (event) => {
      const button = event.target.closest("[data-intel-remove]");
      if (button && rows.children.length > 1) button.closest(".power-intel-load").remove();
    });
    simulation.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!rows.children.length || !event.submitter) return;
      await busy(event.submitter, simResult, async () => {
        const loads = [...rows.children].map((row) => ({
          modelId: row.querySelector("select").value, count: row.querySelector('[name="count"]').valueAsNumber,
          durationMinutes: row.querySelector('[name="minutes"]').valueAsNumber,
        }));
        simResult.innerHTML = powerIntelligenceResult("simulate", await post({ action: "simulate", loads }));
      });
    });
    query.elements.namedItem("hours").addEventListener("change", resetReview);
    policy.addEventListener("input", (event) => { if (event.target !== reviewed) resetReview(); });
    reviewed.addEventListener("change", () => { activate.disabled = !(reviewed.checked && reviewToken); });
    policy.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = event.submitter;
      if (!button) return;
      const action = button.value;
      if (action !== "activate") resetReview();
      await busy(button, policyResult, async () => {
        if (action === "draft") {
          const result = await post({ action, question: policy.elements.namedItem("question").value });
          fillStrategy(result.draft);
          policyResult.textContent = "策略草稿已生成，可以修改并回放。";
        } else if (action === "replay") {
          const result = await post({ action, hours: hours(), strategy: strategyDraft() });
          policyResult.innerHTML = powerIntelligenceResult(action, result);
          reviewToken = result.reviewToken;
          reviewed.disabled = !reviewToken;
        } else {
          const result = await post({ action, hours: hours(), strategy: strategyDraft(), reviewToken, confirmed: reviewed.checked });
          markActive(result.active);
          resetReview();
          policyResult.textContent = `已启用策略 ${result.active.name}。`;
        }
      });
    });
    deactivate.addEventListener("click", () => busy(deactivate, policyResult, async () => {
      const result = await post({ action: "deactivate", confirmed: true });
      markActive(result.active);
      resetReview();
      policyResult.textContent = "已恢复默认保障规则。";
    }));
    try {
      const data = await api(path);
      models = data.models;
      for (const [group, entries] of [[protect, models], [prefer, models.filter((model) => model.protection === "interruptible")]]) {
        group.innerHTML = entries.map((model) => `<label><input type="checkbox" value="${esc(model.id)}"> ${esc(model.label)}</label>`).join("");
      }
      addLoad();
      markActive(data.active);
      if (data.active) fillStrategy(data.active);
      const initial = await post({ action: "diagnose", hours: hours() });
      if (!queryResult.textContent && initial.incident) queryResult.innerHTML = powerIntelligenceResult("diagnose", initial);
    } catch (error) { errorState(queryResult, error); }
  }

  function powerMonitoringMarkup({ online, offline, devicePanel, chartPanel, eventPanel, chatPanel, actionsHtml }) {
    return `<div class="dorm-console" id="dorm-panel">
      <section class="power-hero" id="power-overview" tabindex="-1" aria-labelledby="power-title">
        <header class="power-hero-head">
          <div><h2 id="power-title">实时用电概览</h2><p data-scene>等待监测节点</p></div>
          <strong class="power-health" data-health data-tone="stale" role="status">等待遥测</strong>
        </header>
        <nav class="power-scenes" aria-label="选择用电场景"></nav>
        <dl class="dorm-meters">
          <div><dt>总功率</dt><dd><b>—</b> <small>W</small></dd></div>
          <div><dt>优先保障</dt><dd><b>—</b> <small>W</small></dd></div>
          <div><dt>可调负载</dt><dd><b>—</b> <small>W</small></dd></div>
        </dl>
        <p class="power-policy" data-policy></p>
      </section>
      <nav class="power-nav" aria-label="用电监控模块">
        <a href="#power-overview">运行总览</a>
        <a href="#power-admission">接入评估</a>
        <a href="#power-audit">限电与审计</a>
        <a href="#power-intelligence">智能分析与策略</a>
        <a href="#power-devices">设备与遥测</a>
        <a href="#power-ops">事件与问答</a>
      </nav>
      <div class="power-workbench">
        <section class="power-card" id="power-admission" tabindex="-1" aria-labelledby="power-admission-title">
          <header class="power-section-head"><h2 id="power-admission-title">接入评估</h2></header>
          <div class="power-card-body">
            <p class="power-empty" data-capacity>等待新遥测确认接入容量</p>
            <div data-application hidden>
              <dl class="power-budget">
                <div><dt>推荐预算</dt><dd data-budget>—</dd></div>
                <div><dt>可用余量</dt><dd data-reserve>—</dd></div>
                <div><dt>单台预算上限</dt><dd data-single>—</dd></div>
                <div><dt>空余接口</dt><dd data-slots>—</dd></div>
              </dl>
              <div class="power-estimate">
                <label>新设备额定功率（W）<input id="power-rating" data-rating type="number" min="1" step="1" value="100" disabled></label>
                <output for="power-rating" data-count>等待新遥测，暂不估算</output>
              </div>
              <p class="power-advice" data-advice></p>
              <p class="power-note" data-recognition></p>
              <p class="power-note">余量按在用设备额定功率预留。</p>
            </div>
          </div>
        </section>
        <section class="power-card power-audit-card" id="power-audit" tabindex="-1" aria-labelledby="power-audit-title">
          <header class="power-section-head"><h2 id="power-audit-title">限电与审计</h2></header>
          <div class="power-card-body">
            <div class="power-controls" data-controls hidden>
              <div class="row"><span>模拟附加负载</span><span class="row" data-presets></span></div>
              <button class="primary" data-restore>申请恢复供电</button>
            </div>
            <p class="power-note" aria-live="polite" data-result></p>
            <div data-audit></div>
            <p class="power-empty" data-audit-empty>暂无限电处置</p>
            <p class="power-note" data-decision></p>
            <div class="power-ledger"><h3>最近控制记录</h3><div data-ledger><p class="power-empty">等待控制记录</p></div></div>
          </div>
        </section>
      </div>
      ${powerIntelligenceMarkup()}
      <section class="power-group" id="power-devices" tabindex="-1" aria-labelledby="power-devices-title">
        <header class="power-group-head">
          <h2 id="power-devices-title">设备与遥测</h2>
          <div class="power-node-counts" aria-label="监测节点统计">
            <span class="pill ok">在线 <b data-power-count="online">${online}</b></span>
            <span class="pill${offline > 0 ? " warn" : ""}">离线 <b data-power-count="offline">${offline}</b></span>
          </div>
        </header>
        <section class="power-card" data-inventory hidden>
          <header class="power-section-head">
            <h3>已接入用电设备</h3><p class="power-note" data-admission></p>
          </header>
          <p data-switch-status role="status" aria-live="polite"></p>
          <div class="power-table" tabindex="0" role="region" aria-label="已接入用电设备表格">
            <table><thead><tr><th>设备</th><th>实时 / 额定</th><th>供电优先级</th><th>使用状态</th><th>累计使用时长</th><th>设备建议</th><th>操作</th></tr></thead><tbody data-units></tbody></table>
          </div>
        </section>
        ${devicePanel}
        <div id="power-telemetry">${chartPanel}</div>
      </section>
      <section class="power-group" id="power-ops" tabindex="-1" aria-labelledby="power-ops-title">
        <header class="power-group-head"><h2 id="power-ops-title">事件与问答</h2></header>
        ${actionsHtml}
        <div class="power-workbench">${eventPanel}${chatPanel}</div>
      </section>
    </div>`;
  }

  async function renderMonitoring(view) {
    const products = await loadProducts(view);
    if (!view.isConnected) return;
    const devices = await loadDevices(view);
    if (!view.isConnected) return;
    renderProductSelect();
    if (!state.productId) {
      view.innerHTML = panel(
        "还没有设备模型",
        "创建第一个设备模型后即可接入设备、遥测与对话",
        richEmpty(
          "当前没有任何设备模型",
          "设备模型定义同类设备的属性、事件和命令。先创建设备模型，再通过 MQTT 遥测自动注册设备。",
          '<a class="primary btn" href="/workspace/create">创建设备模型</a>',
        ),
      );
      return;
    }

    let quickActions = [];
    try {
      const quick = await api(
        `/dashboard/quick-actions?productId=${encodeURIComponent(state.productId)}`,
      );
      if (quick && quick.implemented === true && Array.isArray(quick.actions)) {
        quickActions = quick.actions;
      }
    } catch {
      // 接口不存在/产品刚被删：快捷动作整体隐藏，不影响主页面
      quickActions = [];
    }

    if (!view.isConnected) return;
    const online = devices.filter((device) => device.status === "online").length;
    const offline = devices.length - online;
    const isPower = state.productId === "dorm-power";
    const heading = isPower ? 3 : 2;
    const card = (kpi, label, tone = "") =>
      `<div class="card"><div class="label">${esc(label)}</div><div class="kpi ${tone}">${esc(kpi)}</div></div>`;
    const currentDevice = devices.find((device) => device.id === state.deviceId) || null;

    const actionsHtml =
      quickActions.length === 0
        ? ""
        : panel(
            "快捷动作",
            "",
            `<div class="quick-actions">${quickActions
              .map((action) => {
                const label = action.label || action.id;
                const title = action.prompt || action.to || action.promptTask || action.id;
                return `<button type="button" class="ghost quick-action" data-action-id="${esc(action.id)}" title="${esc(title)}">${esc(label)}</button>`;
              })
              .join("")}</div>`,
            { flush: true, heading },
          );

    const devicePanel = panel(
      isPower ? "监测节点" : "设备",
      isPower ? "查看节点状态、详情和历史曲线" : `${state.productId} · 点击「曲线」切换图表设备，点击「查看」读取设备详情`,
      devices.length === 0
        ? richEmpty(
            "该模型下还没有注册设备",
            "设备上报 MQTT 遥测后会自动注册，也可以通过控制台接入。",
          )
        : `<div class="table-scroll" tabindex="0" role="region" aria-label="监控设备"><table><thead><tr><th>设备</th><th>状态</th><th>最近上报</th><th>遥测</th><th>操作</th></tr></thead><tbody>
                  ${devices
                    .map(
                      (device) => `<tr>
                        <td class="mono">${esc(device.id)}</td>
                        <td><span data-power-device-status="${esc(device.id)}" class="pill ${device.status === "online" ? "ok" : "warn"}">${esc(deviceStatusLabel(device.status))}</span></td>
                        <td class="muted" data-power-last-seen="relative">${esc(fmtAgo(device.lastSeenAt))}</td>
                        <td class="mono muted">${esc(short(JSON.stringify(device.reportedState || {}), 60))}</td>
                        <td class="row table-actions"><button class="ghost" data-inspect="${esc(device.id)}">查看</button><button class="ghost" data-chart-device="${esc(device.id)}"${device.id === state.deviceId ? ' title="当前图表设备"' : ""}>曲线</button></td>
                      </tr>`,
                    )
                    .join("")}
                </tbody></table></div>`,
      { flush: true, heading, actions: '<button class="ghost" id="refresh-monitor">刷新</button>' },
    );
    const chartPanel = panel(
      "遥测趋势",
      currentDevice ? `${currentDevice.id} · 最近 ${CHART_LIMIT} 条遥测` : "当前模型还没有设备",
      `<div class="chart-host" id="telemetry-chart">${currentDevice ? '<div class="empty">加载中…</div>' : empty("没有设备可绘制")}</div>`,
      {
        heading,
        subId: "chart-sub",
        actions: '<label class="select-wrap"><span>字段</span><select id="chart-field"><option value="">自动</option></select></label><label class="select-wrap"><span>窗口</span><select id="chart-window"><option value="0">全部</option><option value="300000">5 分钟</option><option value="3600000">1 小时</option><option value="86400000">24 小时</option></select></label><button class="ghost" id="chart-refresh">刷新图表</button>',
      },
    );
    const eventPanel = panel("事件流", isPower ? "所选节点的实时事件" : "SSE 实时（断线自动重连；不可用时降级 3 秒轮询）", '<div class="event-list" id="event-list">' + empty("加载中…") + "</div>", { flush: true, heading });
    const chatPanel = panel(
      isPower ? "AI 问答与设备控制" : "对话",
      isPower ? "可输入“关闭循环扇”“创建302宿舍节点”或“创建温湿度传感器模型”" : "SSE：tool_start → tool_result → delta → done",
      `<div class="chat">
            <div class="chat-log" id="chat-log" role="log" aria-label="对话消息"><div class="empty chat-placeholder">输入问题，开始设备问答。</div></div>
            <div class="chat-input">
              <select id="prompt-kind" aria-label="对话模式" title="提示词任务（FR-27，tools=none）">
                <option value="none">普通对话</option>
                ${isPower ? '<option value="power-switch">设备控制</option>' : ""}
                <option value="device.modeling">device.modeling</option>
                <option value="device.simulator.behavior">device.simulator.behavior</option>
                <option value="device.icon.select">device.icon.select</option>
                <option value="device.event.payload.generate">device.event.payload.generate</option>
                <option value="sdk.bundle.enhance">sdk.bundle.enhance</option>
              </select>
              <input id="chat-input" aria-label="对话消息" placeholder="${isPower ? "例如：关闭循环扇" : "问：当前设备在线情况？"}" />
              <button class="primary" id="chat-send">发送</button>
            </div>
          </div>`,
      { heading },
    );
    view.innerHTML = isPower
      ? powerMonitoringMarkup({ online, offline, devicePanel, chartPanel, eventPanel, chatPanel, actionsHtml })
      : `<div class="cards">
          ${card(products.length, "设备模型")}
          ${card(devices.length, "设备")}
          ${card(online, "在线", "ok")}
          ${card(offline, "离线", offline > 0 ? "warn" : "")}
        </div>
        ${actionsHtml}
        <div class="split"><div class="stack">${chartPanel}${devicePanel}${eventPanel}</div>${chatPanel}</div>`;

    let switchInChat;
    const dorm = view.querySelector("#dorm-panel");
    if (dorm) {
      switchInChat = mountDormPanel(dorm);
      mountPowerIntelligence(dorm.querySelector("#power-intelligence"), state.deviceId || "dorm-301");
      document.querySelector("#page-title").textContent = "多场景用电安全与限电自治系统 · 实时监控";
      document.querySelector("#page-sub").textContent = "查看各场景的实时功率、接入余量与限电记录";
    }
    const refresh = () => renderRoute();
    view.querySelector("#refresh-monitor").addEventListener("click", refresh);
    view.querySelectorAll("[data-inspect]").forEach((button) => {
      button.addEventListener("click", () => inspectDevice(button.dataset.inspect));
    });
    view.querySelectorAll("[data-chart-device]").forEach((button) => {
      button.addEventListener("click", async () => {
        state.deviceId = button.dataset.chartDevice;
        if (state.deviceId) localStorage.setItem(DEVICE_KEY, state.deviceId);
        if (isPower) {
          await renderRoute();
          document.querySelector("#power-telemetry")?.scrollIntoView();
          return;
        }
        renderDeviceSelect();
        const sub = view.querySelector("#chart-sub");
        if (sub) sub.textContent = `${state.deviceId} · 最近 ${CHART_LIMIT} 条遥测`;
        const events = view.querySelector("#event-list");
        if (events) events.innerHTML = empty("加载中…");
        if (pollTimer) clearInterval(pollTimer);
        startEventStream(view);
        loadTelemetry(view, { silent: false });
      });
    });

    view.querySelectorAll("[data-action-id]").forEach((button) => {
      button.addEventListener("click", () => {
        const action = quickActions.find((item) => item.id === button.dataset.actionId);
        if (action) applyQuickAction(action, view);
      });
    });

    const chartRefresh = view.querySelector("#chart-refresh");
    if (chartRefresh) {
      chartRefresh.addEventListener("click", () => loadTelemetry(view, { silent: false }));
    }
    view.querySelector("#chart-field")?.addEventListener("change", () => loadTelemetry(view, { silent: false }));
    view.querySelector("#chart-window")?.addEventListener("change", () => loadTelemetry(view, { silent: false }));

    bindChat(view, switchInChat);
    startEventStream(view);
    if (currentDevice) {
      loadTelemetry(view, { silent: false });
      chartTimer = setInterval(() => {
        if (!document.body.contains(view) || !document.querySelector("#telemetry-chart")) {
          clearInterval(chartTimer);
          chartTimer = null;
          return;
        }
        // 后台标签页跳过本轮：不做无意义的轮询，切回前台后最迟 5 s 内自动补一次。
        if (document.hidden) return;
        loadTelemetry(view, { silent: true });
      }, 5000);
      // 从后台切回前台时立刻补一次，不必等下一个 5 s 周期。
      chartVisibleHandler = () => {
        if (!document.hidden && view.isConnected) loadTelemetry(view, { silent: true });
      };
      document.addEventListener("visibilitychange", chartVisibleHandler);
    }
  }

  function applyQuickAction(action, view) {
    if (action.kind === "navigate" && typeof action.to === "string" && action.to.startsWith("/")) {
      navigate(action.to);
      return;
    }
    const input = view.querySelector("#chat-input");
    const kind = view.querySelector("#prompt-kind");
    if (action.kind === "promptTask" && typeof action.promptTask === "string") {
      if (kind) {
        kind.value = action.promptTask;
        kind.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (input) input.focus();
      toast(`已选择提示词任务 ${action.promptTask}`, "success");
      return;
    }
    if (action.kind === "chat" || action.kind === "command") {
      if (input) {
        input.value = action.prompt || "";
        input.focus();
        input.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
      toast("已填入对话输入框", "success");
      return;
    }
    toast("该快捷动作暂不支持", "warn");
  }

  function localPowerSummary(data) {
    const bank = data.reported?.inventory;
    const label = data.scene.label;
    if (!bank || data.status !== "online" || !data.lastSeenAt || Date.now() - data.lastSeenAt > 5000) {
      return label + " 暂无有效的实时遥测，请检查节点连接。";
    }
    const units = bank.units.map(u => u.label + " #" + u.key + (u.on ? " " + u.watts + " W" : " 已断电（0 W）"));
    return [
      "本地遥测 · " + label,
      "总功率 " + bank.totalPowerW + " W，限额 " + bank.limit + " W，建议新增负载不超过 " + bank.available + " W。",
      units.join("、"),
      bank.decision ? "最近处置：" + bank.decision : ""
    ].filter(Boolean).join("\n");
  }

  function bindChat(view, switchInChat) {
    const log = view.querySelector("#chat-log");
    const input = view.querySelector("#chat-input");
    const send = view.querySelector("#chat-send");
    const kind = view.querySelector("#prompt-kind");
    if (!log || !input || !send || !kind) return;
    if (!state.sessionId) state.sessionId = `console-${Date.now().toString(36)}`;
    state.promptKind = "none";

    kind.addEventListener("change", () => {
      state.promptKind = kind.value;
    });

    const add = (role, text, extraClass = "") => {
      log.querySelector(".chat-placeholder")?.remove();
      const node = document.createElement("div");
      node.className = `msg ${role} ${extraClass}`.trim();
      node.textContent = text;
      log.appendChild(node);
      log.scrollTop = log.scrollHeight;
      return node;
    };

    const modelState = api("/config").then(data => {
      const agent = data.config?.models?.agent;
      if (!agent || !["deepseek","zhipu","custom-cloud"].includes(agent.provider) || data.modelCredentialReady) return false;
      const notice = add("tool", (agent.model || agent.provider) + " 尚未配置密钥。" + (switchInChat ? "可先问“当前功率是多少”或使用本地控制。" : ""));
      const link = document.createElement("a");
      link.href = "/workspace/settings";
      link.textContent = " 配置模型";
      notice.append(link);
      return true;
    }).catch(() => false);

    const run = async () => {
      if (send.disabled) return;
      const message = input.value.trim();
      if (!message && ["none","power-switch"].includes(state.promptKind)) return;
      input.value = "";
      send.disabled = true;
      send.textContent = "回复中…";
      const controller = new AbortController();
      state.chatController = controller;
      let ended = false;
      add("user", message || `[${state.promptKind}]`);
      let assistant = null;
      const ensureAssistant = () => {
        if (!assistant || assistant.dataset.done === "1") {
          assistant = add("agent", "");
          assistant.dataset.done = "0";
        }
        return assistant;
      };
      try {
        if (state.promptKind === "none" && /创建|新建|新增|添加|增加/.test(message) && /模型|节点|场景|宿舍|教室|充电区|额定功率|\d\s*(?:k?w|千瓦|瓦)/i.test(message) && !/不要|取消|如何|怎么|[?？]/.test(message)) {
          const kind = /模型|额定功率|\d\s*(?:k?w|千瓦|瓦)/i.test(message) ? "model" : "scene";
          add("agent", "请在弹窗中核对草稿，确认后才会创建。");
          openCreation(kind,message);
          return;
        }
        if (switchInChat && (state.promptKind === "power-switch" ||
          (state.promptKind === "none" && /断电|断开|接电|通电|打开|关闭|关掉|开启|上电|停用|恢复供电|切断|停掉|关灯|开灯|(?:^|帮我|请|把)(?:开|关)/.test(message) && !/[？?]|为什么|如何|怎么|能否|是否|吗/.test(message)))) {
          await switchInChat(message, add);
          return;
        }
        if (await modelState) {
          if (switchInChat && state.promptKind === "none" && /功率|用电|负载|设备|状态|余量|超限|限电/.test(message)) {
            const current = await api("/dorm-power?deviceId=" + encodeURIComponent(state.deviceId || "dorm-301"));
            add("agent", localPowerSummary(current));
          } else add("tool","请先在设置中配置模型密钥，保存并重启后即可使用云端问答。");
          return;
        }
        const payload =
          state.promptKind === "none"
            ? {
                sessionId: state.sessionId,
                message,
                ...(state.productId ? { productId: state.productId } : {}),
              }
            : {
                promptTask: state.promptKind,
                tools: "none",
                ...(message ? { message } : {}),
                ...(state.productId ? { productId: state.productId } : {}),
              };
        const res = await fetch(`${API}/chat`, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (res.status === 401) return goLogin();
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new ApiError(res.status, body.code || `HTTP_${res.status}`, body.message);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index = buffer.indexOf("\n\n");
          while (index >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const eventName = (frame.match(/^event: (.+)$/m) || [])[1] || "message";
            const dataLine = (frame.match(/^data: (.+)$/m) || [])[1];
            if (dataLine) {
              let event = null;
              try {
                event = JSON.parse(dataLine);
              } catch {
                event = null;
              }
              if (event) {
                if (event.kind === "delta") ensureAssistant().textContent += event.text;
                else if (event.kind === "tool_start") add("tool", `▸ ${event.toolName}`);
                else if (event.kind === "tool_result") add("tool", `✓ ${event.toolName}${event.toolOutput?.isError ? "（失败）" : ""}`);
                else if (event.kind === "error") add("tool", `✕ ${event.errorCode || "ERROR"} ${event.text || ""}`);
                else if (event.kind === "done") {
                  ended = true;
                  if (assistant) assistant.dataset.done = "1";
                }
              }
            }
            index = buffer.indexOf("\n\n");
          }
        }
        if (!ended) add("tool", "✕ 对话连接提前中断，请重试。");
      } catch (error) {
        if (!controller.signal.aborted) add("tool", `✕ ${error instanceof ApiError ? error.code : "ERROR"} ${error.message}`);
      } finally {
        if (assistant) assistant.dataset.done = "1";
        if (state.chatController === controller) state.chatController = null;
        send.disabled = false;
        send.textContent = "发送";
        log.scrollTop = log.scrollHeight;
      }
    };

    send.addEventListener("click", run);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        run();
      }
    });
  }

  function stopEventStream() {
    if (state.eventsSse) {
      state.eventsSse.close();
      state.eventsSse = null;
    }
  }

  function eventRowHtml(event) {
    const type = event.type || "event";
    const tone = type === "alarm" || type === "error" ? type : "";
    return `<div class="event"><span class="time">${esc(fmtClock(event.occurredAt || event.createdAt))}</span><span class="type ${tone}">${esc(type)}</span><span class="mono muted">${esc(short(JSON.stringify(event.detail || {}), 90))}</span></div>`;
  }

  async function startEventStream(view) {
    stopEventStream();
    const list = view.querySelector("#event-list");
    if (!list || !state.productId || !state.deviceId) {
      if (list) list.innerHTML = empty("没有可观察的设备。");
      return;
    }
    const productId = state.productId;
    const deviceId = state.deviceId;
    const buffer = [];
    let cursor = 0;
    let stopped = false;
    let attempts = 0;
    let source = null;
    let flushTimer = null;
    let retryTimer = null;
    const controller = new AbortController();
    state.eventsSse = {
      close() {
        stopped = true;
        controller.abort();
        source?.close();
        clearTimeout(flushTimer);
        clearTimeout(retryTimer);
      },
    };

    const render = () => {
      if (stopped || !document.body.contains(list)) return;
      if (buffer.length === 0) {
        list.innerHTML = empty("暂时没有事件。");
        return;
      }
      const html = buffer
        .slice(0, 50)
        .map((event) => eventRowHtml(event))
        .join("");
      if (list.innerHTML !== html) list.innerHTML = html;
    };
    const schedule = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        render();
      }, 120);
    };
    const add = (event) => {
      const id = Number(event?.id);
      if (stopped || !Number.isSafeInteger(id) || id <= cursor) return;
      cursor = id;
      buffer.unshift(event);
      if (buffer.length > 50) buffer.pop();
      schedule();
    };

    try {
      const raw = await api(
        `/products/${encodeURIComponent(productId)}/devices/${encodeURIComponent(deviceId)}/events?limit=20`,
        { signal: controller.signal },
      );
      const seed = Array.isArray(raw) ? raw : raw.items || raw.events || [];
      for (const event of [...seed].sort((a, b) => Number(a.id) - Number(b.id))) add(event);
      render();
    } catch {
      // 首屏失败不阻塞 SSE；后续事件仍可能到达
    }
    if (stopped || !document.body.contains(list)) return;

    const fallback = (reason) => {
      if (stopped) return;
      stopEventStream();
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      const sub = list.closest(".panel")?.querySelector(".panel-head .sub");
      if (sub) sub.textContent = `轮询 3 秒（${reason}）`;
      startEventPoll(view);
    };

    const connect = () => {
      if (stopped) return;
      if (typeof EventSource !== "function") {
        fallback("浏览器不支持 SSE");
        return;
      }
      const params = new URLSearchParams({ productId, deviceId });
      if (cursor > 0) params.set("since", String(cursor));
      try {
        source = new EventSource(`${API}/device-events/stream?${params.toString()}`);
      } catch {
        fallback("SSE 连接失败");
        return;
      }
      source.addEventListener("ready", (event) => {
        try {
          const data = JSON.parse(event.data);
          if (Number.isFinite(Number(data.cursor)) && Number(data.cursor) > cursor) {
            cursor = Number(data.cursor);
          }
        } catch {
          /* ignore malformed ready frame */
        }
      });
      source.addEventListener("device_event", (event) => {
        try {
          add(JSON.parse(event.data));
        } catch {
          /* ignore malformed event frame */
        }
      });
      source.onerror = () => {
        source.close();
        if (stopped) return;
        if (attempts < 3) {
          attempts += 1;
          retryTimer = setTimeout(connect, attempts * 1000);
        } else {
          fallback("SSE 重连失败");
        }
      };
    };
    connect();
  }

  function startEventPoll(view) {
    const list = view.querySelector("#event-list");
    if (!list || !state.productId || !state.deviceId) {
      if (list) list.innerHTML = empty("没有可观察的设备。");
      return;
    }
    const { deviceId, productId } = state;
    const controller = new AbortController();
    state.eventsSse = { close: () => controller.abort() };
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const raw = await api(
          `/products/${encodeURIComponent(productId)}/devices/${encodeURIComponent(deviceId)}/events?limit=12`,
          { signal: controller.signal },
        );
        const events = Array.isArray(raw) ? raw : raw.items || [];
        if (controller.signal.aborted || !list.isConnected) return;
        if (events.length === 0) {
          list.innerHTML = empty("暂时没有事件。");
          return;
        }
        list.innerHTML = events.slice(0, 12).map((event) => eventRowHtml(event)).join("");
      } catch (error) {
        if (!controller.signal.aborted && list.isConnected) list.innerHTML = errorBox(error);
      } finally {
        loading = false;
      }
    };
    load();
    pollTimer = setInterval(load, 3000);
  }

  async function inspectDevice(deviceId) {
    try {
      const data = await api(
        `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(deviceId)}/inspect`,
      );
      showModal(`设备 ${deviceId}`, `<pre class="json">${esc(JSON.stringify(data, null, 2))}</pre>`, "GET …/inspect");
    } catch (error) {
      showModal(`设备 ${deviceId}`, errorBox(error));
    }
  }

  // ------------------------------------------------------------------ 遥测图表（手写 SVG）

  function numericValue(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }

  function extractTelemetry(raw, preferredField = "", windowMs = 0) {
    const events = Array.isArray(raw) ? raw : asArray(raw.items);
    const rows = [];
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (event.type && event.type !== "telemetry") continue;
      const detail = objectValue(event.detail);
      const values = objectValue(detail.values);
      const payload = objectValue(detail.payload);
      const source = Object.keys(values).length > 0 ? values : Object.keys(payload).length > 0 ? payload : detail;
      for (const [key, candidate] of Object.entries(source)) {
        const numeric = numericValue(candidate);
        if (numeric === null) continue;
        const time = Number(event.occurredAt ?? detail.ts ?? event.createdAt ?? Date.now());
        rows.push({ t: Number.isFinite(time) ? time : Date.now(), v: numeric, field: key });
      }
    }
    const available = Array.from(new Set(rows.map((row) => row.field)));
    const chosen =
      preferredField && available.includes(preferredField)
        ? preferredField
        : available.includes("totalPowerW") ? "totalPowerW" : available.includes("temp")
          ? "temp"
          : (available[0] ?? null);
    let samples = rows
      .filter((row) => row.field === chosen)
      .sort((a, b) => a.t - b.t);
    if (windowMs > 0) {
      const cutoff = Date.now() - windowMs;
      samples = samples.filter((sample) => sample.t >= cutoff);
    }
    return { samples: samples.slice(-CHART_LIMIT), field: chosen, available };
  }

  function niceStep(range, target) {
    if (!(range > 0)) return 1;
    const rough = range / Math.max(1, target);
    const power = 10 ** Math.floor(Math.log10(rough));
    const normalized = rough / power;
    const factor = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
    return factor * power;
  }

  function svgLineChart(samples, field, deviceId) {
    const width = 760;
    const height = 260;
    const pad = { left: 56, right: 18, top: 18, bottom: 36 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;
    const values = samples.map((sample) => sample.v);
    const times = samples.map((sample) => sample.t);
    let minValue = Math.min(...values);
    let maxValue = Math.max(...values);
    if (!Number.isFinite(minValue) || !Number.isFinite(maxValue)) return "";
    if (minValue === maxValue) {
      const padValue = Math.abs(minValue) * 0.1 || 1;
      minValue -= padValue;
      maxValue += padValue;
    }
    const valuePad = (maxValue - minValue) * 0.12;
    let yMin = minValue - valuePad;
    let yMax = maxValue + valuePad;
    const step = niceStep(yMax - yMin, 4);
    yMin = Math.floor(yMin / step) * step;
    yMax = Math.ceil(yMax / step) * step;
    if (yMax === yMin) yMax = yMin + step;

    const minTime = Math.min(...times);
    const maxTime = Math.max(...times);
    const span = Math.max(1, maxTime - minTime);
    const xOf = (time) =>
      pad.left + ((time - (minTime - span * 0.04)) / (span * 1.08)) * innerW;
    const yOf = (value) => pad.top + innerH - ((value - yMin) / (yMax - yMin)) * innerH;

    const yTicks = [];
    for (let value = yMin; value <= yMax + step * 0.5; value += step) {
      yTicks.push(Math.abs(value) < step / 1000 ? 0 : value);
    }
    const pointCoords = samples.map((sample) => ({
      x: xOf(sample.t),
      y: yOf(sample.v),
      sample,
    }));
    const linePath = pointCoords
      .map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
      .join(" ");
    const areaPath = `${linePath} L${pointCoords.at(-1).x.toFixed(2)},${(pad.top + innerH).toFixed(2)} L${pointCoords[0].x.toFixed(2)},${(pad.top + innerH).toFixed(2)} Z`;

    const yGrid = yTicks
      .map((value) => {
        const y = yOf(value);
        return `<line class="chart-grid" x1="${pad.left}" y1="${y.toFixed(2)}" x2="${width - pad.right}" y2="${y.toFixed(2)}"></line>
          <text class="chart-axis-text" x="${pad.left - 8}" y="${(y + 4).toFixed(2)}" text-anchor="end">${esc(fmtNumber(value))}</text>`;
      })
      .join("");

    const timeSpan = maxTime - minTime;
    const timeFormat = timeSpan > 6 * 3600_000 ? "datetime" : "clock";
    const xTickCount = 5;
    const xTicks = [];
    for (let i = 0; i < xTickCount; i += 1) {
      const time = minTime + (timeSpan * i) / (xTickCount - 1 || 1);
      const date = new Date(time);
      const label =
        timeFormat === "datetime"
          ? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
          : `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
      const x = xOf(time);
      xTicks.push(`<line class="chart-grid" x1="${x.toFixed(2)}" y1="${pad.top}" x2="${x.toFixed(2)}" y2="${(pad.top + innerH).toFixed(2)}"></line>
        <text class="chart-axis-text" x="${x.toFixed(2)}" y="${height - 12}" text-anchor="middle">${esc(label)}</text>`);
    }

    const points = pointCoords
      .map(
        (point, index) =>
          `<circle class="chart-point" data-point-index="${index}" cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}" r="3"><title>${esc(`${fmtZoned(point.sample.t)} · ${field} = ${fmtNumber(point.sample.v)}`)}</title></circle>`,
      )
      .join("");

    const average = values.reduce((sum, value) => sum + value, 0) / values.length;
    const latest = samples.at(-1);

    return `<div class="chart-legend">
        <span class="chart-field"><span class="legend-dot"></span>${esc(field)}</span>
        <span class="muted">最新 <strong class="mono">${esc(fmtNumber(latest.v))}</strong></span>
        <span class="muted">最小 ${esc(fmtNumber(Math.min(...values)))}</span>
        <span class="muted">平均 ${esc(fmtNumber(average))}</span>
        <span class="muted">最大 ${esc(fmtNumber(Math.max(...values)))}</span>
        <span class="muted">${samples.length} 点 · ${esc(deviceId || "")}</span>
      </div>
      <div class="chart-wrap">
        <svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${esc(`${field} 遥测折线图`)}">
          <defs>
            <linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="currentColor" stop-opacity="0.22"></stop>
              <stop offset="100%" stop-color="currentColor" stop-opacity="0.01"></stop>
            </linearGradient>
          </defs>
          ${yGrid}
          ${xTicks}
          <path class="chart-area" d="${areaPath}"></path>
          <path class="chart-line" d="${linePath}"></path>
          <line class="chart-crosshair" id="chart-crosshair" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerH}" style="display:none"></line>
          ${points}
        </svg>
        <div class="chart-tip" id="chart-tip" hidden></div>
      </div>`;
  }

  function bindChartHover(host, samples, field) {
    const svg = host.querySelector(".chart-svg");
    const tip = host.querySelector("#chart-tip");
    const crosshair = host.querySelector("#chart-crosshair");
    const points = Array.from(host.querySelectorAll(".chart-point"));
    if (!svg || !tip || !crosshair || points.length === 0) return;
    const width = 760;
    const height = 260;
    const pad = { left: 56, right: 18, top: 18, bottom: 36 };
    const innerH = height - pad.top - pad.bottom;
    const minValue = Math.min(...samples.map((sample) => sample.v));
    const maxValue = Math.max(...samples.map((sample) => sample.v));
    const times = samples.map((sample) => sample.t);
    const minTime = Math.min(...times);
    const maxTime = Math.max(...times);
    const span = Math.max(1, maxTime - minTime);
    const xOf = (time) => pad.left + ((time - (minTime - span * 0.04)) / (span * 1.08)) * (width - pad.left - pad.right);
    const yOf = (value) => {
      let yMin = minValue;
      let yMax = maxValue;
      if (yMin === yMax) {
        yMin -= 1;
        yMax += 1;
      }
      const valuePad = (yMax - yMin) * 0.12;
      yMin -= valuePad;
      yMax += valuePad;
      const step = niceStep(yMax - yMin, 4);
      yMin = Math.floor(yMin / step) * step;
      yMax = Math.ceil(yMax / step) * step;
      return pad.top + innerH - ((value - yMin) / (yMax - yMin)) * innerH;
    };

    const hide = () => {
      tip.hidden = true;
      crosshair.style.display = "none";
      points.forEach((point) => point.classList.remove("active"));
    };

    const move = (event) => {
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0) return;
      const svgX = ((event.clientX - rect.left) / rect.width) * width;
      let nearest = 0;
      let distance = Infinity;
      samples.forEach((sample, index) => {
        const dx = Math.abs(xOf(sample.t) - svgX);
        if (dx < distance) {
          distance = dx;
          nearest = index;
        }
      });
      const sample = samples[nearest];
      const x = xOf(sample.t);
      const y = yOf(sample.v);
      crosshair.setAttribute("x1", x.toFixed(2));
      crosshair.setAttribute("x2", x.toFixed(2));
      crosshair.style.display = "";
      points.forEach((point, index) => point.classList.toggle("active", index === nearest));
      tip.hidden = false;
      tip.innerHTML = `<strong>${esc(fmtNumber(sample.v))}</strong><span>${esc(field)}</span><span class="muted">${esc(fmtZoned(sample.t))}</span>`;
      const left = (x / width) * rect.width;
      const top = (y / height) * rect.height;
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    };

    svg.addEventListener("pointermove", move);
    svg.addEventListener("pointerleave", hide);
    svg.addEventListener("pointercancel", hide);
  }

  async function loadTelemetry(view, options = {}) {
    const host = view.querySelector("#telemetry-chart");
    if (!host || !state.productId || !state.deviceId) return;
    const { productId, deviceId } = state;
    const scope = JSON.stringify([productId, deviceId]);
    if (options.silent && host.dataset.pending === scope) return;
    const request = String(Number(host.dataset.request || 0) + 1);
    host.dataset.request = request;
    host.dataset.pending = scope;
    const current = () => host.isConnected && host.dataset.request === request &&
      state.productId === productId && state.deviceId === deviceId;
    try {
      const raw = await api(
        `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(state.deviceId)}/metrics?limit=${CHART_LIMIT}`,
      );
      if (!current()) return;
      const fieldSelect = view.querySelector("#chart-field");
      const windowSelect = view.querySelector("#chart-window");
      const windowMs = Number(windowSelect?.value || 0);
      const { samples, field, available } = extractTelemetry(raw, fieldSelect?.value || "", windowMs);
      if (fieldSelect) {
        const previous = fieldSelect.value;
        const fieldOptions = '<option value="">自动</option>' +
          available
            .map((name) => `<option value="${esc(name)}"${name === previous ? " selected" : ""}>${esc(name)}</option>`)
            .join("");
        const fields = JSON.stringify(available);
        if (fieldSelect.dataset.fields !== fields) {
          fieldSelect.innerHTML = fieldOptions;
          fieldSelect.dataset.fields = fields;
          if (available.includes(previous)) fieldSelect.value = previous;
        }
      }
      const sub = view.querySelector("#chart-sub");
      const windowLabel =
        windowMs === 300000 ? "近 5 分钟" : windowMs === 3600000 ? "近 1 小时" : windowMs === 86400000 ? "近 24 小时" : "全部";
      if (sub)
        sub.textContent =
          `${state.deviceId} · ${field || "—"} · ${windowLabel} · ${samples.length} 点` +
          (options.silent ? ` · 更新 ${fmtZoned(Date.now())}` : "");
      if (samples.length === 0) {
        delete host.dataset.chartMarkup;
        host.innerHTML = richEmpty(
          "该窗口内没有遥测数据",
          "设备上报 temp（或任意数值字段）后，这里会自动出现折线；可换字段或时间窗，或点“刷新图表”。",
        );
        return;
      }
      const html = svgLineChart(samples, field || "value", deviceId);
      if (options.silent && host.dataset.chartMarkup === html) return;
      host.dataset.chartMarkup = html;
      host.innerHTML = html;
      bindChartHover(host, samples, field || "value");
    } catch (error) {
      if (current() && !options.silent) {
        delete host.dataset.chartMarkup;
        host.innerHTML = errorBox(error);
      }
    } finally {
      if (host.dataset.request === request) delete host.dataset.pending;
    }
  }

  // ------------------------------------------------------------------ 模型与设备

  function watchSimulatedUnits(container, modelId) {
    container.onclick = event => {
      const button = event.target.closest("[data-monitor-node]");
      if (!button) return;
      state.productId = "dorm-power";
      state.deviceId = button.dataset.monitorNode;
      state.sessionId = null;
      localStorage.setItem(PRODUCT_KEY,state.productId);
      localStorage.setItem(DEVICE_KEY,state.deviceId);
      navigate("/workspace/monitoring");
    };
    async function refresh() {
      if (!container.isConnected) return;
      try {
        const {devices} = await api("/products/dorm-power/devices");
        const rows = [];
        for (const node of devices) {
          const inventory = node.reportedState?.inventory;
          if (!Array.isArray(inventory?.units)) continue;
          for (const unit of inventory.units) {
            if (unit.modelId !== modelId) continue;
            const online = node.status === "online";
            rows.push(`<tr><td>${esc(inventory.sceneLabel || inventory.scene || node.id)} · #${esc(unit.key)}</td>
              <td>${online ? unit.on ? "已接电" : "已断电" : "节点离线"}</td>
              <td>${online ? esc(unit.watts) : "—"} / ${esc(unit.rated)} W</td>
              <td><button class="ghost" data-monitor-node="${esc(node.id)}">查看监控</button></td></tr>`);
          }
        }
        const html = rows.length ? `<table><thead><tr><th>场景与编号</th><th>供电状态</th><th>实时 / 额定功率</th><th>操作</th></tr></thead><tbody>${rows.join("")}</tbody></table>` : empty("等待从模拟面板接入设备");
        if (container.dataset.last !== html) {
          container.innerHTML = html;
          container.dataset.last = html;
        }
      } catch {
        container.textContent = "暂时无法读取场景，请检查用电模拟服务。";
        delete container.dataset.last;
      }
      if (container.isConnected) setTimeout(refresh, 2000);
    }
    refresh();
  }

  async function renderDevices(view) {
    const products = await loadProducts(view);
    if (!view.isConnected) return;
    const devices = await loadDevices(view);
    if (!view.isConnected) return;
    renderProductSelect();
    if (!state.productId) {
      view.innerHTML = panel(
        "模型与设备",
        "",
        richEmpty(
          "还没有设备模型",
          "先创建设备模型，再注册设备或通过 MQTT 遥测自动接入。",
          '<a class="primary btn" href="/workspace/create">创建设备模型</a>',
        ),
      );
      return;
    }
    const product = products.find((item) => item.id === state.productId) || {};
    const isPower = product.id === "dorm-power";
    if (isPower) {
      document.querySelector("#page-title").textContent = "设备模型与场景节点";
      document.querySelector("#page-sub").textContent = "多场景用电安全与限电自治系统";
    }
    const lifecycle = { developing: "开发中", published: "已发布", archived: "已归档" };
    const description = product.description || (isPower ? "定义各场景节点上报的功率、超限事件和供电控制命令" : "");
    const commands = Object.keys(objectValue(product.deviceSpec).commands || {});
    view.innerHTML = `
      ${panel(
        "设备模型",
        `当前版本 v${product.version ?? "—"} · ${esc(lifecycle[product.lifecycleStatus] || product.lifecycleStatus || "开发中")}${description ? " · " + esc(description) : ""}`,
        `<div class="row product-pills">${products
          .map(
            (item) =>
              `<a href="/workspace/devices" data-product="${esc(item.id)}" class="pill${item.id === state.productId ? " ok" : ""}" style="cursor:pointer">${esc(modelName(item))}</a>`,
          )
          .join("")}</div>
        ${product.metadata?.powerSimulation ? `<div class="notice">已加入模拟用电器库 · ${esc(product.metadata.powerSimulation.rated)} W · ${product.metadata.powerSimulation.allowShedding ? "允许超限自动断电" : "保障供电"}。在模拟面板选择场景和该用电器，点击“接入设备”。在“用电监测与控制节点”下查看实时功率及处置记录。</div>` : ""}
        <div class="toolbar">
          <button class="primary" id="create-model-chat">AI 创建设备模型</button>
          <button class="ghost" id="product-edit">编辑模型</button>
          <button class="ghost" id="product-publish">发布版本</button>
          <button class="ghost" id="product-versions">版本历史</button>
          <button class="ghost danger" id="product-delete">删除模型</button>
        </div>`,
      )}
      ${product.metadata?.powerSimulation ? panel("场景中的模拟用电器","选择“查看监控”可操作设备并查看限电记录。",'<div id="simulated-units">正在读取场景…</div>') : ""}
      ${product.metadata?.powerSimulation && !devices.length ? "" : panel(
        isPower ? "场景节点" : "接入设备",
        isPower ? `已接入 ${devices.length} 个监测节点。各节点下的用电器可在“实时监控”中查看和控制。` : `当前模型已接入 ${devices.length} 台设备`,
        devices.length === 0
          ? richEmpty(
              "该模型下还没有设备",
              "设备可通过 MQTT 遥测自动注册；注册后可改期望状态、打标签、下发命令。",
            )
          : `<div class="table-scroll" tabindex="0" role="region" aria-label="模型与设备"><table><thead><tr><th>${isPower ? "场景 / 节点编号" : "设备"}</th><th>状态</th><th>最近上报</th><th>期望状态</th><th>操作</th></tr></thead><tbody>${devices
              .map(
                (device) => `<tr>
                  <td>${isPower && nodeLabel(device.id) !== device.id ? `<strong>${esc(nodeLabel(device.id))}</strong><br>` : ""}<span class="mono">${esc(device.id)}</span></td>
                  <td><span data-power-device-status="${esc(device.id)}" class="pill ${device.status === "online" ? "ok" : "warn"}">${esc(deviceStatusLabel(device.status))}</span></td>
                  <td class="muted" data-power-last-seen="absolute">${esc(fmtTime(device.lastSeenAt))}</td>
                  <td class="mono muted">${esc(short(JSON.stringify(device.desiredState || {}), 40))}</td>
                  <td class="row table-actions"><button class="ghost" data-inspect="${esc(device.id)}">详情</button><button class="ghost" data-desired="${esc(device.id)}">期望状态</button><button class="ghost" data-tags="${esc(device.id)}">标签</button></td>
                </tr>`,
              )
              .join("")}</tbody></table></div>`,
        { flush: true, actions: (isPower ? '<button class="primary" id="create-scene-chat">＋ 创建场景节点</button>' : '') + '<button class="ghost" id="batch-tags">批量打标</button>' },
      )}
      ${product.metadata?.powerSimulation && !devices.length ? "" : panel(
        isPower ? "节点命令" : "下发命令",
        commands.length > 0 ? "通过 MQTT 发送命令并等待设备回执" : "该模型未定义命令",
        commands.length === 0
          ? empty("DeviceSpec.commands 为空。")
          : `<div class="form">
              <label class="field"><span>${isPower ? "场景节点" : "设备"}</span><select id="cmd-device">${devices.map((device) => `<option value="${esc(device.id)}"${device.id === state.deviceId ? " selected" : ""}>${esc(nodeLabel(device.id))}</option>`).join("") || '<option value="">暂无设备</option>'}</select></label>
              <label class="field"><span>命令</span><select id="cmd-name">${commands.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("")}</select></label>
              <label class="field"><span>参数（JSON）</span><textarea id="cmd-input">{}</textarea></label>
              <div class="row"><button class="primary" id="cmd-send"${devices.length ? "" : " disabled"}>下发并等待回执</button><span class="muted" id="cmd-result" role="status"></span></div>
            </div>`,
      )}`;

    const simulated = view.querySelector("#simulated-units");
    if (simulated) watchSimulatedUnits(simulated, product.id);
    view.querySelectorAll("[data-product]").forEach((node) => {
      node.addEventListener("click", (event) => {
        event.preventDefault();
        state.productId = node.dataset.product;
        state.deviceId = null;
        localStorage.setItem(PRODUCT_KEY, state.productId);
        state.sessionId = null;
        renderRoute();
      });
    });
    view.querySelectorAll("[data-inspect]").forEach((button) => {
      button.addEventListener("click", () => inspectDevice(button.dataset.inspect));
    });
    view.querySelectorAll("[data-desired]").forEach((button) => {
      const device = devices.find((item) => item.id === button.dataset.desired);
      if (device) button.addEventListener("click", () => editDesiredState(device));
    });
    view.querySelectorAll("[data-tags]").forEach((button) => {
      const device = devices.find((item) => item.id === button.dataset.tags);
      if (device) button.addEventListener("click", () => editDeviceTags(device));
    });
    const batchButton = view.querySelector("#batch-tags");
    if (batchButton) {
      batchButton.addEventListener("click", () => batchTagDevices(devices));
      if (state.productId === "dorm-power") {
        const refreshStatus = async () => {
          if (!batchButton.isConnected) return;
          try {
            const data = await api("/products/dorm-power/devices");
            if (batchButton.isConnected) updatePowerDeviceStatuses(view, data.devices || data.items || []);
          } catch {
            // Retain the last shown status until the next successful request.
          }
          if (batchButton.isConnected) setTimeout(refreshStatus, 1000);
        };
        setTimeout(refreshStatus, 1000);
      }
    }
    view.querySelector("#create-model-chat").onclick = () => openCreation("model");
    view.querySelector("#create-scene-chat")?.addEventListener("click", () => openCreation("scene"));
    view.querySelector("#product-edit").addEventListener("click", () => editProduct(product));
    view.querySelector("#product-publish").addEventListener("click", () => publishProduct(product));
    view.querySelector("#product-versions").addEventListener("click", () => showProductVersions(product));
    view.querySelector("#product-delete").addEventListener("click", () => deleteProduct(product));

    const send = view.querySelector("#cmd-send");
    if (send) {
      send.addEventListener("click", async () => {
        const result = view.querySelector("#cmd-result");
        result.textContent = "下发中…";
        send.disabled = true;
        try {
          let input;
          try {
            input = JSON.parse(view.querySelector("#cmd-input").value || "{}");
          } catch {
            throw new ApiError(400, "INVALID_JSON", "参数不是合法 JSON");
          }
          const response = await api(
            `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(view.querySelector("#cmd-device").value)}/commands`,
            {
              method: "POST",
              body: { id: view.querySelector("#cmd-name").value, input },
            },
          );
          const label = commandStatusLabels[response.status] || response.status || "已收到回执";
          const detail = response.error
            ? (typeof response.error === "string" ? response.error : JSON.stringify(response.error))
            : "";
          result.textContent = [label, response.requestId, detail].filter(Boolean).join(" · ");
          toast(label, response.ok ? "success" : "error");
        } catch (error) {
          errorNodeSafe(result, error, "下发失败");
          failToast(error);
        } finally {
          send.disabled = false;
        }
      });
    }
  }

  function errorNodeSafe(node, error, prefix) {
    if (!node) return;
    node.innerHTML = `${prefix ? `<span class="muted">${esc(prefix)}</span> ` : ""}<span class="badge-code">${esc(error instanceof ApiError ? error.code : "UNEXPECTED_ERROR")}</span> ${esc(error.message || String(error))}`;
  }

  async function editProduct(product) {
    const root = openModal({
      title: `编辑模型 · ${product.id}`,
      sub: "修改模型名称和描述，不改变节点编号",
      width: 640,
      body: `<form class="form" id="product-edit-form">
        <label class="field"><span>模型 ID（不可修改）</span><input value="${esc(product.id)}" disabled /></label>
        <label class="field"><span>名称</span><input id="pe-name" value="${esc(modelName(product))}" maxlength="200" autofocus /></label>
        <label class="field"><span>描述</span><textarea id="pe-description" rows="3">${esc(product.description || "")}</textarea></label>
        <div id="pe-error"></div>
        <div class="row form-actions"><button class="primary" type="submit">保存</button><button class="ghost" type="button" data-modal-close>取消</button></div>
      </form>`,
    });
    const form = root.querySelector("#product-edit-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = root.querySelector("#pe-error");
      errorNode.innerHTML = "";
      const name = root.querySelector("#pe-name").value.trim();
      const description = root.querySelector("#pe-description").value;
      if (!name) {
        errorNode.innerHTML = errorBox(new ApiError(400, "CLIENT_VALIDATION_FAILED", "名称不能为空"));
        failToast(new ApiError(400, "CLIENT_VALIDATION_FAILED", "名称不能为空"));
        return;
      }
      const submit = form.querySelector("button[type=submit]");
      submit.disabled = true;
      submit.textContent = "保存中…";
      try {
        await api(`/products/${encodeURIComponent(product.id)}`, {
          method: "PATCH",
          body: { name, description },
        });
        toast(`模型已更新：${name}`, "success");
        closeModal();
        await loadProducts();
        renderRoute();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
        submit.disabled = false;
        submit.textContent = "保存";
      }
    });
  }

  async function publishProduct(product) {
    const root = openModal({
      title: `发布版本 · ${product.id}`,
      sub: "POST /api/products/:id/publish · version + 1 并写 product_versions 快照",
      width: 620,
      body: `<form class="form" id="publish-form">
        <div class="notice">当前版本 <strong class="mono">v${esc(product.version ?? "—")}</strong>。发布后版本号 +1，生命周期变为 published。</div>
        <label class="field"><span>发布备注（可选）</span><input id="publish-note" maxlength="500" placeholder="例如：首次发布 / 修复遥测字段" /></label>
        <div id="publish-error"></div>
        <div class="row form-actions"><button class="primary" type="submit">确认发布</button><button class="ghost" type="button" data-modal-close>取消</button></div>
      </form>`,
    });
    const form = root.querySelector("#publish-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = root.querySelector("#publish-error");
      errorNode.innerHTML = "";
      const note = root.querySelector("#publish-note").value.trim();
      const submit = form.querySelector("button[type=submit]");
      submit.disabled = true;
      submit.textContent = "发布中…";
      try {
        const result = await api(`/products/${encodeURIComponent(product.id)}/publish`, {
          method: "POST",
          body: { note },
        });
        const version = result?.version ?? result?.product?.version ?? "?";
        toast(`已发布 v${version}`, "success");
        closeModal();
        await loadProducts();
        renderRoute();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
        submit.disabled = false;
        submit.textContent = "确认发布";
      }
    });
  }

  async function showProductVersions(product) {
    const root = openModal({
      title: `版本历史 · ${product.id}`,
      sub: "GET /api/products/:id/versions",
      width: 760,
      body: `<div id="versions-body"><div class="empty"><span class="spinner"></span> 加载中…</div></div>`,
      footer: '<button class="ghost" data-modal-close>关闭</button>',
    });
    const body = root.querySelector("#versions-body");
    try {
      const data = await api(`/products/${encodeURIComponent(product.id)}/versions`);
      const items = asArray(data?.items || data?.versions);
      if (items.length === 0) {
        body.innerHTML = richEmpty(
          "还没有历史版本",
          `当前版本 v${product.version ?? "—"}；发布后 product_versions 会写入快照。`,
        );
        return;
      }
      body.innerHTML = `<div class="table-scroll" tabindex="0" role="region" aria-label="产品版本"><table><thead><tr><th>版本</th><th>备注</th><th>发布时间</th><th>快照</th></tr></thead><tbody>${items
        .map(
          (item) => `<tr>
            <td class="mono">v${esc(item.version ?? item.id ?? "—")}</td>
            <td>${esc(item.note || "—")}</td>
            <td class="muted">${esc(fmtTime(item.createdAt))}</td>
            <td><button class="ghost" data-version-snapshot="${esc(JSON.stringify(item))}">查看</button></td>
          </tr>`,
        )
        .join("")}</tbody></table></div>`;
      body.querySelectorAll("[data-version-snapshot]").forEach((button) => {
        button.addEventListener("click", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(button.dataset.versionSnapshot);
          } catch {
            parsed = button.dataset.versionSnapshot;
          }
          showModal("版本快照", `<pre class="json">${esc(JSON.stringify(parsed, null, 2))}</pre>`);
        });
      });
    } catch (error) {
      body.innerHTML = `${errorBox(error)}<div class="form-hint">可稍后重试。</div>`;
    }
  }

  async function deleteProduct(product) {
    const ok = await confirmAction({
      title: "删除模型",
      message: `将删除模型「${modelName(product)}」及其设备、事件、命令、标签（事务级联），不可恢复。`,
      detail: `DELETE /api/products/${product.id}`,
      confirmText: "删除模型",
      requireText: product.id,
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/products/${encodeURIComponent(product.id)}`, { method: "DELETE" });
      toast(`模型已删除：${product.id}`, "success");
      if (state.productId === product.id) {
        state.productId = null;
        state.deviceId = null;
        localStorage.removeItem(PRODUCT_KEY);
      }
      await loadProducts();
      renderRoute();
    } catch (error) {
      failToast(error);
    }
  }

  async function editDesiredState(device) {
    const initial = JSON.stringify(device.desiredState || {}, null, 2);
    const root = openModal({
      title: `期望状态 · ${device.id}`,
      sub: "PATCH /api/products/:id/devices/:deviceId（继承处理器 405 时自动降级 PUT …/state/desired）",
      width: 720,
      body: `<form class="form" id="desired-form">
        <div class="notice">期望状态只写影子，不主动下发命令。JSON 必须是对象。</div>
        <label class="field"><span>desiredState（JSON）</span><textarea id="desired-json" class="json-editor" data-path="desiredState" rows="10" spellcheck="false">${esc(initial)}</textarea></label>
        <div id="desired-error"></div>
        <div class="row form-actions"><button class="primary" type="submit">保存期望状态</button><button class="ghost" type="button" data-modal-close>取消</button></div>
      </form>`,
    });
    const form = root.querySelector("#desired-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = root.querySelector("#desired-error");
      errorNode.innerHTML = "";
      const textarea = root.querySelector("#desired-json");
      let stateValue;
      try {
        stateValue = JSON.parse(textarea.value || "{}");
      } catch (error) {
        const issue = {
          code: "INVALID_JSON",
          path: "desiredState",
          message: `期望状态不是合法 JSON：${error.message}`,
          position: Number((/position (\d+)/i.exec(error.message) || [])[1]) || undefined,
        };
        errorNode.innerHTML = errorBox(new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]));
        toast("INVALID_JSON: 期望状态不是合法 JSON", "error");
        locateField(issue.path, undefined, issue.position);
        return;
      }
      if (typeof stateValue !== "object" || stateValue === null || Array.isArray(stateValue)) {
        const issue = { code: "DESIRED_STATE_NOT_OBJECT", path: "desiredState", message: "期望状态必须是 JSON 对象" };
        errorNode.innerHTML = errorBox(new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]));
        toast("DESIRED_STATE_NOT_OBJECT: 期望状态必须是 JSON 对象", "error");
        locateField("desiredState");
        return;
      }
      const submit = form.querySelector("button[type=submit]");
      submit.disabled = true;
      submit.textContent = "保存中…";
      try {
        let mode = "PATCH";
        try {
          await api(
            `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(device.id)}`,
            { method: "PATCH", body: { desiredState: stateValue } },
          );
        } catch (error) {
          if (error instanceof ApiError && error.status === 405) {
            mode = "PUT";
            await api(
              `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(device.id)}/state/desired`,
              { method: "PUT", body: stateValue },
            );
          } else {
            throw error;
          }
        }
        toast(`期望状态已更新（${mode}）`, "success");
        closeModal();
        await loadDevices();
        renderRoute();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
        submit.disabled = false;
        submit.textContent = "保存期望状态";
      }
    });
  }

  async function editDeviceTags(device) {
    const root = openModal({
      title: `设备标签 · ${device.id}`,
      sub: "GET / POST /api/products/:id/devices/:deviceId/tags",
      width: 680,
      body: `<div class="form">
        <div class="field"><span>当前标签（服务端返回 tagId）</span><div id="tag-current" class="chips"><span class="muted">加载中…</span></div></div>
        <label class="field"><span>新增标签（逗号或空格分隔，最多 20 个）</span><input id="tag-input" placeholder="floor1, sensor" autofocus /></label>
        <div class="form-hint">标签名 1–64 字符；重复标签会被服务端去重。</div>
        <div id="tag-error"></div>
        <div class="row form-actions"><button class="primary" id="tag-save">保存标签</button><button class="ghost" data-modal-close>关闭</button></div>
      </div>`,
    });
    const current = root.querySelector("#tag-current");
    const renderTags = (tagIds) => {
      const items = asArray(tagIds);
      current.innerHTML = items.length
        ? items.map((tag) => `<span class="chip mono">${esc(tag)}</span>`).join("")
        : '<span class="muted">暂无标签</span>';
    };
    try {
      const data = await api(
        `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(device.id)}/tags`,
      );
      renderTags(data.tagIds || []);
    } catch (error) {
      current.innerHTML = `<span class="badge-code">${esc(error instanceof ApiError ? error.code : "ERROR")}</span> ${esc(error.message)}`;
    }
    root.querySelector("#tag-save").addEventListener("click", async () => {
      const errorNode = root.querySelector("#tag-error");
      errorNode.innerHTML = "";
      const tags = root
        .querySelector("#tag-input")
        .value.split(/[,，\s]+/)
        .map((tag) => tag.trim())
        .filter(Boolean);
      if (tags.length === 0) {
        const issue = { code: "TAGS_REQUIRED", path: "tags", message: "至少填写一个标签" };
        errorNode.innerHTML = errorBox(new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]));
        toast("TAGS_REQUIRED: 至少填写一个标签", "error");
        return;
      }
      const button = root.querySelector("#tag-save");
      button.disabled = true;
      button.textContent = "保存中…";
      try {
        const result = await api(
          `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(device.id)}/tags`,
          { method: "POST", body: { tags } },
        );
        renderTags(result.tagIds || []);
        root.querySelector("#tag-input").value = "";
        toast(`已打标 ${result.added ?? tags.length} 个（当前 ${result.count ?? "?"} 个）`, "success");
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
      } finally {
        button.disabled = false;
        button.textContent = "保存标签";
      }
    });
  }

  async function postBatchTags(deviceIds, tags) {
    try {
      const result = await api(
        `/products/${encodeURIComponent(state.productId)}/devices/batch-tags`,
        { method: "POST", body: { deviceIds, tags } },
      );
      return { mode: "batch", result };
    } catch (error) {
      // 继承的 resources 处理器把 /devices/batch-tags 当成 :deviceId 匹配并返回 405；
      // 不改后端的前提下逐台降级到单设备标签接口，语义仍是"批量打标"。
      if (!(error instanceof ApiError) || error.status !== 405) throw error;
      let added = 0;
      for (const deviceId of deviceIds) {
        const result = await api(
          `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(deviceId)}/tags`,
          { method: "POST", body: { tags } },
        );
        added += Number(result?.added) || 0;
      }
      return { mode: "per-device", result: { added, deviceIds, tags } };
    }
  }

  async function batchTagDevices(devices) {
    if (!devices.length) {
      toast("该模型下没有设备", "warn");
      return;
    }
    const root = openModal({
      title: "批量打标",
      sub: "POST /api/products/:id/devices/batch-tags（405 时逐台降级 /devices/:deviceId/tags）",
      width: 720,
      body: `<div class="form">
        <div class="field"><span>选择设备</span><div class="check-list">${devices
          .map(
            (device) =>
              `<label class="check"><input type="checkbox" value="${esc(device.id)}" ${device.id === state.deviceId ? "checked" : ""} /> <span class="mono">${esc(device.id)}</span> <span class="muted">${esc(device.status)}</span></label>`,
          )
          .join("")}</div></div>
        <label class="field"><span>标签（逗号或空格分隔，最多 20 个）</span><input id="batch-tags-input" placeholder="floor1, batch-a" autofocus /></label>
        <div id="batch-tags-error"></div>
        <div class="row form-actions"><button class="primary" id="batch-tags-save">批量打标</button><button class="ghost" data-modal-close>取消</button></div>
      </div>`,
    });
    root.querySelector("#batch-tags-save").addEventListener("click", async () => {
      const errorNode = root.querySelector("#batch-tags-error");
      errorNode.innerHTML = "";
      const deviceIds = Array.from(root.querySelectorAll(".check-list input:checked")).map(
        (input) => input.value,
      );
      const tags = root
        .querySelector("#batch-tags-input")
        .value.split(/[,，\s]+/)
        .map((tag) => tag.trim())
        .filter(Boolean);
      if (deviceIds.length === 0 || tags.length === 0) {
        const issue = {
          code: "BATCH_TAG_INPUT_INVALID",
          path: "deviceIds",
          message: "至少选择一台设备并填写一个标签",
        };
        errorNode.innerHTML = errorBox(new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]));
        toast("BATCH_TAG_INPUT_INVALID: 至少选择一台设备并填写一个标签", "error");
        return;
      }
      const button = root.querySelector("#batch-tags-save");
      button.disabled = true;
      button.textContent = "提交中…";
      try {
        const outcome = await postBatchTags(deviceIds, tags);
        const added = outcome.result?.added ?? "?";
        toast(
          outcome.mode === "batch"
            ? `批量打标完成：新增 ${added} 条关联`
            : `批量打标完成：逐台降级，新增 ${added} 条关联`,
          "success",
        );
        closeModal();
        renderRoute();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
        button.disabled = false;
        button.textContent = "批量打标";
      }
    });
  }

  // ------------------------------------------------------------------ 创建设备模型

  async function streamPromptTask(kind, message, onEvent) {
    const res = await fetch(`${API}/chat`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ promptTask: kind, tools: "none", ...(message ? { message } : {}) }),
    });
    if (res.status === 401) {
      goLogin();
      throw new ApiError(401, "UNAUTHORIZED", "登录已失效");
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(
        res.status,
        body.code || `HTTP_${res.status}`,
        body.message || res.statusText,
      );
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const dataLine = (frame.match(/^data: (.+)$/m) || [])[1];
        if (dataLine) {
          let event = null;
          try {
            event = JSON.parse(dataLine);
          } catch {
            event = null;
          }
          if (event) onEvent(event);
        }
        index = buffer.indexOf("\n\n");
      }
    }
  }

  function extractJsonObject(text) {
    const cleaned = String(text || "").replace(/```(?:json)?/gi, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function slugifyProductId(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
      .slice(0, 64);
  }

  function renderSpecIssues(node, issues) {
    if (issues.length === 0) {
      node.innerHTML = '<div class="notice">DeviceSpec 校验通过。</div>';
      return;
    }
    node.innerHTML = `<div class="error-box"><div><strong>${issues.length} 条校验错误</strong></div><ul>${issues
      .map(
        (issue) =>
          `<li><span class="badge-code">${esc(issue.path || "<root>")}</span> ${esc(issue.message || "")}</li>`,
      )
      .join("")}</ul></div>`;
  }

  function mountDeviceOnboarding(view) {
    const host = view.querySelector("#onboarding");
    const form = host.querySelector("form");
    const picker = host.querySelector("#onboarding-device");
    const summary = host.querySelector("#onboarding-summary");
    const feedback = host.querySelector("[data-onboarding-feedback]");
    let items = [];
    const field = (name) => form.elements.namedItem(name);
    function fill(item, draft = item?.draft) {
      const power = draft?.power;
      const editing = item?.status === "pending";
      form.hidden = !item;
      field("draftFields").disabled = !editing;
      host.querySelector("[data-onboarding-actions]").hidden = !editing;
      field("powerFields").hidden = !item?.modelId;
      for (const name of ["notes", "photo"]) field(name).value = "";
      field("name").value = draft?.name || "";
      field("spec").value = JSON.stringify(draft?.deviceSpec || { name: item?.modelId || item?.productId || "", properties: {}, commands: {} }, null, 2);
      for (const name of ["identity", "protocol", "rated"]) field(name).value = draft?.evidence[name] || "";
      field("kind").value = power?.kind || "";
      field("watts").value = power?.rated ?? "";
      field("priority").value = power?.priority ?? "1";
      field("protection").value = power?.protection || "essential";
      field("marker").value = power?.marker || "";
      field("shedding").checked = false;
      for (const name of ["notes", "photo"]) field(name).closest("label").hidden = !editing;
      field("generate").hidden = !editing;
      field("status").value = ({ pending: "待审核", approved: "已批准", rejected: "已驳回" })[item?.status] || "";
      summary.textContent = !item ? "等待新设备通过 MQTT 上报。" : Object.keys(item.observed).length
        ? `最近发现 ${fmtTime(item.lastSeenAt)} · 上报 ${Object.entries(item.observed).map(([key, value]) => `${key}=${value}`).join("、")}`
        : `最近发现 ${fmtTime(item.lastSeenAt)}`;
    }
    async function refresh(selected = picker.value) {
      ({ items } = await api("/device-onboarding"));
      picker.innerHTML = items.length ? items.map((item) => `<option value="${esc(item.id)}">${esc(item.modelId || item.productId)} · ${esc(item.deviceId)} · ${{ pending: "待审核", approved: "已批准", rejected: "已驳回" }[item.status]}</option>`).join("") : '<option value="">暂无接入记录</option>';
      if (items.some((item) => item.id === selected)) picker.value = selected;
      picker.disabled = !items.length;
      fill(items.find((item) => item.id === picker.value));
    }
    function readDraft(item) {
      return {
        name: field("name").value,
        deviceSpec: JSON.parse(field("spec").value),
        evidence: Object.fromEntries(["identity", "protocol", "rated"].map((name) => [name, field(name).value])),
        power: item.modelId && field("watts").value ? {
          kind: field("kind").value,
          rated: field("watts").valueAsNumber,
          priority: Number(field("priority").value),
          protection: field("protection").value,
          marker: field("marker").value,
        } : null,
      };
    }
    function showError(error) {
      const messages = {
        ONBOARDING_EVIDENCE_REQUIRED: "请填写型号和协议的资料来源。",
        ONBOARDING_RATING_EVIDENCE_REQUIRED: "用电设备发布前需要额定功率和对应资料来源。",
        ONBOARDING_SHEDDING_APPROVAL_REQUIRED: "请确认已审核自动停用权限，或将设备设为保障供电。",
        ONBOARDING_PRIORITY_MISMATCH: "保障供电应选择基础或优先保障，可自动停用应选择可调或优先切除。",
        ONBOARDING_MODEL_JSON_REQUIRED: "模型没有返回接入草稿。可手填，或在设置中配置真实模型后重试。",
        ONBOARDING_MODEL_FAILED: "模型调用失败，可手填后继续审核。",
        ONBOARDING_SOURCE_REQUIRED: "请先粘贴资料或选择铭牌照片。",
        ONBOARDING_MODEL_EXISTS: "该型号已由其他审核记录发布。",
      };
      const issues = error.issues?.map((issue) => `${issue.path} · ${issue.message}`).join("；");
      feedback.textContent = issues || messages[error.code] || error.message;
    }
    picker.addEventListener("change", () => {
      feedback.textContent = "";
      fill(items.find((item) => item.id === picker.value));
    });
    view.querySelector("#onboarding-refresh").addEventListener("click", () => refresh().catch(showError));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const item = items.find((entry) => entry.id === picker.value);
      const action = event.submitter?.value;
      if (item?.status !== "pending" || !action) return;
      const buttons = [...form.querySelectorAll("button")];
      for (const button of buttons) button.disabled = true;
      picker.disabled = true;
      feedback.textContent = action === "generate" ? "正在根据提供的资料生成草稿…" : "正在保存…";
      try {
        const body = { id: item.id, action };
        if (action === "generate") {
          body.notes = field("notes").value;
          const photo = field("photo").files[0];
          if (photo) {
            if (!["image/jpeg", "image/png"].includes(photo.type) || photo.size > 2_097_152) throw new Error("请选择不超过 2 MB 的 JPG 或 PNG 照片。");
            const encoded = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(",")[1]);
              reader.onerror = () => reject(new Error("铭牌照片读取失败"));
              reader.readAsDataURL(photo);
            });
            body.image = { mediaType: photo.type, data: encoded };
          }
        } else if (action !== "reject") {
          body.draft = readDraft(item);
          body.allowShedding = field("shedding").checked;
        }
        const result = await api("/device-onboarding", { method: "POST", body });
        if (action === "generate" || action === "save") {
          if (action === "save") item.draft = result.draft;
          fill(item, result.draft);
          feedback.textContent = action === "generate" ? "草稿已生成，请逐项核对后保存或批准。" : "草稿已保存，等待审核。";
        } else {
          await refresh(item.id);
          feedback.textContent = action === "reject" ? "已驳回。" : item.modelId ? `已发布用电知识 ${result.knowledgeVersion}。` : "已创建设备模型并登记设备。";
        }
      } catch (error) {
        showError(error);
      } finally {
        picker.disabled = !items.length;
        for (const button of buttons) button.disabled = false;
      }
    });
    refresh().catch(showError);
  }

  async function renderCreate(view) {
    const sample = {
      name: "demo-sensor",
      properties: { temp: { type: "float", description: "温度" } },
      commands: {
        read_temp: { parameters: {} },
        set_mode: { parameters: { mode: { type: "string", required: true } } },
      },
    };
    view.innerHTML = panel(
      "设备发现与接入审核",
      "核对 MQTT 自动发现的设备，审核接入规格和用电知识",
      `<div id="onboarding" class="stack">
        <label class="field"><span>发现记录</span><select id="onboarding-device" disabled><option>加载中…</option></select></label>
        <p id="onboarding-summary" class="muted"></p>
        <form class="form" hidden>
          <output name="status" class="muted"></output>
          <label class="field"><span>设备资料，可粘贴说明书片段和来源</span><textarea name="notes" rows="3" maxlength="6000"></textarea></label>
          <label class="field"><span>铭牌照片（可选，JPG 或 PNG）</span><input name="photo" type="file" accept="image/jpeg,image/png"></label>
          <button class="ghost" type="submit" name="generate" value="generate">用 AI 生成接入草稿</button>
          <fieldset name="draftFields" class="onboarding-fields form">
            <legend>接入规格与证据</legend>
            <label class="field"><span>设备或模型名称</span><input name="name" maxlength="120"></label>
            <label class="field"><span>DeviceSpec（JSON）</span><textarea name="spec" rows="7" spellcheck="false"></textarea></label>
            <div class="grid-2">
              <label class="field"><span>型号来源</span><input name="identity" maxlength="1500"></label>
              <label class="field"><span>上报与控制协议来源</span><input name="protocol" maxlength="1500"></label>
            </div>
            <fieldset name="powerFields" class="onboarding-fields form" hidden>
              <legend>用电知识</legend>
              <div class="grid-2">
                <label class="field"><span>设备类别</span><input name="kind" maxlength="80"></label>
                <label class="field"><span>额定功率（W）</span><input name="watts" type="number" min="1" max="100000" step="1"></label>
                <label class="field"><span>额定功率来源</span><input name="rated" maxlength="1500"></label>
                <label class="field"><span>供电优先级</span><select name="priority"><option value="0">基础保障</option><option value="1">优先保障</option><option value="2">可调</option><option value="3">优先切除</option></select></label>
                <label class="field"><span>自动限电策略</span><select name="protection"><option value="essential">保障供电</option><option value="interruptible">可自动停用</option></select></label>
                <label class="field"><span>场景识别标记</span><select name="marker"><option value="">通用设备</option><option value="dorm-301">301 宿舍</option><option value="classroom-201">201 教室</option><option value="charging-01">校园充电区</option></select></label>
              </div>
              <label><input type="checkbox" name="shedding"> 我已审核并确认该型号允许自动停用</label>
            </fieldset>
          </fieldset>
          <div class="row" data-onboarding-actions>
            <button class="ghost" type="submit" value="save">保存草稿</button>
            <button class="primary" type="submit" value="approve">批准接入</button>
            <button class="ghost" type="submit" value="reject" formnovalidate>驳回</button>
          </div>
        </form>
        <p aria-live="polite" data-onboarding-feedback></p>
      </div>`,
      { actions: '<button class="ghost" type="button" id="onboarding-refresh">刷新发现记录</button>' },
    ) + panel(
      "创建设备模型",
      "id 会进入 MQTT 主题，只允许字母、数字、下划线与连字符",
      `<form class="form" id="create-form">
        <div class="ai-box">
          <label class="field"><span>用一句话描述设备（可选：AI 生成 DeviceSpec）</span><textarea id="create-ai-prompt" rows="3" placeholder="例如：创建智能空调，额定功率 1500 W，供电优先级可调"></textarea></label>
          <div class="row"><button type="button" class="ghost" id="create-ai">AI 生成 DeviceSpec</button><span class="muted" id="create-ai-status">写明额定功率可生成模拟用电器草稿</span></div>
          <pre class="json" id="create-ai-output" hidden></pre>
        </div>
        <label class="field"><span>模型 ID</span><input name="id" placeholder="demo-sensor" required /></label>
        <label class="field"><span>名称</span><input name="name" placeholder="演示传感器" /></label>
        <label class="field"><span>描述</span><input name="description" placeholder="可选" /></label>
        ${simulationFields}
        <label class="field"><span>DeviceSpec（JSON）</span><textarea name="deviceSpec" id="create-spec" spellcheck="false" rows="14">${esc(JSON.stringify(sample, null, 2))}</textarea></label>
        <div id="create-issues"></div>
        <div id="create-error"></div>
        <div class="row"><button class="primary" type="submit">保存</button><button type="button" class="ghost" id="create-validate">校验 DeviceSpec</button><span class="muted">保存前会先做服务端校验；错误按字段路径列出</span></div>
      </form>`,
    );
    mountDeviceOnboarding(view);
    const form = view.querySelector("#create-form");
    const simulation = bindSimulation(form);
    const specInput = view.querySelector("#create-spec");
    const issuesNode = view.querySelector("#create-issues");
    const aiButton = view.querySelector("#create-ai");
    const aiStatus = view.querySelector("#create-ai-status");
    const aiOutput = view.querySelector("#create-ai-output");

    const parseSpec = () => {
      try {
        return { spec: JSON.parse(String(specInput.value || "{}")), error: null };
      } catch {
        return { spec: null, error: new ApiError(400, "INVALID_JSON", "DeviceSpec 不是合法 JSON") };
      }
    };

    const validateSpec = async (quiet = false) => {
      issuesNode.innerHTML = "";
      const parsed = parseSpec();
      if (!parsed.spec) {
        issuesNode.innerHTML = errorBox(parsed.error);
        if (!quiet) toast("INVALID_JSON: DeviceSpec 不是合法 JSON", "error");
        return { ok: false, issues: [] };
      }
      try {
        const result = await api("/products/validate", {
          method: "POST",
          body: { deviceSpec: parsed.spec },
        });
        const issues = Array.isArray(result.issues) ? result.issues : [];
        renderSpecIssues(issuesNode, result.ok ? [] : issues);
        if (!quiet) toast(result.ok ? "DeviceSpec 校验通过" : `发现 ${issues.length} 条校验错误`, result.ok ? "success" : "error");
        return result;
      } catch (error) {
        // 旧网关或尚未接线时降级为“语法检查”，不把创建流程卡死
        if (error.status === 404 || error.status === 405 || error.status === 501) {
          issuesNode.innerHTML =
            '<div class="notice">服务端校验接口未接线；当前只做了 JSON 语法检查。</div>';
          if (!quiet) toast("JSON 语法有效（服务端校验未接线）", "success");
          return { ok: true, issues: [] };
        }
        throw error;
      }
    };

    aiButton.addEventListener("click", async () => {
      const prompt = view.querySelector("#create-ai-prompt").value.trim();
      if (!prompt) {
        toast("先写一句设备描述，再让 AI 生成", "error");
        return;
      }
      aiButton.disabled = true;
      aiStatus.textContent = "生成中…";
      aiOutput.hidden = false;
      aiOutput.textContent = "";
      let text = "";
      try {
        if (/额定功率|\d\s*(?:k?w|千瓦|瓦)/i.test(prompt)) {
          const {draft,source} = await api("/dorm-power/creation-preview",{method:"POST",body:{kind:"model",question:prompt}});
          form.elements.namedItem("id").value = draft.id;
          form.elements.namedItem("name").value = draft.name;
          simulation.fill(draft.simulation);
          specInput.value = JSON.stringify(draft.deviceSpec,null,2);
          aiOutput.hidden = true;
          aiStatus.textContent = (source==="model"?"AI 草稿":"本地模板草稿") + "已生成，请核对功率、优先级和断电权限。";
          await validateSpec(true);
          return;
        }
        simulation.fill(null);
        await streamPromptTask("device.modeling", prompt, (event) => {
          if (event.kind === "delta" && typeof event.text === "string") {
            text += event.text;
            aiOutput.textContent = text;
            aiOutput.scrollTop = aiOutput.scrollHeight;
          } else if (event.kind === "error") {
            throw new ApiError(
              400,
              event.errorCode || "PROMPT_TASK_FAILED",
              event.text || "提示词任务失败",
            );
          }
        });
        const generated = extractJsonObject(text);
        if (!generated) {
          aiStatus.textContent = "模型没有返回 JSON；请换真实模型，或直接手填 DeviceSpec";
          aiOutput.hidden = false;
          aiOutput.textContent = text || "（模型没有输出）";
          toast("modeling_failed: 模型没有返回 JSON", "error");
          return;
        }
        const name = typeof generated.name === "string" ? generated.name : "";
        const id = slugifyProductId(name) || `device-${Date.now().toString(36)}`;
        form.querySelector('[name="id"]').value = id;
        form.querySelector('[name="name"]').value = name || id;
        form.querySelector('[name="deviceSpec"]').value = JSON.stringify(generated, null, 2);
        aiStatus.textContent = "已生成 DeviceSpec，点击“校验 DeviceSpec”确认";
        toast("DeviceSpec 已生成", "success");
        await validateSpec(true);
      } catch (error) {
        aiStatus.textContent =
          error instanceof ApiError ? `${error.code}: ${error.message}` : String(error);
        failToast(error);
      } finally {
        aiButton.disabled = false;
      }
    });

    view.querySelector("#create-validate").addEventListener("click", async () => {
      try {
        await validateSpec();
      } catch (error) {
        issuesNode.innerHTML = errorBox(error);
        failToast(error);
      }
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = view.querySelector("#create-error");
      errorNode.innerHTML = "";
      const parsed = parseSpec();
      if (!parsed.spec) {
        errorNode.innerHTML = errorBox(parsed.error);
        toast("INVALID_JSON: DeviceSpec 不是合法 JSON", "error");
        return;
      }
      const submit = form.querySelector("button[type=submit]");
      submit.disabled = true;
      try {
        const check = await validateSpec(true);
        if (check && check.ok === false) {
          errorNode.innerHTML =
            '<div class="notice">先修正上面的 DeviceSpec 校验错误，再保存。</div>';
          toast("DeviceSpec 未通过校验，已阻止保存", "error");
          submit.disabled = false;
          return;
        }
        const data = new FormData(form);
        await api("/products", {
          method: "POST",
          body: {
            id: data.get("id"),
            name: data.get("name") || data.get("id"),
            description: data.get("description") || "",
            deviceSpec: parsed.spec,
            metadata: simulation.metadata(),
          },
        });
        toast("模型已创建", "success");
        await loadProducts();
        state.productId = String(data.get("id"));
        state.deviceId = null;
        localStorage.setItem(PRODUCT_KEY, state.productId);
        localStorage.removeItem(DEVICE_KEY);
        navigate("/workspace/devices");
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
        submit.disabled = false;
      }
    });
  }

  // ------------------------------------------------------------------ 工具

  async function saveConfigPatch(patch) {
    return api("/config", { method: "PUT", body: patch });
  }

  function restartRequiredNotice(result) {
    return `<div class="notice"><strong>已写入 config.json。</strong> ${result?.restartRequired ? "重启网关后生效；当前运行期仍使用旧配置。" : ""} 切换模型平台时请重新配置密钥。</div>`;
  }

  function bindToolWhitelist(all, toggles, configured) {
    const available = new Set(toggles.map((toggle) => toggle.value));
    const hidden = configured.filter((name) => !available.has(name));
    for (const toggle of toggles) {
      toggle.addEventListener("change", () => {
        all.checked = false;
      });
    }
    all.addEventListener("change", () => {
      for (const toggle of toggles) toggle.checked = all.checked;
    });
    return () => {
      const selected = toggles.filter((toggle) => toggle.checked).map((toggle) => toggle.value);
      return all.checked ? [] : [...hidden, ...selected];
    };
  }

  async function renderTools(view) {
    const [data, configData] = await Promise.all([
      api("/tool-catalog"),
      api("/config").catch(() => null),
    ]);
    const tools = data.tools || [];
    const configured = Array.isArray(configData?.config?.permissions?.tools)
      ? configData.config.permissions.tools
      : [];
    const allAllowed = configured.length === 0;
    if (tools.length === 0) {
      view.innerHTML = panel(
        "工具与技能",
        "",
        richEmpty("当前作用域没有装配任何工具", "检查设备作用域与 permissions.tools 白名单。"),
      );
      return;
    }
    const groups = {};
    for (const tool of tools) {
      const group = tool.group || "other";
      (groups[group] ||= []).push(tool);
    }
    view.innerHTML = panel(
      "工具与技能",
      `真实装配 ${data.count ?? tools.length} 个工具 · ${Object.keys(groups).length} 个分组 · 白名单空 = 全部允许`,
      `<div class="row tools-toolbar">
        <label class="check"><input type="checkbox" id="tools-all"${allAllowed ? " checked" : ""} /> 全部允许（空白名单）</label>
        <button type="button" class="primary" id="tools-save">保存工具白名单</button>
        <span class="muted">保存后写入 config.json，重启网关生效</span>
      </div>
      <div id="tools-status"></div>
      <div class="table-scroll" tabindex="0" role="region" aria-label="工具目录"><table><thead><tr><th>允许</th><th>工具</th><th>分组</th><th>审批</th><th>说明</th></tr></thead><tbody>${tools
        .map(
          (tool) => `<tr><td><input type="checkbox" class="tool-toggle" name="tool" value="${esc(tool.name)}"${allAllowed || configured.includes(tool.name) ? " checked" : ""} /></td><td class="mono">${esc(tool.name)}</td><td>${esc(tool.group || "other")}</td><td>${esc(tool.approval || "never")}</td><td class="muted">${esc(short(tool.description, 110))}</td></tr>`,
        )
        .join("")}</tbody></table></div>
      <div class="notice">技能开关：当前运行时按 <span class="mono">.agents/skills/*/SKILL.md</span> 的 <span class="mono">requires</span> 裁剪，控制台暂未提供持久化技能开关（不做假开关）。</div>`,
    );
    const all = view.querySelector("#tools-all");
    const toggles = Array.from(view.querySelectorAll(".tool-toggle"));
    const statusNode = view.querySelector("#tools-status");
    const readWhitelist = bindToolWhitelist(all, toggles, configured);
    const save = view.querySelector("#tools-save");
    save.addEventListener("click", async () => {
      const selected = readWhitelist();
      if (!all.checked && selected.length === 0) {
        toast("至少选择一个工具，或明确选择「全部允许」", "error");
        return;
      }
      save.disabled = true;
      try {
        const result = await saveConfigPatch({ permissions: { tools: selected } });
        statusNode.innerHTML = restartRequiredNotice(result);
        toast("工具白名单已保存", "success");
      } catch (error) {
        statusNode.innerHTML = errorBox(error);
        failToast(error);
      } finally {
        save.disabled = false;
      }
    });
  }

  // ------------------------------------------------------------------ 工作流

  const WORKFLOW_NODE_TYPES = ["action", "switch", "join", "agent", "decision", "end"];
  const WORKFLOW_NODE_LABELS = {
    action: "动作",
    switch: "分支",
    join: "汇合",
    agent: "Agent",
    decision: "决策",
    end: "结束",
  };

  function defaultWorkflowNode(type, id) {
    switch (type) {
      case "switch":
        return {
          id,
          type: "switch",
          cases: [
            {
              port: "hot",
              conditions: [{ path: "payload.temp", op: "gt", value: 40 }],
            },
          ],
          defaultPort: "cool",
        };
      case "join":
        return { id, type: "join", mode: "all" };
      case "agent":
        return { id, type: "agent", agent: { instruction: "根据事件内容决定下一步动作。" } };
      case "decision":
        return {
          id,
          type: "decision",
          decision: { question: "是否继续执行？", choices: { yes: "继续", no: "停止" } },
        };
      case "end":
        return { id, type: "end" };
      default:
        return { id, type: "action", action: SAMPLE_ACTION };
    }
  }

  function bindWorkflowCanvas(root) {
    const canvas = root.querySelector("#wf-canvas");
    const textarea = root.querySelector('[data-path="flow"]');
    const issuesNode = root.querySelector("#wf-canvas-issues");
    const editor = root.querySelector("#wf-node-editor");
    if (!canvas || !textarea || !issuesNode || !editor) return;

    const state = { flow: null, positions: {}, selectedId: null, dragging: null };
    const editorTitle = root.querySelector("#wf-node-title");
    const editorJson = root.querySelector("#wf-node-json");
    const applyNode = root.querySelector("#wf-node-apply");
    const deleteNode = root.querySelector("#wf-node-delete");

    const readFlow = () => {
      let parsed;
      try {
        parsed = JSON.parse(textarea.value || "{}");
      } catch (error) {
        throw new ApiError(400, "INVALID_FLOW", `flow 不是合法 JSON：${error.message}`);
      }
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps) || !Array.isArray(parsed.edges)) {
        throw new ApiError(400, "INVALID_FLOW", "flow 必须包含 steps 与 edges 两个数组");
      }
      return parsed;
    };
    const writeFlow = () => {
      textarea.value = JSON.stringify(state.flow, null, 2);
    };
    const nodeSummary = (node) => {
      if (!node || typeof node !== "object") return "";
      if (node.type === "action") {
        const action = node.action || {};
        return `${action.type || "action"}${action.command ? ` · ${action.command}` : ""}${action.message ? ` · ${short(action.message, 48)}` : ""}`;
      }
      if (node.type === "switch") return `${(node.cases || []).length} 个分支 · default ${node.defaultPort || "—"}`;
      if (node.type === "join") return `mode=${node.mode || "all"}`;
      if (node.type === "agent") return short((node.agent || {}).instruction || "", 52);
      if (node.type === "decision") return short((node.decision || {}).question || "", 52);
      return node.type;
    };

    const ensurePositions = () => {
      state.positions.trigger ||= { x: 40, y: 20 };
      const cols = 3;
      state.flow.steps.forEach((step, index) => {
        if (state.positions[step.id]) return;
        state.positions[step.id] = {
          x: 40 + (index % cols) * 250,
          y: 130 + Math.floor(index / cols) * 130,
        };
      });
      for (const id of Object.keys(state.positions)) {
        if (id !== "trigger" && !state.flow.steps.some((step) => step.id === id)) {
          delete state.positions[id];
        }
      }
    };

    const nodeCenter = (id) => {
      const position = state.positions[id];
      if (!position) return null;
      return { x: position.x + 100, y: position.y + 40 };
    };

    const renderEdges = () => {
      const svg = canvas.querySelector("svg.wf-edges");
      if (!svg || !state.flow) return;
      const width = Number.parseFloat(canvas.style.width || "900");
      const height = Number.parseFloat(canvas.style.height || "460");
      const paths = [];
      state.flow.edges.forEach((edge, index) => {
        const from = nodeCenter(edge.from);
        const to = nodeCenter(edge.to);
        if (!from || !to) return;
        const midY = (from.y + to.y) / 2;
        const d = `M ${from.x} ${from.y} C ${from.x} ${midY}, ${to.x} ${midY}, ${to.x} ${to.y}`;
        const label = edge.sourcePort ? `<text x="${(from.x + to.x) / 2}" y="${(midY - 4)}" class="wf-edge-label">${esc(edge.sourcePort)}</text>` : "";
        paths.push(
          `<path d="${d}" class="wf-edge" data-edge-index="${index}" marker-end="url(#wf-arrow)"></path>${label}`,
        );
      });
      svg.setAttribute("width", String(width));
      svg.setAttribute("height", String(height));
      svg.innerHTML = `<defs><marker id="wf-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="currentColor"></path></marker></defs>${paths.join("")}`;

      const edgeList = root.querySelector("#wf-edge-list");
      if (edgeList) {
        edgeList.innerHTML = state.flow.edges.length
          ? state.flow.edges
              .map(
                (edge, index) =>
                  `<div class="wf-edge-item"><span>${esc(edge.from)} → ${esc(edge.to)}${edge.sourcePort ? ` [${esc(edge.sourcePort)}]` : ""}</span><button type="button" class="mini danger" data-edge-delete="${index}">删除</button></div>`,
              )
              .join("")
          : '<span class="muted small">还没有连线</span>';
        edgeList.querySelectorAll("[data-edge-delete]").forEach((button) => {
          button.addEventListener("click", () => {
            state.flow.edges.splice(Number(button.dataset.edgeDelete), 1);
            writeFlow();
            render();
          });
        });
      }
    };

    const renderEdgeControls = () => {
      const from = root.querySelector("#wf-edge-from");
      const to = root.querySelector("#wf-edge-to");
      if (!from || !to) return;
      const options = ["trigger", ...state.flow.steps.map((step) => step.id)];
      const previousFrom = from.value;
      const previousTo = to.value;
      from.innerHTML = options
        .map((id) => `<option value="${esc(id)}"${id === previousFrom ? " selected" : ""}>${esc(id)}</option>`)
        .join("");
      to.innerHTML = state.flow.steps.length
        ? state.flow.steps
            .map((step) => `<option value="${esc(step.id)}"${step.id === previousTo ? " selected" : ""}>${esc(step.id)}</option>`)
            .join("")
        : '<option value="">（先添加节点）</option>';
    };

    const render = () => {
      if (!state.flow) return;
      ensurePositions();
      const width = Math.max(
        900,
        ...Object.values(state.positions).map((position) => position.x + 240),
      );
      const height = Math.max(
        460,
        ...Object.values(state.positions).map((position) => position.y + 150),
      );
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      const trigger = `<button type="button" aria-pressed="false" class="wf-node trigger" data-node-id="trigger" style="left:${state.positions.trigger.x}px;top:${state.positions.trigger.y}px"><span class="wf-node-head"><span class="wf-node-id">trigger</span><span class="wf-node-type">事件入口</span></span><span class="wf-node-summary">规则触发器（事件 / 遥测 / 上下线）</span></button>`;
      const steps = state.flow.steps
        .map((step) => {
          const position = state.positions[step.id];
          return `<button type="button" aria-pressed="false" class="wf-node type-${esc(step.type)}" data-node-id="${esc(step.id)}" style="left:${position.x}px;top:${position.y}px"><span class="wf-node-head"><span class="wf-node-id">${esc(step.id)}</span><span class="wf-node-type">${esc(WORKFLOW_NODE_LABELS[step.type] || step.type)}</span></span><span class="wf-node-summary">${esc(nodeSummary(step))}</span></button>`;
        })
        .join("");
      canvas.innerHTML = `<svg class="wf-edges" aria-hidden="true"></svg>${trigger}${steps}`;
      renderEdges();
      renderEdgeControls();
      canvas.querySelectorAll(".wf-node").forEach((node) => {
        node.addEventListener("click", () => {
          if (state.dragging?.moved) return;
          selectNode(node.dataset.nodeId);
        });
        node.addEventListener("pointerdown", (event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          const id = node.dataset.nodeId;
          const start = state.positions[id];
          if (!start) return;
          selectNode(id);
          node.setPointerCapture?.(event.pointerId);
          state.dragging = {
            id,
            startX: event.clientX,
            startY: event.clientY,
            originX: start.x,
            originY: start.y,
            moved: false,
          };
          const move = (moveEvent) => {
            const dragging = state.dragging;
            if (!dragging || dragging.id !== id || moveEvent.pointerId !== event.pointerId) return;
            const dx = moveEvent.clientX - dragging.startX;
            const dy = moveEvent.clientY - dragging.startY;
            if (Math.abs(dx) + Math.abs(dy) > 3) dragging.moved = true;
            const position = state.positions[id];
            position.x = Math.max(0, dragging.originX + dx);
            position.y = Math.max(0, dragging.originY + dy);
            node.style.left = `${position.x}px`;
            node.style.top = `${position.y}px`;
            renderEdges();
          };
          const stop = () => {
            node.removeEventListener("pointermove", move);
            node.removeEventListener("lostpointercapture", stop);
            if (state.dragging?.id === id) state.dragging = null;
          };
          node.addEventListener("pointermove", move);
          node.addEventListener("lostpointercapture", stop);
        });
      });
      if (state.selectedId) selectNode(state.selectedId);
      else {
        editor.hidden = true;
      }
    };

    const selectNode = (id) => {
      const step = state.flow.steps.find((item) => item.id === id);
      if (id !== "trigger" && !step) return;
      state.selectedId = id;
      canvas.querySelectorAll(".wf-node").forEach((node) => {
        const selected = node.dataset.nodeId === id;
        node.classList.toggle("selected", selected);
        node.setAttribute("aria-pressed", String(selected));
      });
      editor.hidden = false;
      if (id === "trigger") {
        editorTitle.textContent = "trigger（隐式起点）";
        editorJson.value = JSON.stringify({ id: "trigger", type: "trigger" }, null, 2);
        editorJson.disabled = true;
        applyNode.disabled = true;
        deleteNode.hidden = true;
        return;
      }
      editorTitle.textContent = `${id} · ${step.type}`;
      editorJson.value = JSON.stringify(step, null, 2);
      editorJson.disabled = false;
      applyNode.disabled = false;
      deleteNode.hidden = false;
    };

    const showIssues = (issues) => {
      const list = Array.isArray(issues) ? issues : [];
      issuesNode.innerHTML = list.length
        ? `<div class="error-box"><div><strong>${list.length} 条图校验问题</strong></div><ul>${list
            .map(
              (issue) =>
                `<li>${issue.nodeId ? `<button type="button" class="mini" data-issue-node="${esc(issue.nodeId)}">${esc(issue.nodeId)}</button> ` : ""}<span class="badge-code">${esc(issue.path || "<root>")}</span> ${esc(issue.message || "")}</li>`,
            )
            .join("")}</ul></div>`
        : '<div class="notice">图结构本地校验通过；保存时服务端还会做六条图校验。</div>';
      canvas.querySelectorAll(".wf-node").forEach((node) => {
        node.classList.toggle(
          "has-issue",
          list.some((issue) => issue.nodeId && issue.nodeId === node.dataset.nodeId),
        );
      });
      issuesNode.querySelectorAll("[data-issue-node]").forEach((button) => {
        button.addEventListener("click", () => selectNode(button.dataset.issueNode));
      });
    };

    const validateLocal = () => {
      const issues = [];
      const ids = new Set();
      if (state.flow.steps.length === 0) {
        issues.push({ code: "FLOW_EMPTY", path: "flow.steps", message: "至少需要一个节点" });
      }
      for (const step of state.flow.steps) {
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(String(step.id || ""))) {
          issues.push({ code: "INVALID_STEP_ID", path: "flow.steps", message: `非法节点 id：${step.id}`, nodeId: step.id });
        } else if (step.id === "trigger") {
          issues.push({ code: "RESERVED_STEP_ID", path: "flow.steps", message: "节点 id 不能是 trigger", nodeId: step.id });
        } else if (ids.has(step.id)) {
          issues.push({ code: "DUPLICATE_STEP_ID", path: "flow.steps", message: `节点 id 重复：${step.id}`, nodeId: step.id });
        }
        ids.add(step.id);
        if (!WORKFLOW_NODE_TYPES.includes(step.type)) {
          issues.push({ code: "INVALID_STEP_TYPE", path: "flow.steps", message: `未知节点类型：${step.type}`, nodeId: step.id });
        }
      }
      for (const [index, edge] of state.flow.edges.entries()) {
        if (edge.from !== "trigger" && !ids.has(edge.from)) {
          issues.push({ code: "EDGE_FROM_MISSING", path: `flow.edges[${index}].from`, message: `起点不存在：${edge.from}` });
        }
        if (!ids.has(edge.to)) {
          issues.push({ code: "EDGE_TO_MISSING", path: `flow.edges[${index}].to`, message: `终点不存在：${edge.to}` });
        }
        if (edge.from === edge.to) {
          issues.push({ code: "EDGE_SELF_LOOP", path: `flow.edges[${index}]`, message: "不允许自环", nodeId: edge.to });
        }
      }
      if (!state.flow.edges.some((edge) => edge.from === "trigger")) {
        issues.push({ code: "NO_TRIGGER_EDGE", path: "flow.edges", message: "至少需要一条从 trigger 出发的边" });
      }
      const adjacency = new Map();
      for (const step of state.flow.steps) adjacency.set(step.id, []);
      for (const edge of state.flow.edges) {
        if (edge.from !== "trigger" && adjacency.has(edge.from) && adjacency.has(edge.to)) {
          adjacency.get(edge.from).push(edge.to);
        }
      }
      const visiting = new Set();
      const visited = new Set();
      const walk = (id, trail) => {
        if (visiting.has(id)) {
          issues.push({
            code: "FLOW_CYCLE",
            path: "flow.edges",
            message: `图中有环：${[...trail, id].join(" → ")}`,
            nodeId: id,
          });
          return;
        }
        if (visited.has(id)) return;
        visiting.add(id);
        for (const next of adjacency.get(id) || []) walk(next, [...trail, id]);
        visiting.delete(id);
        visited.add(id);
      };
      for (const step of state.flow.steps) walk(step.id, []);
      return issues;
    };

    const reloadFromText = () => {
      try {
        state.flow = readFlow();
        ensurePositions();
        if (state.selectedId && !state.flow.steps.some((step) => step.id === state.selectedId)) {
          state.selectedId = null;
        }
        render();
        issuesNode.innerHTML = "";
      } catch (error) {
        issuesNode.innerHTML = errorBox(error);
      }
    };

    try {
      state.flow = readFlow();
    } catch (error) {
      issuesNode.innerHTML = errorBox(error);
      return;
    }
    ensurePositions();
    render();

    root.querySelector("#wf-add-node")?.addEventListener("click", () => {
      const type = root.querySelector("#wf-add-type")?.value || "action";
      let index = state.flow.steps.length + 1;
      while (state.flow.steps.some((step) => step.id === `step-${index}`)) index += 1;
      const node = defaultWorkflowNode(type, `step-${index}`);
      state.flow.steps.push(node);
      if (!state.flow.edges.some((edge) => edge.from === "trigger")) {
        state.flow.edges.push({ from: "trigger", to: node.id });
      }
      ensurePositions();
      state.selectedId = node.id;
      writeFlow();
      render();
    });
    root.querySelector("#wf-auto-layout")?.addEventListener("click", () => {
      state.positions = {};
      ensurePositions();
      render();
    });
    root.querySelector("#wf-canvas-reload")?.addEventListener("click", reloadFromText);
    root.querySelector("#wf-canvas-validate")?.addEventListener("click", () => showIssues(validateLocal()));
    root.querySelector("#wf-add-edge")?.addEventListener("click", () => {
      const from = root.querySelector("#wf-edge-from")?.value || "trigger";
      const to = root.querySelector("#wf-edge-to")?.value || "";
      const sourcePort = (root.querySelector("#wf-edge-port")?.value || "").trim();
      if (!to) {
        toast("先添加节点，再连线", "error");
        return;
      }
      if (from === to) {
        toast("不允许自环", "error");
        return;
      }
      if (state.flow.edges.some((edge) => edge.from === from && edge.to === to && (edge.sourcePort || "") === sourcePort)) {
        toast("这条连线已存在", "error");
        return;
      }
      state.flow.edges.push({ from, to, ...(sourcePort ? { sourcePort } : {}) });
      writeFlow();
      render();
    });
    applyNode?.addEventListener("click", () => {
      if (!state.selectedId || state.selectedId === "trigger") return;
      try {
        const parsed = JSON.parse(editorJson.value || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("节点必须是 JSON 对象");
        if (parsed.id !== state.selectedId) throw new Error("节点 id 不可修改；如需改名请删除后重建");
        state.flow.steps = state.flow.steps.map((step) => (step.id === state.selectedId ? parsed : step));
        writeFlow();
        render();
        toast("节点已更新", "success");
      } catch (error) {
        issuesNode.innerHTML = errorBox(new ApiError(400, "INVALID_NODE_JSON", String(error.message || error)));
      }
    });
    deleteNode?.addEventListener("click", () => {
      if (!state.selectedId || state.selectedId === "trigger") return;
      state.flow.steps = state.flow.steps.filter((step) => step.id !== state.selectedId);
      state.flow.edges = state.flow.edges.filter(
        (edge) => edge.from !== state.selectedId && edge.to !== state.selectedId,
      );
      delete state.positions[state.selectedId];
      state.selectedId = null;
      writeFlow();
      render();
    });
    let reloadTimer = null;
    textarea.addEventListener("input", () => {
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(reloadFromText, 300);
    });
    root.__wfShowIssues = showIssues;
  }

  function workflowEditorHtml(draft, editing) {
    const jsonField = (key, label, value, path, hint, sample) =>
      `<div class="field json-field">
        <div class="json-head"><span>${esc(label)}</span><div class="row"><button type="button" class="mini" data-format="${path}">格式化</button>${sample ? `<button type="button" class="mini" data-sample="${path}">示例</button>` : ""}</div></div>
        <textarea id="wf-${path}" data-path="${path}" class="json-editor" spellcheck="false" rows="8">${esc(value)}</textarea>
        <small class="form-hint">${esc(hint)}</small>
      </div>`;

    return `<form class="form wf-editor" id="wf-form" novalidate>
      <div class="grid-2">
        <label class="field"><span>规则 ID</span><input id="wf-id" data-path="id" value="${esc(draft.id)}" ${editing ? "disabled" : ""} placeholder="wf-temp-alert" autocomplete="off" /><small class="form-hint">${editing ? "ID 不可修改" : "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$"}</small></label>
        <label class="field"><span>名称</span><input id="wf-name" data-path="name" value="${esc(draft.name)}" placeholder="高温告警" autocomplete="off" /></label>
      </div>
      <label class="field"><span>描述</span><input id="wf-description" data-path="description" value="${esc(draft.description)}" placeholder="可选" autocomplete="off" /></label>
      <div class="grid-2">
        <label class="field"><span>状态</span><select id="wf-enabled" data-path="enabled"><option value="1"${draft.enabled ? " selected" : ""}>启用</option><option value="0"${draft.enabled ? "" : " selected"}>停用</option></select></label>
        <label class="field"><span>触发类型</span><select id="wf-trigger-kind" data-path="trigger.kind">${WORKFLOW_TRIGGER_KINDS.map((kind) => `<option value="${esc(kind)}"${kind === draft.triggerKind ? " selected" : ""}>${esc(kind)}</option>`).join("")}</select></label>
        <label class="field"><span>设备模型（留空表示所有模型）</span><input id="wf-product" data-path="productId" value="${esc(draft.productId)}" placeholder="demo-sensor" autocomplete="off" /></label>
        <label class="field"><span>设备作用域（可空 = 模型下全部设备）</span><input id="wf-device" data-path="deviceId" value="${esc(draft.deviceId)}" placeholder="dev-1" autocomplete="off" /></label>
      </div>
      <div id="wf-event-fields" class="grid-2"${draft.triggerKind === "device_event" ? "" : " hidden"}>
        <label class="field"><span>事件名（仅 device_event）</span><input id="wf-event-name" data-path="trigger.eventName" value="${esc(draft.eventName)}" placeholder="overheat" autocomplete="off" /></label>
        <label class="field"><span>事件级别（仅 device_event）</span><select id="wf-event-type" data-path="trigger.eventType">${WORKFLOW_EVENT_TYPES.map((type) => `<option value="${esc(type)}"${type === draft.eventType ? " selected" : ""}>${esc(type)}</option>`).join("")}</select></label>
      </div>
      <div class="mode-switch" role="group" aria-label="动作模式">
        <label><input type="radio" name="wf-mode" value="actions"${draft.mode === "actions" ? " checked" : ""} /> 动作列表（actions）</label>
        <label><input type="radio" name="wf-mode" value="flow"${draft.mode === "flow" ? " checked" : ""} /> 流程图（flow）</label>
        <span class="muted">二选一；服务端校验 “只能有一个”</span>
      </div>
      <section data-mode-section="actions" id="wf-actions-section"${draft.mode === "actions" ? "" : " hidden"}>
        ${jsonField("actions", "动作数组（JSON）", draft.actionsText, "actions", "每项是 use_command / mqtt_publish / webhook / send_im_message / log_event / update_device_state / use_device_job 之一", true)}
      </section>
      <section data-mode-section="flow" id="wf-flow-section"${draft.mode === "flow" ? "" : " hidden"}>
        <div class="wf-canvas-toolbar">
          <label class="field inline-field"><span>节点类型</span><select id="wf-add-type">
            <option value="action">action</option>
            <option value="switch">switch</option>
            <option value="join">join</option>
            <option value="agent">agent</option>
            <option value="decision">decision</option>
            <option value="end">end</option>
          </select></label>
          <button type="button" class="ghost" id="wf-add-node">添加节点</button>
          <button type="button" class="ghost" id="wf-auto-layout">自动排列</button>
          <button type="button" class="ghost" id="wf-canvas-validate">校验图</button>
          <span class="muted" id="wf-canvas-hint">拖拽节点调整位置；连线用下方表单；保存时服务端会再校验</span>
        </div>
        <div class="wf-canvas-wrap"><div class="wf-canvas" id="wf-canvas"></div></div>
        <div class="wf-edge-bar">
          <label class="field inline-field"><span>起点</span><select id="wf-edge-from"></select></label>
          <label class="field inline-field"><span>终点</span><select id="wf-edge-to"></select></label>
          <label class="field inline-field"><span>sourcePort（可空）</span><input id="wf-edge-port" placeholder="hot" autocomplete="off" /></label>
          <button type="button" class="ghost" id="wf-add-edge">添加连线</button>
          <button type="button" class="ghost" id="wf-canvas-reload">从 JSON 重载</button>
          <div id="wf-edge-list" class="wf-edge-list"></div>
        </div>
        <div id="wf-canvas-issues"></div>
        <div class="wf-node-editor" id="wf-node-editor" hidden>
          <div class="row wf-node-editor-head"><strong id="wf-node-title">节点</strong><button type="button" class="ghost danger" id="wf-node-delete">删除节点</button></div>
          <textarea id="wf-node-json" class="json-editor" spellcheck="false" rows="8"></textarea>
          <div class="row"><button type="button" class="ghost" id="wf-node-apply">应用节点 JSON</button><span class="form-hint">节点 id 必须匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$</span></div>
        </div>
        <details class="advanced"><summary>高级：直接编辑 flow JSON（画布与 JSON 双向同步）</summary>${jsonField("flow", "流程图 JSON", draft.flowText, "flow", "flow = { steps: [...], edges: [...] }；至少一条边从 trigger 出发", true)}</details>
      </section>
      <section>
        ${jsonField("conditions", "触发条件数组（JSON，可为空）", draft.conditionsText, "conditions", "条件路径根字段必须是 payload / reportedState / eventName 等白名单；op=exists 时不要写 value", true)}
      </section>
      <details class="advanced"${draft.hasAdvanced ? " open" : ""}>
        <summary>高级：Agent 工具白名单 / 技能 / 防自激</summary>
        <div class="advanced-body">
          ${jsonField("allowedTools", "allowedTools（JSON 数组）", draft.allowedToolsText, "allowedTools", "留空 = 不限制；写文件/执行命令类工具服务端会拒绝", false)}
          ${jsonField("allowedSkills", "allowedSkills（JSON 数组）", draft.allowedSkillsText, "allowedSkills", "留空 = 不限制", false)}
          <div class="grid-2">
            <label class="field"><span>minTriggerIntervalMs（0–3600000）</span><input id="wf-interval" data-path="minTriggerIntervalMs" value="${esc(draft.minTriggerIntervalMs)}" placeholder="留空 = 默认 10000" autocomplete="off" /></label>
            <label class="check interval-check"><input type="checkbox" id="wf-ignore" data-path="ignoreWorkflowEvents"${draft.ignoreWorkflowEvents ? " checked" : ""} /> <span>忽略 source=workflow 的事件（防自激）</span></label>
          </div>
        </div>
      </details>
      <div id="wf-error"></div>
      <div class="row form-actions">
        <button class="primary" type="submit" id="wf-save">${editing ? "保存修改" : "创建工作流"}</button>
        <button class="ghost" type="button" data-modal-close>取消</button>
        <span class="muted">保存前先做 JSON 校验；服务端 400 的 issues 会逐条列出，点击可定位字段</span>
      </div>
    </form>`;
  }

  function buildWorkflowDraft(workflow) {
    const trigger = objectValue(workflow && workflow.trigger);
    const kind = WORKFLOW_TRIGGER_KINDS.includes(trigger.kind) ? trigger.kind : "telemetry";
    const mode = workflow && workflow.flow ? "flow" : "actions";
    const allowedTools = Array.isArray(workflow && workflow.allowedTools);
    const allowedSkills = Array.isArray(workflow && workflow.allowedSkills);
    const hasInterval = Number.isFinite(workflow && workflow.minTriggerIntervalMs);
    return {
      id: workflow?.id || "",
      name: workflow?.name || "",
      description: workflow?.description || "",
      enabled: workflow ? workflow.enabled !== false : true,
      triggerKind: kind,
      eventName: typeof trigger.eventName === "string" ? trigger.eventName : "",
      eventType: WORKFLOW_EVENT_TYPES.includes(trigger.eventType) ? trigger.eventType : "info",
      productId: typeof workflow?.productId === "string" ? workflow.productId : "",
      deviceId: typeof workflow?.deviceId === "string" ? workflow.deviceId : "",
      mode,
      conditionsText: JSON.stringify(asArray(workflow?.conditions), null, 2),
      actionsText: JSON.stringify(
        mode === "actions" && workflow?.actions !== undefined
          ? workflow.actions
          : mode === "flow"
            ? [SAMPLE_ACTION]
            : [SAMPLE_ACTION],
        null,
        2,
      ),
      flowText: JSON.stringify(
        mode === "flow" && workflow?.flow !== undefined ? workflow.flow : SAMPLE_FLOW,
        null,
        2,
      ),
      allowedToolsText: allowedTools ? JSON.stringify(workflow.allowedTools, null, 2) : "",
      allowedSkillsText: allowedSkills ? JSON.stringify(workflow.allowedSkills, null, 2) : "",
      ignoreWorkflowEvents: workflow ? workflow.ignoreWorkflowEvents !== false : true,
      minTriggerIntervalMs: hasInterval ? String(workflow.minTriggerIntervalMs) : "",
      hasAdvanced: allowedTools || allowedSkills || hasInterval,
    };
  }

  function parseJsonField(root, path, options = {}) {
    const textarea = root.querySelector(`[data-path="${path}"]`);
    if (!textarea) throw new InputIssue("FIELD_MISSING", path, `找不到字段 ${path}`);
    const text = textarea.value.trim();
    if (!text) {
      if (options.optional) return undefined;
      throw new InputIssue("REQUIRED_FIELD", path, `${path} 不能为空`);
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new InputIssue(
        "INVALID_JSON",
        path,
        `${path} 不是合法 JSON：${error.message}`,
        Number((/position (\d+)/i.exec(error.message) || [])[1]) || undefined,
      );
    }
    if (options.array && !Array.isArray(value)) {
      throw new InputIssue("EXPECTED_ARRAY", path, `${path} 必须是 JSON 数组`);
    }
    if (options.object && (typeof value !== "object" || value === null || Array.isArray(value))) {
      throw new InputIssue("EXPECTED_OBJECT", path, `${path} 必须是 JSON 对象`);
    }
    return value;
  }

  function buildWorkflowPayload(root, existing) {
    const idInput = root.querySelector("#wf-id");
    const name = root.querySelector("#wf-name").value.trim();
    if (!name) throw new InputIssue("REQUIRED_FIELD", "name", "名称不能为空");
    if (name.length > 200) throw new InputIssue("FIELD_TOO_LONG", "name", "名称最多 200 字符");
    let id = existing?.id || "";
    if (!existing) {
      id = (idInput ? idInput.value : "").trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
        throw new InputIssue(
          "INVALID_RULE_ID",
          "id",
          "规则 ID 必须匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$",
        );
      }
    }
    const kind = root.querySelector("#wf-trigger-kind").value;
    if (!WORKFLOW_TRIGGER_KINDS.includes(kind)) {
      throw new InputIssue("INVALID_TRIGGER_KIND", "trigger.kind", "未知触发类型");
    }
    const trigger = { kind };
    if (kind === "device_event") {
      const eventName = root.querySelector("#wf-event-name").value.trim();
      if (eventName) trigger.eventName = eventName;
      trigger.eventType = root.querySelector("#wf-event-type").value;
    }
    const payload = {
      name,
      description: root.querySelector("#wf-description").value,
      enabled: root.querySelector("#wf-enabled").value === "1",
      trigger,
      conditions: parseJsonField(root, "conditions", { array: true }),
    };
    if (!existing) payload.id = id;
    const productId = root.querySelector("#wf-product").value.trim();
    const deviceId = root.querySelector("#wf-device").value.trim();
    if (productId) payload.productId = productId;
    if (deviceId) payload.deviceId = deviceId;

    const mode = root.querySelector('input[name="wf-mode"]:checked')?.value || "actions";
    if (mode === "flow") {
      payload.flow = parseJsonField(root, "flow", { object: true });
      if (!Array.isArray(payload.flow.steps) || !Array.isArray(payload.flow.edges)) {
        throw new InputIssue("INVALID_FLOW", "flow", "flow 必须包含 steps 与 edges 两个数组");
      }
    } else {
      payload.actions = parseJsonField(root, "actions", { array: true });
      if (payload.actions.length === 0) {
        throw new InputIssue("EMPTY_ACTIONS", "actions", "actions 至少需要一个动作");
      }
    }

    const allowedTools = parseJsonField(root, "allowedTools", { array: true, optional: true });
    const allowedSkills = parseJsonField(root, "allowedSkills", { array: true, optional: true });
    if (allowedTools !== undefined) {
      if (allowedTools.some((item) => typeof item !== "string")) {
        throw new InputIssue("EXPECTED_STRING_ARRAY", "allowedTools", "allowedTools 必须全部是字符串");
      }
      payload.allowedTools = allowedTools;
    }
    if (allowedSkills !== undefined) {
      if (allowedSkills.some((item) => typeof item !== "string")) {
        throw new InputIssue("EXPECTED_STRING_ARRAY", "allowedSkills", "allowedSkills 必须全部是字符串");
      }
      payload.allowedSkills = allowedSkills;
    }
    const intervalText = root.querySelector("#wf-interval").value.trim();
    if (intervalText) {
      const interval = Number(intervalText);
      if (!Number.isInteger(interval) || interval < 0 || interval > 3_600_000) {
        throw new InputIssue(
          "INVALID_INTERVAL",
          "minTriggerIntervalMs",
          "minTriggerIntervalMs 必须是 0–3600000 的整数",
        );
      }
      payload.minTriggerIntervalMs = interval;
    }
    payload.ignoreWorkflowEvents = root.querySelector("#wf-ignore").checked;
    return payload;
  }

  function workflowErrorDisplay(root, error) {
    const errorNode = root.querySelector("#wf-error");
    if (errorNode) errorNode.innerHTML = errorBox(error);
    failToast(error);
    if (root.__wfShowIssues && Array.isArray(error.issues) && error.issues.length > 0) {
      root.__wfShowIssues(error.issues);
    }
    const first = error instanceof ApiError ? error.issues[0] : null;
    if (first) {
      setTimeout(() => locateField(first.path, first.nodeId, first.position), 30);
    }
  }

  async function openWorkflowEditor(workflow) {
    let item = workflow;
    if (workflow) {
      try {
        const data = await api(`/workflows/${encodeURIComponent(workflow.id)}`);
        item = data.workflow || workflow;
      } catch (error) {
        failToast(error);
      }
    }
    const editing = Boolean(item);
    const draft = buildWorkflowDraft(item);
    const root = openModal({
      title: editing ? `编辑工作流 · ${item.id}` : "新建工作流",
      sub: editing
        ? "PUT /api/workflows/:id · 400 issues 可点击定位"
        : "POST /api/workflows · 保存前校验 JSON，服务端 400 issues 可点击定位",
      width: 940,
      body: workflowEditorHtml(draft, editing),
    });
    bindWorkflowCanvas(root);

    const kindSelect = root.querySelector("#wf-trigger-kind");
    const eventFields = root.querySelector("#wf-event-fields");
    kindSelect.addEventListener("change", () => {
      if (kindSelect.value === "device_event") eventFields.removeAttribute("hidden");
      else eventFields.setAttribute("hidden", "");
    });
    root.querySelectorAll('input[name="wf-mode"]').forEach((radio) => {
      radio.addEventListener("change", () => {
        const mode = root.querySelector('input[name="wf-mode"]:checked')?.value;
        root.querySelector("#wf-actions-section").toggleAttribute("hidden", mode !== "actions");
        root.querySelector("#wf-flow-section").toggleAttribute("hidden", mode !== "flow");
      });
    });

    const samples = {
      actions: [SAMPLE_ACTION],
      flow: SAMPLE_FLOW,
      conditions: [{ path: "payload.temp", op: "gt", value: 40 }],
    };
    root.querySelectorAll("[data-format]").forEach((button) => {
      button.addEventListener("click", () => {
        const path = button.dataset.format;
        const textarea = root.querySelector(`[data-path="${path}"]`);
        const errorNode = root.querySelector("#wf-error");
        if (!textarea) return;
        try {
          textarea.value = JSON.stringify(JSON.parse(textarea.value || "null"), null, 2);
          if (errorNode) errorNode.innerHTML = "";
          toast(`已格式化 ${path}`, "success");
        } catch (error) {
          const issue = {
            code: "INVALID_JSON",
            path,
            message: `${path} 不是合法 JSON：${error.message}`,
            position: Number((/position (\d+)/i.exec(error.message) || [])[1]) || undefined,
          };
          if (errorNode) {
            errorNode.innerHTML = errorBox(
              new ApiError(400, "CLIENT_VALIDATION_FAILED", "格式化失败", null, [issue]),
            );
          }
          locateField(path, undefined, issue.position);
        }
      });
    });
    root.querySelectorAll("[data-sample]").forEach((button) => {
      button.addEventListener("click", () => {
        const path = button.dataset.sample;
        const value = samples[path];
        if (value === undefined) return;
        const textarea = root.querySelector(`[data-path="${path}"]`);
        if (textarea) textarea.value = JSON.stringify(value, null, 2);
        toast(`已填入 ${path} 示例`, "success");
      });
    });

    const form = root.querySelector("#wf-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = root.querySelector("#wf-error");
      errorNode.innerHTML = "";
      const save = root.querySelector("#wf-save");
      let payload;
      try {
        payload = buildWorkflowPayload(root, editing ? item : null);
      } catch (error) {
        const issue =
          error instanceof InputIssue
            ? {
                code: error.code,
                path: error.path,
                message: error.message,
                position: error.position,
              }
            : { code: "CLIENT_VALIDATION_FAILED", path: "<root>", message: String(error) };
        workflowErrorDisplay(
          root,
          new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]),
        );
        return;
      }
      save.disabled = true;
      save.textContent = "保存中…";
      try {
        if (payload.flow) {
          try {
            await api("/workflows/validate", { method: "POST", body: payload });
          } catch (error) {
            if (error.status === 400 && error.issues.length > 0) {
              workflowErrorDisplay(root, error);
              save.disabled = false;
              save.textContent = editing ? "保存修改" : "创建工作流";
              return;
            }
            if (![404, 405, 501].includes(error.status)) throw error;
          }
        }
        const result = editing
          ? await api(`/workflows/${encodeURIComponent(item.id)}`, { method: "PUT", body: payload })
          : await api("/workflows", { method: "POST", body: payload });
        const saved = result?.workflow;
        toast(
          editing
            ? `工作流已保存：${saved?.name || payload.name}`
            : `工作流已创建：${saved?.name || payload.name}`,
          "success",
        );
        closeModal();
        await renderRoute();
      } catch (error) {
        workflowErrorDisplay(root, error);
        save.disabled = false;
        save.textContent = editing ? "保存修改" : "创建工作流";
      }
    });
  }

  async function renderWorkflows(view) {
    const data = await api("/workflows?limit=200");
    const items = data.items || data.workflows || [];
    const enabledCount = items.filter((workflow) => workflow.enabled).length;
    view.innerHTML = panel(
      "工作流规则",
      `共 ${data.total ?? items.length} 条 · 启用 ${enabledCount} 条 · 点「新建工作流」用表单 + 画布（也保留 JSON 编辑器）创建`,
      items.length === 0
        ? richEmpty(
            "还没有工作流",
            "点击右上角「新建工作流」，用表单 + 画布创建第一条规则；保存前会做 JSON 校验与图结构校验。",
            '<button class="primary" id="wf-empty-new">新建工作流</button>',
          )
        : `<div class="table-scroll" tabindex="0" role="region" aria-label="工作流列表"><table><thead><tr><th>规则</th><th>状态</th><th>触发</th><th>模式</th><th>更新</th><th>操作</th></tr></thead><tbody>${items
            .map((workflow) => {
              const trigger = objectValue(workflow.trigger);
              const triggerText = `${trigger.kind || "?"}${trigger.eventName ? ` · ${trigger.eventName}` : ""}${trigger.eventType ? ` · ${trigger.eventType}` : ""}`;
              const mode = workflow.flow ? "flow" : "actions";
              return `<tr>
                <td><div class="mono">${esc(workflow.name || workflow.id)}</div><div class="muted small mono">${esc(workflow.id)}</div></td>
                <td><span class="pill ${workflow.enabled ? "ok" : ""}">${workflow.enabled ? "启用" : "停用"}</span></td>
                <td class="mono muted">${esc(short(triggerText, 60))}</td>
                <td><span class="pill">${esc(mode)}</span> <span class="muted small">${workflow.flow ? `${asArray(workflow.flow.steps).length} 节点` : `${asArray(workflow.actions).length} 动作`} · ${asArray(workflow.conditions).length} 条件</span></td>
                <td class="muted small">${esc(fmtTime(workflow.updatedAt))}</td>
                <td class="row table-actions">
                  <button class="ghost" data-wf-edit="${esc(workflow.id)}">编辑</button>
                  <button class="ghost" data-wf-toggle="${esc(workflow.id)}" data-enabled="${workflow.enabled ? "1" : "0"}">${workflow.enabled ? "停用" : "启用"}</button>
                  <button class="ghost" data-wf-runs="${esc(workflow.id)}">运行记录</button>
                  <button class="ghost danger" data-wf-delete="${esc(workflow.id)}">删除</button>
                </td>
              </tr>`;
            })
            .join("")}</tbody></table></div>`,
      {
        flush: true,
        actions:
          '<button class="primary" id="wf-new">新建工作流</button><button class="ghost" id="wf-refresh">刷新</button>',
      },
    );

    const openNew = () => openWorkflowEditor(null);
    view.querySelector("#wf-new")?.addEventListener("click", openNew);
    view.querySelector("#wf-empty-new")?.addEventListener("click", openNew);
    view.querySelector("#wf-refresh")?.addEventListener("click", () => renderRoute());
    view.querySelectorAll("[data-wf-edit]").forEach((button) => {
      const workflow = items.find((item) => item.id === button.dataset.wfEdit);
      if (workflow) button.addEventListener("click", () => openWorkflowEditor(workflow));
    });
    view.querySelectorAll("[data-wf-toggle]").forEach((button) => {
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          await api(`/workflows/${encodeURIComponent(button.dataset.wfToggle)}/enable`, {
            method: "POST",
            body: { enabled: button.dataset.enabled !== "1" },
          });
          toast("已更新工作流状态", "success");
          renderRoute();
        } catch (error) {
          failToast(error);
          button.disabled = false;
        }
      });
    });
    view.querySelectorAll("[data-wf-runs]").forEach((button) => {
      button.addEventListener("click", async () => {
        try {
          const runs = await api(`/workflows/${encodeURIComponent(button.dataset.wfRuns)}/runs?limit=20`);
          showModal(
            "工作流运行记录",
            `<pre class="json">${esc(JSON.stringify(runs, null, 2))}</pre>`,
            `GET /api/workflows/${button.dataset.wfRuns}/runs`,
          );
        } catch (error) {
          showModal("工作流运行记录", errorBox(error));
        }
      });
    });
    view.querySelectorAll("[data-wf-delete]").forEach((button) => {
      button.addEventListener("click", async () => {
        const workflow = items.find((item) => item.id === button.dataset.wfDelete);
        if (!workflow) return;
        const ok = await confirmAction({
          title: "删除工作流",
          message: `删除「${workflow.name || workflow.id}」及其运行历史与去重键？`,
          detail: `DELETE /api/workflows/${workflow.id}`,
          confirmText: "删除",
          danger: true,
        });
        if (!ok) return;
        try {
          await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: "DELETE" });
          toast(`已删除工作流：${workflow.id}`, "success");
          renderRoute();
        } catch (error) {
          failToast(error);
        }
      });
    });
  }

  // ------------------------------------------------------------------ 定时任务 + SSE

  function timerRowsBody(items) {
    if (items.length === 0) {
      return richEmpty(
        "还没有定时任务",
        "在下方填写指令、调度类型与表达式创建第一条；创建、暂停、执行、取消都会通过 SSE 实时推送。",
      );
    }
    return `<div class="table-scroll" tabindex="0" role="region" aria-label="定时任务列表"><table><thead><tr><th>指令</th><th>调度</th><th>下次执行（任务时区）</th><th>上次执行</th><th>状态</th><th>操作</th></tr></thead><tbody>${items
      .map((timer) => {
        const tz = timer.timezone || "UTC";
        const next = timer.nextRunAt
          ? `${esc(fmtZoned(timer.nextRunAt, tz))} <span class="tz">(${esc(tz)})</span>`
          : esc(timer.status === "paused" ? "—（已暂停）" : "—");
        const last = timer.lastRunAt ? esc(fmtZoned(timer.lastRunAt, tz)) : '<span class="muted">—</span>';
        return `<tr>
          <td><div>${esc(short(timer.instruction, 70))}</div><div class="muted small mono">${esc(timer.timerId)}</div></td>
          <td class="mono">${esc(timer.scheduleKind)} · ${esc(timer.scheduleExpr)}</td>
          <td title="${esc(timer.nextRunAt ? new Date(timer.nextRunAt).toISOString() : "")}">${next}</td>
          <td class="muted">${last}</td>
          <td><span class="pill ${timer.status === "active" ? "ok" : "warn"}">${esc(timer.status)}</span></td>
          <td class="row table-actions">
            <button class="ghost" data-timer-toggle="${esc(timer.timerId)}" data-status="${esc(timer.status)}"${["active", "paused"].includes(timer.status) ? "" : " disabled"}>${timer.status === "active" ? "暂停" : "恢复"}</button>
            <button class="ghost" data-timer-edit="${esc(timer.timerId)}">修改</button>
            <button class="ghost" data-timer-runs="${esc(timer.timerId)}">执行历史</button>
            <button class="ghost danger" data-timer-delete="${esc(timer.timerId)}">取消</button>
          </td>
        </tr>`;
      })
      .join("")}</tbody></table></div>`;
  }

  function timerEventRow(evt, tzById) {
    const type = evt.type || "event";
    const tone = /failed|deleted/.test(type)
      ? "danger"
      : /paused|skipped/.test(type)
        ? "warn"
        : /created|resumed|completed|started/.test(type)
          ? "ok"
          : "";
    const tz = tzById.get(evt.timerId);
    const details = [];
    if (evt.instruction) details.push(evt.instruction);
    if (evt.summary) details.push(evt.summary);
    if (evt.error) details.push(evt.error);
    if (evt.nextRunAt) {
      details.push(`下次 ${fmtZoned(evt.nextRunAt, tz || "UTC")}${tz ? ` (${tz})` : ""}`);
    }
    return `<div class="feed-row ${tone}">
      <span class="feed-time">${esc(fmtClock(evt.at, true))}</span>
      <span class="feed-type">${esc(type)}</span>
      <span class="feed-id mono">${esc(short(evt.timerId, 18))}</span>
      <span class="feed-text">${esc(short(details.join(" · "), 150))}</span>
    </div>`;
  }

  function updateSsePill(status) {
    const pill = document.querySelector("#sse-state");
    const retry = document.querySelector("#sse-retry");
    if (retry) retry.hidden = status.state !== "failed";
    if (!pill) return;
    pill.className = "pill";
    if (status.state === "open") {
      pill.classList.add("ok");
      pill.textContent = "已连接";
      return;
    }
    if (status.state === "connecting") {
      pill.textContent = "连接中…";
      return;
    }
    if (status.state === "reconnecting") {
      pill.classList.add("warn");
      pill.textContent = `已断开 · 重连中 ${status.attempt}/${SSE_MAX_ATTEMPTS}`;
      return;
    }
    if (status.state === "failed") {
      pill.classList.add("danger");
      pill.textContent = `已断开（已重试 ${SSE_MAX_ATTEMPTS} 次）`;
      return;
    }
    pill.textContent = "已停止";
  }

  /**
   * 定时事件 SSE：fetch + ReadableStream（与 /api/chat 同一套手动分帧）。
   * 断线后指数退避 1s/2s/4s/8s/16s，最多 5 次；成功连上即重置计数。
   * 事件按 `type|timerId|at|runId` 去重，重连不会重复渲染旧消息。
   */
  class TimerEventStream {
    constructor(options) {
      this.url = options.url;
      this.onEvent = options.onEvent;
      this.onStatus = options.onStatus;
      this.controller = null;
      this.retryTimer = null;
      this.stopped = false;
      this.attempt = 0;
      this.seen = new Set();
      this.lastAt = 0;
      this.stats = { received: 0, duplicates: 0, lastAt: 0 };
    }

    start() {
      if (this.controller) this.abort();
      this.stopped = false;
      this.attempt = 0;
      this.onStatus({ state: "connecting" });
      this.connect();
    }

    stop() {
      this.stopped = true;
      this.abort();
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.onStatus({ state: "stopped" });
    }

    abort() {
      if (this.controller) {
        try {
          this.controller.abort();
        } catch {
          /* ignore */
        }
        this.controller = null;
      }
    }

    async connect() {
      if (this.stopped) return;
      const controller = new AbortController();
      this.controller = controller;
      try {
        const res = await fetch(this.url, {
          credentials: "include",
          headers: { accept: "text/event-stream" },
          cache: "no-store",
          signal: controller.signal,
        });
        if (res.status === 401) {
          goLogin();
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.attempt = 0;
        this.onStatus({ state: "open" });
        await this.pump(res.body);
        throw new Error("stream closed");
      } catch (error) {
        if (this.stopped || (error && error.name === "AbortError")) return;
        this.scheduleReconnect();
      } finally {
        if (this.controller === controller) this.controller = null;
      }
    }

    async pump(stream) {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          this.handleFrame(frame);
          index = buffer.indexOf("\n\n");
        }
      }
    }

    handleFrame(frame) {
      if (!frame || frame.startsWith(":")) return;
      let eventName = "message";
      const dataLines = [];
      for (const line of frame.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const split = line.indexOf(":");
        const field = split < 0 ? line : line.slice(0, split);
        const value = split < 0 ? "" : line.slice(split + 1).replace(/^ /, "");
        if (field === "event") eventName = value;
        else if (field === "data") dataLines.push(value);
      }
      if (dataLines.length === 0) return;
      let payload;
      try {
        payload = JSON.parse(dataLines.join("\n"));
      } catch {
        return;
      }
      const key =
        payload.id !== undefined
          ? String(payload.id)
          : `${payload.type || eventName}|${payload.timerId || ""}|${payload.at || ""}|${payload.runId || ""}`;
      if (this.seen.has(key)) {
        this.stats.duplicates += 1;
        return;
      }
      this.seen.add(key);
      if (this.seen.size > 1000) {
        const iterator = this.seen.values();
        for (let i = 0; i < 500; i += 1) {
          const item = iterator.next();
          if (item.done) break;
          this.seen.delete(item.value);
        }
      }
      const at = Number(payload.at) || Date.now();
      this.stats.received += 1;
      this.stats.lastAt = Math.max(this.stats.lastAt, at);
      this.lastAt = Math.max(this.lastAt, at);
      this.onEvent({ ...payload, type: payload.type || eventName, at });
    }

    scheduleReconnect() {
      this.attempt += 1;
      if (this.attempt > SSE_MAX_ATTEMPTS) {
        this.onStatus({ state: "failed", attempt: SSE_MAX_ATTEMPTS });
        return;
      }
      const delay = Math.min(1000 * 2 ** (this.attempt - 1), 16_000);
      this.onStatus({ state: "reconnecting", attempt: this.attempt, delay });
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, delay + Math.floor(Math.random() * 220));
    }
  }

  async function renderSchedules(view) {
    const data = await api("/timers?limit=200");
    const items = data.items || [];
    if (!view.isConnected) return;
    state.timers = items;
    view.innerHTML = `
      ${panel("定时任务", "下次执行时间按各任务的时区显示", `<div id="timers-body">${timerRowsBody(items)}</div>`, {
        flush: true,
        actions: `<span class="pill" id="timer-count">${items.length} 条</span><button class="ghost" id="timer-refresh">刷新</button>`,
      })}
      ${panel(
        "实时事件",
        "跟踪任务状态变化，连接中断后自动重试",
        `<div class="sse-toolbar"><span id="sse-state" class="pill">连接中…</span><button class="ghost" id="sse-retry" hidden>重新连接</button><span class="muted" id="sse-count">0 条</span><span class="muted" id="sse-stats">等待事件…</span><button class="ghost" id="sse-clear">清空</button></div><div class="event-feed" id="timer-feed">${richEmpty("等待定时任务事件", "创建、暂停、执行、完成、取消都会实时推送；断线后自动重连，最多 5 次。")}</div>`,
        { flush: true },
      )}
      ${panel(
        "新建定时任务",
        "自然语言指令 + 调度表达式；执行策略按创建时快照",
        `<div class="form">
          <label class="field"><span>指令</span><input id="timer-instruction" placeholder="每小时汇总一次设备在线情况" autofocus /></label>
          <div class="grid-3">
            <label class="field"><span>类型</span><select id="timer-kind"><option value="cron">cron</option><option value="interval">interval</option><option value="once">once</option></select></label>
            <label class="field"><span>表达式</span><input id="timer-expr" value="0 * * * *" spellcheck="false" /></label>
            <label class="field"><span>时区</span><input id="timer-tz" value="Asia/Shanghai" spellcheck="false" /></label>
          </div>
          <div class="form-hint">cron：5 字段；interval：如 30s / 15m；once：如 2026-12-07 09:00（按所选时区）</div>
          <div id="timer-error"></div>
          <div class="row"><button class="primary" id="timer-create">创建</button><button class="ghost" id="timer-create-reset">重置</button></div>
        </div>`,
      )}`;

    let timerRevision = 0;
    const refresh = async () => {
      const revision = ++timerRevision;
      try {
        const latest = await api("/timers?limit=200");
        if (!view.isConnected || revision !== timerRevision) return;
        const nextItems = latest.items || [];
        tzById.clear();
        for (const timer of nextItems) tzById.set(timer.timerId, timer.timezone || "UTC");
        state.timers = nextItems;
        const body = view.querySelector("#timers-body");
        if (body) body.innerHTML = timerRowsBody(nextItems);
        const count = view.querySelector("#timer-count");
        if (count) count.textContent = `${nextItems.length} 条`;
        bindTimerActions(view, nextItems, refresh);
      } catch (error) {
        failToast(error);
      }
    };

    bindTimerActions(view, items, refresh);
    view.querySelector("#timer-refresh").addEventListener("click", refresh);

    const create = view.querySelector("#timer-create");
    create.addEventListener("click", async () => {
      const errorNode = view.querySelector("#timer-error");
      errorNode.innerHTML = "";
      const instruction = view.querySelector("#timer-instruction").value.trim();
      const scheduleExpr = view.querySelector("#timer-expr").value.trim();
      const timezone = view.querySelector("#timer-tz").value.trim();
      if (!instruction || !scheduleExpr || !timezone) {
        const issue = {
          code: "TIMER_FIELDS_REQUIRED",
          path: "instruction",
          message: "指令、表达式与时区都不能为空",
        };
        errorNode.innerHTML = errorBox(
          new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]),
        );
        toast("TIMER_FIELDS_REQUIRED: 指令、表达式与时区都不能为空", "error");
        return;
      }
      create.disabled = true;
      create.textContent = "创建中…";
      try {
        const created = await api("/timers", {
          method: "POST",
          body: {
            instruction,
            scheduleKind: view.querySelector("#timer-kind").value,
            scheduleExpr,
            timezone,
          },
        });
        toast(`定时任务已创建：${created?.timerId || ""}`, "success");
        view.querySelector("#timer-instruction").value = "";
        await refresh();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
      } finally {
        create.disabled = false;
        create.textContent = "创建";
      }
    });
    view.querySelector("#timer-create-reset").addEventListener("click", () => {
      view.querySelector("#timer-instruction").value = "";
      view.querySelector("#timer-expr").value = "0 * * * *";
      view.querySelector("#timer-tz").value = "Asia/Shanghai";
      view.querySelector("#timer-error").innerHTML = "";
    });

    // ---- SSE 批量渲染 + 实时刷新 ----
    const feed = view.querySelector("#timer-feed");
    const countNode = view.querySelector("#sse-count");
    const statsNode = view.querySelector("#sse-stats");
    const tzById = new Map(items.map((timer) => [timer.timerId, timer.timezone || "UTC"]));
    let pending = [];
    let flushTimer = null;
    let refreshTimer = null;
    let rendered = 0;
    let batches = 0;

    const flush = () => {
      flushTimer = null;
      if (!pending.length) return;
      if (!document.body.contains(feed)) {
        pending = [];
        return;
      }
      const batch = pending.splice(0, 120);
      const fragment = document.createDocumentFragment();
      for (let i = batch.length - 1; i >= 0; i -= 1) {
        const holder = document.createElement("div");
        holder.innerHTML = timerEventRow(batch[i], tzById);
        const row = holder.firstElementChild;
        if (row) fragment.appendChild(row);
      }
      const placeholder = feed.querySelector(".empty");
      if (placeholder) placeholder.remove();
      feed.insertBefore(fragment, feed.firstChild);
      while (feed.children.length > SSE_FEED_MAX) feed.removeChild(feed.lastElementChild);
      rendered += batch.length;
      batches += 1;
      if (countNode) countNode.textContent = `${rendered} 条`;
      if (statsNode) {
        const streamStats = state.timersSse?.stats;
        statsNode.textContent = `已渲染 ${rendered} 条 · 合并 ${batches} 批 · 去重 ${streamStats?.duplicates ?? 0} 条 · 接收 ${streamStats?.received ?? rendered} 条`;
      }
      if (pending.length > 0) flushTimer = setTimeout(flush, 16);
    };

    const stream = new TimerEventStream({
      url: `${API}/timers/events`,
      onEvent: (evt) => {
        pending.push(evt);
        if (pending.length > 600) pending.splice(0, pending.length - 600);
        if (!flushTimer) flushTimer = setTimeout(flush, SSE_BATCH_MS);
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          refresh();
        }, 250);
      },
      onStatus: (streamStatus) => updateSsePill(streamStatus),
    });
    state.timersSse = stream;
    state.sseFeed = {
      stop: () => {
        stream.stop();
        if (flushTimer) clearTimeout(flushTimer);
        if (refreshTimer) clearTimeout(refreshTimer);
      },
    };
    stream.start();

    view.querySelector("#sse-retry").addEventListener("click", () => {
      stream.start();
    });
    view.querySelector("#sse-clear").addEventListener("click", () => {
      clearTimeout(flushTimer);
      flushTimer = null;
      pending = [];
      feed.innerHTML = richEmpty("已清空显示", "新事件仍会继续推送。");
      rendered = 0;
      batches = 0;
      if (countNode) countNode.textContent = "0 条";
      if (statsNode) statsNode.textContent = "等待事件…";
    });
  }

  function bindTimerActions(scope, items, refresh) {
    scope.querySelectorAll("[data-timer-toggle]").forEach((button) => {
      button.addEventListener("click", async () => {
        const next = button.dataset.status === "active" ? "paused" : "active";
        button.disabled = true;
        try {
          await api(`/timers/${encodeURIComponent(button.dataset.timerToggle)}`, {
            method: "PATCH",
            body: { status: next },
          });
          toast(next === "paused" ? "定时任务已暂停" : "定时任务已恢复", "success");
          await refresh();
        } catch (error) {
          failToast(error);
        } finally {
          button.disabled = false;
        }
      });
    });
    scope.querySelectorAll("[data-timer-edit]").forEach((button) => {
      const timer = items.find((item) => item.timerId === button.dataset.timerEdit);
      if (timer) button.addEventListener("click", () => editTimer(timer));
    });
    scope.querySelectorAll("[data-timer-delete]").forEach((button) => {
      const timer = items.find((item) => item.timerId === button.dataset.timerDelete);
      if (!timer) return;
      button.addEventListener("click", async () => {
        const ok = await confirmAction({
          title: "取消定时任务",
          message: `取消「${short(timer.instruction, 60)}」？执行历史会保留。`,
          detail: `DELETE /api/timers/${timer.timerId}`,
          confirmText: "取消任务",
          danger: true,
        });
        if (!ok) return;
        try {
          await api(`/timers/${encodeURIComponent(timer.timerId)}`, { method: "DELETE" });
          toast(`定时任务已取消：${timer.timerId}`, "success");
          await refresh();
        } catch (error) {
          failToast(error);
        }
      });
    });
    scope.querySelectorAll("[data-timer-runs]").forEach((button) => {
      button.addEventListener("click", async () => {
        try {
          const runs = await api(`/timers/${encodeURIComponent(button.dataset.timerRuns)}/runs?limit=20`);
          showModal("执行历史", `<pre class="json">${esc(JSON.stringify(runs, null, 2))}</pre>`);
        } catch (error) {
          showModal("执行历史", errorBox(error));
        }
      });
    });
  }

  function editTimer(timer) {
    const root = openModal({
      title: `修改定时任务 · ${timer.timerId}`,
      sub: "PATCH /api/timers/:id · 可改指令、调度、时区；暂停/恢复用状态开关",
      width: 720,
      body: `<form class="form" id="timer-edit-form">
        <label class="field"><span>指令</span><textarea id="te-instruction" rows="3">${esc(timer.instruction)}</textarea></label>
        <div class="grid-3">
          <label class="field"><span>类型</span><select id="te-kind">${["cron", "interval", "once"].map((kind) => `<option value="${kind}"${kind === timer.scheduleKind ? " selected" : ""}>${kind}</option>`).join("")}</select></label>
          <label class="field"><span>表达式</span><input id="te-expr" value="${esc(timer.scheduleExpr)}" spellcheck="false" /></label>
          <label class="field"><span>时区</span><input id="te-tz" value="${esc(timer.timezone || "UTC")}" spellcheck="false" /></label>
        </div>
        <div class="notice">当前状态 <span class="pill ${timer.status === "active" ? "ok" : "warn"}">${esc(timer.status)}</span> · 下次执行 ${esc(timerNextText(timer))}</div>
        <div id="te-error"></div>
        <div class="row form-actions"><button class="primary" type="submit">保存修改</button><button class="ghost" type="button" data-modal-close>取消</button></div>
      </form>`,
    });
    const form = root.querySelector("#timer-edit-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = root.querySelector("#te-error");
      errorNode.innerHTML = "";
      const instruction = root.querySelector("#te-instruction").value.trim();
      const scheduleExpr = root.querySelector("#te-expr").value.trim();
      const timezone = root.querySelector("#te-tz").value.trim();
      if (!instruction || !scheduleExpr || !timezone) {
        const issue = {
          code: "TIMER_FIELDS_REQUIRED",
          path: "instruction",
          message: "指令、表达式与时区都不能为空",
        };
        errorNode.innerHTML = errorBox(
          new ApiError(400, "CLIENT_VALIDATION_FAILED", "提交前校验失败", null, [issue]),
        );
        toast("TIMER_FIELDS_REQUIRED: 指令、表达式与时区都不能为空", "error");
        return;
      }
      const submit = form.querySelector("button[type=submit]");
      submit.disabled = true;
      submit.textContent = "保存中…";
      try {
        await api(`/timers/${encodeURIComponent(timer.timerId)}`, {
          method: "PATCH",
          body: {
            instruction,
            scheduleKind: root.querySelector("#te-kind").value,
            scheduleExpr,
            timezone,
          },
        });
        toast("定时任务已更新", "success");
        closeModal();
        renderRoute();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
        failToast(error);
        submit.disabled = false;
        submit.textContent = "保存修改";
      }
    });
  }

  // ------------------------------------------------------------------ 日志

  async function downloadLog(name) {
    try {
      const res = await fetch(`${API}/logs/download?file=${encodeURIComponent(name)}`, {
        credentials: "include",
      });
      if (res.status === 401) return goLogin();
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new ApiError(res.status, body.code || `HTTP_${res.status}`, body.message || res.statusText);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = name;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast(`已下载 ${name}`, "success");
    } catch (error) {
      failToast(error);
    }
  }

  async function renderLogs(view) {
    const files = await api("/logs/files");
    const items = files.files || [];
    if (items.length === 0) {
      view.innerHTML = panel(
        "日志文件",
        "",
        richEmpty(
          "还没有日志文件",
          "服务运行后会在运行态目录的 logs/ 下按天生成 YYYY-MM-DD.log；JSONL 单行 ≤ 8 KB。",
        ),
      );
      return;
    }
    view.innerHTML = panel(
      "日志文件",
      "JSONL，按天切分；查看尾部 200 行或直接下载",
      `<div id="log-error"></div>
      <div class="table-scroll" tabindex="0" role="region" aria-label="运行日志文件"><table><thead><tr><th>文件</th><th>大小</th><th>修改时间</th><th>操作</th></tr></thead><tbody>${items
        .map(
          (file) => `<tr>
            <td class="mono">${esc(file.name)}</td>
            <td class="muted">${esc(fmtBytes(file.size))}</td>
            <td class="muted">${esc(fmtTime(file.modifiedAt))}</td>
            <td class="row table-actions"><button class="ghost" data-log-tail="${esc(file.name)}">加载尾部</button><button class="primary" data-log-download="${esc(file.name)}">下载</button></td>
          </tr>`,
        )
        .join("")}</tbody></table></div>
      <h3 class="section-title">尾部预览 <span class="muted small" id="log-caption">（选择文件后加载）</span></h3>
      <pre class="json" id="log-tail" style="max-height:520px">（尚未加载）</pre>`,
      {
        flush: true,
        actions:
          '<label class="check"><input type="checkbox" id="log-auto" checked /> 2 秒自动刷新</label><button class="ghost" id="log-copy">复制当前视图</button><button class="ghost" id="log-refresh">刷新列表</button>',
      },
    );
    const tail = view.querySelector("#log-tail");
    const caption = view.querySelector("#log-caption");
    const auto = view.querySelector("#log-auto");
    let activeName = items[0]?.name || null;
    let revision = 0;
    let loading = false;
    const load = async (name, quiet = false) => {
      if (quiet && loading) return;
      const request = ++revision;
      const current = () => tail.isConnected && revision === request;
      loading = true;
      activeName = name;
      if (caption) caption.textContent = `${name}${auto?.checked ? " · 自动刷新 2s" : ""}`;
      if (!quiet) tail.textContent = "加载中…";
      try {
        const data = await api(`/logs/tail?file=${encodeURIComponent(name)}&lines=200`);
        if (!current()) return;
        const follow = !quiet || tail.scrollHeight - tail.scrollTop - tail.clientHeight < 30;
        const text = (data.lines || []).join("\n") || "（空文件）";
        if (tail.textContent !== text) tail.textContent = text;
        if (follow) tail.scrollTop = tail.scrollHeight;
      } catch (error) {
        if (!current()) return;
        tail.innerHTML = errorBox(error);
        if (auto) auto.checked = false;
        if (logTimer) {
          clearInterval(logTimer);
          logTimer = null;
        }
      } finally {
        if (request === revision) loading = false;
      }
    };
    const restartTimer = () => {
      if (!view.isConnected) return;
      if (logTimer) {
        clearInterval(logTimer);
        logTimer = null;
      }
      if (!auto?.checked || !activeName) return;
      logTimer = setInterval(() => {
        if (activeName) load(activeName, true);
      }, 2000);
    };
    view.querySelectorAll("[data-log-tail]").forEach((button) => {
      button.addEventListener("click", () => {
        load(button.dataset.logTail);
        restartTimer();
      });
    });
    view.querySelectorAll("[data-log-download]").forEach((button) => {
      button.addEventListener("click", () => downloadLog(button.dataset.logDownload));
    });
    view.querySelector("#log-refresh").addEventListener("click", () => renderRoute());
    view.querySelector("#log-copy").addEventListener("click", async () => {
      const text = tail.textContent || "";
      try {
        await navigator.clipboard.writeText(text);
        toast(`已复制 ${text.length} 字符`, "success");
      } catch {
        toast("复制失败：浏览器未授予剪贴板权限", "error");
      }
    });
    auto?.addEventListener("change", () => {
      if (caption && activeName) {
        caption.textContent = `${activeName}${auto.checked ? " · 自动刷新 2s" : ""}`;
      }
      restartTimer();
    });
    if (activeName) {
      await load(activeName);
      restartTimer();
    }
  }

  // ------------------------------------------------------------------ 设置

  async function renderSettings(view) {
    const [data, catalog] = await Promise.all([
      api("/config"),
      api("/tool-catalog").catch(() => null),
    ]);
    const config = data.config || {};
    const redacted = Array.isArray(data.redactedPaths) ? data.redactedPaths : [];
    const agent = config.models?.agent || {};
    const mqtt = config.mqtt || {};
    const voice = config.voice || {};
    const permissions = config.permissions || {};
    const tools = catalog?.tools || [];
    const configuredTools = Array.isArray(permissions.tools) ? permissions.tools : [];
    const allTools = configuredTools.length === 0;
    const hasAgentKey = data.modelCredentialReady || redacted.includes("models.agent.apiKey");
    const hasMqttPassword = redacted.includes("mqtt.password");
    const options = (values, current) =>
      values
        .map(
          (value) =>
            `<option value="${esc(value)}"${value === current ? " selected" : ""}>${esc(value)}</option>`,
        )
        .join("");

    view.innerHTML = `<form class="form settings-form" id="settings-form">
      ${panel(
        "Agent 模型",
        `运行角色 ${esc(config.cloud?.worker || "standalone")} · 密钥只显示是否已配置，不回显明文`,
        `<div class="row"><button type="button" class="primary" id="use-glm">使用智谱 GLM-4.7-Flash</button><button type="button" class="ghost" id="use-other-ai">使用其他模型</button><button type="button" class="ghost" id="use-deepseek">使用 DeepSeek</button>
          <span class="muted">当前运行模型 · ${esc(agent.provider)} / ${esc(agent.model || "默认")}</span></div>
          <div id="other-ai" class="notice" hidden>
            <div class="row" role="group" aria-label="模型部署方式">
              <button class="ghost" type="button" id="other-cloud">云端模型</button>
              <button class="ghost" type="button" id="other-local">本地模型</button>
            </div>
            <p id="other-help"></p>
          </div>
          <div id="local-ai-info" class="notice" hidden>本地推理无需 API Key。安装 Ollama 后运行 <code>ollama pull qwen3:4b-instruct</code>。若本地服务离线，仍可使用场景监控和自动限电。</div>
          <div id="cloud-ai-info" class="notice" hidden>
            <div id="cloud-info"></div>
            <div id="cloud-privacy">对话及相关设备信息会发送至所选平台。密钥仅在本机保存，换电脑请单独配置。自动限电在本地执行。</div>
            <div class="row"><button type="button" class="ghost" id="test-model">测试模型连接</button>
              <span role="status" id="model-result"></span></div>
          </div>
          <div class="grid-2">
          <label class="field"><span>provider</span><select id="set-agent-provider">${options(["zhipu","custom-cloud","custom-local","ollama","mock", "deepseek", "openai", "volcengine"], agent.provider || "mock")}</select></label>
          <label class="field"><span>model</span><input id="set-agent-model" list="deepseek-models" value="${esc(agent.model || "")}" placeholder="gpt-4o-mini / doubao-..." autocomplete="off" /></label>
          <label class="field"><span>baseUrl（OpenAI 兼容端点）</span><input id="set-agent-base" value="${esc(agent.baseUrl || "")}" placeholder="https://api.openai.com/v1" autocomplete="off" /></label>
          <label class="field"><span>temperature（0–2）</span><input id="set-agent-temp" type="number" min="0" max="2" step="0.1" value="${esc(String(agent.temperature ?? 0.2))}" /></label>
          <label class="field"><span>maxTokens</span><input id="set-agent-max" type="number" min="1" max="200000" step="1" value="${esc(String(agent.maxTokens ?? 2048))}" /></label>
          <label class="field"><span>apiKey（留空保持）</span><input id="set-agent-key" type="password" placeholder="${hasAgentKey ? "已配置（***）；留空保持" : "未配置"}" autocomplete="new-password" /></label>
        </div>
        <datalist id="deepseek-models"><option value="deepseek-flash"></option><option value="deepseek-v4-pro"></option></datalist>
        <label class="check"><input type="checkbox" id="set-agent-key-clear" /> 清除已保存的 apiKey</label>`,
      )}
      ${panel(
        "MQTT",
        data.managedDemoMqtt ? "一键演示自动管理连接，每次启动分配本地端口。" : "brokerUrl / clientId / 重连参数；保存后需重启网关",
        data.managedDemoMqtt ? `<div class="notice">本次演示使用 <code>${esc(mqtt.brokerUrl)}</code>，无需填写 MQTT 用户名或密码。模型密钥请填写在上方 Agent 模型区域。</div>` :
        `<div class="grid-2">
          <label class="field"><span>brokerUrl</span><input id="set-mqtt-url" value="${esc(mqtt.brokerUrl || "")}" placeholder="mqtt://127.0.0.1:1884" autocomplete="off" /></label>
          <label class="field"><span>clientId</span><input id="set-mqtt-client" value="${esc(mqtt.clientId || "")}" placeholder="device-agent" autocomplete="off" /></label>
          <label class="field"><span>keepAliveSeconds（5–3600）</span><input id="set-mqtt-keepalive" type="number" min="5" max="3600" value="${esc(String(mqtt.keepAliveSeconds ?? 60))}" /></label>
          <label class="field"><span>reconnectPeriodMs（≥500）</span><input id="set-mqtt-reconnect" type="number" min="500" value="${esc(String(mqtt.reconnectPeriodMs ?? 3000))}" /></label>
          <label class="field"><span>username</span><input id="set-mqtt-user" value="${esc(mqtt.username || "")}" autocomplete="off" /></label>
          <label class="field"><span>password（留空保持）</span><input id="set-mqtt-password" type="password" placeholder="${hasMqttPassword ? "已配置（***）；留空保持" : "未配置"}" autocomplete="new-password" /></label>
        </div>
        <div class="row"><label class="check"><input type="checkbox" id="set-mqtt-auto"${mqtt.autoReconnect !== false ? " checked" : ""} /> autoReconnect</label><label class="check"><input type="checkbox" id="set-mqtt-clean"${mqtt.cleanStart !== false ? " checked" : ""} /> cleanStart</label><label class="check"><input type="checkbox" id="set-mqtt-password-clear" /> 清除 password</label></div>`,
      )}
      ${panel(
        "语音",
        "未接真实通道；这里只持久化配置，不伪造语音能力",
        `<div class="grid-2">
          <label class="check"><input type="checkbox" id="set-voice-enabled"${voice.enabled ? " checked" : ""} /> 启用语音</label>
          <label class="field"><span>provider</span><select id="set-voice-provider">${options(["none", "volcengine", "aliyun", "aws", "elevenlabs"], voice.provider || "none")}</select></label>
          <label class="field"><span>asrSampleRate</span><input id="set-voice-rate" type="number" min="1" value="${esc(String(voice.asrSampleRate ?? 16000))}" /></label>
        </div>`,
      )}
      ${panel(
        "权限",
        "工具白名单：空表示全部允许；保存后重启网关生效",
        tools.length
          ? `<div class="row"><label class="check"><input type="checkbox" id="set-tools-all"${allTools ? " checked" : ""} /> 全部允许（空白名单）</label></div><div class="check-list">${tools
              .map(
                (tool) =>
                  `<label class="check"><input type="checkbox" class="settings-tool" value="${esc(tool.name)}"${allTools || configuredTools.includes(tool.name) ? " checked" : ""} /> <span class="mono">${esc(tool.name)}</span></label>`,
              )
              .join("")}</div>`
          : `<div class="notice">当前作用域没有工具目录；白名单保持原值：${configuredTools.length ? esc(configuredTools.join(", ")) : "全部允许"}。</div>`,
      )}
      <div id="settings-status"></div>
      <div class="row form-actions">
        <button class="primary" type="submit" id="settings-save">保存配置</button>
        <button class="ghost" type="button" id="settings-test">测试连接</button>
        <button class="ghost" type="button" id="settings-reload">重新读取（运行期旧值）</button>
        <span class="muted">保存只写 config.json；模型、MQTT、工具白名单在重启后生效</span>
      </div>
    </form>`;

    const statusNode = view.querySelector("#settings-status");
    const provider = view.querySelector("#set-agent-provider");
    const model = view.querySelector("#set-agent-model");
    const base = view.querySelector("#set-agent-base");
    const key = view.querySelector("#set-agent-key");
    const test = view.querySelector("#test-model");
    const resultText = view.querySelector("#model-result");
    const other = view.querySelector("#other-ai");
    const cloudButton = view.querySelector("#other-cloud");
    const localButton = view.querySelector("#other-local");
    provider.querySelector('[value="custom-cloud"]').textContent = "自定义云端";
    provider.querySelector('[value="custom-local"]').textContent = "自定义本地";
    const resetTest = () => { resultText.textContent = provider.value==="custom-local" ? "将向本机模型发送一条简短试答。" : provider.value==="zhipu" ? "发送一条简短试答，免费服务可能限流。" : "将发送一条简短测试消息，可能产生少量费用。"; };
    function chooseProvider() {
      const ds = provider.value === "deepseek";
      const glm = provider.value === "zhipu";
      const custom = provider.value.startsWith("custom-");
      const onDevice = provider.value === "custom-local";
      other.hidden = !custom;
      for (const [button, selected] of [[cloudButton,!onDevice],[localButton,onDevice]]) {
        button.className = selected ? "primary" : "ghost";
        button.setAttribute("aria-pressed", String(selected));
      }
      for (const [id, selected] of [["use-glm",glm],["use-deepseek",ds],["use-other-ai",custom]]) {
        view.querySelector("#"+id).className = selected ? "primary" : "ghost";
      }
      view.querySelector("#other-help").textContent = onDevice
        ? "填写本机 OpenAI 兼容服务的模型 ID 和接口地址。Ollama 示例为 http://127.0.0.1:11434/v1，LM Studio 示例为 http://127.0.0.1:1234/v1。"
        : "填写云平台提供的模型 ID、HTTPS 接口地址和 API Key。服务需兼容 OpenAI Chat Completions。";
      view.querySelector("#cloud-ai-info").hidden = !ds && !glm && !custom;
      view.querySelector("#cloud-privacy").hidden = onDevice;
      view.querySelector("#cloud-info").textContent = custom ? (onDevice ? "本地服务未启用鉴权时，API Key 可留空。" : "更换接口地址后需重新填写密钥。") : glm ? "智谱免费模型 · 请填写智谱开放平台 API Key，或使用环境变量 ZHIPU_API_KEY。" : "DeepSeek 按量计费，可使用 DEEPSEEK_API_KEY。";
      model.readOnly = glm;
      const local = provider.value === "ollama";
      view.querySelector("#local-ai-info").hidden = !local;
      key.disabled = local;
      view.querySelector("#set-agent-key-clear").disabled = local;
      base.readOnly = ds || local || glm;
      base.value = glm ? "https://open.bigmodel.cn/api/paas/v4" : local ? "http://127.0.0.1:11434/v1" : ds ? "https://api.deepseek.com" : provider.value === agent.provider ? agent.baseUrl || "" : "";
      model.value = glm ? "glm-4.7-flash" : provider.value === agent.provider && agent.model ? agent.model : local ? "qwen3:4b-instruct" : ds ? "deepseek-flash" : "";
      if(custom && provider.value!==agent.provider) {
        base.value = onDevice ? "http://127.0.0.1:11434/v1" : "";
        model.value = "";
      }
      model.placeholder = onDevice ? "输入已安装的模型 ID，例如 qwen3:4b-instruct" : "输入平台提供的模型 ID";
      key.value = "";
      if(ds) model.setAttribute("list","deepseek-models"); else model.removeAttribute("list");
      key.placeholder = local ? "本地模型无需密钥" : hasAgentKey && provider.value === agent.provider ? "已配置，留空保持" : onDevice ? "本地服务未启用鉴权时可留空" : "请输入对应平台的 API Key";
      view.querySelector("#set-agent-key-clear").checked = false;
      resetTest();
    }
    chooseProvider();
    provider.onchange = chooseProvider;
    view.querySelector("#use-glm").onclick = () => {if(provider.value!=="zhipu"){provider.value="zhipu"; chooseProvider();} key.focus();};
    function chooseOther(value) {
      if (provider.value !== value) { provider.value=value; chooseProvider(); }
      model.focus();
    }
    view.querySelector("#use-other-ai").onclick = () => chooseOther(
      provider.value==="ollama" || provider.value==="custom-local" ? "custom-local" : "custom-cloud"
    );
    cloudButton.onclick = () => chooseOther("custom-cloud");
    localButton.onclick = () => chooseOther("custom-local");
    base.oninput = () => {
      key.value = "";
      key.placeholder = provider.value==="custom-local" ? "无需鉴权可留空" : "更换地址后请重新输入密钥";
      resetTest();
    };
    view.querySelector("#use-deepseek").onclick = () => {
      if (provider.value !== "deepseek") { provider.value = "deepseek"; chooseProvider(); }
      key.focus();
    };
    key.oninput = model.oninput = resetTest;
    test.onclick = async () => {
      test.disabled = true;
      resultText.textContent = "正在测试连接…";
      try {
        const reply = await api("/config/test-model",{method:"POST",body:{provider:provider.value,baseUrl:base.value.trim(),model:model.value.trim(),apiKey:key.value.trim()}});
        resultText.textContent = reply.ok ? "连接成功。请保存配置并重启演示程序。" :
          ({401:"密钥无效，请核对。",402:"账户余额不足。",429:"请求过于频繁，请稍后重试。",0:"网络连接失败或超时。"}[reply.status] || "未收到有效回复，HTTP " + reply.status);
      } catch (error) {
        resultText.textContent = ({MODEL_API_KEY_REQUIRED:"请先填写所选平台的 API Key。", MODEL_INVALID:"请填写有效的模型 ID。", MODEL_ENDPOINT_INVALID:"云端请使用 HTTPS 地址，本地请输入 localhost 或 127.0.0.1 的服务地址。"})[error.code] || error.message;
      } finally { test.disabled = false; }
    };
    const toolAll = view.querySelector("#set-tools-all");
    const toolChecks = Array.from(view.querySelectorAll(".settings-tool"));
    const readWhitelist = toolAll ? bindToolWhitelist(toolAll, toolChecks, configuredTools) : null;
    const saveButton = view.querySelector("#settings-save");
    const readFields = () => {
      const number = (id, name) => {
        const value = Number(view.querySelector(id).value);
        if (!Number.isFinite(value)) throw new Error(`${name} 不是数字`);
        return value;
      };
      return {
        agent: {
          provider: view.querySelector("#set-agent-provider").value,
          baseUrl: view.querySelector("#set-agent-base").value.trim(),
          model: view.querySelector("#set-agent-model").value.trim(),
          temperature: number("#set-agent-temp", "temperature"),
          maxTokens: number("#set-agent-max", "maxTokens"),
        },
        mqtt: data.managedDemoMqtt ? {} : {
          brokerUrl: view.querySelector("#set-mqtt-url").value.trim(),
          clientId: view.querySelector("#set-mqtt-client").value.trim(),
          keepAliveSeconds: number("#set-mqtt-keepalive", "keepAliveSeconds"),
          reconnectPeriodMs: number("#set-mqtt-reconnect", "reconnectPeriodMs"),
          autoReconnect: view.querySelector("#set-mqtt-auto").checked,
          cleanStart: view.querySelector("#set-mqtt-clean").checked,
          username: view.querySelector("#set-mqtt-user").value.trim(),
        },
        voice: {
          enabled: view.querySelector("#set-voice-enabled").checked,
          provider: view.querySelector("#set-voice-provider").value,
          asrSampleRate: number("#set-voice-rate", "asrSampleRate"),
        },
      };
    };
    let initial = readFields();
    let initialWhitelist = readWhitelist?.();
    const save = async (event) => {
      event.preventDefault();
      if (saveButton.disabled) return;
      statusNode.innerHTML = "";
      saveButton.disabled = true;
      try {
        const fields = readFields();
        const changed = (section) => Object.fromEntries(
          Object.entries(fields[section]).filter(([key, value]) => value !== initial[section][key]),
        );
        const patch = {
          models: { agent: changed("agent") },
          // 一键演示自行管理 broker：写入保存的凭据会让网关连不上临时端口（DORM_CHECK_TIMEOUT）
          mqtt: data.managedDemoMqtt ? undefined : changed("mqtt"),
          voice: changed("voice"),
        };
        const agentKey = view.querySelector("#set-agent-key").value.trim();
        if (agentKey) patch.models.agent.apiKey = agentKey;
        else if (view.querySelector("#set-agent-key-clear").checked) patch.models.agent.apiKey = null;
        const mqttPassword = data.managedDemoMqtt ? "" : view.querySelector("#set-mqtt-password").value;
        if (mqttPassword) patch.mqtt.password = mqttPassword;
        else if (!data.managedDemoMqtt && view.querySelector("#set-mqtt-password-clear").checked) patch.mqtt.password = null;
        const selected = readWhitelist?.();
        if (toolAll && JSON.stringify(selected) !== JSON.stringify(initialWhitelist)) {
          if (!toolAll.checked && selected.length === 0) {
            throw new Error("至少选择一个工具，或明确选择「全部允许」");
          }
          patch.permissions = { tools: selected };
        }
        if (![patch.models.agent, patch.mqtt, patch.voice, patch.permissions].some((section) =>
          section && Object.keys(section).length > 0
        )) {
          statusNode.innerHTML = '<div class="notice">没有需要保存的改动。</div>';
          return;
        }
        const result = await saveConfigPatch(patch);
        initial = fields;
        initialWhitelist = selected;
        key.value = "";
        view.querySelector("#set-agent-key-clear").checked = false;
        if (!data.managedDemoMqtt) {
          view.querySelector("#set-mqtt-password").value = "";
          view.querySelector("#set-mqtt-password-clear").checked = false;
        }
        statusNode.innerHTML = restartRequiredNotice(result);
        toast("配置已保存", "success");
      } catch (error) {
        statusNode.innerHTML = errorBox(error);
        failToast(error);
      } finally {
        saveButton.disabled = false;
      }
    };
    view.querySelector("#settings-form").addEventListener("submit", save);
    view.querySelector("#settings-test").addEventListener("click", async () => {
      statusNode.innerHTML = '<div class="empty"><span class="spinner"></span> 正在探测 /api/health…</div>';
      try {
        const health = await api("/health", { acceptDegradedHealth: true });
        const checks = health.checks || {};
        statusNode.innerHTML = `<div class="notice">健康状态 <strong>${esc(health.status)}</strong> · database ${checks.database?.ready ? "ready" : "down"} · mqtt ${checks.mqtt?.ready ? "connected" : "offline"} · uptime ${Math.round((health.uptimeMs || 0) / 1000)} s</div>`;
      } catch (error) {
        statusNode.innerHTML = errorBox(error);
      }
    });
    view.querySelector("#settings-reload").addEventListener("click", () => renderRoute());
  }
  // ------------------------------------------------------------------ A2A

  async function renderA2a(view) {
    let data = null;
    let tasks = null;
    let failure = null;
    try {
      [data, tasks] = await Promise.all([api("/a2a/agents"), api("/a2a/tasks?limit=20")]);
    } catch (error) {
      failure = error;
    }
    const agents = asArray(data?.agents);
    const history = asArray(tasks?.tasks);
    const inbound = data?.inbound || {};
    view.innerHTML = `
      <div class="notice">A2A 协作已启用：本网关的 Agent Card 在 <a href="/.well-known/agent-card.json" target="_blank" rel="noreferrer">/.well-known/agent-card.json</a>，JSON-RPC 端点为 <span class="badge-code">POST /a2a</span>。${inbound.enabled ? "入站 Bearer 鉴权已开启。" : "入站未开启：设置 DEVICE_AGENT_A2A_TOKEN 后重启网关。"}</div>
      ${panel(
        "协作 Agent",
        `${agents.length} 个`,
        failure
          ? errorBox(failure)
          : agents.length
            ? `<div class="table-scroll" tabindex="0" role="region" aria-label="协作 Agent"><table><thead><tr><th>ID</th><th>名称</th><th>端点</th><th>最近状态</th><th>操作</th></tr></thead><tbody>${agents
                .map(
                  (agent) => `<tr>
                    <td class="mono">${esc(agent.id)}</td>
                    <td>${esc(agent.name)}</td>
                    <td class="mono truncate" title="${esc(agent.url)}">${esc(agent.url)}</td>
                    <td>${esc(agent.lastStatus == null ? "未调用" : agent.lastStatus === 0 ? "网络错误" : String(agent.lastStatus))}${agent.lastCheckedAt ? `<div class="muted">${esc(fmtTime(agent.lastCheckedAt))}</div>` : ""}</td>
                    <td class="table-actions">
                      <button class="ghost" data-a2a-send="${esc(agent.id)}">发消息</button>
                      <button class="ghost danger" data-a2a-delete="${esc(agent.id)}">删除</button>
                    </td>
                  </tr>`,
                )
                .join("")}</tbody></table></div>`
            : empty("还没有登记协作 Agent。远端需要暴露 POST /a2a（JSON-RPC message/send）。"),
        { actions: `<button class="primary" id="a2a-add">新增 Agent</button>` },
      )}
      ${panel(
        "最近任务",
        `${history.length} 条`,
        history.length
          ? `<div class="table-scroll" tabindex="0" role="region" aria-label="协作任务历史"><table><thead><tr><th>时间</th><th>方向</th><th>Agent</th><th>状态</th><th>请求</th><th>响应</th></tr></thead><tbody>${history
              .map(
                (task) => `<tr>
                  <td class="muted">${esc(fmtTime(task.createdAt))}</td>
                  <td>${esc(task.direction === "inbound" ? "入站" : "出站")}</td>
                  <td class="mono">${esc(task.agentId || "—")}</td>
                  <td>${esc(task.state)}</td>
                  <td class="truncate" title="${esc(task.requestText)}">${esc(String(task.requestText || "").slice(0, 80))}</td>
                  <td class="truncate" title="${esc(task.responseText || task.errorText || "")}">${esc(String(task.responseText || task.errorText || "").slice(0, 80))}</td>
                </tr>`,
              )
              .join("")}</tbody></table></div>`
          : empty("还没有 A2A 任务。"),
      )}`;

    view.querySelector("#a2a-add")?.addEventListener("click", () => openA2aAddModal());
    view.querySelectorAll("[data-a2a-send]").forEach((button) => {
      button.addEventListener("click", () => {
        const agent = agents.find((item) => item.id === button.dataset.a2aSend);
        if (agent) openA2aSendModal(agent);
      });
    });
    view.querySelectorAll("[data-a2a-delete]").forEach((button) => {
      button.addEventListener("click", async () => {
        const agent = agents.find((item) => item.id === button.dataset.a2aDelete);
        if (!agent) return;
        const ok = await confirmAction({
          title: "删除协作 Agent",
          message: `将删除「${agent.name}」的登记，不会影响远端服务。`,
          detail: `DELETE /api/a2a/agents/${agent.id}`,
          confirmText: "删除",
          danger: true,
        });
        if (!ok) return;
        try {
          await api(`/a2a/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
          toast(`已删除 ${agent.id}`, "success");
          renderRoute();
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error");
        }
      });
    });
  }

  function openA2aAddModal() {
    const root = openModal({
      title: "新增协作 Agent",
      sub: "远端需暴露 POST /a2a（JSON-RPC message/send）",
      width: 680,
      body: `
        <div class="grid-2">
          <label class="field"><span>名称</span><input id="a2a-name" placeholder="宿舍边缘 Agent" autofocus /></label>
          <label class="field"><span>ID（可选）</span><input id="a2a-id" placeholder="peer-dorm" /></label>
        </div>
        <label class="field"><span>端点 URL</span><input id="a2a-url" placeholder="http://127.0.0.1:3200" /></label>
        <label class="field"><span>Bearer token（可选）</span><input id="a2a-token" type="password" autocomplete="new-password" placeholder="远端要求的 token" /></label>
        <label class="field"><span>说明</span><input id="a2a-desc" placeholder="用途 / 场景" /></label>`,
      footer: `<button class="ghost" data-modal-close>取消</button><button class="primary" id="a2a-create">保存</button>`,
    });
    root.querySelector("#a2a-create").addEventListener("click", async () => {
      const name = root.querySelector("#a2a-name").value.trim();
      const url = root.querySelector("#a2a-url").value.trim();
      const id = root.querySelector("#a2a-id").value.trim();
      const token = root.querySelector("#a2a-token").value;
      const description = root.querySelector("#a2a-desc").value.trim();
      if (!name || !url) {
        toast("名称和端点 URL 必填", "error");
        return;
      }
      try {
        await api("/a2a/agents", {
          method: "POST",
          body: { name, url, ...(id ? { id } : {}), ...(token ? { token } : {}), description },
        });
        toast("协作 Agent 已登记", "success");
        closeModal();
        renderRoute();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error");
      }
    });
  }

  function openA2aSendModal(agent) {
    const root = openModal({
      title: `向 ${agent.name} 发消息`,
      sub: `POST /api/a2a/agents/${agent.id}/message`,
      width: 680,
      body: `
        <label class="field"><span>消息</span><textarea id="a2a-message" rows="5" autofocus>请汇报你负责场景的当前功率与限电状态。</textarea></label>
        <div id="a2a-reply"></div>`,
      footer: `<button class="ghost" data-modal-close>关闭</button><button class="primary" id="a2a-send">发送</button>`,
    });
    root.querySelector("#a2a-send").addEventListener("click", async () => {
      const message = root.querySelector("#a2a-message").value.trim();
      const reply = root.querySelector("#a2a-reply");
      if (!message) {
        toast("消息不能为空", "error");
        return;
      }
      reply.innerHTML = `<div class="empty"><span class="spinner"></span> 等待远端回答…</div>`;
      try {
        const data = await api(`/a2a/agents/${encodeURIComponent(agent.id)}/message`, {
          method: "POST",
          body: { message },
        });
        const task = data?.task || {};
        reply.innerHTML = panel(
          "远端回答",
          `${task.state || "completed"} · ${task.id || ""}`,
          `<pre class="json">${esc(task.responseText || task.errorText || "（空）")}</pre>`,
          { heading: 3 },
        );
        toast("A2A 任务已完成", "success");
      } catch (error) {
        reply.innerHTML = errorBox(error);
      }
    });
  }

  // ------------------------------------------------------------------ 关于

  async function renderAbout(view) {
    const [version, health] = await Promise.all([api("/version"), api("/health", { acceptDegradedHealth: true })]);
    const checks = health.checks || {};
    view.innerHTML = `
      <div class="cards">
        <div class="card"><div class="label">版本</div><div class="kpi" style="font-size:20px">${esc(version.version)}</div><div class="muted">${esc(version.name)}</div></div>
        <div class="card"><div class="label">健康</div><div class="kpi" style="font-size:20px;color:${health.status === "ok" ? "var(--ok)" : "var(--warn)"}">${esc(health.status)}</div><div class="muted">uptime ${Math.round((health.uptimeMs || 0) / 1000)} s</div></div>
        <div class="card"><div class="label">数据库</div><div class="kpi" style="font-size:20px">${checks.database?.ready ? "ready" : "down"}</div><div class="muted">latency ${esc(checks.database?.latencyMs ?? "—")} ms</div></div>
        <div class="card"><div class="label">MQTT</div><div class="kpi" style="font-size:20px">${checks.mqtt?.ready ? "connected" : "offline"}</div><div class="muted">errors ${esc(checks.mqtt?.errors ?? 0)}</div></div>
      </div>
      ${panel(
        "运行态",
        "",
        `<table class="diagnostics-table"><tbody>
          <tr><th>home</th><td class="mono">${esc(version.home)}</td></tr>
          <tr><th>cloud</th><td class="mono">${esc(version.cloud)}</td></tr>
          <tr><th>iotPlatform</th><td class="mono">${esc(version.iotPlatform)}</td></tr>
          <tr><th>健康检查</th><td><pre class="json">${esc(JSON.stringify(health, null, 2))}</pre></td></tr>
        </tbody></table>`,
      )}`;
  }

  // ------------------------------------------------------------------ 启动

  async function boot() {
    applyTheme();
    let auth = null;
    try {
      auth = await api("/auth/state");
    } catch {
      auth = null;
    }
    if (!auth || !auth.authenticated) {
      if (location.pathname !== "/login") {
        goLogin();
        return;
      }
      renderLogin();
      return;
    }
    state.user = auth.user || "admin";
    if (location.pathname === "/login") {
      location.replace("/workspace/monitoring");
      return;
    }
    renderShell();
    const [, health] = await Promise.allSettled([
      loadProducts(),
      api("/health", { acceptDegradedHealth: true }),
    ]);
    const ready = health.status === "fulfilled" && health.value?.status === "ok";
    const gatewayState = document.querySelector("#gateway-state");
    if (gatewayState) {
      gatewayState.className = `pill ${ready ? "ok" : "warn"}`;
      gatewayState.textContent = ready ? "网关就绪" : "降级运行";
    }
    renderRoute();
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
