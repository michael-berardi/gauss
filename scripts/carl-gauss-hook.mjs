// Preloaded by verify-carl.mjs: resolves "gauss-harness" to the Gauss checkout named by GAUSS_LOCAL_PATH, so Carl's suite
// runs against that checkout whatever version Carl has installed.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.GAUSS_LOCAL_PATH;
if (root && typeof registerHooks === "function") {
  const { exports: map } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "gauss-harness" && !specifier.startsWith("gauss-harness/")) return next(specifier, context);
      const target = map[`.${specifier.slice("gauss-harness".length)}`];
      return target ? next(pathToFileURL(join(root, target)).href, context) : next(specifier, context);
    },
  });
}
