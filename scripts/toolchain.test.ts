/**
 * Toolchain guards.
 *
 * pnpm is pinned once, in package.json's "packageManager" field. Listing
 * `pnpm` as a dependency puts a second binary in node_modules/.bin that
 * shadows the pinned one inside every `pnpm <script>` call. That broke
 * `pnpm validate` locally and made Netlify builds run pnpm 11, which ignores
 * the "pnpm.overrides" block — silently dropping the security patches pinned
 * there. These tests keep that from coming back.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const netlifyToml = readFileSync(path.join(root, "netlify.toml"), "utf8");
const workflowDir = path.join(root, ".github", "workflows");
const workflows = readdirSync(workflowDir)
  .filter(f => f.endsWith(".yml") || f.endsWith(".yaml"))
  .map(f => ({
    name: f,
    text: readFileSync(path.join(workflowDir, f), "utf8"),
  }));

const pinnedPnpm = String(pkg.packageManager).replace(/^pnpm@/, "");

describe("package manager pinning", () => {
  it("pins pnpm through packageManager", () => {
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
  });

  it("never installs pnpm as a dependency", () => {
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
    ]) {
      expect(pkg[field]?.pnpm, `pnpm found in ${field}`).toBeUndefined();
    }
  });

  it("keeps netlify.toml PNPM_VERSION in step with packageManager", () => {
    const match = netlifyToml.match(/PNPM_VERSION\s*=\s*"([^"]+)"/);
    expect(match?.[1]).toBe(pinnedPnpm);
  });

  it("lets every workflow read pnpm from packageManager", () => {
    for (const { name, text } of workflows) {
      // pnpm/action-setup fails when `version:` disagrees with packageManager.
      const setup = text.split("pnpm/action-setup")[1]?.split("- ")[0] ?? "";
      expect(setup, `${name} pins its own pnpm version`).not.toMatch(
        /\bversion:/
      );
    }
  });
});

describe("workflow step order", () => {
  it("installs pnpm before setup-node", () => {
    // setup-node v5+ caches through package.json's packageManager field and
    // fails when pnpm is not on PATH yet.
    for (const { name, text } of workflows) {
      const pnpmAt = text.indexOf("pnpm/action-setup");
      const nodeAt = text.indexOf("actions/setup-node");
      if (pnpmAt === -1 || nodeAt === -1) continue;
      expect(
        pnpmAt,
        `${name}: pnpm/action-setup after setup-node`
      ).toBeLessThan(nodeAt);
    }
  });
});

describe("Node version", () => {
  it("runs CI on the same Node major as Netlify", () => {
    const netlifyNode = netlifyToml.match(/NODE_VERSION\s*=\s*"(\d+)"/)?.[1];
    expect(netlifyNode).toBeDefined();
    for (const { name, text } of workflows) {
      for (const m of text.matchAll(/node-version:\s*"?(\d+)"?/g)) {
        expect(m[1], `${name} node-version`).toBe(netlifyNode);
      }
    }
  });
});
