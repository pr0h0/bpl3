import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { makeRepoTempDir } from "./helpers/repoTempDir";

test.skipIf(process.platform !== "linux")(
  "Laravel terminates matched middleware after complete and failed responses",
  async () => {
    const dir = makeRepoTempDir("laravel-termination-");
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const address = probe.address();
      await new Promise<void>((done) => probe.close(() => done()));
      if (!address || typeof address === "string") throw new Error("No port");
      const port = address.port;
      const main = join(dir, "main.bpl");
      const binary = join(dir, "app");
      writeFileSync(
        main,
        String.raw`
import [Application], [RouteGroup], [Request], [Response], [MiddlewareNext], [MiddlewareArguments] from "bpl-laravel";
import [Array] from "std/array.bpl";
import printf, strcmp from "std/c.bpl";

frame first(req: *Request, res: *Response, next: MiddlewareNext) {
    if (strcmp(req.path, "/blocked") == 0) {
        res.status(403).end();
        return;
    }
    next();
    req.setState("unwound", "yes");
}

frame parameterized(req: *Request, _res: *Response, next: MiddlewareNext, args: *MiddlewareArguments) {
    req.setState("tag", args.get(0));
    next();
}

frame report(label: string, req: *Request, res: *Response) {
    printf("term:%s:%s:%d:%d:%s:%s\n", label, req.path, res.status_code, cast<int>(res.body_sent),
        req.state.get("tag").unwrapOr("-"), req.state.get("unwound").unwrapOr("-"));
}

frame finishFirst(req: *Request, res: *Response) {
    report("first", req, res);
    if (strcmp(req.path, "/stream") == 0) { throw "fixture observer error"; }
}
frame finishTag(req: *Request, res: *Response) { report("tag", req, res); }
frame finishDirect(req: *Request, res: *Response) { report("direct", req, res); }
frame finishGlobal(req: *Request, res: *Response) { report("global", req, res); }
frame stream(_req: *Request, res: *Response) {
    res.write("first ");
    res.write("last");
}
frame fail(_req: *Request, _res: *Response) { throw "fixture route error"; }
frame ready(_req: *Request, res: *Response) { res.text("ready"); }

frame main() {
    local app: Application = Application.new();
    local owner: *Application = &app;
    defer owner.destroy();
    app.aliasTerminableMiddleware("first", first, finishFirst);
    app.aliasParameterizedTerminableMiddleware("tag", parameterized, finishTag);
    app.terminating(finishGlobal);
    local order: Array<string> = Array<string>.new(2);
    local orderOwner: *Array<string> = &order;
    defer orderOwner.destroy();
    order.push("first");
    order.push("tag");
    app.middlewarePriority(&order);
    local group: RouteGroup = app.group("");
    group.get("/health", "health", ready);
    group.withMiddleware("tag:demo");
    group.withMiddleware("first");
    group.withMiddleware("tag:demo");
    group.get("/stream", "stream", stream);
    group.get("/blocked", "blocked", ready);
    group.get("/failure", "failure", fail);
    group.withoutMiddleware("tag:demo");
    group.appendTerminableMiddleware(first, finishDirect);
    group.get("/excluded", "excluded", ready);
    app.listen("127.0.0.1", ${port});
}
`,
      );
      const build = spawnSync(
        "bun",
        [resolve("index.ts"), "build", main, "-O", "3", "-o", binary],
        { encoding: "utf8", timeout: 90_000 },
      );
      expect(build.status, build.stdout + build.stderr).toBe(0);
      child = Bun.spawn([binary], { stdout: "pipe", stderr: "inherit" });
      const request = (path: string) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          keepalive: false,
          signal: AbortSignal.timeout(3000),
        });
      let ready = false;
      for (let i = 0; i < 150; i++) {
        const response = await request("/health").catch(() => undefined);
        if (response?.ok) {
          await response.text();
          ready = true;
          break;
        }
        if (child.exitCode !== null) break;
        await Bun.sleep(20);
      }
      expect(ready).toBe(true);
      const stream = await request("/stream");
      expect(stream.headers.get("transfer-encoding")).toBe("chunked");
      expect(await stream.text()).toBe("first last");
      for (const [path, status] of [
        ["/blocked", 403],
        ["/failure", 500],
        ["/excluded", 200],
        ["/missing", 404],
      ] as const) {
        const response = await request(path);
        expect(response.status).toBe(status);
        await response.text();
      }
      const ended = await request("/health");
      await ended.text();
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      const output = child.stdout;
      if (!output || typeof output === "number")
        throw new Error("Expected captured stdout");
      const logs = await new Response(output).text();
      expect(logs).toContain("HTTP completion observer failed");
      expect(
        logs
          .split("\n")
          .filter(
            (line) => line.startsWith("term:") && !line.includes(":/health:"),
          ),
      ).toEqual([
        "term:first:/stream:200:1:demo:yes",
        "term:tag:/stream:200:1:demo:yes",
        "term:global:/stream:200:1:demo:yes",
        "term:first:/blocked:403:1:-:-",
        "term:tag:/blocked:403:1:-:-",
        "term:global:/blocked:403:1:-:-",
        "term:first:/failure:500:1:demo:-",
        "term:tag:/failure:500:1:demo:-",
        "term:global:/failure:500:1:demo:-",
        "term:first:/excluded:200:1:-:yes",
        "term:direct:/excluded:200:1:-:yes",
        "term:global:/excluded:200:1:-:yes",
        "term:global:/missing:404:1:-:-",
      ]);
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);
