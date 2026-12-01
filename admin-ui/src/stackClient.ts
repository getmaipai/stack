// The admin page's `StackClient` for the shared AI and models page (STACK-MODELS-PAGE-01): one adapter over the same-origin
// `/stack/v1/*` routes, with the session cookie and the CSRF header that `api.ts` already adds. It holds no choice logic and
// no request code of its own: every method is one call through `call` (api.ts), and a refusal becomes the Stack's own sentence.
import { ApiError, api, call } from "./api";
import { FEED_EVENTS } from "./live";
import type { StackActivity } from "@maipai/spec/stack/ts/stack-activity";
import { downloadsFromJobs } from "./downloadsClient";
import type { JobRow } from "./downloadsClient";
import { StackClientError } from "@maipai/ui/src/stack/StackClient";
import { decodeBrowserStreamMessage } from "@maipai/ui/src/stack/browserAudio";
import type {
  StackAddModelBody, StackAddModelResult, StackCategoryId, StackClient, StackInstallStarted, StackLevel, StackOrderBody, StackOrderResult, StackPickBody, StackPickResult,
  StackFitView, StackRunOnResult, StackRecommendedResult, StackRemoveBody, StackRemoveResult, StackRemoved, StackUnused, StackChoicesView, StackLicences, StackSelfUpdate, StackCare, StackOsUpdates, StackHealthItem, StackStorageUsage,
  StackNotifierRecord, StackNotificationEvent, StackNotificationInboxRow, StackNotificationLogRow,
  StackBrowserDownload, StackBrowserProfile, StackBrowserSession, StackBrowserSuggestion, StackConnectionRecord, StackGatedDownload, StackEgressCheck, StackEgressPurpose, StackEgressRoute, StackEgressRule, StackLora, StackLoraHit, StackLoraInstallBody, StackLoraJob, StackLoraLocked, StackLoraPatch, StackLoraSite, StackLoraSource,
} from "@maipai/ui/src/stack/StackClient";

const enc = encodeURIComponent;

/** Run one Stack call; a failure is thrown as the page's own error type so it shows the Stack's sentence and keeps its code. */
async function run<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof ApiError) throw new StackClientError(error.message, error.code);
    throw error;
  }
}

export interface AdminStackClient extends StackClient {
  /** Tell the page its data is stale (an action beside the page, such as applying a setup, changed the choices). */
  changed(): void;
}

/**
 * `onWrite` runs after every successful write (the admin shell uses it to refresh the roles it shows elsewhere).
 * `subscribe` shares one EventSource among every listener and closes it with the last one.
 */
export function createStackClient(onWrite?: () => void): AdminStackClient {
  const listeners = new Set<() => void>();
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { for (const listener of listeners) listener(); }, 250);
  };
  const wrote = <T>(value: T): T => { onWrite?.(); return value; };

  return {
    drives: {
      list: () => run(() => call("GET", "/stack/v1/disks")),
      features: () => run(() => call("GET", "/stack/v1/disks/features")),
      plan: (featureId: string, toDiskId: string) => run(() => call("POST", "/stack/v1/disks/moves", { feature_id: featureId, to_disk_id: toDiskId, dry_run: true })),
      move: (featureId: string, toDiskId: string) => run(async () => wrote(await call("POST", "/stack/v1/disks/moves", { feature_id: featureId, to_disk_id: toDiskId }))),
      moves: () => run(() => call("GET", "/stack/v1/disks/moves")),
      cancel: () => run(() => call("POST", "/stack/v1/disks/moves/cancel", {})),
      add: (body: { label: string; root_path: string; removable: boolean }) => run(async () => wrote(await call("POST", "/stack/v1/disks", body))),
      remove: (id: string) => run(async () => wrote(await call("DELETE", `/stack/v1/disks/${enc(id)}`))),
    },
    licences: {
      read: () => run(() => call<StackLicences>("GET", "/stack/v1/licences")),
      accept: () => run(async () => wrote(await call<StackLicences>("POST", "/stack/v1/licences", {}))),
    },
    health: {
      read: () => run(async () => (await call<{ health: StackHealthItem[] }>("GET", "/stack/v1/health")).health),
      fix: (code: string) => run(async () => wrote(await call<{ ok: boolean; result: string }>("POST", `/stack/v1/health/${enc(code)}/fix`, {}))),
      snooze: (code: string) => run(async () => { await call("POST", `/stack/v1/health/${enc(code)}/snooze`, {}); wrote(undefined); }),
    },
    osUpdates: {
      read: () => run(() => call<StackOsUpdates>("GET", "/stack/v1/os-updates")),
      check: () => run(() => call<StackOsUpdates>("POST", "/stack/v1/os-updates/check", {})),
      apply: () => run(() => call<StackOsUpdates>("POST", "/stack/v1/os-updates/apply", {})),
      reboot: () => run(async () => { await call("POST", "/stack/v1/admin/host/reboot", {}); }),
    },
    storage: {
      usage: (refresh?: boolean) => run(() => call<StackStorageUsage>("GET", refresh ? "/stack/v1/storage/usage?refresh=1" : "/stack/v1/storage/usage")),
    },
    care: {
      read: () => run(() => call<StackCare>("GET", "/stack/v1/care")),
      history: (sensor: string, minutes?: number) => run(async () => (await call<{ points: Array<{ t: string; v: number }> }>("GET", `/stack/v1/care/history?sensor=${enc(sensor)}&minutes=${minutes ?? 60}`)).points),
      set: (id: string, value: string | number) => run(() => call<StackCare>("PUT", `/stack/v1/care/controls/${enc(id)}`, { value })),
      revert: (id: string) => run(() => call<StackCare>("DELETE", `/stack/v1/care/controls/${enc(id)}`)),
    },
    selfUpdate: {
      read: () => run(() => call<StackSelfUpdate>("GET", "/stack/v1/self-update")),
      check: (force?: boolean) => run(() => call<StackSelfUpdate>("POST", "/stack/v1/self-update/check", force ? { force: true } : {})),
      apply: (tag: string) => run(() => call<StackSelfUpdate>("POST", "/stack/v1/self-update/apply", { tag })),
      rollback: () => run(() => call<StackSelfUpdate>("POST", "/stack/v1/self-update/rollback", {})),
    },
    loras: {
      list: (options) => run(() => call<{ loras: Array<StackLora | StackLoraLocked>; trash_days: number }>("GET", `/stack/v1/loras${options?.removed ? "?removed=true" : ""}`)),
      patch: (id: string, body: StackLoraPatch) => run(async () => wrote(await call<StackLora>("PATCH", `/stack/v1/loras/${enc(id)}`, body))),
      remove: (id: string, purge?: boolean) => run(async () => wrote(await call<{ ok: true; purged: boolean }>("DELETE", `/stack/v1/loras/${enc(id)}${purge ? "?purge=true" : ""}`))),
      restore: (id: string) => run(async () => wrote(await call<StackLora>("POST", `/stack/v1/loras/${enc(id)}/restore`, {}))),
      move: (id: string, diskId: string) => run(async () => wrote(await call<{ job: string }>("POST", `/stack/v1/loras/${enc(id)}/move`, { disk_id: diskId }))),
      install: (body: StackLoraInstallBody) => run(async () => wrote(await call<{ job: string }>("POST", "/stack/v1/loras/install", body))),
      sources: () => run(() => call<{ sources: StackLoraSource[] }>("GET", "/stack/v1/loras/sources")),
      setKey: (site: StackLoraSite, key: string | null) => run(async () => wrote(await call<{ sources: StackLoraSource[] }>("PUT", `/stack/v1/loras/sources/${enc(site)}/key`, { key }))),
      search: (site: StackLoraSite, query: string) => run(() => call<{ hits: StackLoraHit[] }>("GET", `/stack/v1/loras/sources/${enc(site)}/search?q=${enc(query)}`)),
      job: (id: string) => run(() => call<StackLoraJob>("GET", `/stack/v1/jobs/${enc(id)}`)),
      previewUrl: (id: string) => `/stack/v1/loras/${enc(id)}/preview`,
    },
    browser: {
      list: () => run(() => call<{ sessions: StackBrowserSession[] }>("GET", "/stack/v1/browser/sessions")),
      create: (body) => run(async () => wrote(await call<StackBrowserSession>("POST", "/stack/v1/browser/sessions", { ...body, driver: "person" }))),
      handoff: (id, reason) => run(async () => wrote(await call<StackBrowserSession>("POST", `/stack/v1/browser/sessions/${enc(id)}/handoff`, { reason }))),
      resume: (id) => run(async () => wrote(await call<StackBrowserSession>("POST", `/stack/v1/browser/sessions/${enc(id)}/resume`, {}))),
      answerHeld: (id, approve) => run(async () => { await call("POST", `/stack/v1/browser/sessions/${enc(id)}/${approve ? "approve" : "refuse"}`, {}); wrote(null); }),
      close: (id) => run(async () => { await call("DELETE", `/stack/v1/browser/sessions/${enc(id)}`); wrote(null); }),
      suggest: (id, text, profile) => run(() => call<{ suggestions: StackBrowserSuggestion[] }>("GET", id === null ? `/stack/v1/browser/sessions/suggest?q=${encodeURIComponent(text)}${profile ? `&profile=${encodeURIComponent(profile)}` : ""}` : `/stack/v1/browser/sessions/${enc(id)}/suggest?q=${encodeURIComponent(text)}`)),
      profiles: () => run(() => call<{ profiles: StackBrowserProfile[] }>("GET", "/stack/v1/browser/sessions/profiles")),
      deleteProfile: (name) => run(async () => { await call("DELETE", `/stack/v1/browser/sessions/profiles/${enc(name)}`); wrote(null); }),
      downloads: (id) => run(() => call<{ cap_bytes: number; files: StackBrowserDownload[] }>("GET", `/stack/v1/browser/sessions/${enc(id)}/downloads`)),
      // The file is bytes, not JSON, so it does not go through `call`; a refusal is still the Stack's sentence.
      saveDownload: (id, downloadId) => run(async () => {
        const response = await fetch(`/stack/v1/browser/sessions/${enc(id)}/downloads/${enc(downloadId)}`, { credentials: "same-origin" });
        if (!response.ok) { let fail: { error?: string; code?: string } = {}; try { fail = await response.json(); } catch { /* not JSON */ } throw new ApiError(fail.error ?? `The Stack answered ${response.status}. Try again.`, response.status, fail.code ?? "http_error"); }
        const named = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get("content-disposition") ?? "");
        return { name: named ? decodeURIComponent(named[1]!) : "download", blob: await response.blob() };
      }),
      openStream(id, onEvent, onClose) {
        const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/stack/v1/browser/sessions/${enc(id)}/stream`);
        socket.binaryType = "arraybuffer";
        socket.onmessage = (message) => {
          const event = decodeBrowserStreamMessage(message.data as string | ArrayBuffer);
          if (event !== null) onEvent(event);
        };
        socket.onclose = onClose;
        return { send: (input) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(input)); }, close: () => socket.close() };
      },
    },
    egress: {
      routes: () => run(() => call<{ routes: StackEgressRoute[] }>("GET", "/stack/v1/egress/routes")),
      rules: () => run(() => call<{ rules: StackEgressRule[] }>("GET", "/stack/v1/egress/rules")),
      purposes: () => run(() => call<{ purposes: StackEgressPurpose[] }>("GET", "/stack/v1/egress/purposes")),
      createRoute: (body) => run(async () => wrote(await call<StackEgressRoute>("POST", "/stack/v1/egress/routes", body))),
      updateRoute: (id, body) => run(async () => wrote(await call<StackEgressRoute>("PATCH", `/stack/v1/egress/routes/${enc(id)}`, body))),
      deleteRoute: (id) => run(async () => wrote(await call<{ ok: true }>("DELETE", `/stack/v1/egress/routes/${enc(id)}`))),
      pauseRoute: (id) => run(async () => wrote(await call<StackEgressRoute>("POST", `/stack/v1/egress/routes/${enc(id)}/pause`, {}))),
      resumeRoute: (id) => run(async () => wrote(await call<StackEgressRoute>("POST", `/stack/v1/egress/routes/${enc(id)}/resume`, {}))),
      testRoute: (id) => run(() => call<{ route: string; checks: StackEgressCheck[] }>("POST", `/stack/v1/egress/routes/${enc(id)}/test`, {})),
      putRule: (body) => run(async () => wrote(await call<{ rule: StackEgressRule }>("PUT", "/stack/v1/egress/rules", body))),
      deleteRule: (match) => run(async () => wrote(await call<{ rules: StackEgressRule[] }>("DELETE", `/stack/v1/egress/rules?match=${enc(match)}`))),
      resolve: (query) => run(() => call<{ route: string; rule: "call" | "host" | "purpose" | "default"; state: string }>("GET", `/stack/v1/egress/resolve?${new URLSearchParams(query)}`)),
    },
    activity: {
      read: () => run(() => call<StackActivity>("GET", "/stack/v1/activity")),
      pause: (id) => run(async () => { await call("POST", `/stack/v1/jobs/${enc(id)}/pause`, {}); }),
      resume: (id) => run(async () => { await call("POST", `/stack/v1/jobs/${enc(id)}/resume`, {}); }),
      cancel: (id) => run(async () => { await call("DELETE", `/stack/v1/jobs/${enc(id)}`); }),
    },
    downloads: {
      list: () => run(async () => downloadsFromJobs((await call<{ jobs: JobRow[] }>("GET", "/stack/v1/jobs")).jobs)),
      pause: (id) => run(async () => { await call("POST", `/stack/v1/jobs/${enc(id)}/pause`, {}); }),
      resume: (id) => run(async () => { await call("POST", `/stack/v1/jobs/${enc(id)}/resume`, {}); }),
      stop: (id) => run(async () => { await call("DELETE", `/stack/v1/jobs/${enc(id)}`); }),
    },
    downloadToken: {
      gated: () => run(() => call<{ gated: StackGatedDownload[]; has_token: boolean }>("GET", "/stack/v1/downloads/gated")),
      saveToken: (token) => run(async () => wrote(await call<{ ok: true; started: string[]; failed: Array<{ id: string; error: string }> }>("POST", "/stack/v1/downloads/token", { token }))),
    },
    account: {
      changePassword: (current, next) => run(() => api.changePassword(current, next)),
    },
    connections: {
      list: () => run(() => call<{ connections: StackConnectionRecord[] }>("GET", "/stack/v1/connections")),
      addMcp: (body) => run(async () => wrote(await call<StackConnectionRecord>("POST", "/stack/v1/connections", body))),
      pause: (id) => run(async () => wrote(await call<StackConnectionRecord>("POST", `/stack/v1/connections/${enc(id)}/pause`, {}))),
      resume: (id) => run(async () => wrote(await call<StackConnectionRecord>("POST", `/stack/v1/connections/${enc(id)}/resume`, {}))),
      remove: (id) => run(async () => wrote(await call<{ ok: true }>("DELETE", `/stack/v1/connections/${enc(id)}`))),
      test: (id) => run(() => call<{ ok: boolean; available: boolean; message: string }>("POST", `/stack/v1/connections/${enc(id)}/test`, {})),
    },
    notifications: {
      notifiers: () => run(() => call<{ notifiers: StackNotifierRecord[] }>("GET", "/stack/v1/notify/notifiers")),
      add: (body) => run(async () => wrote(await call<StackNotifierRecord>("POST", "/stack/v1/notify/notifiers", body))),
      pause: (id) => run(async () => wrote(await call<StackNotifierRecord>("PATCH", `/stack/v1/notify/notifiers/${enc(id)}`, { enabled: false }))),
      resume: (id) => run(async () => wrote(await call<StackNotifierRecord>("PATCH", `/stack/v1/notify/notifiers/${enc(id)}`, { enabled: true }))),
      remove: (id) => run(async () => wrote(await call<{ ok: true }>("DELETE", `/stack/v1/notify/notifiers/${enc(id)}`))),
      test: (id) => run(async () => { const r = await call<{ ok: boolean; why: string | null }>("POST", `/stack/v1/notify/notifiers/${enc(id)}/test`, {}); return { ok: r.ok, why: r.why ?? "" }; }),
      events: () => run(async () => ({ events: (await call<{ events: Array<Omit<StackNotificationEvent, "enabled"> & { on: boolean }> }>("GET", "/stack/v1/notify/catalog")).events.map(({ on, ...rest }) => ({ ...rest, enabled: on })) })),
      setEvent: (id, enabled) => run(async () => { await call("PUT", "/stack/v1/settings", { [`stack.notify.event.${id.replace(/-/g, "_")}`]: enabled }); wrote(null); return { ok: true as const }; }),
      log: () => run(() => call<{ entries: StackNotificationLogRow[] }>("GET", "/stack/v1/notify/log?limit=100")),
      inbox: () => run(async () => { const [items, summary] = await Promise.all([call<{ items: StackNotificationInboxRow[] }>("GET", "/stack/v1/notify/inbox"), call<{ unread: number }>("GET", "/stack/v1/notify/inbox/summary")]); return { items: items.items, unread: summary.unread }; }),
      markRead: (id) => run(async () => { await call("POST", "/stack/v1/notify/inbox/read", { id }); return { ok: true as const }; }),
    },
    readChoices: () => run(() => call<StackChoicesView>("GET", "/stack/v1/choices")),
    setRoleEnabled: (role: string, enabled: boolean) => run(async () => { await call("PUT", "/stack/v1/settings", { [`stack.roles.${role}.enabled`]: enabled }); wrote(null); }),
    setRolePriorities: (priorities: Readonly<Record<string, number>>) => run(async () => {
      await call("PUT", "/stack/v1/settings", Object.fromEntries(Object.entries(priorities).map(([role, n]) => [`stack.roles.${role}.priority`, n])));
      wrote(null);
    }),
    chooseModel: (category: StackCategoryId, level: StackLevel, body: StackPickBody) => run(async () => wrote(await call<StackPickResult>("PUT", `/stack/v1/choices/${enc(category)}/${enc(level)}`, body))),
    setOrder: (category: StackCategoryId, body: StackOrderBody) => run(async () => wrote(await call<StackOrderResult>("PUT", `/stack/v1/choices/${enc(category)}/order`, body))),
    fitSolverPreview: (body?: { features?: string[]; pins?: Record<string, string> }) => run(() => call<StackFitView>("POST", "/stack/v1/fit-solver/preview", body ?? {})),
    setRunOn: (role: string, body: { run_on: string; acknowledge_unplug_risk?: boolean }) => run(async () => wrote(await call<StackRunOnResult>("PUT", `/stack/v1/roles/${enc(role)}/run-on`, body))),
    recommended: (dryRun: boolean) => run(async () => {
      const result = await call<StackRecommendedResult>("POST", "/stack/v1/choices/recommended", { dry_run: dryRun });
      return dryRun ? result : wrote(result);
    }),
    installModel: (id: string) => run(async () => wrote(await call<StackInstallStarted>("POST", `/stack/v1/parts/${enc(id)}/install`, {}))),
    removeModel: (id: string) => run(async () => wrote(await call<StackRemoved>("DELETE", `/stack/v1/parts/${enc(id)}`))),
    readUnused: () => run(() => call<StackUnused>("GET", "/stack/v1/choices/unused")),
    removeUnused: (body: StackRemoveBody) => run(async () => wrote(await call<StackRemoveResult>("POST", "/stack/v1/choices/unused/remove", body))),
    addModel: (body: StackAddModelBody) => run(async () => wrote(await call<StackAddModelResult>("POST", "/stack/v1/choices/add-model", body))),
    changed: fire,
    subscribe(onChange) {
      listeners.add(onChange);
      if (!source) {
        try {
          source = new EventSource("/stack/v1/events");
          source.onmessage = fire;
          for (const name of FEED_EVENTS) source.addEventListener(name, fire);
        } catch { /* the page still asks again while a download runs */ }
      }
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) { source?.close(); source = null; if (timer) { clearTimeout(timer); timer = null; } }
      };
    },
  };
}
