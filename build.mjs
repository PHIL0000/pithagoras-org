/**
 * Build the Pithagoras portal extension: browser half (src/client.tsx ->
 * web/client.js + web/client.css) and server half (src/server.ts ->
 * server.js). The built files are committed, because Git installs read the
 * repository contents as they are.
 */
import { buildExtension } from "@pithagoras/extension-api/build";

await buildExtension({ dir: import.meta.dirname, server: "src/server.ts" });
console.log("built web/client.js, web/client.css, server.js");
