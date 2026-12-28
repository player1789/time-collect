import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "pages-dist");

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(root, "public"), out, { recursive: true });

// Cloudflare Pages advanced mode runs this module at the root of the output
// directory. It handles /api/* and forwards all other requests to env.ASSETS.
fs.copyFileSync(path.join(root, "worker", "index.js"), path.join(out, "_worker.js"));

console.log(`Built ${out} (static assets + _worker.js)`);
