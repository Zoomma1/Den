// Compile le sidecar en binaire autonome (Bun) nommé par triple Rust, comme l'attend Tauri externalBin.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sidecarDir = fileURLToPath(new URL("..", import.meta.url));

const TARGETS = {
  "darwin/arm64": { bunTarget: "bun-darwin-arm64", rustTriple: "aarch64-apple-darwin" },
  "darwin/x64": { bunTarget: "bun-darwin-x64", rustTriple: "x86_64-apple-darwin" },
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

try {
  execFileSync("bun", ["--version"], { stdio: "ignore" });
} catch {
  fail("bun est requis pour compiler le sidecar (https://bun.sh)");
}

const target = TARGETS[`${process.platform}/${process.arch}`];
if (!target) fail(`plateforme non supportée (macOS seul) : ${process.platform}/${process.arch}`);

// Bun laisse des temporaires de ~63 Mo dans le cwd, y compris quand la compilation échoue.
function cleanTemporaries() {
  for (const name of readdirSync(sidecarDir)) {
    if (/^\..*\.bun-build$/.test(name)) rmSync(`${sidecarDir}${name}`, { force: true });
  }
}

let status = 1;
try {
  const result = spawnSync(
    "bun",
    [
      "build",
      "--compile",
      `--target=${target.bunTarget}`,
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "src/main.ts",
      "--outfile",
      `../src-tauri/binaries/den-sidecar-${target.rustTriple}`,
    ],
    { cwd: sidecarDir, stdio: "inherit" },
  );
  status = result.status ?? 1;
} finally {
  cleanTemporaries();
}
process.exit(status);
