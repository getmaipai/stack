import { useEffect } from "react";
import { Button } from "@maipai/ui/src/ui/button";
import { api } from "./api";
import { featureBusy, featureLine, featureName } from "./featureModeText";
import type { FeatureModeRecord } from "./featureModeText";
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
      <SectionHeader id="feature-modes" eyebrow="Max" title="Each feature's mode" count={records?.length} description="Max gives one feature the big model. Each feature goes back to Normal by itself after its idle time." />
      {modes.error && <Failure title="The feature modes could not be read" message={modes.error} />}
      {!records && !modes.error && <Loading />}
      {records && (
        <List label="Feature modes">
          {records.map((r) => (
            <ListRow key={r.feature} Icon={Code2} tone={r.mode === "max" ? "warn" : r.state === "failed" ? "bad" : "ok"} title={featureName(r.feature)}
              pills={<Pill tone={r.mode === "max" ? "warn" : "ok"}>{r.mode === "max" ? "Max" : "Normal"}</Pill>}
              detail={featureLine(r, Date.now())}
              actions={r.mode === "max"
                ? <Button variant="outline" size="sm" disabled={featureBusy(r)} onClick={() => void act(() => api.releaseFeatureMode(r.feature), `${featureName(r.feature)} is going back to Normal.`)}>Release</Button>
                : <Button variant="outline" size="sm" disabled={featureBusy(r) || !r.max_available} onClick={() => void act(() => api.setFeatureMode(r.feature, "max"), `Turning Max on for ${featureName(r.feature)}.`)}>Turn on Max</Button>} />
          ))}
        </List>
      )}
    </section>
  );
}
