import { useEffect } from "react";
import { Button } from "@maipai/ui/src/ui/button";
import { api } from "./api";
import { featureBusy, featureLine, featureName, levelName } from "./featureModeText";
import type { FeatureModeRecord, Level } from "./featureModeText";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@maipai/ui/src/ui/select";
import { List, ListRow, Pill, SectionHeader } from "./kit";
import { Failure, Loading, plainError, useLoad } from "./shared";
import type { Notify } from "./screens";
import { Code2 } from "lucide-react";

/** Every feature's mode, the same records Home shows. Set Max, return to Normal, or release. */
export function FeatureModes({ notify }: { notify: Notify }) {
  const modes = useLoad<{ modes: FeatureModeRecord[] }>(() => api.featureModes());
  const records = modes.data?.modes;
  const busy = records?.some(featureBusy) ?? false;
  useEffect(() => {
    if (!busy) return;
    const id = setInterval(modes.reload, 3000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);
  async function act(run: () => Promise<unknown>, done: string) {
    try { await run(); notify(done); }
    catch (e) { notify(plainError(e, "The change did not go through. Nothing was changed.")); }
    finally { modes.reload(); }
  }
  return (
    <section className="flex flex-col gap-4" aria-labelledby="feature-modes">
      <SectionHeader id="feature-modes" eyebrow="Levels" title="Each feature's level" count={records?.length} description="Pin a feature to Reduced, Standard, Boost or Max and it stays there until you release it. Unpinned features are automatic." />
      {modes.error && <Failure title="The feature modes could not be read" message={modes.error} />}
      {!records && !modes.error && <Loading />}
      {records && (
        <List label="Feature modes">
          {records.map((r) => (
            <ListRow key={r.feature} Icon={Code2} tone={r.pinned ? "warn" : r.mode === "max" ? "warn" : r.state === "failed" ? "bad" : "ok"} title={featureName(r.feature)}
              pills={<><Pill tone={r.level === "standard" ? "ok" : "warn"}>{levelName(r.level)}</Pill><Pill tone={r.pinned ? "warn" : "muted"}>{r.pinned ? "Pinned" : "Automatic"}</Pill></>}
              detail={featureLine(r, Date.now())}
              actions={<>
                {r.levels.length > 1 && <Select value={r.level} disabled={featureBusy(r)} onValueChange={(level) => void act(() => api.setFeatureLevel(r.feature, level, level !== "max" || r.pinned), `${featureName(r.feature)} is now ${levelName(level as Level)}.`)}>
                  <SelectTrigger className="w-32" aria-label={`${featureName(r.feature)} level`}><SelectValue /></SelectTrigger>
                  <SelectContent>{r.levels.map((l) => <SelectItem key={l} value={l} disabled={l === "max" && !r.max_available}>{levelName(l)}</SelectItem>)}</SelectContent>
                </Select>}
                <Button variant="outline" size="sm" disabled={featureBusy(r) || (!r.pinned && r.mode !== "max")} onClick={() => void act(() => api.releaseFeatureMode(r.feature), `${featureName(r.feature)} is back to automatic.`)}>Release</Button>
              </>} />
          ))}
        </List>
      )}
    </section>
  );
}
