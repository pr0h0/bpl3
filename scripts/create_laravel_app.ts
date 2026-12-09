import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { isValidPackageName } from "../compiler/common/PackageDependencySource";

const root = resolve(import.meta.dir, "..");
const starter = join(root, "examples", "laravel_notes");
const packages = [
  "bpl-laravel",
  "bpl-sqlite",
  "bpl-validation",
  "bpl-web-middleware",
];

function create(destination: string): void {
  const name = basename(destination);
  if (!isValidPackageName(name)) {
    throw new Error(
      "Use lowercase letters, digits, or hyphens in the application name.",
    );
  }

  // Copy only the source tree and project documents, even if the starter has
  // been built or is serving a local database.
  mkdirSync(destination);
  try {
    for (const entry of [
      "app",
      "bootstrap",
      "config",
      "database",
      "resources",
      "routes",
      "main.bpl",
      "README.md",
      ".gitignore",
      ".env.example",
    ]) {
      cpSync(join(starter, entry), join(destination, entry), {
        recursive: true,
      });
    }
    // Like `laravel new`, start the application from the example settings
    // and run the equivalent of `key:generate` on them.
    const settings = readFileSync(join(starter, ".env.example"), "utf8");
    const key = `APP_KEY=base64:${randomBytes(32).toString("base64")}`;
    writeFileSync(
      join(destination, ".env"),
      settings.replace(/^APP_KEY=$/m, key),
    );
    const manifest = JSON.parse(
      readFileSync(join(starter, "bpl.json"), "utf8"),
    );
    writeFileSync(
      join(destination, "bpl.json"),
      JSON.stringify({ ...manifest, name }, null, 2) + "\n",
    );

    for (const pkg of packages) {
      const archive = join(root, "packages", pkg, `${pkg}-0.1.0.tgz`);
      const install = spawnSync(
        process.execPath,
        [join(root, "index.ts"), "install", archive],
        {
          cwd: destination,
          stdio: "inherit",
          timeout: 60_000,
        },
      );
      if (install.error) throw install.error;
      if (install.status !== 0) throw new Error(`Could not install ${pkg}`);
    }
  } catch (error) {
    rmSync(destination, { recursive: true, force: true });
    throw error;
  }
}

const [directory, ...extra] = Bun.argv.slice(2);
if (!directory || extra.length > 0) {
  console.error("Usage: bun scripts/create_laravel_app.ts <new-directory>");
  process.exitCode = 2;
} else {
  try {
    create(resolve(directory));
    console.log(`Created ${resolve(directory)}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
