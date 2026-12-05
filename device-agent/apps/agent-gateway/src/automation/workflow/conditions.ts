/**
 * 条件求值（指南 8.3）。
 *
 * 三条不可妥协的语义：
 *   1. 类型不匹配一律 false：`"25" > 24` 在 JS 里是 true，会让“温度 > 24”
 *      在字符串遥测上误触发，所以数值比较必须先做 typeof 检查。
 *   2. `contains` 对对象返回 false，绝不 JSON.stringify 后 includes。
 *   3. 点路径只读自有属性链上的普通值，`__proto__` / `prototype` / `constructor`
 *      一律当作不存在（schema 已挡，这里再兜一层）。
 */
import type { WorkflowCondition } from "./schema";

const DANGEROUS_PATH_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/** 点路径取值：任一段不是对象就返回 undefined。 */
export function readPath(obj: unknown, path: string): unknown {
  let current: unknown = obj;
  for (const segment of path.split(".")) {
    if (DANGEROUS_PATH_SEGMENTS.has(segment)) return undefined;
    if (current === null || typeof current !== "object") return undefined;
    if (!Object.hasOwn(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** 单个条件求值。类型不匹配返回 false，不做隐式转换。 */
export function conditionMatches(event: unknown, condition: WorkflowCondition): boolean {
  const actual = readPath(event, condition.path);
  switch (condition.op) {
    case "exists":
      return actual !== undefined && actual !== null;
    case "eq":
      return actual === condition.value;
    case "neq":
      return actual !== condition.value;
    case "gt":
      return (
        typeof actual === "number" &&
        typeof condition.value === "number" &&
        actual > condition.value
      );
    case "gte":
      return (
        typeof actual === "number" &&
        typeof condition.value === "number" &&
        actual >= condition.value
      );
    case "lt":
      return (
        typeof actual === "number" &&
        typeof condition.value === "number" &&
        actual < condition.value
      );
    case "lte":
      return (
        typeof actual === "number" &&
        typeof condition.value === "number" &&
        actual <= condition.value
      );
    case "contains":
      if (typeof actual === "string") return actual.includes(String(condition.value));
      if (Array.isArray(actual)) return actual.includes(condition.value);
      // 对象 / number / null 一律 false
      return false;
    default:
      return false;
  }
}

/** 一组条件按 AND 求值（空数组 = 通过）。 */
export function conditionsMatch(event: unknown, conditions: readonly WorkflowCondition[]): boolean {
  return conditions.every((condition) => conditionMatches(event, condition));
}

/** 供审计：返回每个条件的命中情况（switch 步骤 details 用）。 */
export function evaluateConditions(
  event: unknown,
  conditions: readonly WorkflowCondition[],
): Array<{ path: string; op: string; matched: boolean }> {
  return conditions.map((condition) => ({
    path: condition.path,
    op: condition.op,
    matched: conditionMatches(event, condition),
  }));
}
