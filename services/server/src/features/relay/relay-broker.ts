import {
  connect,
  type Msg,
  type NatsConnection,
  type Status,
  type Subscription
} from "@nats-io/transport-node";
import {
  isConnectProblem,
  type ConnectProblem
} from "@mdbase-dev/connect-protocol";
import {
  NatsFramedTransport,
  NatsFramedTransportError
} from "./relay-broker-framing.js";

const SUBJECT_PREFIX = "mdbase.connect.relay.v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface RelayBrokerConfig {
  servers: string[];
  token: string;
}

export interface RelayBrokerCommand {
  version: 1;
  kind: "deliver" | "policy" | "authorize" | "device_presence";
  message: unknown;
}

export type RelayBrokerError =
  | { kind: "connector"; problem: ConnectProblem; details?: unknown }
  | { kind: "unavailable" | "internal"; code: string; message: string };

export type RelayBrokerReply = {
  version: 1;
  ok: true;
  value?: unknown;
  /** Optional reply detail; `device_presence` reports `old_connector_running` and `not_serving`. */
  detail?: Record<string, unknown>;
} | {
  version: 1;
  ok: false;
  error: RelayBrokerError;
};

export type RelayBrokerBinaryReply = {
  version: 1;
  ok: true;
  value: Uint8Array;
} | {
  version: 1;
  ok: false;
  error: RelayBrokerError;
};

export interface RelayBrokerBinding {
  close(): Promise<void>;
}

export interface RelayBroker {
  bind(input: {
    connectorId: string;
    generation: string;
    handle(command: RelayBrokerCommand): Promise<RelayBrokerReply>;
    handleBinary(frame: Uint8Array): Promise<RelayBrokerBinaryReply>;
    replaced(): void;
  }): Promise<RelayBrokerBinding>;
  request(
    connectorId: string,
    generation: string,
    command: RelayBrokerCommand,
    timeoutMs: number
  ): Promise<RelayBrokerReply>;
  requestBinary(
    connectorId: string,
    generation: string,
    frame: Uint8Array,
    timeoutMs: number
  ): Promise<RelayBrokerBinaryReply>;
  publishReplacement(connectorId: string, generation: string): Promise<void>;
  /** Byte-stream fan-out for mdbase-next Noise pipes (`pipeSubject`); at-most-once, ordered per publisher. */
  subscribePipe(subject: string, handle: (data: Uint8Array) => void): Promise<RelayBrokerBinding>;
  publishPipe(subject: string, data: Uint8Array): Promise<void>;
  /** Privacy-safe counts for the heap gauge. */
  stats(): Record<string, number>;
  ready(): Promise<void>;
  close(): Promise<void>;
}

export class RelayBrokerUnavailableError extends Error {
  readonly ownerUnavailable: boolean;

  constructor(message = "The relay broker is unavailable.", options?: ErrorOptions & { ownerUnavailable?: boolean }) {
    super(message, options);
    this.ownerUnavailable = options?.ownerUnavailable === true;
  }
}

interface LocalBinding {
  connectorId: string;
  generation: string;
  handle(command: RelayBrokerCommand): Promise<RelayBrokerReply>;
  handleBinary(frame: Uint8Array): Promise<RelayBrokerBinaryReply>;
  replaced(): void;
}

/**
 * The zero-dependency broker for single-process and embedded deployments.
 * NATS is an optional transport, not a requirement for self-hosting Connect.
 */
export class LocalRelayBroker implements RelayBroker {
  private readonly bindings = new Map<string, LocalBinding>();
  private readonly pipes = new Map<string, Set<(data: Uint8Array) => void>>();
  private closed = false;

  async bind(input: LocalBinding): Promise<RelayBrokerBinding> {
    this.assertOpen();
    const key = deliverySubject(input.connectorId, input.generation);
    const previous = this.bindings.get(key);
    if (previous) previous.replaced();
    this.bindings.set(key, input);
    return {
      close: async () => {
        if (this.bindings.get(key) === input) this.bindings.delete(key);
      }
    };
  }

  async request(
    connectorId: string,
    generation: string,
    command: RelayBrokerCommand,
    timeoutMs: number
  ): Promise<RelayBrokerReply> {
    this.assertOpen();
    const binding = this.bindings.get(deliverySubject(connectorId, generation));
    if (!binding) throw new RelayBrokerUnavailableError("No relay owns the current connector session.", { ownerUnavailable: true });
    return withLocalTimeout(binding.handle(command), timeoutMs);
  }

  async requestBinary(
    connectorId: string,
    generation: string,
    frame: Uint8Array,
    timeoutMs: number
  ): Promise<RelayBrokerBinaryReply> {
    this.assertOpen();
    const binding = this.bindings.get(deliverySubject(connectorId, generation));
    if (!binding) throw new RelayBrokerUnavailableError("No relay owns the current connector session.", { ownerUnavailable: true });
    return withLocalTimeout(binding.handleBinary(frame), timeoutMs);
  }

  async publishReplacement(connectorId: string, generation: string): Promise<void> {
    this.assertOpen();
    for (const binding of this.bindings.values()) {
      if (binding.connectorId === connectorId && compareGeneration(generation, binding.generation) > 0) {
        binding.replaced();
      }
    }
  }

  async subscribePipe(subject: string, handle: (data: Uint8Array) => void): Promise<RelayBrokerBinding> {
    this.assertOpen();
    const handlers = this.pipes.get(subject) ?? new Set();
    handlers.add(handle);
    this.pipes.set(subject, handlers);
    return {
      close: async () => {
        handlers.delete(handle);
        if (handlers.size === 0 && this.pipes.get(subject) === handlers) this.pipes.delete(subject);
      }
    };
  }

  async publishPipe(subject: string, data: Uint8Array): Promise<void> {
    this.assertOpen();
    for (const handle of this.pipes.get(subject) ?? []) handle(data);
  }

  stats(): Record<string, number> {
    return { bindings: this.bindings.size, pipe_subjects: this.pipes.size };
  }

  async ready(): Promise<void> {
    this.assertOpen();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.bindings.clear();
    this.pipes.clear();
  }

  private assertOpen(): void {
    if (this.closed) throw new RelayBrokerUnavailableError("The relay broker is closed.");
  }
}

function withLocalTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new RelayBrokerUnavailableError(
      "The relay broker request timed out.", { ownerUnavailable: true }
    )), timeoutMs);
    void operation.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error);
      }
    );
  });
}

export class NatsRelayBroker implements RelayBroker {
  private available = true;
  private readonly framed: NatsFramedTransport;

  constructor(
    private readonly connection: NatsConnection,
    private readonly flushTimeoutMs = 1_000
  ) {
    this.framed = new NatsFramedTransport(connection);
    void this.monitorConnection();
  }

  static async connect(config: RelayBrokerConfig): Promise<NatsRelayBroker> {
    const connection = await connect({
      servers: config.servers,
      user: "mdbase-connect",
      pass: `mdbase_${config.token}`,
      name: `mdbase-connect-${process.pid}`,
      waitOnFirstConnect: true,
      maxReconnectAttempts: -1,
      reconnectTimeWait: 500
    });
    return new NatsRelayBroker(connection);
  }

  async subscribePipe(subject: string, handle: (data: Uint8Array) => void): Promise<RelayBrokerBinding> {
    this.assertAvailable();
    const subscription = this.connection.subscribe(subject, {
      callback: (error, message) => {
        if (!error) handle(message.data);
      }
    });
    return { close: async () => subscription.unsubscribe() };
  }

  async publishPipe(subject: string, data: Uint8Array): Promise<void> {
    this.assertAvailable();
    this.connection.publish(subject, data);
  }

  stats(): Record<string, number> {
    return this.framed.stats();
  }

  async bind(input: {
    connectorId: string;
    generation: string;
    handle(command: RelayBrokerCommand): Promise<RelayBrokerReply>;
    handleBinary(frame: Uint8Array): Promise<RelayBrokerBinaryReply>;
    replaced(): void;
  }): Promise<RelayBrokerBinding> {
    this.assertAvailable();
    assertSubjectParts(input.connectorId, input.generation);
    const delivery = this.connection.subscribe(deliverySubject(input.connectorId, input.generation), {
      callback: (error, message) => {
        void this.handleRequest(error, message, input.handle).catch(() => undefined);
      }
    });
    const binaryDelivery = this.connection.subscribe(
      binaryDeliverySubject(input.connectorId, input.generation),
      {
        callback: (error, message) => {
          void this.handleBinaryRequest(error, message, input.handleBinary).catch(() => undefined);
        }
      }
    );
    const replacements = this.connection.subscribe(replacementSubject(input.connectorId), {
      callback: (error, message) => {
        if (error) return;
        const replacement = decodeJson(message.data);
        if (isReplacement(replacement)
            && compareGeneration(replacement.generation, input.generation) > 0) {
          input.replaced();
        }
      }
    });
    await this.connection.flush();
    return new NatsRelayBinding(delivery, binaryDelivery, replacements);
  }

  async request(
    connectorId: string,
    generation: string,
    command: RelayBrokerCommand,
    timeoutMs: number
  ): Promise<RelayBrokerReply> {
    this.assertAvailable();
    assertSubjectParts(connectorId, generation);
    try {
      const response = await this.framed.request(
        deliverySubject(connectorId, generation),
        encodeJson(command),
        timeoutMs
      );
      const reply = decodeJson(response);
      if (!isRelayBrokerReply(reply)) {
        throw new RelayBrokerUnavailableError("The relay broker returned an invalid response.");
      }
      return reply;
    } catch (error) {
      if (error instanceof RelayBrokerUnavailableError) throw error;
      if (isMissingRelayError(error)) {
        throw new RelayBrokerUnavailableError("No relay owns the current connector session.", {
          cause: error, ownerUnavailable: true
        });
      }
      throw new RelayBrokerUnavailableError("The relay broker request failed.", { cause: error });
    }
  }

  async requestBinary(
    connectorId: string,
    generation: string,
    frame: Uint8Array,
    timeoutMs: number
  ): Promise<RelayBrokerBinaryReply> {
    this.assertAvailable();
    assertSubjectParts(connectorId, generation);
    try {
      const response = await this.framed.request(
        binaryDeliverySubject(connectorId, generation),
        frame,
        timeoutMs
      );
      return decodeBinaryReply(response);
    } catch (error) {
      if (error instanceof RelayBrokerUnavailableError) throw error;
      if (isMissingRelayError(error)) {
        throw new RelayBrokerUnavailableError("No relay owns the current connector session.", {
          cause: error, ownerUnavailable: true
        });
      }
      throw new RelayBrokerUnavailableError("The relay broker file request failed.", {
        cause: error
      });
    }
  }

  async publishReplacement(connectorId: string, generation: string): Promise<void> {
    this.assertAvailable();
    assertSubjectParts(connectorId, generation);
    this.connection.publish(replacementSubject(connectorId), encodeJson({ version: 1, generation }));
    await withTimeout(this.connection.flush(), this.flushTimeoutMs);
  }

  async ready(): Promise<void> {
    this.assertAvailable();
    await withTimeout(this.connection.flush(), 1_000);
  }

  async close(): Promise<void> {
    this.available = false;
    this.framed.close();
    if (!this.connection.isClosed()) await this.connection.drain();
  }

  private assertAvailable(): void {
    if (!this.available || this.connection.isClosed()) {
      throw new RelayBrokerUnavailableError("The relay broker is disconnected.");
    }
  }

  private async monitorConnection(): Promise<void> {
    for await (const status of this.connection.status()) {
      logBrokerStatus(status);
      if (status.type === "reconnect") this.available = true;
      if (status.type === "disconnect"
          || status.type === "reconnecting"
          || status.type === "staleConnection"
          || status.type === "forceReconnect"
          || status.type === "close") {
        this.available = false;
      }
    }
  }

  private async handleRequest(
    error: Error | null,
    message: Msg,
    handle: (command: RelayBrokerCommand) => Promise<RelayBrokerReply>
  ): Promise<void> {
    await this.framed.handle(
      error,
      message,
      async (data) => {
        const decoded = decodeJson(data);
        let reply: RelayBrokerReply;
        if (!isRelayBrokerCommand(decoded)) {
          reply = internalError("invalid_broker_command", "The relay command was invalid.");
        } else {
          try {
            reply = await handle(decoded);
          } catch {
            reply = internalError("relay_delivery_failed", "The relay could not deliver the request.");
          }
        }
        return encodeJson(reply);
      },
      () => encodeJson(internalError(
        "relay_broker_payload_invalid",
        "The relay broker message was invalid or exceeded its bounded transport limit."
      ))
    );
  }

  private async handleBinaryRequest(
    error: Error | null,
    message: Msg,
    handle: (frame: Uint8Array) => Promise<RelayBrokerBinaryReply>
  ): Promise<void> {
    await this.framed.handle(
      error,
      message,
      async (data) => {
        let reply: RelayBrokerBinaryReply;
        try {
          reply = await handle(data);
        } catch {
          reply = binaryInternalError(
            "relay_file_delivery_failed",
            "The relay could not deliver the file frame."
          );
        }
        return encodeBinaryReply(reply);
      },
      () => encodeBinaryReply(binaryInternalError(
        "relay_broker_payload_invalid",
        "The relay broker file message was invalid or exceeded its bounded transport limit."
      ))
    );
  }
}

const LOGGED_BROKER_STATUS: Partial<Record<Status["type"], string>> = {
  disconnect: "disconnect",
  reconnect: "reconnect",
  staleConnection: "stale_connection",
  slowConsumer: "slow_consumer"
};

/**
 * Broker transitions, to line up with heap_usage samples. The server address
 * and a slow consumer's subject (which names a connector or pipe) are never
 * logged; a slow consumer reports only how many messages it has pending.
 */
function logBrokerStatus(status: Status): void {
  const transition = LOGGED_BROKER_STATUS[status.type];
  if (!transition) return;
  console.warn("privacy-safe Connect metric", {
    metric: "relay_broker_status",
    status: transition,
    ...(status.type === "slowConsumer" ? { pending_messages: status.pending } : {})
  });
}

class NatsRelayBinding implements RelayBrokerBinding {
  private closed = false;

  constructor(
    private readonly delivery: Subscription,
    private readonly binaryDelivery: Subscription,
    private readonly replacements: Subscription
  ) {}

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.delivery.unsubscribe();
    this.binaryDelivery.unsubscribe();
    this.replacements.unsubscribe();
  }
}

export async function createRelayBroker(config: RelayBrokerConfig | null): Promise<RelayBroker> {
  return config ? NatsRelayBroker.connect(config) : new LocalRelayBroker();
}

/**
 * Subjects of mdbase-next Noise pipes: `open.<connector>` to the instance holding the
 * daemon's bound socket, and `<pipe>.device` / `<pipe>.client` for the two directions.
 */
export function pipeSubject(...parts: string[]): string {
  for (const part of parts) {
    if (!/^[A-Za-z0-9-]+$/.test(part)) throw new TypeError("Relay pipe subject parts must be identifiers.");
  }
  return `${SUBJECT_PREFIX}.pipe.${parts.join(".")}`;
}

function deliverySubject(connectorId: string, generation: string): string {
  return `${SUBJECT_PREFIX}.deliver.${connectorId}.${generation}`;
}

function binaryDeliverySubject(connectorId: string, generation: string): string {
  return `${SUBJECT_PREFIX}.file.${connectorId}.${generation}`;
}

function replacementSubject(connectorId: string): string {
  return `${SUBJECT_PREFIX}.replace.${connectorId}`;
}

function assertSubjectParts(connectorId: string, generation: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connectorId)
      || !/^[0-9]+$/.test(generation)) {
    throw new RelayBrokerUnavailableError("Invalid relay routing metadata.");
  }
}

function isMissingRelayError(error: unknown): boolean {
  return error instanceof NatsFramedTransportError
    && (error.code === "broker_no_responders" || error.code === "broker_response_timeout");
}

function compareGeneration(left: string, right: string): number {
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

function decodeJson(data: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(data));
  } catch {
    return null;
  }
}

function encodeBinaryReply(reply: RelayBrokerBinaryReply): Uint8Array {
  if (!reply.ok) {
    const error = encodeJson(reply);
    const output = new Uint8Array(error.byteLength + 1);
    output[0] = 0;
    output.set(error, 1);
    return output;
  }
  const output = new Uint8Array(reply.value.byteLength + 1);
  output[0] = 1;
  output.set(reply.value, 1);
  return output;
}

function decodeBinaryReply(data: Uint8Array): RelayBrokerBinaryReply {
  if (data.byteLength < 2) {
    throw new RelayBrokerUnavailableError("The relay broker returned an invalid file response.");
  }
  if (data[0] === 1) return { version: 1, ok: true, value: data.slice(1) };
  if (data[0] === 0) {
    const reply = decodeJson(data.subarray(1));
    if (isRelayBrokerReply(reply) && !reply.ok) return reply;
  }
  throw new RelayBrokerUnavailableError("The relay broker returned an invalid file response.");
}

function isRelayBrokerCommand(value: unknown): value is RelayBrokerCommand {
  if (!isObject(value) || value.version !== 1) return false;
  return (value.kind === "deliver" || value.kind === "policy" || value.kind === "authorize" || value.kind === "device_presence") && "message" in value;
}

function isRelayBrokerReply(value: unknown): value is RelayBrokerReply {
  if (!isObject(value) || value.version !== 1 || typeof value.ok !== "boolean") return false;
  if (value.ok) return true;
  if (!isObject(value.error)) return false;
  if (value.error.kind === "connector") return isConnectProblem(value.error.problem);
  return (value.error.kind === "unavailable" || value.error.kind === "internal")
    && typeof value.error.code === "string"
    && typeof value.error.message === "string";
}

function isReplacement(value: unknown): value is { version: 1; generation: string } {
  return isObject(value)
    && value.version === 1
    && typeof value.generation === "string"
    && /^[0-9]+$/.test(value.generation);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function internalError(code: string, message: string): RelayBrokerReply {
  return { version: 1, ok: false, error: { kind: "internal", code, message } };
}

function binaryInternalError(code: string, message: string): RelayBrokerBinaryReply {
  return { version: 1, ok: false, error: { kind: "internal", code, message } };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new RelayBrokerUnavailableError()), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
