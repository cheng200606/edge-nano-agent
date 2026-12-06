/**
 * Device Agent 控制台（零依赖手写 SPA）。
 *
 * 设计约束（老师指南 10-Web控制台.md）：
 *   - 九个 workspace 页面共用一个 Shell，切换不重建外壳；
 *   - POST + SSE 不能用 EventSource，这里用 fetch + ReadableStream 手动分帧；
 *   - 选择态（产品、主题）进 localStorage；流式文本只放组件内部，不进全局缓存；
 *   - 401 统一跳登录，登录后回到原路径。
 */
(() => {
  "use strict";

  const API = "/api";
  const THEME_KEY = "device-agent-theme";
  const PRODUCT_KEY = "device-agent-product";
  const PAGES = {
    "/workspace/monitoring": ["实时监控", "设备状态、事件流与对话"],
    "/workspace/devices": ["产品与设备", "设备影子、详情与命令"],
    "/workspace/create": ["创建产品", "从 DeviceSpec 描述新建设备模型"],
    "/workspace/tools": ["工具与技能", "当前作用域真实装配的工具目录"],
    "/workspace/workflows": ["工作流", "规则列表、启停与运行记录"],
    "/workspace/schedules": ["定时任务", "Cron / Interval / Once 与执行历史"],
    "/workspace/logs": ["运行日志", "JSONL 日志文件与尾部查看"],
    "/workspace/settings": ["设置", "Agent 模型、MQTT 与权限（只读回显）"],
    "/workspace/a2a": ["A2A", "与其他 Agent 的协作（设计边界）"],
    "/workspace/about": ["关于", "版本、健康检查与运行态诊断"],
  };

  const state = {
    user: null,
    products: [],
    productId: null,
    devices: [],
    deviceId: null,
    sessionId: null,
    promptKind: "none",
  };
  let pollTimer = null;
  let clockTimer = null;

  // ------------------------------------------------------------------ 工具

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function fmtTime(ms) {
    if (!ms) return "—";
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  }

  function fmtAgo(ms) {
    if (!ms) return "—";
    const diff = Date.now() - ms;
    if (diff < 60_000) return `${Math.max(1, Math.round(diff / 1000))} 秒前`;
    if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
    return `${Math.round(diff / 86_400_000)} 天前`;
  }

  function short(value, max = 80) {
    const text = String(value ?? "");
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }

  class ApiError extends Error {
    constructor(status, code, message) {
      super(message || code);
      this.status = status;
      this.code = code;
    }
  }

  async function api(path, options = {}) {
    const init = { credentials: "include", ...options };
    if (options.body !== undefined && typeof options.body !== "string") {
      init.body = JSON.stringify(options.body);
      init.headers = { "content-type": "application/json", ...(options.headers || {}) };
    }
    const res = await fetch(`${API}${path}`, init);
    if (res.status === 401 && !path.startsWith("/auth/")) {
      goLogin();
      throw new ApiError(401, "UNAUTHORIZED", "登录已失效");
    }
    const text = await res.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      throw new ApiError(
        res.status,
        (body && body.code) || `HTTP_${res.status}`,
        (body && body.message) || res.statusText,
      );
    }
    return body;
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

  function toast(text, kind = "info") {
    const node = document.querySelector("#status-msg");
    if (!node) return;
    node.textContent = text;
    node.dataset.kind = kind;
    setTimeout(() => {
      if (node.textContent === text) node.textContent = "就绪";
    }, 4000);
  }

  function errorBox(error) {
    const code = error instanceof ApiError ? error.code : "UNEXPECTED_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    return `<div class="error-box"><span class="badge-code">${esc(code)}</span> ${esc(message)}</div>`;
  }

  function empty(text) {
    return `<div class="empty">${esc(text)}</div>`;
  }

  function panel(title, sub, body, options = {}) {
    return `<section class="panel">
      <div class="panel-head"><div><h2>${esc(title)}</h2>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div>${options.actions || ""}</div>
      <div class="panel-body${options.flush ? " flush" : ""}">${body}</div>
    </section>`;
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }

  function applyTheme() {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "dark" || stored === "light") return setTheme(stored);
    setTheme(window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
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
    root.innerHTML = `<form class="login-card" id="login-form">
      <h1>Device Agent 控制台</h1>
      <p>登录后访问产品、设备、工作流与对话。会话 cookie 12 小时有效。</p>
      <div class="form">
        <label class="field"><span>账号</span><input name="username" value="admin" autocomplete="username" required /></label>
        <label class="field"><span>口令</span><input name="password" type="password" autocomplete="current-password" required autofocus /></label>
        <div id="login-error"></div>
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
        location.replace(next.startsWith("/") ? next : "/workspace/monitoring");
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
      link.classList.toggle("active", link.getAttribute("href") === location.pathname);
    });
    const page = PAGES[location.pathname] || PAGES["/workspace/monitoring"];
    document.querySelector("#page-title").textContent = page[0];
    document.querySelector("#page-sub").textContent = page[1];
    document.title = `${page[0]} · Device Agent 控制台`;

    bindOnce();
    renderProductSelect();
    status("就绪");
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = setInterval(() => {
      const clock = document.querySelector("#status-clock");
      if (clock) clock.textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    }, 1000);
  }

  let bound = false;
  function bindOnce() {
    if (bound) return;
    bound = true;

    document.addEventListener("click", (event) => {
      const link = event.target.closest("a[href^='/workspace']");
      if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      navigate(link.getAttribute("href"));
    });

    document.querySelector("#theme-toggle").addEventListener("click", () => {
      setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    });

    document.querySelector("#logout").addEventListener("click", async () => {
      try {
        await api("/auth/logout", { method: "POST" });
      } catch {
        // 会话本来就失效时也直接回登录页
      }
      location.replace("/login");
    });

    document.querySelector("#product-select").addEventListener("change", (event) => {
      state.productId = event.target.value || null;
      state.sessionId = null;
      if (state.productId) localStorage.setItem(PRODUCT_KEY, state.productId);
      else localStorage.removeItem(PRODUCT_KEY);
      renderRoute();
    });

    window.addEventListener("popstate", renderRoute);
  }

  function renderProductSelect() {
    const select = document.querySelector("#product-select");
    if (!select) return;
    if (state.products.length === 0) {
      select.innerHTML = '<option value="">（无产品）</option>';
      select.disabled = true;
      return;
    }
    select.disabled = false;
    select.innerHTML = state.products
      .map(
        (product) =>
          `<option value="${esc(product.id)}"${product.id === state.productId ? " selected" : ""}>${esc(product.name || product.id)}</option>`,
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
    if (!PAGES[location.pathname]) {
      history.replaceState(null, "", "/workspace/monitoring");
    }
    renderShell();
    const view = document.querySelector("#view");
    if (!view) return;
    view.innerHTML = '<div class="empty"><span class="spinner"></span> 加载中…</div>';
    const renderer = RENDERERS[location.pathname] || renderMonitoring;
    try {
      await renderer(view);
    } catch (error) {
      view.innerHTML = errorBox(error);
    }
  }

  async function loadProducts() {
    const data = await api("/products");
    state.products = data.products || [];
    const stored = localStorage.getItem(PRODUCT_KEY);
    const found = state.products.find((product) => product.id === stored);
    state.productId = found ? found.id : state.products[0]?.id || null;
    if (state.productId) localStorage.setItem(PRODUCT_KEY, state.productId);
    return state.products;
  }

  async function loadDevices() {
    if (!state.productId) {
      state.devices = [];
      return [];
    }
    const data = await api(`/products/${encodeURIComponent(state.productId)}/devices`);
    state.devices = data.devices || [];
    if (!state.devices.some((device) => device.id === state.deviceId)) {
      state.deviceId = state.devices[0]?.id || null;
    }
    return state.devices;
  }

  // ------------------------------------------------------------------ 监控

  async function renderMonitoring(view) {
    const [products, devices] = await Promise.all([loadProducts(), loadDevices()]);
    renderProductSelect();
    if (!state.productId) {
      view.innerHTML = panel(
        "还没有产品",
        "先创建产品，再接入设备",
        `${empty("当前没有任何产品。")}<div class="row"><a class="primary" href="/workspace/create" style="display:inline-block;padding:8px 14px;border-radius:8px;background:var(--accent);color:#fff">去创建产品</a></div>`,
      );
      return;
    }
    const online = devices.filter((device) => device.status === "online").length;
    const card = (kpi, label, tone = "") =>
      `<div class="card"><div class="kpi ${tone}">${esc(kpi)}</div><div class="label">${esc(label)}</div></div>`;

    view.innerHTML = `
      <div class="cards">
        ${card(products.length, "产品")}
        ${card(devices.length, "设备")}
        ${card(online, "在线", "ok")}
        ${card(devices.length - online, "离线", devices.length - online > 0 ? "warn" : "")}
      </div>
      <div class="split">
        <div style="display:flex;flex-direction:column;gap:18px;min-width:0">
          ${panel(
            "设备",
            `${state.productId} · 点击「查看」加载设备详情`,
            devices.length === 0
              ? empty("该产品下还没有注册设备。")
              : `<table><thead><tr><th>设备</th><th>状态</th><th>最近上报</th><th>遥测</th><th></th></tr></thead><tbody>
                  ${devices
                    .map(
                      (device) => `<tr>
                        <td class="mono">${esc(device.id)}</td>
                        <td><span class="pill ${device.status === "online" ? "ok" : "warn"}">${esc(device.status)}</span></td>
                        <td class="muted">${esc(fmtAgo(device.lastSeenAt))}</td>
                        <td class="mono muted">${esc(short(JSON.stringify(device.reportedState || {}), 60))}</td>
                        <td><button class="ghost" data-inspect="${esc(device.id)}">查看</button></td>
                      </tr>`,
                    )
                    .join("")}
                </tbody></table>`,
            { flush: true, actions: '<button class="ghost" id="refresh-monitor">刷新</button>' },
          )}
          ${panel("事件流", "最新 12 条（3 秒轮询）", '<div class="event-list" id="event-list">' + empty("加载中…") + "</div>", { flush: true })}
        </div>
        ${panel(
          "对话",
          "SSE：tool_start → tool_result → delta → done",
          `<div class="chat">
            <div class="chat-log" id="chat-log"></div>
            <div class="chat-input">
              <select id="prompt-kind" title="提示词任务（FR-27，tools=none）">
                <option value="none">普通对话</option>
                <option value="device.modeling">device.modeling</option>
                <option value="device.simulator.behavior">device.simulator.behavior</option>
                <option value="device.icon.select">device.icon.select</option>
                <option value="device.event.payload.generate">device.event.payload.generate</option>
                <option value="sdk.bundle.enhance">sdk.bundle.enhance</option>
              </select>
              <input id="chat-input" placeholder="问：当前设备在线情况？" />
              <button class="primary" id="chat-send">发送</button>
            </div>
          </div>`,
        )}
      </div>`;

    const refresh = async () => {
      await loadDevices();
      renderRoute();
    };
    view.querySelector("#refresh-monitor").addEventListener("click", refresh);
    view.querySelectorAll("[data-inspect]").forEach((button) => {
      button.addEventListener("click", () => inspectDevice(button.dataset.inspect));
    });

    bindChat(view);
    startEventPoll(view);
  }

  function bindChat(view) {
    const log = view.querySelector("#chat-log");
    const input = view.querySelector("#chat-input");
    const send = view.querySelector("#chat-send");
    const kind = view.querySelector("#prompt-kind");
    if (!state.sessionId) state.sessionId = `console-${Date.now().toString(36)}`;
    state.promptKind = "none";

    kind.addEventListener("change", () => {
      state.promptKind = kind.value;
    });

    const add = (role, text, extraClass = "") => {
      const node = document.createElement("div");
      node.className = `msg ${role} ${extraClass}`.trim();
      node.textContent = text;
      log.appendChild(node);
      log.scrollTop = log.scrollHeight;
      return node;
    };

    const run = async () => {
      const message = input.value.trim();
      if (!message && state.promptKind === "none") return;
      input.value = "";
      send.disabled = true;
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
                  ensureAssistant();
                  assistant.dataset.done = "1";
                  const box = log.lastElementChild;
                  if (box) box.scrollTop = box.scrollHeight;
                }
              }
            }
            index = buffer.indexOf("\n\n");
          }
        }
      } catch (error) {
        add("tool", `✕ ${error instanceof ApiError ? error.code : "ERROR"} ${error.message}`);
      } finally {
        if (assistant) assistant.dataset.done = "1";
        send.disabled = false;
        log.scrollTop = log.scrollHeight;
      }
    };

    send.addEventListener("click", run);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        run();
      }
    });
  }

  function startEventPoll(view) {
    const list = view.querySelector("#event-list");
    if (!list || !state.productId || !state.deviceId) {
      if (list) list.innerHTML = empty("没有可观察的设备。");
      return;
    }
    const deviceId = state.deviceId;
    const load = async () => {
      try {
        const events = await api(
          `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(deviceId)}/events?limit=12`,
        );
        if (!Array.isArray(events) || events.length === 0) {
          list.innerHTML = empty("暂时没有事件。");
          return;
        }
        list.innerHTML = events
          .slice(0, 12)
          .map((event) => {
            const type = event.type || "event";
            const tone = type === "alarm" || type === "error" ? type : "";
            return `<div class="event"><span class="time">${esc(new Date(event.occurredAt || event.createdAt).toLocaleTimeString("zh-CN", { hour12: false }))}</span><span class="type ${tone}">${esc(type)}</span><span class="mono muted">${esc(short(JSON.stringify(event.detail || {}), 90))}</span></div>`;
          })
          .join("");
      } catch (error) {
        list.innerHTML = errorBox(error);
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
      showModal(`设备 ${deviceId}`, `<pre class="json">${esc(JSON.stringify(data, null, 2))}</pre>`);
    } catch (error) {
      showModal(`设备 ${deviceId}`, errorBox(error));
    }
  }

  function showModal(title, body) {
    const old = document.querySelector("#modal");
    if (old) old.remove();
    const node = document.createElement("div");
    node.id = "modal";
    node.style.cssText =
      "position:fixed;inset:0;background:rgba(0,0,0,.45);display:grid;place-items:center;padding:24px;z-index:50";
    node.innerHTML = `<div class="panel" style="width:min(760px,94vw);max-height:86vh;display:flex;flex-direction:column">
      <div class="panel-head"><h2>${esc(title)}</h2><button class="ghost" id="modal-close">关闭</button></div>
      <div class="panel-body" style="overflow:auto">${body}</div>
    </div>`;
    document.body.appendChild(node);
    const close = () => node.remove();
    node.querySelector("#modal-close").addEventListener("click", close);
    node.addEventListener("click", (event) => {
      if (event.target === node) close();
    });
  }

  // ------------------------------------------------------------------ 设备

  async function renderDevices(view) {
    const [products, devices] = await Promise.all([loadProducts(), loadDevices()]);
    renderProductSelect();
    if (!state.productId) {
      view.innerHTML = panel("产品与设备", "", empty("还没有产品，请先创建。"));
      return;
    }
    const product = products.find((item) => item.id === state.productId);
    const commands = Object.keys(product?.deviceSpec?.commands || {});
    view.innerHTML = `
      ${panel(
        "产品",
        "选择产品影响顶部选择器与所有页面",
        `<div class="row">${products
          .map(
            (item) =>
              `<a href="/workspace/devices" data-product="${esc(item.id)}" class="pill${item.id === state.productId ? " ok" : ""}" style="cursor:pointer">${esc(item.name || item.id)}</a>`,
          )
          .join("")}</div>`,
      )}
      ${panel(
        "设备",
        `${products.length} 个产品 / 本产品 ${devices.length} 台设备`,
        devices.length === 0
          ? empty("该产品下还没有设备。")
          : `<table><thead><tr><th>设备</th><th>状态</th><th>最近上报</th><th>期望状态</th><th>操作</th></tr></thead><tbody>${devices
              .map(
                (device) => `<tr>
                  <td class="mono">${esc(device.id)}</td>
                  <td><span class="pill ${device.status === "online" ? "ok" : "warn"}">${esc(device.status)}</span></td>
                  <td class="muted">${esc(fmtTime(device.lastSeenAt))}</td>
                  <td class="mono muted">${esc(short(JSON.stringify(device.desiredState || {}), 40))}</td>
                  <td><button class="ghost" data-inspect="${esc(device.id)}">详情</button></td>
                </tr>`,
              )
              .join("")}</tbody></table>`,
        { flush: true },
      )}
      ${panel(
        "下发命令",
        commands.length > 0 ? "走真实 MQTT 并等待台账回执" : "该产品 DeviceSpec 没有定义命令",
        commands.length === 0
          ? empty("DeviceSpec.commands 为空。")
          : `<div class="form">
              <label class="field"><span>设备</span><select id="cmd-device">${devices.map((device) => `<option value="${esc(device.id)}">${esc(device.id)}</option>`).join("")}</select></label>
              <label class="field"><span>命令</span><select id="cmd-name">${commands.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join("")}</select></label>
              <label class="field"><span>参数（JSON）</span><textarea id="cmd-input">{}</textarea></label>
              <div class="row"><button class="primary" id="cmd-send">下发并等待回执</button><span class="muted" id="cmd-result"></span></div>
            </div>`,
      )}`;

    view.querySelectorAll("[data-product]").forEach((node) => {
      node.addEventListener("click", (event) => {
        event.preventDefault();
        state.productId = node.dataset.product;
        localStorage.setItem(PRODUCT_KEY, state.productId);
        state.sessionId = null;
        renderRoute();
      });
    });
    view.querySelectorAll("[data-inspect]").forEach((button) => {
      button.addEventListener("click", () => inspectDevice(button.dataset.inspect));
    });
    const send = view.querySelector("#cmd-send");
    if (send) {
      send.addEventListener("click", async () => {
        const result = view.querySelector("#cmd-result");
        result.textContent = "下发中…";
        try {
          const input = JSON.parse(view.querySelector("#cmd-input").value || "{}");
          const response = await api(
            `/products/${encodeURIComponent(state.productId)}/devices/${encodeURIComponent(view.querySelector("#cmd-device").value)}/commands`,
            {
              method: "POST",
              body: { id: view.querySelector("#cmd-name").value, input },
            },
          );
          result.innerHTML = `<span class="badge-code">${esc(response?.code || "OK")}</span> ${esc(short(JSON.stringify(response), 120))}`;
        } catch (error) {
          result.innerHTML = errorBox(error);
        }
      });
    }
  }

  // ------------------------------------------------------------------ 创建产品

  async function renderCreate(view) {
    const sample = {
      name: "demo-sensor",
      commands: {
        read_temp: { parameters: {} },
        set_mode: { parameters: { mode: { type: "string", required: true } } },
      },
    };
    view.innerHTML = panel(
      "创建产品",
      "id 会进入 MQTT 主题，只允许字母、数字、下划线与连字符",
      `<form class="form" id="create-form">
        <label class="field"><span>产品 ID</span><input name="id" placeholder="demo-sensor" required /></label>
        <label class="field"><span>名称</span><input name="name" placeholder="演示传感器" /></label>
        <label class="field"><span>描述</span><input name="description" placeholder="可选" /></label>
        <label class="field"><span>DeviceSpec（JSON）</span><textarea name="deviceSpec" spellcheck="false">${esc(JSON.stringify(sample, null, 2))}</textarea></label>
        <div id="create-error"></div>
        <div class="row"><button class="primary" type="submit">保存</button><span class="muted">保存后可继续注册设备或直接对话</span></div>
      </form>`,
    );
    const form = view.querySelector("#create-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const errorNode = view.querySelector("#create-error");
      errorNode.innerHTML = "";
      const data = new FormData(form);
      let deviceSpec;
      try {
        deviceSpec = JSON.parse(String(data.get("deviceSpec") || "{}"));
      } catch {
        errorNode.innerHTML = errorBox(new ApiError(400, "INVALID_JSON", "DeviceSpec 不是合法 JSON"));
        return;
      }
      try {
        await api("/products", {
          method: "POST",
          body: {
            id: data.get("id"),
            name: data.get("name") || data.get("id"),
            description: data.get("description") || "",
            deviceSpec,
          },
        });
        await loadProducts();
        state.productId = String(data.get("id"));
        localStorage.setItem(PRODUCT_KEY, state.productId);
        navigate("/workspace/devices");
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
      }
    });
  }

  // ------------------------------------------------------------------ 工具

  async function renderTools(view) {
    const data = await api("/tool-catalog");
    const tools = data.tools || [];
    const groups = {};
    for (const tool of tools) {
      const group = tool.group || "other";
      (groups[group] ||= []).push(tool);
    }
    view.innerHTML = panel(
      "工具目录",
      `真实装配 ${data.count ?? tools.length} 个工具（不是描述符表全量）`,
      `<table><thead><tr><th>工具</th><th>分组</th><th>审批</th><th>说明</th></tr></thead><tbody>${tools
        .map(
          (tool) => `<tr><td class="mono">${esc(tool.name)}</td><td>${esc(tool.group || "other")}</td><td>${esc(tool.approval || "never")}</td><td class="muted">${esc(short(tool.description, 110))}</td></tr>`,
        )
        .join("")}</tbody></table>`,
      { flush: true },
    );
    if (tools.length === 0) view.innerHTML = panel("工具目录", "", empty("当前作用域没有装配任何工具。"));
    void groups;
  }

  // ------------------------------------------------------------------ 工作流

  async function renderWorkflows(view) {
    const data = await api("/workflows?limit=50");
    const items = data.items || [];
    view.innerHTML = panel(
      "工作流规则",
      `共 ${data.total ?? items.length} 条；画布编辑不在本轮范围`,
      items.length === 0
        ? empty("还没有工作流规则。可用 REST 创建，或等后续版本提供可视化编辑。")
        : `<table><thead><tr><th>规则</th><th>状态</th><th>触发</th><th>操作</th></tr></thead><tbody>${items
            .map(
              (workflow) => `<tr>
                <td><div class="mono">${esc(workflow.name || workflow.id)}</div><div class="muted" style="font-size:11px">${esc(workflow.id)}</div></td>
                <td><span class="pill ${workflow.enabled ? "ok" : ""}">${workflow.enabled ? "启用" : "停用"}</span></td>
                <td class="mono muted">${esc(short(JSON.stringify(workflow.trigger || {}), 60))}</td>
                <td class="row"><button class="ghost" data-toggle="${esc(workflow.id)}" data-enabled="${workflow.enabled ? "1" : "0"}">${workflow.enabled ? "停用" : "启用"}</button><button class="ghost" data-runs="${esc(workflow.id)}">运行记录</button></td>
              </tr>`,
            )
            .join("")}</tbody></table>`,
      { flush: true },
    );
    view.querySelectorAll("[data-toggle]").forEach((button) => {
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          await api(`/workflows/${encodeURIComponent(button.dataset.toggle)}/enable`, {
            method: "POST",
            body: { enabled: button.dataset.enabled !== "1" },
          });
          toast("已更新规则状态");
          renderRoute();
        } catch (error) {
          toast(error.code || "更新失败", "error");
          button.disabled = false;
        }
      });
    });
    view.querySelectorAll("[data-runs]").forEach((button) => {
      button.addEventListener("click", async () => {
        try {
          const runs = await api(`/workflows/${encodeURIComponent(button.dataset.runs)}/runs?limit=20`);
          showModal(
            "运行记录",
            `<pre class="json">${esc(JSON.stringify(runs, null, 2))}</pre>`,
          );
        } catch (error) {
          showModal("运行记录", errorBox(error));
        }
      });
    });
  }

  // ------------------------------------------------------------------ 定时

  async function renderSchedules(view) {
    const data = await api("/timers?limit=50");
    const items = data.items || [];
    view.innerHTML = `
      ${panel(
        "定时任务",
        `共 ${data.total ?? items.length} 条；nextRunAt 按任务自身时区展示`,
        items.length === 0
          ? empty("还没有定时任务。")
          : `<table><thead><tr><th>指令</th><th>调度</th><th>时区</th><th>下次执行</th><th>状态</th><th>操作</th></tr></thead><tbody>${items
              .map(
                (timer) => `<tr>
                  <td>${esc(short(timer.instruction, 48))}</td>
                  <td class="mono">${esc(timer.scheduleKind)} · ${esc(timer.scheduleExpr)}</td>
                  <td class="mono muted">${esc(timer.timezone)}</td>
                  <td class="muted">${esc(fmtTime(timer.nextRunAt))}</td>
                  <td><span class="pill ${timer.status === "active" ? "ok" : "warn"}">${esc(timer.status)}</span></td>
                  <td><button class="ghost" data-timer-runs="${esc(timer.timerId)}">执行历史</button></td>
                </tr>`,
              )
              .join("")}</tbody></table>`,
        { flush: true },
      )}
      ${panel(
        "新建定时任务",
        "自然语言指令 + 调度表达式；执行策略按创建时快照",
        `<div class="form">
          <label class="field"><span>指令</span><input id="timer-instruction" placeholder="每小时汇总一次设备在线情况" /></label>
          <div class="row">
            <label class="field" style="flex:1"><span>类型</span><select id="timer-kind"><option value="cron">cron</option><option value="interval">interval</option><option value="once">once</option></select></label>
            <label class="field" style="flex:2"><span>表达式</span><input id="timer-expr" value="0 * * * *" /></label>
            <label class="field" style="flex:1"><span>时区</span><input id="timer-tz" value="Asia/Shanghai" /></label>
          </div>
          <div id="timer-error"></div>
          <div class="row"><button class="primary" id="timer-create">创建</button></div>
        </div>`,
      )}`;

    view.querySelectorAll("[data-timer-runs]").forEach((button) => {
      button.addEventListener("click", async () => {
        try {
          const runs = await api(`/timers/${encodeURIComponent(button.dataset.timerRuns)}/runs?limit=20`);
          showModal("执行历史", `<pre class="json">${esc(JSON.stringify(runs, null, 2))}</pre>`);
        } catch (error) {
          showModal("执行历史", errorBox(error));
        }
      });
    });
    view.querySelector("#timer-create").addEventListener("click", async () => {
      const errorNode = view.querySelector("#timer-error");
      errorNode.innerHTML = "";
      try {
        await api("/timers", {
          method: "POST",
          body: {
            instruction: view.querySelector("#timer-instruction").value,
            scheduleKind: view.querySelector("#timer-kind").value,
            scheduleExpr: view.querySelector("#timer-expr").value,
            timezone: view.querySelector("#timer-tz").value,
          },
        });
        toast("定时任务已创建");
        renderRoute();
      } catch (error) {
        errorNode.innerHTML = errorBox(error);
      }
    });
  }

  // ------------------------------------------------------------------ 日志

  async function renderLogs(view) {
    const files = await api("/logs/files");
    const items = files.files || [];
    view.innerHTML = panel(
      "日志文件",
      "JSONL，按天切分；查看尾部 200 行",
      items.length === 0
        ? empty("还没有日志文件。")
        : `<div class="row" style="margin-bottom:12px"><select id="log-file">${items
            .map(
              (file) => `<option value="${esc(file.name)}">${esc(file.name)}（${Math.max(1, Math.round(file.size / 1024))} KB）</option>`,
            )
            .join("")}</select><button class="primary" id="log-load">加载尾部</button><button class="ghost" id="log-refresh">刷新列表</button></div>
          <pre class="json" id="log-tail" style="max-height:520px">（尚未加载）</pre>`,
    );
    const tail = view.querySelector("#log-tail");
    const load = async () => {
      const name = view.querySelector("#log-file")?.value;
      if (!name) return;
      tail.textContent = "加载中…";
      try {
        const data = await api(`/logs/tail?file=${encodeURIComponent(name)}&lines=200`);
        tail.textContent = (data.lines || []).join("\n") || "（空文件）";
      } catch (error) {
        tail.textContent = `${error.code || "ERROR"}: ${error.message}`;
      }
    };
    const loadButton = view.querySelector("#log-load");
    const refreshButton = view.querySelector("#log-refresh");
    loadButton?.addEventListener("click", load);
    refreshButton?.addEventListener("click", () => renderRoute());
    if (items.length > 0) load();
  }

  // ------------------------------------------------------------------ 设置

  async function renderSettings(view) {
    const data = await api("/config");
    const config = data.config || {};
    const agent = config.models?.agent || {};
    const mqtt = config.mqtt || {};
    const permissions = config.permissions || {};
    view.innerHTML = panel(
      "运行配置（只读）",
      "密钥字段由后端脱敏；修改请直接编辑 .device_agent/config.json 后重启",
      `<div class="cards">
        <div class="card"><div class="label">模型</div><div class="kpi" style="font-size:18px">${esc(agent.provider || "—")}</div><div class="muted">${esc(agent.model || "默认")}</div></div>
        <div class="card"><div class="label">MQTT</div><div class="kpi" style="font-size:18px">${esc(mqtt.brokerUrl || "—")}</div><div class="muted">clientId ${esc(mqtt.clientId || "—")}</div></div>
        <div class="card"><div class="label">工具白名单</div><div class="kpi" style="font-size:18px">${(permissions.tools || []).length || "全部"}</div><div class="muted">空数组 = 不裁剪</div></div>
        <div class="card"><div class="label">运行角色</div><div class="kpi" style="font-size:18px">${esc(config.cloud?.worker || "standalone")}</div><div class="muted">cloud.instanceId ${esc(config.cloud?.instanceId || "—")}</div></div>
      </div>
      <h3 style="margin:18px 0 8px;font-size:14px">原始配置（已脱敏）</h3>
      <pre class="json">${esc(JSON.stringify(config, null, 2))}</pre>`,
    );
  }

  // ------------------------------------------------------------------ A2A

  async function renderA2a(view) {
    let data = null;
    let failure = null;
    try {
      data = await api("/a2a/agents");
    } catch (error) {
      failure = error;
    }
    view.innerHTML = `
      <div class="notice">A2A 属于 LU-08 的设计边界：本轮没有接其他 Agent。这里的接口返回 <span class="badge-code">implemented=false</span>，不伪造在线列表。</div>
      ${panel(
        "已发现的 Agent",
        failure ? "" : `implemented=${data?.implemented === true ? "true" : "false"}`,
        failure ? errorBox(failure) : empty("0 个（A2A 未实现）"),
      )}`;
  }

  // ------------------------------------------------------------------ 关于

  async function renderAbout(view) {
    const [version, health] = await Promise.all([api("/version"), api("/health")]);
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
        `<table><tbody>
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
    try {
      await loadProducts();
    } catch (error) {
      document.querySelector("#view").innerHTML = errorBox(error);
      return;
    }
    const health = await api("/health").catch(() => null);
    const gatewayState = document.querySelector("#gateway-state");
    if (gatewayState) {
      const ready = health?.status === "ok";
      gatewayState.className = `pill ${ready ? "ok" : "warn"}`;
      gatewayState.textContent = ready ? "网关就绪" : "降级运行";
    }
    renderRoute();
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
