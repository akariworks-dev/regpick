// Preload only in a disposable first-install test. A Node manager can stop
// itself, even when npm.cmd sits between Regpick and npm on Windows.
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";

const stage = process.env.REGPICK_TEST_INTERRUPT;
const isDev = (args) => args.includes("-D") && args.includes("file:./dev");
if (stage && isDev(process.argv)) {
  const interrupt = () => {
    fs.writeFileSync("interrupted", stage, { flag: "wx" });
    process.kill(process.pid, "SIGKILL");
  };
  if (stage === "read") {
    for (const io of [fs, fs.promises]) {
      const read = io.readFile;
      io.readFile = function (file, ...args) {
        if (typeof file === "string" && resolve(file) === resolve("dev/package.json")) interrupt();
        return read.call(this, file, ...args);
      };
    }
    syncBuiltinESMExports();
  }
  if (stage === "exit") {
    process.once("exit", (code) => {
      if (code === 0) interrupt();
    });
  }
}

// The native Bun executable cannot load a Node preload. On POSIX, observe
// the actual child in Regpick and stop it during a loopback-only fetch.
if (stage === "fetch" && process.platform !== "win32") {
  const { packageManager } = JSON.parse(fs.readFileSync("regpick.config.json", "utf8")).install;
  let manager;
  const server = createServer((request, response) => {
    if (request.url === "/blocked.tgz" && manager && !manager.killed) {
      manager.kill("SIGKILL");
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const registry = "http://127.0.0.1:" + server.address().port;
  Object.assign(process.env, {
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
    npm_config_registry: registry,
    npm_config_offline: "false",
    YARN_REGISTRY: registry,
    YARN_OFFLINE: "false",
    BUN_CONFIG_REGISTRY: registry,
  });
  const path = "dev/package.json";
  const dev = JSON.parse(fs.readFileSync(path, "utf8"));
  dev.dependencies = { "test-child": registry + "/blocked.tgz" };
  fs.writeFileSync(path, JSON.stringify(dev));
  subscribe("child_process", ({ process: child }) => {
    child.once("spawn", () => {
      if (child.spawnfile !== packageManager || !isDev(child.spawnargs)) return;
      manager = child;
      child.once("exit", (_, signal) => {
        server.close();
        server.closeAllConnections();
        if (child.killed && signal === "SIGKILL")
          fs.writeFileSync("interrupted", stage, { flag: "wx" });
      });
    });
  });
}
