// The "@/..." alias resolve hook for the eval scripts, in its own module so
// BOTH registration paths can use it:
// - module.registerHooks({ resolve }) — in-thread, Node ≥ 22.15: pass the
//   factory's closure directly.
// - module.register(import.meta.url, ...) — loader-thread, Node ≥ 20.6:
//   THAT contract requires the hooks as TOP-LEVEL EXPORTS of this module;
//   initialize() only receives the options (its return value is ignored),
//   so the exported resolve reads the repoRoot captured there. This is why
//   the state lives in module scope instead of a closure.
//
// repo package.json has no "type": "module", so Node would sniff .ts files
// as CommonJS first, fail on the import syntax, and reparse as ESM with a
// stderr warning — the explicit "module-typescript" format avoids that.
// That format string requires the registerHooks-era Node, so only that path
// sets explicitFormat; the register() path lets the default loader infer
// from the extension (cosmetic warning, same behavior).
import { existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const TS_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];

function resolveWithRoot(repoRoot, explicitFormat) {
  return function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const base = path.join(repoRoot, specifier.slice(2));
      const candidates = [
        base,
        ...TS_EXTENSIONS.map((ext) => base + ext),
        ...TS_EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return {
            url: pathToFileURL(candidate).href,
            ...(explicitFormat && (candidate.endsWith(".ts") || candidate.endsWith(".tsx"))
              ? { format: "module-typescript" }
              : {}),
            shortCircuit: true,
          };
        }
      }
      // fall through: Node reports its own ERR_MODULE_NOT_FOUND
    }
    return nextResolve(specifier, context);
  };
}

export function createResolveHook({ repoRoot, explicitFormat }) {
  return resolveWithRoot(repoRoot, explicitFormat);
}

// ---- module.register() thread entry (Node 22.10–22.14; registerHooks is
// 22.15+ and process.features.typescript only exists from 22.10, so the eval
// scripts only ever reach this path on that band) ----
let threadRepoRoot = null;

export function initialize(arg) {
  threadRepoRoot = arg?.data?.repoRoot ?? arg?.repoRoot;
}

export function resolve(specifier, context, nextResolve) {
  if (!threadRepoRoot) {
    // initialize() always runs before any resolve in the loader thread; this
    // guard just keeps a wiring bug loud instead of silently mis-resolving.
    throw new Error("eval-alias-hook: initialize() has not run — register() wiring bug");
  }
  return resolveWithRoot(threadRepoRoot, false)(specifier, context, nextResolve);
}
