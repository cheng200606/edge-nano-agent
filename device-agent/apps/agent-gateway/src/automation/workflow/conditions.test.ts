/**
 * 条件与模板单测（指南 8.3 / 8.4 的“三个坑”逐条钉死）：
 *   - 8 个操作符
 *   - 类型不匹配一律 false（尤其 "25" > 24）
 *   - contains 对对象返回 false
 *   - 模板缺失字段 → 空串（不是 undefined）
 *   - 模板根字段白名单
 */
import { describe, expect, test } from "bun:test";

import { conditionMatches, conditionsMatch, readPath } from "./conditions";
import type { WorkflowCondition } from "./schema";
import { collectTemplateIssues, renderDeep, renderTemplate } from "./templates";

function condition(op: WorkflowCondition["op"], path: string, value?: unknown): WorkflowCondition {
  return { op, path, ...(value !== undefined ? { value } : {}) } as WorkflowCondition;
}

const event = {
  deviceId: "d1",
  productId: "p1",
  payload: { temperature: 31, labels: ["hot", "indoor"], nested: { a: { b: 2 } } },
  reportedState: { mode: "cool" },
  metadata: { floor: 3 },
  eventName: "report",
  eventType: "alert",
  occurredAt: 1_700_000_000_000,
};

describe("readPath 点路径", () => {
  test("按段取值，支持多层嵌套", () => {
    expect(readPath(event, "payload.temperature")).toBe(31);
    expect(readPath(event, "payload.nested.a.b")).toBe(2);
    expect(readPath(event, "metadata.floor")).toBe(3);
  });

  test("中间不是对象 / 字段缺失 / 值为 null 都返回 undefined", () => {
    expect(readPath(event, "payload.temperature.value")).toBeUndefined();
    expect(readPath(event, "missing.field")).toBeUndefined();
    expect(readPath(null, "payload.temperature")).toBeUndefined();
    expect(readPath(42, "payload")).toBeUndefined();
  });

  test("危险路径段一律当作不存在", () => {
    expect(readPath(event, "__proto__.polluted")).toBeUndefined();
    expect(readPath(event, "payload.constructor")).toBeUndefined();
    expect(readPath(event, "payload.prototype")).toBeUndefined();
  });
});

describe("8 个条件操作符", () => {
  test("exists：存在且非 null 为真", () => {
    expect(conditionMatches(event, condition("exists", "payload.temperature"))).toBe(true);
    expect(conditionMatches(event, condition("exists", "payload.missing"))).toBe(false);
    expect(conditionMatches(event, condition("exists", "payload.nothing"))).toBe(false);
    expect(
      conditionMatches({ payload: { nothing: null } }, condition("exists", "payload.nothing")),
    ).toBe(false);
  });

  test("eq / neq 严格相等，不做类型转换", () => {
    expect(conditionMatches(event, condition("eq", "payload.temperature", 31))).toBe(true);
    expect(conditionMatches(event, condition("eq", "payload.temperature", "31"))).toBe(false);
    expect(conditionMatches(event, condition("neq", "payload.temperature", 30))).toBe(true);
    expect(conditionMatches(event, condition("neq", "payload.temperature", "31"))).toBe(true);
  });

  test("gt / gte / lt / lte 只对数字比较，字符串返回 false", () => {
    expect(conditionMatches(event, condition("gt", "payload.temperature", 30))).toBe(true);
    expect(conditionMatches(event, condition("gt", "payload.temperature", 31))).toBe(false);
    expect(conditionMatches(event, condition("gte", "payload.temperature", 31))).toBe(true);
    expect(conditionMatches(event, condition("lt", "payload.temperature", 32))).toBe(true);
    expect(conditionMatches(event, condition("lte", "payload.temperature", 30))).toBe(false);

    const stringTelemetry = { payload: { temperature: "31" } };
    expect(conditionMatches(stringTelemetry, condition("gt", "payload.temperature", 24))).toBe(
      false,
    );
    expect(conditionMatches(stringTelemetry, condition("lte", "payload.temperature", 100))).toBe(
      false,
    );
  });

  test("contains：字符串子串 / 数组元素；对象与数字 false", () => {
    expect(conditionMatches(event, condition("contains", "reportedState.mode", "coo"))).toBe(true);
    expect(conditionMatches(event, condition("contains", "payload.labels", "hot"))).toBe(true);
    expect(conditionMatches(event, condition("contains", "payload.labels", "cold"))).toBe(false);
    expect(conditionMatches(event, condition("contains", "payload.temperature", "3"))).toBe(false);
    expect(conditionMatches(event, condition("contains", "payload.nested", "a"))).toBe(false);
  });

  test("一批条件按 AND 求值，空数组通过", () => {
    expect(conditionsMatch(event, [])).toBe(true);
    expect(
      conditionsMatch(event, [
        condition("gt", "payload.temperature", 30),
        condition("eq", "reportedState.mode", "cool"),
      ]),
    ).toBe(true);
    expect(
      conditionsMatch(event, [
        condition("gt", "payload.temperature", 30),
        condition("eq", "reportedState.mode", "heat"),
      ]),
    ).toBe(false);
  });
});

describe("模板渲染", () => {
  test("数字 / 布尔 / 字符串按原值渲染", () => {
    expect(renderTemplate("温度 {{payload.temperature}}℃", event)).toBe("温度 31℃");
    expect(renderTemplate("device={{deviceId}}", event)).toBe("device=d1");
    expect(renderTemplate("t={{eventType}}", event)).toBe("t=alert");
  });

  test("缺失字段回退空串，绝不出现 undefined", () => {
    expect(renderTemplate("温度 {{payload.missing}}℃", event)).toBe("温度 ℃");
    expect(renderTemplate("{{payload.nothing}}", event)).toBe("");
    expect(renderTemplate("{{no.such.path}}", event)).toBe("");
    expect(renderTemplate("x{{payload.temperature}}", { payload: {} })).toBe("x");
  });

  test("未知根字段被白名单挡掉", () => {
    expect(renderTemplate("{{internalSecret}}", event)).toBe("");
    expect(renderTemplate("{{__proto__.x}}", event)).toBe("");
  });

  test("嵌套对象序列化为 JSON", () => {
    expect(renderTemplate("{{payload.nested}}", event)).toBe('{"a":{"b":2}}');
  });

  test("renderDeep 递归渲染对象与数组", () => {
    expect(
      renderDeep({ message: "t={{payload.temperature}}", list: ["{{deviceId}}", 3] }, event),
    ).toEqual({ message: "t=31", list: ["d1", 3] });
  });

  test("collectTemplateIssues 标出具体字段路径与非法根", () => {
    const issues = collectTemplateIssues(
      { actions: [{ message: "{{secret.value}}" }, { topic: "{{deviceId}}" }] },
      "actions",
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe("actions.actions[0].message");
    expect(issues[0]?.code).toBe("TEMPLATE_ROOT_NOT_ALLOWED");
  });
});
