import fs from 'node:fs';
import { allocPort, DEFAULT_RANGE } from './registry.js';
import { DEFAULT_PROJECTS_DIR, listListeners } from './listeners.js';
import { killTarget } from './killer.js';

const pkgUrl = new URL('../package.json', import.meta.url);
const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8'));

export const VERSION = pkg.version;

export const HELP_TEXT = `portmap v${VERSION}
Map listening TCP ports to local repo workspaces, allocate collision-free ports, and terminate listeners.

Usage:
  portmap ls [--projects-dir ${DEFAULT_PROJECTS_DIR}] [--registry <path>] [--json]
  portmap alloc <repoName> [--range ${DEFAULT_RANGE}] [--registry <path>] [--json]
  portmap kill <repoOrPort> [--apply] [--projects-dir ${DEFAULT_PROJECTS_DIR}] [--registry <path>] [--json]
  portmap --help | --version

Commands:
  ls                  List active TCP listeners mapped to project workspaces or port reservations
  alloc <repoName>    Deterministically allocate a free TCP port and persist in ~/.portmap/ports.json
  kill <repoOrPort>   Identify matching listener PIDs (dry-run by default; pass --apply to terminate)

Options:
  --projects-dir <p>  Workspace root directory (default: ${DEFAULT_PROJECTS_DIR})
  --range <min-max>   Port allocation range (default: ${DEFAULT_RANGE})
  --registry <path>   Custom registry JSON path (or set PORTMAP_REGISTRY)
  --apply             Execute process termination in "portmap kill" (default is dry-run)
  --json              Emit machine-readable JSON output
  -h, --help          Show this help text
  -v, --version       Show package version
`;

export function parseArgs(argv = []) {
  const positionals = [];
  const flags = {
    projectsDir: undefined,
    range: undefined,
    registryPath: undefined,
    apply: false,
    json: false,
    help: false,
    version: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--version' || arg === '-v') {
      flags.version = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--apply') {
      flags.apply = true;
    } else if (arg === '--projects-dir') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --projects-dir');
      }
      flags.projectsDir = argv[++i];
    } else if (arg.startsWith('--projects-dir=')) {
      flags.projectsDir = arg.slice('--projects-dir='.length);
    } else if (arg === '--range') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --range');
      }
      flags.range = argv[++i];
    } else if (arg.startsWith('--range=')) {
      flags.range = arg.slice('--range='.length);
    } else if (arg === '--registry') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --registry');
      }
      flags.registryPath = argv[++i];
    } else if (arg.startsWith('--registry=')) {
      flags.registryPath = arg.slice('--registry='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags };
}

function formatTable(rows, columns) {
  const widths = columns.map((col) =>
    Math.max(col.header.length, ...rows.map((r) => String(r[col.key] ?? '-').length))
  );
  const headerLine = columns.map((col, idx) => col.header.padEnd(widths[idx])).join('  ');
  const dividerLine = widths.map((w) => '-'.repeat(w)).join('  ');
  const bodyLines = rows.map((row) =>
    columns.map((col, idx) => String(row[col.key] ?? '-').padEnd(widths[idx])).join('  ')
  );
  return [headerLine, dividerLine, ...bodyLines].join('\n');
}

export async function runCli(argv = [], deps = {}) {
  const writeOut = deps.writeOut || ((msg) => process.stdout.write(`${msg}\n`));
  const writeErr = deps.writeErr || ((msg) => process.stderr.write(`${msg}\n`));

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    writeErr(`Error: ${err.message}`);
    return 1;
  }

  const { positionals, flags } = parsed;

  if (flags.version) {
    writeOut(VERSION);
    return 0;
  }

  if (flags.help || positionals.length === 0) {
    writeOut(HELP_TEXT.trimEnd());
    return 0;
  }

  const command = positionals[0];

  try {
    if (command === 'ls') {
      const report = listListeners({
        projectsDir: flags.projectsDir,
        registryPath: flags.registryPath,
        runner: deps.runner,
        platform: deps.platform
      });

      if (flags.json) {
        writeOut(JSON.stringify(report, null, 2));
        return 0;
      }

      if (report.listeners.length === 0) {
        writeOut('No listening TCP ports found.');
        return 0;
      }

      const table = formatTable(
        report.listeners.map((l) => ({
          port: l.port,
          pid: l.pid,
          process: l.processName || '-',
          repo: l.repo || '-',
          source: l.matchSource || '-',
          address: l.address
        })),
        [
          { key: 'port', header: 'PORT' },
          { key: 'pid', header: 'PID' },
          { key: 'process', header: 'PROCESS' },
          { key: 'repo', header: 'REPO' },
          { key: 'source', header: 'SOURCE' },
          { key: 'address', header: 'ADDRESS' }
        ]
      );
      writeOut(table);
      return 0;
    }

    if (command === 'alloc') {
      const repoName = positionals[1];
      const result = await allocPort(repoName, {
        range: flags.range,
        registryPath: flags.registryPath,
        checkPort: deps.checkPort
      });

      if (flags.json) {
        writeOut(JSON.stringify(result, null, 2));
        return 0;
      }

      const statusNote = result.reused ? 'reused' : 'allocated';
      writeOut(`${result.port} (${statusNote} for ${result.repo}, registry: ${result.registryPath})`);
      return 0;
    }

    if (command === 'kill') {
      const target = positionals[1];
      const result = killTarget(target, {
        apply: flags.apply,
        projectsDir: flags.projectsDir,
        registryPath: flags.registryPath,
        runner: deps.runner,
        killer: deps.killer,
        platform: deps.platform,
        selfPid: deps.selfPid
      });

      if (flags.json) {
        writeOut(JSON.stringify(result, null, 2));
        const failed = result.applied && result.results.some((r) => !r.ok);
        return failed ? 1 : 0;
      }

      if (result.matches.length === 0) {
        writeOut(`No matching listeners found for "${result.target}".`);
        return 0;
      }

      if (result.dryRun) {
        writeOut(`[DRY-RUN] Matched ${result.pids.length} process(es) for ${result.targetType} "${result.target}":`);
        for (const m of result.matches) {
          writeOut(`  port ${m.port} -> PID ${m.pid} (${m.processName || 'unknown'}${m.repo ? `, repo: ${m.repo}` : ''})`);
        }
        writeOut('Pass --apply to terminate matched PIDs.');
        return 0;
      }

      for (const r of result.results) {
        if (r.ok) {
          writeOut(`Terminated PID ${r.pid} (${r.command})`);
        } else {
          writeErr(`Failed to terminate PID ${r.pid}: ${r.stderr || r.stdout || `exit ${r.exitCode}`}`);
        }
      }
      return result.results.some((r) => !r.ok) ? 1 : 0;
    }

    writeErr(`Error: Unknown command "${command}". Run "portmap --help" for usage.`);
    return 1;
  } catch (err) {
    writeErr(`Error: ${err.message}`);
    return 1;
  }
}
