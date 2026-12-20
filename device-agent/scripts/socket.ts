import mqtt from "mqtt";
import { APPLIANCES } from "../apps/agent-gateway/src/devices/appliance-bank";
import { onboardingModelId } from "../apps/agent-gateway/src/devices/device-onboarding";
import { POWER_SCENES } from "../apps/agent-gateway/src/devices/dorm-power";

export async function socketInput(
  node: string,
  action: string,
  value: string,
  watts?: number,
  broker = process.env.DORM_MQTT_URL ?? "mqtt://127.0.0.1:1884",
) {
  const url = new URL(broker);
  if (url.protocol !== "mqtt:" || url.hostname !== "127.0.0.1")
    throw new Error("需要本机 MQTT 服务");
  const client = await mqtt.connectAsync(url.href, { reconnectPeriod: 0, connectTimeout: 4000 });
  const requestId = crypto.randomUUID();
  const topic = "simulation/socket/" + node;
  const ack = topic + "/reply/" + requestId;
  try {
    await client.subscribeAsync(ack);
    const response = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("设备端未响应，请确认 demo:power 正在运行并检查监测节点名称")),
        5000,
      );
      client.on("message", (received, payload) => {
        if (received !== ack) return;
        clearTimeout(timer);
        resolve(payload.toString());
      });
    });
    const input = { action, model: value, key: value, watts };
    client.publish(topic, JSON.stringify({ requestId, deadline: Date.now() + 4000, input }), {
      qos: 0,
      retain: false,
    });
    const status = await response;
    if (status !== "accepted" && status !== "pending")
      throw new Error("插座拒绝操作，请检查接口编号、设备类型、功率或可用容量");
    return status;
  } finally {
    await client.endAsync(true);
  }
}

if (import.meta.main) {
  const [node, verb, value, power] = process.argv.slice(2);
  const actions: Record<string, string> = {
    plug: "add",
    discover: "discover",
    unplug: "remove",
    load: "usage",
    resume: "resume",
  };
  if (
    !POWER_SCENES.some((scene) => scene.deviceId === node) ||
    !Object.hasOwn(actions, verb ?? "") ||
    !value ||
    ((verb === "plug" || verb === "discover") && !onboardingModelId.safeParse(value).success) ||
    (verb === "load" && (!power || !/^\d+$/.test(power)))
  ) {
    process.stderr.write(
      "用法：bun run socket <节点> discover <型号> | plug <型号> | unplug <编号> | load <编号> <瓦数> | resume <编号>\n",
    );
    process.stderr.write(
      POWER_SCENES.map((s) => s.deviceId).join(" / ") +
        "\n" +
        APPLIANCES.map((a) => a.id + "=" + a.label).join("，") +
        "\n",
    );
    process.exitCode = 1;
  } else {
    try {
      const result = await socketInput(
        node,
        actions[verb],
        value,
        power === undefined ? undefined : Number(power),
      );
      process.stdout.write(
        result === "pending"
          ? "已发现未知型号，请到控制台「创建设备模型 → 设备发现与接入审核」处理。\n"
          : "模拟插座已收到操作。\n",
      );
    } catch (error) {
      process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
      process.exitCode = 1;
    }
  }
}
