import { expect, test } from "bun:test";
import rootPackage from "../../package.json";
import backendPackage from "../package.json";

// The Stack reports the root package's version (app.ts and five other files read it), the release script and the installer name a tag.
// A release once shipped reporting 0.1.0 because only the backend file was bumped, so the two must always agree.
test("the root and backend package versions agree", () => {
  expect(backendPackage.version).toBe(rootPackage.version);
});

test("the installer's pinned tag is the package version", async () => {
  const text = await Bun.file(new URL("../../scripts/install.sh", import.meta.url)).text();
  const pinned = /^PINNED_TAG="v([^"]+)"/m.exec(text)?.[1];
  expect(pinned).toBe(rootPackage.version);
});
