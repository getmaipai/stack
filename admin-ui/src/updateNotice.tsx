import { useEffect, useState } from "react";
import { PackageCheck } from "lucide-react";
import type { StackSelfUpdate } from "@maipai/ui/src/stack/StackClient";
import { Button } from "@maipai/ui/src/ui/button";

/** The newer Stack release the Stack found, or null. Read when the page opens and every 10 minutes; reading installs nothing. */
export function useUpdateAvailable(): string | null {
  const [available, setAvailable] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => fetch("/stack/v1/self-update", { credentials: "same-origin", headers: { accept: "application/json" } })
      .then((r) => (r.ok ? (r.json() as Promise<StackSelfUpdate>) : null))
      .then((s) => { if (live && s) setAvailable(s.managed && s.run.state !== "running" ? s.available : null); })
      .catch(() => undefined);
    void read();
    const timer = setInterval(read, 10 * 60_000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  return available;
}

/** The Overview card: says a newer Stack exists and goes to the Stack version page, where the person clicks Update. */
export function UpdateNotice({ available, go }: { available: string | null; go: (id: string) => void }) {
  if (!available) return null;
  return (
    <section aria-label="Update available" data-testid="update-notice" className="glass flex flex-wrap items-center gap-3 p-4">
      <PackageCheck aria-hidden="true" className="size-5 text-primary" />
      <p className="min-w-0 flex-1 font-semibold">Update available: {available}. Nothing installs until you choose to.</p>
      <Button size="sm" onClick={() => go("stack-version")}>See the update</Button>
    </section>
  );
}
