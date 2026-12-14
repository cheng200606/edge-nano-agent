# 第 10 章 Web 控制台

> 对应真实产物：发布物 `web/`（270 个资源、23 MB、`index.html` + hash 资源 + gzip）
> 本章产出：一个能登录、能选产品、能对话、能看设备/工作流/定时/日志的控制台。
> 前置：第 7 章 HTTP API 与 SSE。

---

## 10.1 技术栈与产物形态

从发布物能反推出的技术选择：

| 项 | 观察 | 结论 |
| --- | --- | --- |
| 框架 | 产物含 `createRoot`、`react-dom` 引用 | React 18/19 |
| 构建 | `assets/index-<hash>.js` + 同名 `.gz` | Vite（或同类），构建时预压缩 |
| 样式 | 单个 `index-<hash>.css`，类名如 `bg-background text-foreground` | Tailwind + CSS 变量主题 |
| 编辑器 | `WorkspaceMonacoEditor`、`editor.worker`、`codicon.ttf` | Monaco（工作流 JSON / 设备模型编辑） |
| 图布局 | `elk.bundled` | ELK（工作流画布自动布局） |
| 图表 | `LineChart`、`PieChart`、`CategoricalChart`、`MonitoringLineChart` | 自研/轻量图表组件 |
| Markdown | `MarkdownText`、`MessageBubble` | 对话渲染 |
| 代码高亮 | `HighlightedJson` | 设备状态/事件详情 |
| 主题 | `localStorage["device-agent-theme"]` + `class="dark"` | 亮/暗双主题，跟随系统 |
| 国际化 | `index.html` 里按 `navigator.language` 切启动文案 | 至少中英双语 |

教学项目不必复刻这些依赖。最小可用栈：**React + Vite + Tailwind + 一个 SSE 客户端**。Monaco 与 ELK 可以后补。

---

## 10.2 路由：九个页面

```
/login                    登录（支持账号密码 / 跳转式 SSO）
/auth/callback            SSO 回调
/workspace/create         创建产品（从描述生成 DeviceSpec）
/workspace/tools          工具与技能开关
/workspace/workflows      工作流列表 + 画布编辑
/workspace/schedules      定时任务
/workspace/monitoring     实时监控（设备事件流 + 图表）
/workspace/logs           运行日志（tail / 下载）
/workspace/a2a            其他 Agent 与协作
/workspace/settings       Agent 配置、模型、MQTT、语音
/workspace/about          版本与诊断
```

`/workspace/devices` 与 `/workspace/agent-config` 在产物中也存在（chunk 名可证），说明设备列表与 Agent 配置是独立页签或子路由。

路由设计要点：

- **`/workspace/*` 共用一个 Shell**（侧栏 + 顶栏 + 内容区），切换页面不重建外壳。
- **登录态守卫**在 Shell 层做，不在每个页面重复。
- **未知路径回退到 `/workspace/monitoring`**，不要白屏。

---

## 10.3 页面骨架

```
┌──────────────────────────────────────────────────────────┐
│ 顶栏：产品选择器 · 设备选择器 · 主题切换 · 用户菜单        │
├──────────┬───────────────────────────────────────────────┤
│ 侧栏      │ 内容区                                        │
│ 创建      │  ┌─────────────────────┬───────────────────┐  │
│ 工具      │  │ 主区（列表/画布/   │ 详情抽屉/对话面板  │  │
│ 工作流    │  │  图表/日志）        │                   │  │
│ 定时      │  └─────────────────────┴───────────────────┘  │
│ 监控      │                                               │
│ 日志      │                                               │
│ A2A       │                                               │
│ 设置      │                                               │
└──────────┴───────────────────────────────────────────────┘
```

产物里的组件对应关系：

| 组件 | 作用 |
| --- | --- |
| `WorkspacePageShell` | 页面外壳（标题、面包屑、操作区） |
| `WorkspaceSplitLayout` | 左右分栏（列表 + 详情） |
| `WorkspaceSideList` | 左列表（产品/设备/规则/任务） |
| `WorkspaceTabs` | 页内页签 |
| `WorkspaceProductConfigSheet` | 产品配置抽屉 |
| `WorkspaceWorkflowsMenuItem` | 工作流菜单项（含状态点） |
| `WorkspaceFlowNode` | 工作流节点卡片 |
| `WorkspaceChatMessageList` | 对话消息列表 |
| `WorkspaceLogsSidebar` | 日志文件侧栏 |

教学实现建议：**先做 Shell + 一个页面（监控），再复制骨架做其余页面**。九个页面同时开工必然烂尾。

---

## 10.4 数据层：三个客户端

### 10.4.1 REST 客户端

```ts
// web/src/api/client.ts
const BASE = "/api";

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    credentials: "include",
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.code ?? "UNKNOWN", body.error ?? res.statusText);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
```

错误要保留 `code`（第 7.7 节），前端按 `code` 分支（如 `DEVICE_OFFLINE` 显示重试按钮），不要按英文文案匹配。

### 10.4.2 SSE 客户端

```ts
export function subscribe(url: string, handlers: {
  onStatus?: (e: { status: string; text?: string }) => void;
  onError?: (e: unknown) => void;
  onClose?: () => void;
}) {
  const es = new EventSource(url, { withCredentials: true });
  es.addEventListener("status", (ev) => {
    const data = JSON.parse((ev as MessageEvent).data);
    handlers.onStatus?.(data);
    if (data.status === "complete" || data.status === "cancelled") es.close();
  });
  es.addEventListener("error", (ev) => handlers.onError?.(ev));
  es.onerror = () => { /* 浏览器会自动重连；仅在 readyState=CLOSED 时提示 */ };
  return () => es.close();
}
```

`POST + SSE` 不能用 `EventSource`（它只支持 GET）。两个方案：

1. 先用 `POST /api/chat` 创建回合，拿到 `sessionId`，再 `GET /api/chat/stream?sessionId=` 订阅（需要后端支持）。
2. 用 `fetch` + `ReadableStream` 手动解析 SSE（原系统的做法，因为 `POST` 要带 body）。

```ts
const res = await fetch("/api/chat", { method: "POST", body: JSON.stringify(payload), headers: {...} });
const reader = res.body!.getReader();
const decoder = new TextDecoder();
let buf = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\n\n")) >= 0) {
    const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
    const event = /^event: (.+)$/m.exec(frame)?.[1] ?? "message";
    const data = /^data: (.*)$/m.exec(frame)?.[1];
    if (data) dispatch(event, JSON.parse(data));
  }
}
```

### 10.4.3 本地状态

- **选择态**（当前产品、当前设备、主题、语言）放 `localStorage`，刷新后保持。
- **服务端数据**（产品、设备、规则、任务）不要放全局 store 长期缓存，按页面请求 + 短 TTL。
- **流式文本**放组件内部 state，不要进全局 store（每帧都触发全树渲染）。

---

## 10.5 关键页面实现要点

### 10.5.1 创建产品（`/workspace/create`）

流程：

1. 输入一段自然语言描述（"一个带温度传感器和制冷/制热模式的空调"）。
2. 调 `POST /api/products/draft`（或直接用 Agent 会话 + `product-modeling` 技能）生成 DeviceSpec。
3. 在 Monaco 里展示 JSON，右侧实时校验（调 `POST /api/products/validate`）。
4. 保存 → `POST /api/products`，跳转到设备页。

关键交互：**校验错误要定位到行**。Monaco 的 `setModelMarkers` 可以把 `issues[].path` 映射成行列，这是"能用"和"好用"的差别。

### 10.5.2 工作流画布（`/workspace/workflows`）

- 左侧规则列表（含启停开关、最近运行状态点）。
- 右侧画布：节点（trigger / action / switch / join / agent / decision / end）+ 边。
- 节点点击弹出配置面板（表单由 schema 生成，或手写关键字段）。
- 保存前调 `POST /api/workflows/validate`，把 6 条图校验的结果标在节点上。
- 运行历史抽屉：`GET /api/workflows/:id/runs`，点开看步骤级 `ok/durationMs/details`。

画布布局直接用 ELK：

```ts
const elk = new ELK();
const layout = await elk.layout({
  id: "root",
  layoutOptions: { "elk.algorithm": "layered", "elk.direction": "DOWN" },
  children: nodes.map((n) => ({ id: n.id, width: 220, height: 96 })),
  edges: edges.map((e, i) => ({ id: `e${i}`, sources: [e.from], targets: [e.to] })),
});
```

### 10.5.3 监控（`/workspace/monitoring`）

- 顶部：设备状态汇总（在线/离线/异常）。
- 中部：实时事件流（`GET /api/device-events/stream`），按 kind 着色（遥测灰、告警黄、错误红）。
- 底部：指标折线图（选设备 + 选字段 + 时间窗）。

性能要点：事件流可能每秒几十条，**必须节流渲染**（200ms 合并一次），否则 React 直接卡死。

### 10.5.4 定时（`/workspace/schedules`）

- 列表：指令摘要、cron 表达式、下次执行时间（本地时区显示）、状态。
- 创建表单：自然语言指令 + 调度类型 + 表达式 + 时区（默认取浏览器时区）。
- 详情：执行历史（耗时、摘要、错误）。

一个易错点：`nextRunAt` 是 ISO 时间，前端必须按**任务自己的时区**展示，而不是浏览器时区，否则用户会看到"我设的 8 点怎么显示 0 点"。

### 10.5.5 设置（`/workspace/settings`）

分四组：

| 组 | 字段 | 特别注意 |
| --- | --- | --- |
| Agent | 模型 provider/model/baseUrl/apiKey、人格、语言 | apiKey 回显要脱敏（`sk-****`） |
| MQTT | brokerUrl、clientId、重连参数、TLS | 保存后需要重连，提供"测试连接" |
| 语音 | 开关、provider、采样率、音色 | 未配置时禁用相关页面 |
| 权限 | 工具白名单 | 改完影响新会话，老会话需重建 |

密钥字段的处理：**前端永远不接收明文密钥**。后端返回 `hasApiKey: true`，用户不改就不提交该字段；提交空字符串表示"保持不变"，提交 `null` 表示"清除"。

### 10.5.6 日志（`/workspace/logs`）

- `GET /api/logs/files` 列文件。
- `GET /api/logs/tail?file=&lines=200` 拉尾部。
- 轮询（2 秒）而非 SSE：日志量大，SSE 会把浏览器打满。
- 提供"下载"（`/api/logs/download`）与"复制当前视图"。

---

## 10.6 构建与托管

```ts
// vite.config.ts
export default defineConfig({
  base: "/",
  build: {
    outDir: "dist",
    assetsDir: "assets",
    rollupOptions: {
      output: {
        manualChunks: {
          monaco: ["monaco-editor"],
          elk: ["elkjs"],
          charts: ["./src/components/charts"],
        },
      },
    },
  },
});
```

三个产物要求：

1. **文件名带 hash**：`index-DJGXwRQL.js`。配合 `cache-control: immutable`。
2. **预压缩 `.gz`**：服务端直接返回 `.gz` 并加 `content-encoding: gzip`，省 CPU。
3. **入口不缓存**：`index.html` 用 `no-cache`，否则升级后用户还在加载旧资源（旧 hash 已被删，白屏）。

托管方式（第 7.3.4 节）：网关的 HTTP 通道直接服务 `web/` 目录，SPA 回退到 `index.html`。生产环境也可以放 Nginx/CDN，但 `/api` 要反代到网关，且 SSE 必须关闭缓冲。

---

## 10.7 最小实现路径（建议）

不要一上来做九个页面。按这个顺序，每步都能演示：

| 步骤 | 页面 | 依赖 API | 验收 |
| --- | --- | --- | --- |
| 1 | 登录 + Shell | `/api/auth/*` | 能登录、侧栏可切换 |
| 2 | 产品/设备列表 | `/api/products`、`/devices` | 能看到设备与状态 |
| 3 | 对话面板 | `POST /api/chat` | 发一句话能看到流式回复 |
| 4 | 监控 | `/api/device-events/stream` | 事件实时滚动 |
| 5 | 工作流列表 + 运行记录 | `/api/workflows`、`/workflow-runs` | 能启停、能看步骤 |
| 6 | 定时 | `/api/timers` | 能创建、能看历史 |
| 7 | 设置 | `/api/agent-config` | 能改模型并生效 |
| 8 | 工作流画布 | 同上 + Monaco/ELK | 能编辑保存 |
| 9 | 日志/A2A/关于 | `/api/logs`、`/api/a2a` | 只读展示 |

---

## 验收清单（M9-前端）

- [ ] 未登录访问 `/workspace/*` 跳转 `/login`
- [ ] 刷新页面保持产品/设备选择
- [ ] 对话流式渲染，工具调用有状态提示（"正在查询设备…"）
- [ ] 断线后 SSE 自动重连，重连后不重复渲染旧消息
- [ ] 事件流每秒 50 条时页面不卡（节流生效）
- [ ] 工作流保存前校验，错误定位到节点
- [ ] 定时任务的下次执行时间按任务时区显示
- [ ] 密钥字段不回显明文
- [ ] 亮/暗主题跟随系统，手动切换后持久化
- [ ] 构建产物带 hash，`index.html` 不缓存

---

## 常见坑

1. **`EventSource` 发 POST**：不支持。用 fetch 流或"先 POST 再 GET 订阅"。
2. **SSE 没处理 `\n\n` 分帧**：一个 chunk 可能包含多帧或半帧，必须缓冲。
3. **每条 delta 都 `setState`**：高频渲染卡顿，用 `requestAnimationFrame` 或 50ms 合并。
4. **把 apiKey 放进前端 store**：任何 XSS 都能读走。只传 `hasApiKey`。
5. **静态资源 404 后白屏**：SPA 回退必须存在，且 `index.html` 不能长缓存。
6. **时区混用**：后端存 UTC，前端按浏览器时区显示，用户设置的"每天 8 点"看着像 0 点。
7. **工作流画布每次保存都重排**：用户手动调过的位置会被覆盖。布局只在"自动排列"按钮触发。
8. **日志轮询全量拉取**：一次拉 10 MB，浏览器卡死。用 `lines` + `beforeId`。

---

## 本章交付物

```
web/
├─ index.html
├─ src/
│  ├─ main.tsx
│  ├─ routes.tsx
│  ├─ api/{client.ts,sse.ts,types.ts}
│  ├─ components/{shell,split-layout,side-list,tabs,message-list,charts}/
│  └─ pages/{login,create,tools,workflows,schedules,monitoring,logs,a2a,settings,about}/
└─ vite.config.ts
```

下一章：把整个系统打成单文件，跑完 8 个端到端场景。
