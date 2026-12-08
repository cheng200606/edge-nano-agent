import { describe, expect, test } from "bun:test";

import {
  BUILTIN_TOOL_DESCRIPTORS,
  getAgentToolDescriptor,
  listAgentToolDescriptors,
} from "./agent-tool-descriptor";
import {
  CONFIG_DOMAINS,
  DeviceAgentConfigSchema,
  loadDefaultDeviceAgentConfig,
} from "./device-agent-config-schema";
import { normalizeSessionId, SESSION_ID_MAX_LENGTH, validateSessionId } from "./session-contract";

describe("配置契约", () => {
  test("10 个配置域齐全", () => {
    expect(CONFIG_DOMAINS).toHaveLength(10);
    expect(CONFIG_DOMAINS).toContain("mqtt");
    expect(CONFIG_DOMAINS).toContain("models");
    expect(CONFIG_DOMAINS).toContain("permissions");
  });

  test("空配置也能解析出带默认值的完整对象", () => {
    const cfg = loadDefaultDeviceAgentConfig();
    expect(cfg.version).toBe(1);
    expect(cfg.cloud.worker).toBe("standalone");
    expect(cfg.mqtt.brokerUrl).toBe("mqtt://127.0.0.1:1884");
    expect(cfg.models.agent.provider).toBe("mock");
    expect(cfg.models.vision.provider).toBe("mock");
    expect(cfg.logging.level).toBe("info");
    expect(cfg.permissions.tools).toEqual([]);
  });

  test("未知配置域被拒绝（防止 mqqt 这类拼写错误被静默忽略）", () => {
    const r = DeviceAgentConfigSchema.safeParse({ mqqt: { brokerUrl: "x" } });
    expect(r.success).toBe(false);
  });

  test("已知域的部分覆盖生效，其余取默认值", () => {
    const r = DeviceAgentConfigSchema.safeParse({ logging: { level: "debug" } });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.logging.level).toBe("debug");
    expect(r.data.logging.console).toBe(true);
    expect(r.data.mqtt.keepAliveSeconds).toBe(60);
  });

  test("越界的 keepAliveSeconds 被拒绝", () => {
    const r = DeviceAgentConfigSchema.safeParse({ mqtt: { keepAliveSeconds: 99999 } });
    expect(r.success).toBe(false);
  });
});

describe("会话 ID 校验", () => {
  test("正常 ID 通过", () => {
    expect(validateSessionId("s-1").ok).toBe(true);
    expect(validateSessionId("prod:dev-01.abc_1").ok).toBe(true);
  });

  test("控制字符被拒绝", () => {
    const r = validateSessionId(`abc${String.fromCharCode(0)}def`);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SESSION_ID_CONTROL_CHARS");
  });

  test("含路径分隔符与空格的 ID 被拒绝", () => {
    expect(validateSessionId("a/b").ok).toBe(false);
    expect(validateSessionId("a b").ok).toBe(false);
    expect(validateSessionId("..").ok).toBe(false);
  });

  test("超长 ID 被拒绝", () => {
    expect(validateSessionId("a".repeat(SESSION_ID_MAX_LENGTH + 1)).ok).toBe(false);
  });

  test("非法输入兜底成合法 ID", () => {
    const id = normalizeSessionId("a/b");
    expect(validateSessionId(id).ok).toBe(true);
    expect(id.startsWith("session-")).toBe(true);
  });
});

describe("工具描述符", () => {
  test("内置工具都已登记", () => {
    expect(listAgentToolDescriptors().length).toBe(BUILTIN_TOOL_DESCRIPTORS.length);
  });

  test("按名字查得到，分组正确", () => {
    expect(getAgentToolDescriptor("use_command")?.group).toBe("device");
    expect(getAgentToolDescriptor("save_workflow")?.group).toBe("workflow");
    expect(getAgentToolDescriptor("schedule_task")?.group).toBe("timer");
    expect(getAgentToolDescriptor("remember_memory")?.group).toBe("memory");
    expect(getAgentToolDescriptor("read_file")?.group).toBe("workspace");
    expect(getAgentToolDescriptor("use_skill")?.group).toBe("skill");
    expect(getAgentToolDescriptor("nope")).toBeUndefined();
  });

  test("按分组过滤", () => {
    const deviceTools = listAgentToolDescriptors("device").map((d) => d.name);
    expect(deviceTools).toContain("use_command");
    expect(deviceTools).toContain("inspect_device");
    expect(deviceTools).not.toContain("save_workflow");
  });

  test("写文件类工具要求审批", () => {
    expect(getAgentToolDescriptor("write_file")?.approval).toBe("always");
    expect(getAgentToolDescriptor("execute_command")?.approval).toBe("always");
    expect(getAgentToolDescriptor("inspect_device")?.approval).toBe("never");
  });

  /**
   * 防复发：注册表曾只有 10 条而实际装配 19 个工具，导致控制台
   * 有 12 个工具的分组显示 unknown、审批回落成 never（包括 write_file）。
   * 这里把「代码里真实存在的工具名」钉死，少登记一个就红。
   */
  test("所有真实存在的工具都已登记", () => {
    const REAL_TOOL_NAMES = [
      // 设备组
      "inspect_device",
      "use_command",
      "list_devices",
      "list_product_devices",
      "query_metric_page",
      "query_event_page",
      "aggregate_device_history",
      "update_device_state",
      "log_event",
      "query_service_logs",
      // 记忆组
      "remember_memory",
      "search_memory",
      "list_memories",
      "forget_memory",
      // 工作区组
      "read_file",
      "write_file",
      "list_directory",
      "execute_command",
      // 定时组
      "schedule_task",
      "list_scheduled_tasks",
      "update_scheduled_task",
      "cancel_scheduled_task",
      // 工作流组
      "save_workflow",
      "list_workflows",
      "set_workflow_enabled",
      "delete_workflow",
      // 技能组
      "use_skill",
      // A2A 协作组
      "a2a_delegate",
    ] as const;

    const missing = REAL_TOOL_NAMES.filter((name) => getAgentToolDescriptor(name) === undefined);
    expect(missing).toEqual([]);
    // 反向：注册表里不允许留已删除工具的幽灵条目
    const registered = listAgentToolDescriptors().map((d) => d.name);
    const ghosts = registered.filter(
      (name) => !(REAL_TOOL_NAMES as readonly string[]).includes(name),
    );
    expect(ghosts).toEqual([]);
  });
});
