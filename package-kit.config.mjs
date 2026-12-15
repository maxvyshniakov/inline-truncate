// Release, publish, hooks, and packed-consumer configuration:
// @maxvyshniakov/package-kit (README.md there).
import { publicEntry, pureImportsBundle, serverImport } from "./scripts/packed-consumer-probes.mjs";

// Minutes one browser script may run before verify stops its whole process
// tree. Each takes well under one minute; a11y/pointer.mjs once hung 2,699 s.
export const BROWSER_SCRIPT_TIMEOUT = 4;
export const ENGINES = ["chromium", "firefox", "webkit"];

export default {
  packedConsumer: {
    // The bundler for the pure-imports probe, at its devDependencies pin.
    dependencies: ["vite"],
    probes: [publicEntry, pureImportsBundle, serverImport],
  },
  // One slot, as scripts/verify.mjs leases for itself outside the release gate.
  release: { slots: 1 },
  publish: {
    // npmjs.org with trusted publishing, from .github/workflows/release-npm.yml.
    registry: "npm",
    access: "public",
    // Data Grid adopts the release through its catalog dependency workflow.
    notify: [{ repository: "maxvyshniakov/data-grid", workflow: "update-catalog-dependencies.yml", ref: "main" }],
  },
};
