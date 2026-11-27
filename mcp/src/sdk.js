import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Loads the JavaScript SDK. The released package carries a copy under `vendor/sdk` (scripts/release/pack.mjs puts it
 * there, so the tarball has no dependencies); inside the repository the workspace package is used.
 * @returns {Promise<typeof import("../../sdk-js/src/index.js")>}
 */
export async function loadSdk() {
  for (const rel of ["../vendor/sdk/index.js", "../../sdk-js/src/index.js"]) {
    const file = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(file)) {
      return import(pathToFileURL(file).href);
    }
  }
  throw new Error("The Apidly SDK is missing from this installation.");
}
