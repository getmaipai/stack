import { useEffect, useState } from "react";
import { Network, Plus, RotateCw, Trash2 } from "lucide-react";
import { Button } from "@maipai/ui/src/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@maipai/ui/src/ui/card";
import { Input } from "@maipai/ui/src/ui/input";
import { Label } from "@maipai/ui/src/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@maipai/ui/src/ui/select";
import { Switch } from "@maipai/ui/src/ui/switch";
import { api } from "./api";
import type { EgressCheck, EgressPurpose, EgressRoute, EgressRule } from "./api";
import { EmptyState, List, ListRow, Pill, SectionHeader } from "./kit";
import { Failure, Loading, plainError } from "./shared";
import type { Notify } from "./screens";

const stateWords: Record<string, string> = { ready: "Ready", unknown: "Not checked yet", down: "Down", login_refused: "Needs login", "needs login": "Needs login", paused: "Paused" };
const stateTone = (state: string) => state === "ready" ? "ok" as const : state === "down" || state === "login_refused" ? "bad" as const : state === "paused" ? "muted" as const : "warn" as const;
const shownState = (r: EgressRoute) => r.paused ? "Paused" : stateWords[r.state] ?? "Unknown";
const routeState = (s: string) => stateWords[s] ?? s;

function RouteForm({ initial, onCancel, onSaved }: { initial?: EgressRoute; onCancel: () => void; onSaved: () => void }) {
  const [name, setName] = useState(initial?.name ?? ""); const [url, setUrl] = useState(initial?.url ?? ""); const [exitHint, setExitHint] = useState(initial?.exit_hint ?? "");
  const [username, setUsername] = useState(""); const [password, setPassword] = useState(""); const [statusUrl, setStatusUrl] = useState(initial?.status_url ?? "");
  const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  async function save() {
    if (!/^https?:\/\//i.test(url)) { setError("Enter a proxy address that starts with http:// or https://. SOCKS proxies are not supported yet; use the proxy's HTTP port (8888 on gluetun)."); return; }
    setBusy(true); setError("");
    const body = { name, url, exit_hint: exitHint, status_url: statusUrl || null, ...(username || password ? { login: { username, password } } : {}) };
    try { if (initial) await api.updateEgressRoute(initial.id, body); else await api.createEgressRoute(body); onSaved(); }
    catch (e) { setError(plainError(e, "The route could not be saved. Check the fields and try again.")); }
    finally { setBusy(false); }
  }
  return <Card><CardHeader><CardTitle>{initial ? "Edit route" : "Add a route"}</CardTitle></CardHeader><CardContent className="grid gap-4 sm:grid-cols-2">
    <div className="grid gap-1.5"><Label htmlFor="route-name">Name</Label><Input id="route-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="vpn-1" /></div>
    <div className="grid gap-1.5"><Label htmlFor="route-url">Proxy address</Label><Input id="route-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.0.2.10:8888" /></div>
    <p className="sm:col-span-2 text-xs text-muted-foreground">Only HTTP proxies work today. SOCKS proxies are not supported yet. Use the proxy's HTTP port (8888 on gluetun).</p>
    <div className="grid gap-1.5"><Label htmlFor="route-user">User name (optional)</Label><Input id="route-user" autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} /></div>
    <div className="grid gap-1.5"><Label htmlFor="route-password">Password (optional)</Label><Input id="route-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>
    {initial?.has_login && !password && <p className="sm:col-span-2 text-xs text-muted-foreground">A login is already saved. Leave these fields empty to keep it.</p>}
    <div className="grid gap-1.5"><Label htmlFor="route-exit">Exit hint</Label><Input id="route-exit" value={exitHint} onChange={(e) => setExitHint(e.target.value)} placeholder="US" /></div>
    <div className="grid gap-1.5"><Label htmlFor="route-status">Status address (optional)</Label><Input id="route-status" value={statusUrl} onChange={(e) => setStatusUrl(e.target.value)} placeholder="http://gluetun:8000" /></div>
    {error && <p role="alert" className="sm:col-span-2 text-sm text-destructive">{error}</p>}
    <div className="sm:col-span-2 flex justify-end gap-2"><Button variant="ghost" onClick={onCancel}>Cancel</Button><Button disabled={busy || !name.trim() || !url.trim()} onClick={() => { void save(); }}>{busy ? "Saving" : "Save route"}</Button></div>
  </CardContent></Card>;
}

export function NetworkRoutesScreen({ notify }: { notify: Notify }) {
  const [routes, setRoutes] = useState<EgressRoute[] | null>(null); const [rules, setRules] = useState<EgressRule[]>([]); const [purposes, setPurposes] = useState<EgressPurpose[]>([]);
  const [loadError, setLoadError] = useState(""); const [form, setForm] = useState<EgressRoute | "new" | null>(null); const [testResults, setTestResults] = useState<Record<string, EgressCheck[]>>({});
  const [host, setHost] = useState(""); const [purpose, setPurpose] = useState(""); const [callRoute, setCallRoute] = useState("none"); const [resolved, setResolved] = useState(""); const [resolveBusy, setResolveBusy] = useState(false);
  async function load() { try { const [r, ru, p] = await Promise.all([api.egressRoutes(), api.egressRules(), api.egressPurposes()]); setRoutes(r.routes); setRules(ru.rules); setPurposes(p.purposes); setPurpose((old) => old || p.purposes[0]?.id || ""); setLoadError(""); } catch (e) { setLoadError(plainError(e, "Network routes could not be loaded. Try again.")); } }
  useEffect(() => { void load(); }, []);
  if (!routes && !loadError) return <Loading />;
  if (!routes) return <Failure title="Network routes could not be loaded" message={loadError} />;
  async function mutate(label: string, action: () => Promise<unknown>) { try { await action(); await load(); notify(label); } catch (e) { notify(plainError(e, "The change could not be made. Try again.")); } }
  async function saveRule(match: EgressRule["match"], route: string, strict: boolean) { await mutate("Rule saved.", async () => { await api.putEgressRule({ match, route, strict }); }); }
  async function runResolve() { if (!purpose) return; setResolveBusy(true); setResolved(""); try { const result = await api.resolveEgress({ purpose, ...(callRoute !== "none" ? { egress: callRoute } : {}), ...(host.trim() ? { host: host.trim() } : {}) }); setResolved(`${result.route} · chosen by the ${result.rule} rule · ${routeState(result.state)}`); } catch (e) { setResolved(plainError(e, "The dry run could not be completed. Check the purpose and try again.")); } finally { setResolveBusy(false); } }
  const routeChoices = <><SelectItem value="direct">direct</SelectItem>{routes.map((r) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</>;
  const defaultRule = rules.find((r) => r.match.kind === "default") ?? { match: { kind: "default" } as const, route: "direct", strict: false };
  const purposeRule = (id: string) => rules.find((r) => r.match.kind === "purpose" && r.match.purpose === id);
  const hostRules = rules.filter((r): r is EgressRule & { match: { kind: "host"; pattern: string } } => r.match.kind === "host");
  return <div className="flex flex-col gap-8">
    <section className="flex flex-col gap-4"><SectionHeader eyebrow="Egress" title="Routes" count={routes.length} description="A route is an HTTP proxy someone else runs. The Stack does not start the proxy or its tunnel." action={<Button onClick={() => setForm("new")}><Plus />Add a route</Button>} />
      {routes.length === 0 ? <EmptyState Icon={Network} title="No routes yet" text="Add the address of an HTTP proxy you run. Routes start unused; the default rule sends traffic directly." action={<Button onClick={() => setForm("new")}>Add a route</Button>} /> : <List label="Network routes">{routes.map((r) => <ListRow key={r.id} Icon={Network} tone={stateTone(shownState(r).toLowerCase())} title={r.name} pills={<><Pill tone={stateTone(shownState(r).toLowerCase())}>{shownState(r)}</Pill>{r.has_login && <Pill>Login saved</Pill>}</>} detail={`${r.exit_hint || "No exit hint"} · ${r.url}`} actions={<><Button size="sm" variant="outline" onClick={() => void (async () => { try { const result = await api.testEgressRoute(r.id); setTestResults((v) => ({ ...v, [r.id]: result.checks })); await load(); } catch (e) { notify(plainError(e, "The route test failed. Check the proxy and try again.")); } })()}>Test</Button><Button size="sm" variant="outline" onClick={() => void mutate(r.paused ? "Route resumed." : "Route paused.", () => r.paused ? api.resumeEgressRoute(r.id) : api.pauseEgressRoute(r.id))}>{r.paused ? "Resume" : "Pause"}</Button><Button size="sm" variant="outline" onClick={() => setForm(r)}>Edit</Button><Button size="sm" variant="destructive" onClick={() => { if (window.confirm(`Delete ${r.name}?`)) void mutate("Route deleted.", () => api.deleteEgressRoute(r.id)); }}>Delete</Button></>} extra={testResults[r.id] && <div className="mt-3 grid gap-2 sm:grid-cols-2">{testResults[r.id]!.map((c) => <p key={c.id} className="text-sm" role="status"><span className={c.ok ? "text-[var(--status-ok)]" : "text-destructive"}>{c.ok ? "OK" : "Needs attention"}</span> · {c.label}: {c.warning ?? c.message}</p>)}</div>} />)}</List>}
      {form && <RouteForm initial={form === "new" ? undefined : form} onCancel={() => setForm(null)} onSaved={() => { setForm(null); void load(); notify("Route saved."); }} />}
    </section>
    <section className="flex flex-col gap-4"><SectionHeader eyebrow="Rules" title="Where traffic goes" description="No matching rule means the default route, which is direct unless you change it." />
      <Card><CardContent className="divide-y p-4">
        <RuleRow label="Default" route={defaultRule.route} strict={defaultRule.strict} choices={routeChoices} onChange={(v) => void saveRule({ kind: "default" }, v, defaultRule.strict)} onStrict={(v) => void saveRule({ kind: "default" }, defaultRule.route, v)} />
        {purposes.filter((p) => p.routable).map((p) => { const rule = purposeRule(p.id); return <RuleRow key={p.id} label={p.label} route={rule?.route ?? "direct"} strict={rule?.strict ?? false} choices={routeChoices} onChange={(v) => void saveRule({ kind: "purpose", purpose: p.id }, v, rule?.strict ?? false)} onStrict={(v) => void saveRule({ kind: "purpose", purpose: p.id }, rule?.route ?? "direct", v)} />; })}
        {hostRules.map((r) => <HostRuleRow key={r.match.pattern} pattern={r.match.pattern} route={r.route} strict={r.strict} choices={routeChoices} onChange={(v) => void saveRule(r.match, v, r.strict)} onStrict={(v) => void saveRule(r.match, r.route, v)} onRemove={() => void mutate("Host rule removed.", () => api.deleteEgressRule(`host:${r.match.pattern}`))} />)}
        <HostRuleAdd choices={routeChoices} onAdd={(pattern, route) => void saveRule({ kind: "host", pattern }, route, false)} />
      </CardContent></Card>
    </section>
    <section className="flex flex-col gap-4"><SectionHeader eyebrow="Dry run" title="What would happen" description="Check which route a call would use without sending a request." /><Card><CardContent className="grid gap-4 p-4 sm:grid-cols-3">
      <div className="grid gap-1.5"><Label>Purpose</Label><Select value={purpose} onValueChange={setPurpose}><SelectTrigger><SelectValue placeholder="Choose a purpose" /></SelectTrigger><SelectContent>{purposes.map((p) => <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>)}</SelectContent></Select></div>
      <div className="grid gap-1.5"><Label>Call route (optional)</Label><Select value={callRoute} onValueChange={setCallRoute}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="none">Use rules</SelectItem><SelectItem value="direct">direct</SelectItem>{routes.map((r) => <SelectItem key={r.id} value={r.name}>{r.name}</SelectItem>)}</SelectContent></Select></div>
      <div className="grid gap-1.5"><Label htmlFor="dry-host">Host (optional)</Label><Input id="dry-host" value={host} onChange={(e) => setHost(e.target.value)} placeholder="example.com" /></div>
      <Button className="sm:col-span-3 sm:justify-self-end" disabled={resolveBusy || !purpose} onClick={() => void runResolve()}><RotateCw />{resolveBusy ? "Checking" : "What would happen"}</Button>
      {resolved && <p role="status" className="sm:col-span-3 rounded-xl bg-[var(--fill-1)] p-3 text-sm">{resolved}</p>}
    </CardContent></Card></section>
  </div>;
}

function RuleRow({ label, route, strict, choices, onChange, onStrict }: { label: string; route: string; strict: boolean; choices: React.ReactNode; onChange: (route: string) => void; onStrict: (strict: boolean) => void }) { return <div className="flex flex-wrap items-center gap-3 py-3"><span className="me-auto min-w-40 text-sm font-medium">{label}</span><Select value={route} onValueChange={onChange}><SelectTrigger className="w-48"><SelectValue /></SelectTrigger><SelectContent>{choices}</SelectContent></Select><Label className="flex items-center gap-2 text-sm"><Switch checked={strict} onCheckedChange={onStrict} />Strict</Label></div>; }
function HostRuleRow({ pattern, route, strict, choices, onChange, onStrict, onRemove }: { pattern: string; route: string; strict: boolean; choices: React.ReactNode; onChange: (v: string) => void; onStrict: (v: boolean) => void; onRemove: () => void }) { return <div className="flex flex-wrap items-center gap-3 py-3"><span className="me-auto min-w-40 text-sm font-medium">{pattern}</span><Select value={route} onValueChange={onChange}><SelectTrigger className="w-48"><SelectValue /></SelectTrigger><SelectContent>{choices}</SelectContent></Select><Label className="flex items-center gap-2 text-sm"><Switch checked={strict} onCheckedChange={onStrict} />Strict</Label><Button size="icon-sm" variant="ghost" aria-label={`Remove ${pattern}`} onClick={onRemove}><Trash2 /></Button></div>; }
function HostRuleAdd({ choices, onAdd }: { choices: React.ReactNode; onAdd: (pattern: string, route: string) => void }) { const [pattern, setPattern] = useState(""); const [route, setRoute] = useState("direct"); return <div className="flex flex-wrap items-end gap-3 pt-4"><div className="grid flex-1 gap-1.5"><Label htmlFor="host-pattern">Add host rule</Label><Input id="host-pattern" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="example.com or *.example.com" /></div><Select value={route} onValueChange={setRoute}><SelectTrigger className="w-48"><SelectValue /></SelectTrigger><SelectContent>{choices}</SelectContent></Select><Button disabled={!pattern.trim()} onClick={() => { onAdd(pattern.trim(), route); setPattern(""); }}><Plus />Add host</Button></div>; }
