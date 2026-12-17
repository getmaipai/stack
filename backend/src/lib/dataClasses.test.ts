import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DataClass } from "@maipai/spec/gen/ts/data-class.js";
import { DATA_CLASSES, TOP_LEVEL_OWNERS } from "./dataClasses";

const SRC = resolve(import.meta.dir, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("Stack data classes", () => {
  test("every entry parses with DataClass.parse", () => {
    expect(DATA_CLASSES.length).toBe(4);
    for (const entry of DATA_CLASSES) {
      const parsed = DataClass.parse(entry);
      expect(parsed.product).toBe("stack");
      expect(parsed.id).toBe(entry.id);
    }
  });

  test("the four ids are exactly stack-state, stack-models, stack-engines and stack-logs", () => {
    expect(DATA_CLASSES.map((c) => c.id)).toEqual([
      "stack-state",
      "stack-models",
      "stack-engines",
      "stack-logs",
    ]);
  });

  test("each class carries its declared location, move and durability rule", () => {
    const byId = new Map(DATA_CLASSES.map((c) => [c.id, c]));
    expect(byId.get("stack-state")!.default).toEqual({ base: "root", subpath: "" });
    expect(byId.get("stack-state")!.move).toBe("offline");
    expect(byId.get("stack-state")!.whenMissing).toBe("hold");
    expect(byId.get("stack-state")!.durability).toBe("irreplaceable");
    expect(byId.get("stack-models")!.default.subpath).toBe("models");
    expect(byId.get("stack-models")!.move).toBe("online");
    expect(byId.get("stack-models")!.whenMissing).toBe("degrade");
    expect(byId.get("stack-models")!.durability).toBe("rebuildable");
    expect(byId.get("stack-models")!.refetch).toBe(true);
    expect(byId.get("stack-engines")!.default.subpath).toBe("engines");
    expect(byId.get("stack-engines")!.move).toBe("online");
    expect(byId.get("stack-engines")!.whenMissing).toBe("degrade");
    expect(byId.get("stack-engines")!.durability).toBe("rebuildable");
    expect(byId.get("stack-engines")!.refetch).toBe(true);
    expect(byId.get("stack-logs")!.default.subpath).toBe("logs");
    expect(byId.get("stack-logs")!.move).toBe("empty");
    expect(byId.get("stack-logs")!.whenMissing).toBe("degrade");
  });

  test("every name joined to dataDir in backend/src is owned by a class", () => {
    // Matches both join(dataDir, "name") and join(dataDir(), "name"), the two
    // spellings the layout grep looks for.
    const pattern = /join\(\s*dataDir\s*\(?\s*\)?\s*,\s*"([^"]+)"/g;
    const missing: string[] = [];
    let seen = 0;
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(pattern)) {
        const name = match[1]!;
        seen += 1;
        const owner = TOP_LEVEL_OWNERS[name];
        if (!owner) missing.push(`${name} (${file.slice(SRC.length + 1)})`);
        else if (!DATA_CLASSES.some((c) => c.id === owner)) missing.push(`${name} -> unknown class ${owner}`);
      }
    }
    expect(seen).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  test("store and models belong to stack-models together", () => {
    expect(TOP_LEVEL_OWNERS.store).toBe("stack-models");
    expect(TOP_LEVEL_OWNERS.models).toBe("stack-models");
  });
});