import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNative } from "./helpers/webPackages";

test.skipIf(process.platform !== "linux")(
  "Laravel environment bootstrap prefers .env.<APP_ENV> and keeps real variables",
  () => {
    const out = mkdtempSync(join(tmpdir(), "bpl-laravel-env-"));
    try {
      const exe = buildNative(
        String.raw`
import [Environment] from "bpl-laravel";
import [Env] from "std/env.bpl";
import printf from "std/c.bpl";

frame show(name: string) {
    printf("%s=%s\n", name, Env.getOr(name, "<unset>"));
}

frame main(argc: int, argv: *string) ret int {
    if (argc != 2) { return 2; }
    try {
        printf("loaded=%d\n", Environment.load(argv[1]));
    } catch (message: string) {
        printf("error=%s\n", message);
        return 1;
    }
    show("APP_NAME");
    show("APP_KEY");
    show("DB_DATABASE");
    printf("env=%s local=%d production=%d testing=%d debug=%d\n", Environment.name(), Environment.isLocal(), Environment.isProduction(), Environment.matches("testing"), Environment.debug());
    return 0;
}
`,
        out,
      );
      const base = join(out, "base");
      const empty = join(out, "empty");
      const broken = join(out, "broken");
      for (const dir of [base, empty, broken]) {
        spawnSync("mkdir", ["-p", dir]);
      }
      writeFileSync(
        join(base, ".env"),
        [
          "# Application",
          'APP_NAME="Notes App" # quoted',
          "APP_KEY=base64:abc==",
          "APP_DEBUG=true",
          "export DB_DATABASE=notes.sqlite",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(base, ".env.testing"),
        "APP_NAME=Testing\nDB_DATABASE=:memory:\n",
      );
      writeFileSync(join(broken, ".env"), "APP_NAME=ok\nnot a line\n");
      const clean = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.startsWith("APP_") && key !== "DB_DATABASE",
        ),
      );
      const run = (dir: string, env: Record<string, string> = {}) => {
        const result = spawnSync(exe, [dir], {
          encoding: "utf8",
          env: { ...clean, ...env },
          timeout: 10_000,
        });
        return { status: result.status, stdout: result.stdout };
      };

      expect(run(base)).toEqual({
        status: 0,
        stdout:
          "loaded=4\nAPP_NAME=Notes App\nAPP_KEY=base64:abc==\nDB_DATABASE=notes.sqlite\n" +
          "env=production local=0 production=1 testing=0 debug=1\n",
      });
      expect(run(base, { APP_ENV: "testing" })).toEqual({
        status: 0,
        stdout:
          "loaded=2\nAPP_NAME=Testing\nAPP_KEY=<unset>\nDB_DATABASE=:memory:\n" +
          "env=testing local=0 production=0 testing=1 debug=0\n",
      });
      // A missing environment-specific file falls back to .env, and real
      // variables take precedence over the file.
      expect(
        run(base, { APP_ENV: "local", DB_DATABASE: "/data/live.sqlite" }),
      ).toEqual({
        status: 0,
        stdout:
          "loaded=3\nAPP_NAME=Notes App\nAPP_KEY=base64:abc==\nDB_DATABASE=/data/live.sqlite\n" +
          "env=local local=1 production=0 testing=0 debug=1\n",
      });
      expect(run(empty).stdout).toStartWith("loaded=0\nAPP_NAME=<unset>\n");
      expect(run(broken)).toEqual({
        status: 1,
        stdout: "error=Invalid environment file\n",
      });
      expect(run(base, { APP_ENV: "../etc" })).toEqual({
        status: 1,
        stdout:
          "error=APP_ENV may contain only letters, digits, underscores and hyphens\n",
      });
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  },
  120_000,
);
