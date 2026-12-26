// The senders (NOTIFY-01 step 4): one per notifier kind. Each takes a notifier and a message and returns
// `{ ok: true }` or `{ ok: false, code, why }` where `why` says what happened and what to do. Nothing here
// logs a token, password, signing secret or address. Every call has a timeout. A notifier with a `route`
// goes through the egress door and fails closed: when the route is down nothing is sent direct.
import { createHmac } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import type { StackNotifier } from "@maipai/spec/stack/ts/stack-notifier.js";
import { egressFetch } from "@/egress/door";
import { EgressError } from "@/egress/types";
import type { Message, SendResult, Sender } from "./engine";
import { getNotifierSecret } from "./store";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;
export type EgressFetchLike = (route: string, url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;

/** The line-oriented view of one SMTP connection; the real one wraps net and tls, tests script one. */
export interface SmtpTransport {
  /** One full reply (multi-line replies joined), or throws on close or timeout. */
  read(): Promise<string>;
  write(line: string): Promise<void>;
  startTls(): Promise<void>;
  close(): void;
}
export type SmtpConnect = (host: string, port: number, implicitTls: boolean, timeoutMs: number) => Promise<SmtpTransport>;

export interface SenderOptions {
  fetchImpl?: FetchLike;
  egressFetch?: EgressFetchLike;
  smtpConnect?: SmtpConnect;
  timeoutMs?: number;
  /** The secret for a notifier; the real one decrypts from the store. */
  secretOf?: (notifier: StackNotifier) => string | null;
  stackName?: () => string;
  now?: () => Date;
}

const fail = (code: string, why: string): SendResult => ({ ok: false, code, why });
const OK: SendResult = { ok: true };

function linkLocal(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return /^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host === "fe80::";
}

/** The HMAC-SHA256 signature header value for a webhook body. */
export function signBody(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function makeSenders(options: SenderOptions = {}): Sender[] {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const plainFetch: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const viaRoute: EgressFetchLike = options.egressFetch ?? ((route, url, init) => egressFetch("notify", url, { egress: route, allowPrivate: true, ...init }));
  const secretOf = options.secretOf ?? ((notifier: StackNotifier) => getNotifierSecret(notifier.id));
  const stackName = options.stackName ?? (() => process.env.STACK_NAME ?? "Stack");
  const now = options.now ?? (() => new Date());
  const connect = options.smtpConnect ?? realSmtpConnect;

  /** One HTTP call, direct or through the notifier's route, with a timeout and a plain sentence on failure. */
  async function call(notifier: StackNotifier, url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<{ response: Response } | { error: SendResult }> {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      if (notifier.route !== null) {
        try {
          return { response: await viaRoute(notifier.route, url, { ...init, signal }) };
        } catch (error) {
          if ((error as Error)?.name === "TimeoutError") return { error: fail("timeout", `${notifier.name} did not answer in ${Math.round(timeoutMs / 1000)} seconds. Check the address and try the test again.`) };
          return { error: fail("route_down", error instanceof EgressError ? error.message : `The network route ${notifier.route} is down. Fix it on the Network page or send direct.`) };
        }
      }
      return { response: await plainFetch(url, { ...init, signal }) };
    } catch (error) {
      if ((error as Error)?.name === "TimeoutError") return { error: fail("timeout", `${notifier.name} did not answer in ${Math.round(timeoutMs / 1000)} seconds. Check the address and try the test again.`) };
      return { error: fail("unreachable", `The Stack could not reach ${notifier.name}. Check the address and your network, then test again.`) };
    }
  }

  const telegram: Sender = {
    kind: "telegram",
    async send(notifier, message) {
      const token = secretOf(notifier);
      if (token === null) return fail("telegram_no_token", "This Telegram notifier has no bot token. Paste one from BotFather and save.");
      const config = notifier.config as { chat_id: string };
      const result = await call(notifier, `https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: config.chat_id, text: `${message.title}\n${message.text}`.slice(0, 4000) }),
      });
      if ("error" in result) return result.error;
      const { status } = result.response;
      if (status === 401 || status === 403) return fail("telegram_token_rejected", "Telegram refused the bot token. Paste a new one from BotFather.");
      if (status === 400) return fail("telegram_chat_rejected", "Telegram did not accept the chat id. Message your bot once, then check the chat id.");
      if (status >= 400) return fail("telegram_error", `Telegram answered with an error (${status}). Try the test again in a minute.`);
      return OK;
    },
  };

  const ntfy: Sender = {
    kind: "ntfy",
    async send(notifier, message) {
      const config = notifier.config as { server: string; topic: string };
      const url = new URL(`${config.server.replace(/\/+$/, "")}/${encodeURIComponent(config.topic)}`);
      if (linkLocal(url)) return fail("link_local", "That address is link-local (169.254.x.x or fe80::), which a notifier may not send to. Use a normal address.");
      const headers: Record<string, string> = { Title: message.title.replace(/[^\x20-\x7e]/g, "?"), Priority: message.kind === "open" ? "4" : "3" };
      const token = secretOf(notifier);
      if (token !== null) headers.Authorization = `Bearer ${token}`;
      const result = await call(notifier, url.toString(), { method: "POST", headers, body: message.text });
      if ("error" in result) return result.error;
      const { status } = result.response;
      if (status === 401 || status === 403) return fail("ntfy_rejected", "The ntfy server refused the access token. Paste a new one and save.");
      if (status >= 400) return fail("ntfy_error", `The ntfy server answered with an error (${status}). Check the server address and topic.`);
      return OK;
    },
  };

  const webhook: Sender = {
    kind: "webhook",
    async send(notifier, message) {
      const config = notifier.config as { url: string };
      const url = new URL(config.url);
      if (linkLocal(url)) return fail("link_local", "That address is link-local (169.254.x.x or fe80::), which a notifier may not send to. Use a normal address.");
      const body = JSON.stringify({ id: message.id ?? `msg_${now().getTime().toString(36)}`, level: message.kind === "open" ? "alert" : "info", title: message.title, text: message.text, host: notifier.short_messages ? undefined : stackName(), at: now().toISOString() });
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const secret = secretOf(notifier);
      if (secret !== null) headers["X-Stack-Signature"] = signBody(secret, body);
      const result = await call(notifier, url.toString(), { method: "POST", headers, body });
      if ("error" in result) return result.error;
      const { status } = result.response;
      if (status >= 400) return fail("webhook_error", `The webhook answered with an error (${status}). Check the address and what is listening there.`);
      return OK;
    },
  };

  const email: Sender = {
    kind: "email",
    async send(notifier, message) {
      if (notifier.route !== null) return fail("route_unsupported", "Email cannot use a network route yet, and the Stack will not send it direct. Remove the route from this notifier, or use ntfy or a webhook.");
      const config = notifier.config as { host: string; port: number; from: string; to: string; user: string };
      const password = secretOf(notifier);
      if (password === null) return fail("email_no_password", "This email notifier has no password. Enter the mail account password and save.");
      let transport: SmtpTransport;
      try {
        transport = await connect(config.host, config.port, config.port === 465, timeoutMs);
      } catch {
        return fail("unreachable", `The Stack could not reach the mail server ${config.host}. Check the host and port, then test again.`);
      }
      const expect = async (prefix: string, why: string): Promise<SendResult | null> => {
        const reply = await transport.read();
        return reply.startsWith(prefix) ? null : fail("email_refused", `${why} The server said: ${reply.slice(0, 80).replace(/\s+/g, " ")}`);
      };
      try {
        let problem = await expect("220", "The mail server did not greet the Stack.");
        if (problem) return problem;
        await transport.write(`EHLO ${stackName().replace(/[^A-Za-z0-9.-]/g, "-")}`);
        let ehlo = await transport.read();
        if (config.port !== 465) {
          if (!/STARTTLS/i.test(ehlo)) return fail("email_no_tls", "The mail server does not offer TLS, and the Stack will not send a password without it. Use a server and port that support STARTTLS or TLS.");
          await transport.write("STARTTLS");
          problem = await expect("220", "The mail server refused to start TLS.");
          if (problem) return problem;
          await transport.startTls();
          await transport.write(`EHLO ${stackName().replace(/[^A-Za-z0-9.-]/g, "-")}`);
          ehlo = await transport.read();
        }
        await transport.write(`AUTH PLAIN ${Buffer.from(`\0${config.user}\0${password}`).toString("base64")}`);
        problem = await expect("235", "The mail server refused the user name or password. Check them and save again.");
        if (problem) return problem;
        await transport.write(`MAIL FROM:<${config.from}>`);
        problem = await expect("250", "The mail server refused the from address.");
        if (problem) return problem;
        await transport.write(`RCPT TO:<${config.to}>`);
        problem = await expect("250", "The mail server refused the to address.");
        if (problem) return problem;
        await transport.write("DATA");
        problem = await expect("354", "The mail server would not take the message.");
        if (problem) return problem;
        const safe = (text: string): string => text.replace(/[\r\n]+/g, " ");
        const lines = [`From: ${config.from}`, `To: ${config.to}`, `Subject: ${safe(message.title)}`, `Date: ${now().toUTCString()}`, "Content-Type: text/plain; charset=utf-8", "", ...message.text.split(/\r?\n/).map((line) => (line.startsWith(".") ? `.${line}` : line)), "."];
        await transport.write(lines.join("\r\n"));
        problem = await expect("250", "The mail server did not accept the message.");
        if (problem) return problem;
        await transport.write("QUIT");
        return OK;
      } catch {
        return fail("timeout", `The mail server ${config.host} stopped answering. Check the host and port, then test again.`);
      } finally {
        transport.close();
      }
    },
  };

  return [telegram, ntfy, webhook, email];
}

/** Sends "Test from <Stack name>" through the notifier's own sender. */
export async function testNotifier(notifier: StackNotifier, senders: Sender[], stackName: string = process.env.STACK_NAME ?? "Stack"): Promise<SendResult> {
  const sender = senders.find((candidate) => candidate.kind === notifier.kind);
  if (sender === undefined) return { ok: true };
  const message: Message = { title: `Test from ${stackName}`, text: `Test from ${stackName}. If you can read this, this notifier works.`, kind: "open" };
  return sender.send(notifier, message);
}

// ---- the real SMTP transport ----------------------------------------------------------------

function realSmtpConnect(host: string, port: number, implicitTls: boolean, timeoutMs: number): Promise<SmtpTransport> {
  return new Promise((resolve, reject) => {
    let socket: net.Socket = implicitTls ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buffer = "";
    let waiting: { resolve: (reply: string) => void; reject: (error: Error) => void } | null = null;
    const pump = (): void => {
      const lines = buffer.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i]!) || /^\d{3}$/.test(lines[i]!)) {
          const reply = lines.slice(0, i + 1).join("\n");
          buffer = lines.slice(i + 1).join("\r\n");
          const w = waiting; waiting = null; w?.resolve(reply);
          return;
        }
      }
    };
    const attach = (s: net.Socket): void => {
      s.setTimeout(timeoutMs, () => { const w = waiting; waiting = null; w?.reject(new Error("timeout")); s.destroy(); });
      s.on("data", (chunk) => { buffer += chunk.toString("utf8"); pump(); });
      s.on("error", (error) => { const w = waiting; waiting = null; w?.reject(error); });
      s.on("close", () => { const w = waiting; waiting = null; w?.reject(new Error("closed")); });
    };
    attach(socket);
    socket.once(implicitTls ? "secureConnect" : "connect", () => resolve({
      read: () => new Promise((res, rej) => { waiting = { resolve: res, reject: rej }; pump(); }),
      write: (line) => new Promise((res, rej) => socket.write(`${line}\r\n`, (error) => (error ? rej(error) : res()))),
      startTls: () => new Promise((res, rej) => {
        socket.removeAllListeners("data");
        const upgraded = tls.connect({ socket, servername: host }, () => { socket = upgraded; attach(upgraded); res(); });
        upgraded.once("error", rej);
      }),
      close: () => socket.destroy(),
    }));
    socket.once("error", reject);
  });
}
