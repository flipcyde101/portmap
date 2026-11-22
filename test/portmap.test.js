import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  VERSION,
  allocPort,
  defaultKiller,
  isPortFree,
  killTarget,
  listListeners,
  loadRegistry,
  runCli
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'portmap.js');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portmap-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function listenServer(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, host, () => resolve(srv));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    srv.close(() => resolve());
  });
}

const MOCK_WINDOWS_STDOUT = JSON.stringify({
  listeners: [
    { LocalAddress: '0.0.0.0', LocalPort: 4310, OwningProcess: 8100 },
    { LocalAddress: '::', LocalPort: 4310, OwningProcess: 8100 },
    { LocalAddress: '127.0.0.1', LocalPort: 4325, OwningProcess: 8200 },
    { LocalAddress: '127.0.0.1', LocalPort: 4490, OwningProcess: 8300 },
    { LocalAddress: '0.0.0.0', LocalPort: 135, OwningProcess: 940 }
  ],
  processes: [
    {
      ProcessId: 8100,
      Name: 'node.exe',
      CommandLine: '"D:\\Codex\\Projects\\.bun\\bin\\node.exe" "D:\\Codex\\Projects\\alpha-web\\src\\server.js" --port 4310',
      ExecutablePath: 'C:\\Program Files\\nodejs\\node.exe'
    },
    {
      ProcessId: 8200,
      Name: 'svc.exe',
      CommandLine: 'svc.exe --serve',
      ExecutablePath: 'D:\\Codex\\Projects\\beta-rust\\target\\debug\\svc.exe'
    },
    {
      ProcessId: 8300,
      Name: 'python.exe',
      CommandLine: 'python -m http.server 4490',
      ExecutablePath: 'C:\\Python312\\python.exe'
    },
    {
      ProcessId: 940,
      Name: 'svchost.exe',
      CommandLine: 'C:\\WINDOWS\\system32\\svchost.exe -k RPCSS -p',
      ExecutablePath: 'C:\\WINDOWS\\system32\\svchost.exe'
    }
  ]
});

test('listListeners maps Windows listeners via CommandLine, ExecutablePath, and registry', async () => {
  await withTempDir(async (tmpDir) => {
    const registryPath = path.join(tmpDir, 'ports.json');
    fs.writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        allocations: {
          'gamma-docs': { repo: 'gamma-docs', port: 4490, range: '4300-4999' }
        }
      }),
      'utf8'
    );

    const calls = [];
    const runner = (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: MOCK_WINDOWS_STDOUT, stderr: '' };
    };

    const report = listListeners({
      platform: 'win32',
      projectsDir: 'D:\\Codex\\Projects',
      registryPath,
      runner
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'powershell');
    assert.equal(calls[0].args[0], '-NoProfile');
    assert.equal(calls[0].args[1], '-Command');
    assert.match(calls[0].args[2], /Get-NetTCPConnection -State Listen/);
    assert.match(calls[0].args[2], /Get-CimInstance Win32_Process/);

    assert.equal(report.count, 4);

    const byPort = new Map(report.listeners.map((l) => [l.port, l]));

    const alpha = byPort.get(4310);
    assert.equal(alpha.pid, 8100);
    assert.equal(alpha.repo, 'alpha-web');
    assert.equal(alpha.workspacePath, 'D:\\Codex\\Projects\\alpha-web');
    assert.equal(alpha.matchSource, 'commandLine');
    assert.deepEqual(alpha.addresses, ['0.0.0.0', '::']);
    assert.equal(alpha.address, '0.0.0.0');

    const beta = byPort.get(4325);
    assert.equal(beta.repo, 'beta-rust');
    assert.equal(beta.workspacePath, 'D:\\Codex\\Projects\\beta-rust');
    assert.equal(beta.matchSource, 'executablePath');

    const gamma = byPort.get(4490);
    assert.equal(gamma.repo, 'gamma-docs');
    assert.equal(gamma.workspacePath, 'D:\\Codex\\Projects\\gamma-docs');
    assert.equal(gamma.matchSource, 'registry');

    const rpc = byPort.get(135);
    assert.equal(rpc.repo, null);
    assert.equal(rpc.workspacePath, null);
    assert.equal(rpc.matchSource, null);
  });
});

test('listListeners supports Linux/macOS lsof + ps fallback', async () => {
  await withTempDir(async (tmpDir) => {
    const registryPath = path.join(tmpDir, 'ports.json');
    const lsofOut = [
      'COMMAND   PID  USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'node    50123  dev   21u  IPv4  0x111      0t0  TCP 127.0.0.1:4355 (LISTEN)',
      'node    50123  dev   22u  IPv6  0x112      0t0  TCP [::1]:4355 (LISTEN)'
    ].join('\n');
    const psOut = '50123 /usr/bin/node /work/repos/delta-api/index.js\n';

    const runner = (cmd) => {
      if (cmd === 'lsof') {
        return { status: 0, stdout: lsofOut, stderr: '' };
      }
      if (cmd === 'ps') {
        return { status: 0, stdout: psOut, stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const report = listListeners({
      platform: 'linux',
      projectsDir: '/work/repos',
      registryPath,
      runner
    });

    assert.equal(report.count, 1);
    assert.equal(report.listeners[0].port, 4355);
    assert.equal(report.listeners[0].pid, 50123);
    assert.equal(report.listeners[0].repo, 'delta-api');
    assert.equal(report.listeners[0].workspacePath, '/work/repos/delta-api');
    assert.equal(report.listeners[0].matchSource, 'commandLine');
  });
});

test('allocPort persists deterministic collision-free ports and skips real busy TCP ports', async () => {
  await withTempDir(async (tmpDir) => {
    const registryPath = path.join(tmpDir, 'ports.json');

    const first = await allocPort('service-one', {
      range: '45100-45199',
      registryPath
    });
    assert.equal(first.reused, false);
    assert.ok(first.port >= 45100 && first.port <= 45199);

    const repeat = await allocPort('service-one', {
      range: '45100-45199',
      registryPath
    });
    assert.equal(repeat.port, first.port);
    assert.equal(repeat.reused, true);

    const stored = loadRegistry(registryPath);
    assert.equal(stored.allocations['service-one'].port, first.port);

    // Hold first.port with a real ephemeral TCP server via node:net and verify alloc skips it.
    const srv = await listenServer(first.port, '127.0.0.1');
    try {
      assert.equal(await isPortFree(first.port), false);

      const registryPath2 = path.join(tmpDir, 'ports-busy.json');
      const moved = await allocPort('service-one', {
        range: '45100-45199',
        registryPath: registryPath2
      });
      assert.notEqual(moved.port, first.port);
      assert.ok(moved.port >= 45100 && moved.port <= 45199);

      // Even if already persisted at first.port, re-allocating while first.port is busy reassigns to a free port.
      const reassigned = await allocPort('service-one', {
        range: '45100-45199',
        registryPath
      });
      assert.notEqual(reassigned.port, first.port);
      assert.equal(loadRegistry(registryPath).allocations['service-one'].port, reassigned.port);
    } finally {
      await closeServer(srv);
    }

    // Verify collision-free allocation across multiple repos in a tight 2-port range.
    const tightRegistry = path.join(tmpDir, 'tight.json');
    const a = await allocPort('repo-a', { range: '45210-45211', registryPath: tightRegistry });
    const b = await allocPort('repo-b', { range: '45210-45211', registryPath: tightRegistry });
    assert.notEqual(a.port, b.port);
    await assert.rejects(
      () => allocPort('repo-c', { range: '45210-45211', registryPath: tightRegistry }),
      /No free ports available/
    );
  });
});

test('killTarget defaults to dry-run and terminates via taskkill only with --apply', async () => {
  await withTempDir(async (tmpDir) => {
    const registryPath = path.join(tmpDir, 'ports.json');
    const runnerCalls = [];
    const runner = (cmd, args) => {
      runnerCalls.push({ cmd, args });
      if (cmd === 'powershell') {
        return { status: 0, stdout: MOCK_WINDOWS_STDOUT, stderr: '' };
      }
      if (cmd === 'taskkill') {
        return { status: 0, stdout: 'SUCCESS: Terminated process.', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const killedPids = [];
    const customKiller = (pid) => {
      killedPids.push(pid);
      return { pid, ok: true, exitCode: 0, command: `mock-kill ${pid}`, stdout: 'ok', stderr: '' };
    };

    const dry = killTarget('alpha-web', {
      platform: 'win32',
      projectsDir: 'D:\\Codex\\Projects',
      registryPath,
      runner,
      killer: customKiller
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.applied, false);
    assert.deepEqual(dry.pids, [8100]);
    assert.equal(killedPids.length, 0);

    const appliedByPort = killTarget('4325', {
      apply: true,
      platform: 'win32',
      projectsDir: 'D:\\Codex\\Projects',
      registryPath,
      runner,
      killer: defaultKiller,
      selfPid: 999999
    });
    assert.equal(appliedByPort.dryRun, false);
    assert.equal(appliedByPort.applied, true);
    assert.equal(appliedByPort.targetType, 'port');
    assert.deepEqual(appliedByPort.pids, [8200]);
    assert.equal(appliedByPort.results.length, 1);
    assert.equal(appliedByPort.results[0].ok, true);

    const taskkillCall = runnerCalls.find((c) => c.cmd === 'taskkill');
    assert.ok(taskkillCall);
    assert.deepEqual(taskkillCall.args, ['/PID', '8200', '/T', '/F']);
  });
});

test('CLI supports --help, --version, and --json output modes', async () => {
  const helpProc = spawnSync(process.execPath, [BIN_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpProc.status, 0);
  assert.match(helpProc.stdout, /portmap ls/);
  assert.match(helpProc.stdout, /portmap alloc/);
  assert.match(helpProc.stdout, /portmap kill/);

  const verProc = spawnSync(process.execPath, [BIN_PATH, '--version'], { encoding: 'utf8' });
  assert.equal(verProc.status, 0);
  assert.equal(verProc.stdout.trim(), VERSION);

  await withTempDir(async (tmpDir) => {
    const envRegistry = path.join(tmpDir, 'env-ports.json');
    const allocProc = spawnSync(
      process.execPath,
      [BIN_PATH, 'alloc', 'cli-service', '--range', '45300-45350', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, PORTMAP_REGISTRY: envRegistry }
      }
    );
    assert.equal(allocProc.status, 0);
    const allocJson = JSON.parse(allocProc.stdout);
    assert.equal(allocJson.repo, 'cli-service');
    assert.equal(allocJson.registryPath, envRegistry);
    assert.ok(allocJson.port >= 45300 && allocJson.port <= 45350);

    const lsLines = [];
    const lsCode = await runCli(
      ['ls', '--projects-dir', 'D:\\Codex\\Projects', '--registry', envRegistry, '--json'],
      {
        platform: 'win32',
        runner: () => ({ status: 0, stdout: MOCK_WINDOWS_STDOUT, stderr: '' }),
        writeOut: (msg) => lsLines.push(msg),
        writeErr: () => {}
      }
    );
    assert.equal(lsCode, 0);
    const lsJson = JSON.parse(lsLines.join('\n'));
    assert.equal(lsJson.count, 4);

    const outLines = [];
    const code = await runCli(
      ['kill', 'alpha-web', '--projects-dir', 'D:\\Codex\\Projects', '--registry', envRegistry, '--json'],
      {
        platform: 'win32',
        runner: () => ({ status: 0, stdout: MOCK_WINDOWS_STDOUT, stderr: '' }),
        writeOut: (msg) => outLines.push(msg),
        writeErr: () => {}
      }
    );
    assert.equal(code, 0);
    const killJson = JSON.parse(outLines.join('\n'));
    assert.equal(killJson.dryRun, true);
    assert.deepEqual(killJson.pids, [8100]);
  });
});

test('repository contains zero U+2014 em dashes', () => {
  function walk(dir) {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...walk(full));
      } else {
        files.push(full);
      }
    }
    return files;
  }

  const allFiles = walk(REPO_ROOT);
  assert.ok(allFiles.length >= 8);
  for (const file of allFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      content.includes('\u2014'),
      false,
      `Found forbidden U+2014 em dash in ${path.relative(REPO_ROOT, file)}`
    );
  }
});
