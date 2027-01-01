// Release, publish, hooks, and packed-consumer configuration:
// @maxvyshniakov/package-kit (README.md there).
import { publicEntry, pureImportsBundle, serverImport } from "./scripts/packed-consumer-probes.mjs";

// Minutes one browser script may run before verify stops its whole process
// tree. Each takes well under one minute; a11y/pointer.mjs once hung 2,699 s.
export const BROWSER_SCRIPT_TIMEOUT = 4;
export const ENGINES = ["chromium", "firefox", "webkit"];

// The README's promise, "not Sid-Kit or Data Grid": Inline Measure with what it installs, and cn. React is a peer.
const BUNDLED = ["cn", "inline-measure"];
const INSTALLED = [...BUNDLED, "linebreak", "unicode-trie", "fflate", "react", "react-dom", "scheduler"];

export default {
  // package-kit test-hygiene (bun run check:hygiene); every rule; counts only shrink. The browser checks
  // live in folders package-kit's default browserChecks globs miss.
  testHygiene: {
    rules: [
      "fixed-sleep",
      "timing-assert",
      "ui-assertion",
      "classname-split",
      "css-file-read",
      "unasserted-computed-style-spy",
      "browser-fixed-sleep",
      "unfiltered-console-spy",
      "inline-browser-mock",
    ],
    browserChecks: ["scripts/a11y/*.mjs", "scripts/highlight/*.mjs", "scripts/browser-harness.mjs"],
    browserExclude: ["**/node_modules/**", "**/dist/**", "scripts/perf/**"],
    mockAdapters: ["src/__tests__/measured-layout.ts"],
  },
  packedConsumer: {
    // The bundler for the pure-imports probe, at its devDependencies pin.
    dependencies: ["vite"],
    allowedDependencies: INSTALLED,
    probes: [publicEntry, pureImportsBundle, serverImport],
  },
  // A size line in each release's changelog; no byte limit. Inline Measure's linebreak is installed, not bundled.
  size: {
    bundles: { full: { allowedPackages: BUNDLED } },
    externals: ["react", "react-dom"],
    jump: false,
    audit: false,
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
