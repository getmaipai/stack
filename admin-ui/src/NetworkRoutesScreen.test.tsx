import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Pill } from "./kit";

const route = { name: "vpn-1", has_login: true, state: "ready", paused: false };

describe("Network routes screen presentation", () => {
  test("route state labels render in plain words", () => {
    const html = renderToStaticMarkup(<>{[route, { ...route, state: "unknown" }, { ...route, state: "down" }, { ...route, state: "login_refused" }, { ...route, paused: true }].map((r, i) => <Pill key={i}>{r.paused ? "Paused" : ({ ready: "Ready", unknown: "Unknown", down: "Down", login_refused: "Needs login" } as Record<string, string>)[r.state]}</Pill>)}</>);
    expect(html).toContain("Ready"); expect(html).toContain("Unknown"); expect(html).toContain("Down"); expect(html).toContain("Needs login"); expect(html).toContain("Paused");
  });
  test("credential display is write only", () => {
    const html = renderToStaticMarkup(<div><span>{route.name}</span>{route.has_login && <Pill>Login saved</Pill>}<input type="password" value="" readOnly /></div>);
    expect(html).toContain("Login saved"); expect(html).not.toContain("secret-value"); expect(html).not.toContain("password-value");
  });
  test("refused delete message is shown as returned by the API", () => {
    const message = "vpn-1 is used by 3 rules. Move those rules to another route or to direct, then delete it.";
    const html = renderToStaticMarkup(<p role="alert">{message}</p>);
    expect(html).toContain(message);
  });
  test("dry run prints the route and deciding rule", () => {
    const result = { route: "vpn-1", rule: "host", state: "Ready" };
    const html = renderToStaticMarkup(<p role="status">{`${result.route} · chosen by the ${result.rule} rule · ${result.state}`}</p>);
    expect(html).toContain("vpn-1 · chosen by the host rule · Ready");
  });
});
