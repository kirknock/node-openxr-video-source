// Adapted from node-openxr-android-camera-web/server/xrcam-socket.ts (each xrcam client keeps its own copy;
// PROTOCOL.md in node-openxr-android-camera-server): takes the phone's ws:// URL as configured.
/**
 * One xrcam connection to a phone (PROTOCOL.md sections 2-5): the
 * WebSocket, the HMAC handshake, the AES-GCM records each way, and the
 * payloads parsed with protocol.ts. Used by VideoPanelAPI, which keeps the
 * connection up.
 *
 * The end of the connection is told once, through onClose, as a reason a
 * person can act on: wrong key, nothing listening, replaced by another
 * client, another protocol version.
 */
import WebSocket from "ws";
import {
  CLOSE_AUTH,
  CLOSE_PROTOCOL,
  CLOSE_REPLACED,
  CLOSE_TIMEOUT,
  PROTOCOL_VERSION,
  ProtocolError,
  RecordOpener,
  RecordSealer,
  WS_PATH,
  clientMac,
  deriveSessionKeys,
  macEquals,
  newNonce,
  parsePayload,
  serverMac,
  type Payload,
} from "./protocol.js";

const HANDSHAKE_TIMEOUT_MS = 5000;

/** Why the connection ended. Only "closed" and "dropped" are worth retrying. */
export type CloseKind = "closed" | "dropped" | "auth-failed" | "replaced" | "version" | "unreachable";

export interface CloseInfo {
  kind: CloseKind;
  message: string;
}

export interface XrcamSocketEvents {
  /** Authenticated; records may be sent. */
  onReady(): void;
  /** One record from the phone, decrypted and parsed; [plain] is its plaintext. */
  onPayload(payload: Payload, plain: Buffer): void;
  onClose(info: CloseInfo): void;
}

export class XrcamSocket {
  /** The phone's host, and host:port for messages. */
  readonly host: string;
  readonly where: string;
  private readonly ws: WebSocket;
  private sealer: RecordSealer | null = null;
  private closed = false;
  /** Set when we close or fail, so the close event reports our reason rather than the code. */
  private ownClose: CloseInfo | null = null;

  /** [url]: ws://<phone>:<port>/xrcam (a URL without a path gets /xrcam). */
  constructor(
    readonly url: string,
    key: string,
    private readonly events: XrcamSocketEvents,
  ) {
    const parsed = new URL(url);
    if (parsed.pathname === "/" || parsed.pathname === "") parsed.pathname = WS_PATH;
    this.host = parsed.hostname;
    this.where = parsed.host;
    const keyBytes = Buffer.from(key, "utf8");
    this.ws = new WebSocket(parsed.href, { perMessageDeflate: false, handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
    let serverNonce: Buffer | null = null;
    const clientNonce = newNonce();
    let opener: RecordOpener | null = null;
    const authTimer = setTimeout(() => this.fail({ kind: "dropped", message: `${this.where} did not finish the handshake in time` }, CLOSE_TIMEOUT), HANDSHAKE_TIMEOUT_MS);

    this.ws.on("message", (data: Buffer, isBinary: boolean) => {
      try {
        if (!isBinary) {
          if (opener !== null) throw new ProtocolError("text frame after auth-ok");
          const msg = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
          if (msg.type === "hello" && serverNonce === null) {
            if (msg.v !== PROTOCOL_VERSION) {
              this.fail({ kind: "version", message: `${this.where} speaks xrcam protocol v${String(msg.v)}, this client v${PROTOCOL_VERSION}: update the Android app` }, CLOSE_PROTOCOL);
              return;
            }
            if (typeof msg.serverNonce !== "string") throw new ProtocolError("hello without serverNonce");
            serverNonce = Buffer.from(msg.serverNonce, "base64");
            const mac = clientMac(keyBytes, serverNonce, clientNonce).toString("base64");
            this.ws.send(JSON.stringify({ type: "auth", clientNonce: clientNonce.toString("base64"), mac }));
            return;
          }
          if (msg.type === "auth-ok" && serverNonce !== null && typeof msg.mac === "string") {
            if (!macEquals(Buffer.from(msg.mac, "base64"), serverMac(keyBytes, serverNonce, clientNonce))) {
              this.fail({ kind: "auth-failed", message: `${this.where} did not prove it has the key (wrong key, or not an xrcam server)` }, CLOSE_AUTH);
              return;
            }
            clearTimeout(authTimer);
            const keys = deriveSessionKeys(keyBytes, serverNonce, clientNonce);
            opener = new RecordOpener(keys.s2c);
            this.sealer = new RecordSealer(keys.c2s);
            this.events.onReady();
            return;
          }
          throw new ProtocolError(`unexpected ${String(msg.type)} during the handshake`);
        }
        if (opener === null) throw new ProtocolError("binary frame before auth-ok");
        const plain = opener.open(data);
        this.events.onPayload(parsePayload(plain), plain);
      } catch (e) {
        this.fail({ kind: "dropped", message: `protocol error from ${this.where}: ${(e as Error).message}` }, CLOSE_PROTOCOL);
      }
    });

    this.ws.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(authTimer);
      if (this.ownClose !== null) return;
      const message =
        e.code === "ECONNREFUSED"
          ? `no xrcam server at ${this.where} (connection refused: is the app's server running?)`
          : e.code === "EHOSTUNREACH" || e.code === "ENETUNREACH" || e.code === "ETIMEDOUT" || e.message.includes("timed out")
            ? `${this.where} is not reachable (${e.code ?? e.message})`
            : e.code === "ENOTFOUND"
              ? `unknown host ${this.host}`
              : `${this.where}: ${e.message}`;
      this.ownClose = { kind: "unreachable", message };
    });

    this.ws.on("close", (code: number, reason: Buffer) => {
      clearTimeout(authTimer);
      if (this.closed) return;
      this.closed = true;
      this.sealer = null;
      const text = reason.toString("utf8");
      const info: CloseInfo =
        this.ownClose ??
        (code === CLOSE_AUTH
          ? { kind: "auth-failed", message: `${this.where} refused the key (wrong key)` }
          : code === CLOSE_REPLACED
            ? { kind: "replaced", message: `another client took ${this.where} (the phone serves one client at a time)` }
            : code === CLOSE_PROTOCOL
              ? { kind: "dropped", message: `${this.where} closed: protocol error${text ? ` (${text})` : ""}` }
              : code === 1000
                ? { kind: "closed", message: `${this.where} closed the connection${text ? ` (${text})` : ""}` }
                : { kind: "dropped", message: `connection to ${this.where} lost (${code}${text ? ` ${text}` : ""})` });
      this.events.onClose(info);
    });
  }


  get ready(): boolean {
    return this.sealer !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /** Bytes queued to the phone. */
  get bufferedAmount(): number {
    return this.ws.bufferedAmount;
  }

  /** Sends one payload as a record; false when not authenticated (it is then dropped). */
  send(plain: Uint8Array): boolean {
    if (!this.ready) return false;
    this.ws.send(this.sealer!.seal(plain));
    return true;
  }

  /** Closes cleanly (1000); onClose then reports [message] as "closed". */
  close(message = "client closed"): void {
    if (this.closed) return;
    this.ownClose ??= { kind: "closed", message };
    if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
    else this.ws.close(1000, "client closed");
  }

  private fail(info: CloseInfo, code: number): void {
    if (this.ownClose === null) this.ownClose = info;
    if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
    else this.ws.close(code, info.kind);
  }
}
