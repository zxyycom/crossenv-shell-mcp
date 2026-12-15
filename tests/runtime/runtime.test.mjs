import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config.ts";
import { localProgramPrefix } from "../../src/shell-router.ts";
import { buildShellCatalog, shellIdentifier } from "../../src/catalog.ts";

const fixture = (dir) => ({ version: 1, host: {targetId:"host", binding:"trusted-local"},
  wsl: {targetId:"local_wsl", distribution:"Example", user:"alice", shellVersion:"5.2"},
  compose: {targetId:"dev", wslTargetId:"local_wsl", project:"sample", service:"app", user:"worker", workingDirectory:"/work", shellVersion:"5.2"},
  ssh: {registryPath:path.join(dir,"registry.json"), executionRoot:path.join(dir,"units")} });

test("explicit config validates identity, path, and version boundaries", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "crossenv-test-"));
  try {
    const file = path.join(dir,"config.json"); const config = fixture(dir);
    await writeFile(file, JSON.stringify(config));
    assert.deepEqual(loadConfig(file), config);
    assert.throws(() => loadConfig("relative.json"), /absolute/);
    config.compose.wslTargetId = "other"; await writeFile(file, JSON.stringify(config));
    assert.throws(() => loadConfig(file), /route/);
    config.compose.wslTargetId = config.wsl.targetId; config.ssh.registryPath = "relative";
    await writeFile(file, JSON.stringify(config)); assert.throws(() => loadConfig(file), /absolute/);
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test("catalog fixes shell pairs and refuses collisions", () => {
  const config = fixture(os.tmpdir());
  const catalog = buildShellCatalog([], config);
  assert.deepEqual(catalog.map(shellIdentifier), ["bash-5.2", "bash-5.2"]);
  assert.throws(() => buildShellCatalog([{targetId:"dev", displayName:"collision", shell:"bash", shellVersion:"5.2"}], config), /duplicate/);
});

test("Compose routes only to one already running container", async () => {
  const config = fixture(os.tmpdir()); const calls = [];
  const run = async (argv) => { calls.push(argv); return {exitCode:0, stdout:"abc123\n", stderr:""}; };
  const argv = await localProgramPrefix("ai-dev", run, {}, config, "direct");
  assert.equal(calls.length, 1); assert.ok(calls[0].includes("ps"));
  assert.ok(calls[0].includes("label=com.docker.compose.project=sample"));
  assert.deepEqual(argv.slice(-7), ["exec", "--interactive", "--user", "worker", "--workdir", "/work", "abc123"]);
  for (const stdout of ["", "one\ntwo\n"]) await assert.rejects(localProgramPrefix("ai-dev", async () => ({exitCode:0,stdout,stderr:""}), {}, config), /exactly one/);
});

test("stdio enforces fixed pairs and per-call host opt-in before execution", async () => {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioServerTransport, serveStdio } = await import("@modelcontextprotocol/server/stdio");
  const { PassThrough } = await import("node:stream");
  const { createProjectShellServer } = await import("../../src/server.ts");
  const dir = await mkdtemp(path.join(os.tmpdir(), "crossenv-protocol-"));
  const config = fixture(dir);
  const file = path.join(dir, "config.json");
  config.host = { targetId: "fixture-host", binding: "ssh" };
  await writeFile(config.ssh.registryPath, JSON.stringify({ schemaVersion: 1, targets: [] }));
  await writeFile(file, JSON.stringify(config));
  const input = new PassThrough();
  const output = new PassThrough();
  const calls = [];
  const catalog = buildShellCatalog([config.host.targetId, "windows"].map((targetId) => ({
    targetId, displayName: "Windows fixture", shell: "windows-powershell", shellVersion: "5.1",
  })), config);
  const server = await createProjectShellServer({
    configPath: file,
    catalog,
    executionContext: { prepared: {} },
    execute: async (targetId) => {
      calls.push(targetId);
      return { exitCode: 7, stdout: "out", stderr: "err" };
    },
  });
  const handle = serveStdio(() => server, { transport: new StdioServerTransport(input, output) });
  const client = new Client({ name: "test", version: "1" });
  const shell = (args) => client.callTool({ name: "shell", arguments: args });
  try {
    await client.connect(new StdioServerTransport(output, input));
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["cancel_transfer", "shell", "transfer_file", "wait_transfer"]);
    const schema = tools.find((tool) => tool.name === "shell").inputSchema;
    assert.equal(schema.type, "object");
    assert.deepEqual(schema.required ?? [], []);
    const host = { targetId: config.host.targetId, shell: "windows-powershell-5.1", command: "example" };
    const wsl = { targetId: "local_wsl", shell: "bash-5.2", command: "example" };
    const pairs = [host, wsl, { ...wsl, targetId: "dev" }, { ...host, targetId: "windows" }];
    for (const { targetId, shell } of pairs) {
      const branches = schema.oneOf.filter((branch) => branch.properties.targetId.const === targetId);
      assert.equal(branches.length, 1);
      const [branch] = branches;
      assert.equal(branch.properties.shell.const, shell);
      const required = ["command", "shell", "targetId"];
      if (targetId === host.targetId) {
        required.unshift("allowLocal");
        assert.equal(branch.properties.allowLocal.const, true);
      }
      assert.deepEqual([...branch.required].sort(), required);
    }

    for (const args of [
      host, { ...host, allowLocal: false }, { ...host, allowLocal: "true" }, { ...host, allowLocal: 1 },
      { ...host, allowLocal: true, shell: wsl.shell },
      { ...wsl, shell: "bash-9.9" }, { ...wsl, shell: "powershell-7.6" },
      { targetId: wsl.targetId, command: wsl.command },
      { shell: wsl.shell, command: wsl.command },
      { targetId: wsl.targetId, shell: wsl.shell },
    ]) {
      assert.equal((await shell(args)).isError, true, JSON.stringify(args));
    }
    assert.deepEqual(calls, []);

    const result = await shell(wsl);
    assert.deepEqual(result.structuredContent, { kind: "process", exitCode: 7, stdout: "out", stderr: "err" });
    assert.equal(result.isError, true);
    const remote = await shell({ ...host, targetId: "windows" });
    const local = await shell({ ...host, allowLocal: true });
    assert.equal(remote.structuredContent.kind, "process");
    assert.equal(local.structuredContent.kind, "process");
    assert.deepEqual(calls, [wsl.targetId, "windows", host.targetId]);
    assert.equal((await shell(host)).isError, true);
    assert.equal(calls.length, 3);

    const transfer = await client.callTool({
      name: "transfer_file",
      arguments: {
        source: { targetId: host.targetId, path: "C:\\source" },
        destination: { targetId: host.targetId, path: "C:\\destination" },
        wait_seconds: 0,
      },
    });
    assert.equal(transfer.isError, true);
    assert.equal(transfer.structuredContent.postState, "unpublished");
  } finally {
    await client.close();
    await handle.close();
    await rm(dir, { recursive: true, force: true });
  }
});
