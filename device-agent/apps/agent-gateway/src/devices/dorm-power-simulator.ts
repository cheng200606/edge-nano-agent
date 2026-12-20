import {
  type CommandResponseData,
  commandTopic,
  eventTopic,
  responseTopic,
  telemetryTopic,
} from "@device-agent/iot-platform/providers/default";
import { createLogger, type Logger } from "../utils/logger";
import { ApplianceBank, INVENTORY_COMMAND, SWITCH_COMMAND } from "./appliance-bank";
import { onboardingModelId } from "./device-onboarding";
import {
  DORM_PRODUCT,
  DORM_SAMPLE_MS,
  type DormCommand,
  DormPower,
  POWER_SCENES,
  type PowerScene,
  SHED_LOAD,
} from "./dorm-power";
import { MqttLink } from "./mqtt-link";
import type { PowerCatalog } from "./power-knowledge";
import type { SavedStrategy } from "./power-strategy";

export type DormResponseMode = "normal" | "reject" | "silent";

const applianceSeed: Record<string, string[]> = {
  "dorm-301": ["light", "router", "desk", "fan"],
  "classroom-201": ["light", "projector", "podium", "fan"],
  "charging-01": ["light", "router", "charger"],
};

export function localPowerBroker(): URL {
  const url = new URL(process.env.DORM_MQTT_URL ?? "mqtt://127.0.0.1:1884");
  if (url.protocol !== "mqtt:" || url.hostname !== "127.0.0.1" || url.username || url.password) {
    throw new Error("DORM_BROKER_INVALID: this simulator requires a local MQTT broker");
  }
  return url;
}

export function makePowerSimulator(
  broker: URL,
  scene: PowerScene,
  appliances: boolean,
  catalog?: () => PowerCatalog,
  strategy?: () => SavedStrategy | undefined,
  template = scene.deviceId,
) {
  return new DormPowerSimulator(
    broker.href,
    createLogger(scene.deviceId),
    scene,
    appliances
      ? new ApplianceBank(applianceSeed[template], Date.now, catalog, strategy)
      : undefined,
  );
}

export class DormPowerSimulator {
  readonly power: DormPower;
  mode: DormResponseMode = "normal";
  private readonly link: MqttLink;
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly replies = new Map<
    string,
    { deadlineAt: number; reply: CommandResponseData | null }
  >();
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastOverload: string | undefined;

  constructor(
    url: string,
    private readonly log: Logger,
    private readonly scene: PowerScene = POWER_SCENES[0],
    readonly bank?: ApplianceBank,
  ) {
    this.power = new DormPower(scene);
    this.link = new MqttLink({
      url,
      clientId: `sim-${this.scene.deviceId}-${crypto.randomUUID()}`,
      logger: log,
    });
    if (bank) {
      const topic = "simulation/socket/" + scene.deviceId;
      this.link.subscribe(topic, (_, payload) => {
        let decoded: {
          requestId?: unknown;
          deadline?: unknown;
          input?: { action?: unknown; model?: unknown };
        };
        try {
          decoded = JSON.parse(payload.toString());
        } catch {
          return;
        }
        if (!decoded) return;
        const { requestId, deadline, input } = decoded;
        if (
          typeof requestId !== "string" ||
          !/^[a-f0-9-]{36}$/.test(requestId) ||
          typeof deadline !== "number" ||
          !Number.isFinite(deadline) ||
          deadline < Date.now() ||
          !input
        )
          return;
        const model = onboardingModelId.safeParse(input.model);
        const discovering =
          model.success &&
          (input.action === "discover" || (input.action === "add" && !bank.recognizes(model.data)));
        const accepted = discovering
          ? this.link.publish(
              eventTopic(DORM_PRODUCT, scene.deviceId),
              JSON.stringify({
                type: "info",
                event: "power_device_discovered",
                payload: { modelId: model.data },
              }),
            )
          : bank.change(input);
        const result = !accepted
          ? "rejected"
          : discovering && input.action === "add"
            ? "pending"
            : "accepted";
        this.link.publish(`${topic}/reply/${requestId}`, result, 0);
      });
    }
    this.link.subscribe(commandTopic(DORM_PRODUCT, this.scene.deviceId), (_topic, payload) => {
      this.receive(payload);
    });
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.link.connect();
    this.timer = setInterval(() => this.tick(), DORM_SAMPLE_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    this.replies.clear();
    this.power.interruptSampling();
    await this.link.close();
  }

  replayOverload(): boolean {
    return (
      this.lastOverload !== undefined &&
      this.link.publish(eventTopic(DORM_PRODUCT, this.scene.deviceId), this.lastOverload)
    );
  }

  private tick(): void {
    const now = Date.now();
    for (const [id, entry] of this.replies) {
      if (entry.deadlineAt <= now) this.replies.delete(id);
    }
    if (!this.link.isReady()) {
      this.power.interruptSampling();
      return;
    }
    if (this.bank) {
      const { inventory, event, audit } = this.bank.sample(now);
      const values = {
        totalPowerW: inventory.totalPowerW,
        inventory: { ...inventory, sceneLabel: this.scene.label },
      };
      this.link.publish(
        telemetryTopic(DORM_PRODUCT, this.scene.deviceId),
        JSON.stringify({ ts: now, values }),
      );
      if (event)
        this.link.publish(eventTopic(DORM_PRODUCT, this.scene.deviceId), JSON.stringify(event));
      if (audit) {
        this.link.publish(
          eventTopic(DORM_PRODUCT, this.scene.deviceId),
          JSON.stringify({ type: "info", event: "power_plan_verified", payload: audit }),
        );
      }
      return;
    }
    const sample = this.power.sample(now);
    if (!sample) return;
    this.link.publish(
      telemetryTopic(DORM_PRODUCT, this.scene.deviceId),
      JSON.stringify(sample.telemetry),
    );
    if (sample.event) {
      const payload = JSON.stringify(sample.event);
      if (sample.event.event === "power_over_limit") this.lastOverload = payload;
      this.link.publish(eventTopic(DORM_PRODUCT, this.scene.deviceId), payload);
    }
  }

  private receive(payload: Buffer): void {
    let command: Partial<DormCommand> | null;
    try {
      command = JSON.parse(payload.toString("utf8")) as Partial<DormCommand> | null;
    } catch {
      this.log.warn("dorm command has invalid JSON", { code: "DORM_COMMAND_INVALID" });
      return;
    }
    if (
      !command ||
      typeof command.commandId !== "string" ||
      typeof command.command !== "string" ||
      typeof command.deadlineAt !== "number" ||
      !Number.isFinite(command.deadlineAt) ||
      command.deadlineAt <= Date.now()
    ) {
      return;
    }

    const { commandId, deadlineAt } = command;
    const cached = this.replies.get(commandId);
    if (cached) {
      if (cached.reply) this.publishReply(cached.reply);
      return;
    }
    if (this.pending.has(commandId)) return;
    const request: DormCommand = {
      commandId,
      command: command.command,
      deadlineAt,
      input: command.input,
    };
    const mode =
      request.command === SHED_LOAD ||
      request.command === INVENTORY_COMMAND ||
      request.command === SWITCH_COMMAND
        ? this.mode
        : "normal";
    this.pending.set(
      commandId,
      setTimeout(() => {
        this.pending.delete(commandId);
        if (!this.link.isReady() || Date.now() >= deadlineAt) return;
        const reply = this.respond(request, mode);
        this.replies.set(commandId, { deadlineAt, reply });
        if (reply) this.publishReply(reply);
      }, 800),
    );
  }

  private respond(command: DormCommand, mode: DormResponseMode): CommandResponseData | null {
    if (mode === "silent") return null;
    if (mode === "reject") {
      return {
        commandId: command.commandId,
        ok: false,
        errorCode: "DORM_SIM_REJECTED",
        errorMessage: "Simulator refused to change the load",
      };
    }
    if (this.bank) {
      if (command.command === SWITCH_COMMAND) {
        const errorCode = this.bank.switchPower(command.input, command.commandId);
        return errorCode
          ? {
              commandId: command.commandId,
              ok: false,
              errorCode,
              errorMessage: "Power switch rejected",
            }
          : {
              commandId: command.commandId,
              ok: true,
              response: { key: command.input?.key, power: command.input?.power },
            };
      }
      const ok =
        command.command === INVENTORY_COMMAND &&
        this.bank.apply(
          command.input?.episodeId,
          command.input?.planKey,
          command.commandId,
          Date.now(),
        );
      return {
        commandId: command.commandId,
        ok,
        ...(ok
          ? {
              response: {
                episodeId: command.input?.episodeId,
                decision: this.bank.snapshot().decision,
              },
            }
          : { errorCode: "PLAN_STALE", errorMessage: "Plan is no longer applicable" }),
      };
    }
    return this.power.apply(command, Date.now());
  }

  private publishReply(reply: CommandResponseData): void {
    this.link.publish(responseTopic(DORM_PRODUCT, this.scene.deviceId), JSON.stringify(reply));
  }
}
