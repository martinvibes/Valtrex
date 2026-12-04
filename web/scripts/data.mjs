// Copies the deployment record and the recorded evidence into src/data so the site can import them.
// Which deployment: $DEPLOYMENT, else "testnet" if it exists, else "localfork" (a local rehearsal).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = resolve(root, "web", "src", "data");
const pick = process.env.DEPLOYMENT ?? ["testnet", "localfork"].find((d) => existsSync(resolve(root, "deployments", `${d}.json`))) ?? "none";

const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
const files = {
  deployment: read(resolve(root, "deployments", `${pick}.json`)),
  summary: read(resolve(root, "evidence", pick, "summary.json")),
  loops: read(resolve(root, "evidence", pick, "loops.json")),
  baseline: read(resolve(root, "evidence", pick, "baseline.json")),
  scenarios: read(resolve(root, "evidence", pick, "scenarios.json")),
};

mkdirSync(out, { recursive: true });
writeFileSync(resolve(out, "bundle.json"), JSON.stringify({ name: pick, ...files }) + "\n");
console.log(`data: deployment "${pick}"` + Object.entries(files).map(([k, v]) => ` ${k}:${v ? "yes" : "no"}`).join(""));
