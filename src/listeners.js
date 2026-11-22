import { spawnSync } from 'node:child_process';
import { loadRegistry, resolveRegistryPath } from './registry.js';

export const DEFAULT_PROJECTS_DIR = 'D:\\Codex\\Projects';

export const WINDOWS_LISTENER_QUERY = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$conns = @(Get-NetTCPConnection -State Listen | Select-Object LocalAddress, LocalPort, OwningProcess)',
  '$pidSet = @{}',
  'foreach ($c in $conns) { if ($null -ne $c.OwningProcess -and [int]$c.OwningProcess -gt 0) { $pidSet[[int]$c.OwningProcess] = $true } }',
  '$procs = @()',
  'if ($pidSet.Count -gt 0) { $procs = @(Get-CimInstance Win32_Process | Where-Object { $pidSet.ContainsKey([int]$_.ProcessId) } | Select-Object ProcessId, Name, CommandLine, ExecutablePath) }',
  '[pscustomobject]@{ listeners = $conns; processes = $procs } | ConvertTo-Json -Depth 4 -Compress'
].join('; ');

export function defaultRunner(command, args = [], options = {}) {
  const res = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    ...options
  });
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null
  };
}

export function resolveProjectsDir(options = {}) {
  return options.projectsDir || process.env.PORTMAP_PROJECTS_DIR || DEFAULT_PROJECTS_DIR;
}

function toArray(val) {
  if (Array.isArray(val)) {
    return val;
  }
  if (val && typeof val === 'object') {
    return [val];
  }
  return [];
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function joinWorkspacePath(projectsDir, repo) {
  const sep = projectsDir.includes('\\') ? '\\' : '/';
  const cleanBase = projectsDir.replace(/[/\\]+$/, '');
  return `${cleanBase}${sep}${repo}`;
}

export function extractRepoFromText(text, projectsDir, caseInsensitive = true) {
  if (!text || !projectsDir) {
    return null;
  }
  const normalizedBase = projectsDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalizedBase) {
    return null;
  }
  const normalizedText = String(text).replace(/\\/g, '/');
  const pattern = new RegExp(
    `${escapeRegex(normalizedBase)}/([^/\\s"'<>|;,]+)(?=/|["'\\s;,]|$)`,
    caseInsensitive ? 'gi' : 'g'
  );

  let match;
  while ((match = pattern.exec(normalizedText)) !== null) {
    const candidate = match[1];
    if (!candidate || candidate.startsWith('.')) {
      continue;
    }
    return candidate;
  }
  return null;
}

function choosePrimaryAddress(addresses) {
  const ipv4Loopback = addresses.find((a) => a === '127.0.0.1');
  if (ipv4Loopback) {
    return ipv4Loopback;
  }
  const ipv4Any = addresses.find((a) => a === '0.0.0.0' || a === '*');
  if (ipv4Any) {
    return ipv4Any;
  }
  const anyIpv4 = addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a));
  if (anyIpv4) {
    return anyIpv4;
  }
  return addresses[0] || '0.0.0.0';
}

function mergeByPortAndPid(rawRows) {
  const grouped = new Map();
  for (const row of rawRows) {
    const port = Number(row.port);
    const pid = Number(row.pid);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(pid) || pid < 0) {
      continue;
    }
    const key = `${port}:${pid}`;
    const addr = String(row.address || '0.0.0.0').trim();
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        port,
        pid,
        address: addr,
        addresses: [addr],
        processName: row.processName || null,
        commandLine: row.commandLine || null,
        executablePath: row.executablePath || null
      });
    } else {
      if (addr && !existing.addresses.includes(addr)) {
        existing.addresses.push(addr);
        existing.address = choosePrimaryAddress(existing.addresses);
      }
      existing.processName = existing.processName || row.processName || null;
      existing.commandLine = existing.commandLine || row.commandLine || null;
      existing.executablePath = existing.executablePath || row.executablePath || null;
    }
  }

  for (const item of grouped.values()) {
    item.address = choosePrimaryAddress(item.addresses);
  }

  return Array.from(grouped.values()).sort((a, b) => a.port - b.port || a.pid - b.pid);
}

export function parseWindowsListeners(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    return [];
  }
  const parsed = JSON.parse(trimmed);

  let connList = [];
  const procMap = new Map();

  if (Array.isArray(parsed)) {
    connList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    if ('listeners' in parsed || 'processes' in parsed) {
      connList = toArray(parsed.listeners);
      if (Array.isArray(parsed.processes)) {
        for (const p of parsed.processes) {
          if (p && p.ProcessId != null) {
            procMap.set(Number(p.ProcessId), p);
          }
        }
      } else if (parsed.processes && typeof parsed.processes === 'object') {
        if ('ProcessId' in parsed.processes) {
          procMap.set(Number(parsed.processes.ProcessId), parsed.processes);
        } else {
          for (const [k, v] of Object.entries(parsed.processes)) {
            const pidNum = Number(v?.ProcessId ?? v?.pid ?? k);
            if (Number.isInteger(pidNum)) {
              procMap.set(pidNum, v);
            }
          }
        }
      }
    } else if ('LocalPort' in parsed) {
      connList = [parsed];
    }
  }

  const rows = [];
  for (const c of connList) {
    if (!c) {
      continue;
    }
    const port = Number(c.LocalPort ?? c.port);
    const pid = Number(c.OwningProcess ?? c.ProcessId ?? c.pid ?? 0);
    const proc = procMap.get(pid) || {};
    rows.push({
      port,
      pid,
      address: c.LocalAddress ?? c.address ?? '0.0.0.0',
      processName: c.Name ?? proc.Name ?? proc.name ?? null,
      commandLine: c.CommandLine ?? proc.CommandLine ?? proc.commandLine ?? null,
      executablePath: c.ExecutablePath ?? proc.ExecutablePath ?? proc.executablePath ?? null
    });
  }

  return mergeByPortAndPid(rows);
}

export function parseLsofListeners(lsofStdout, psStdout = '') {
  const psMap = new Map();
  for (const line of String(psStdout || '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) {
      const pid = Number(m[1]);
      const cmdLine = m[2];
      const firstToken = cmdLine.split(/\s+/)[0]?.replace(/^["']|["']$/g, '') || null;
      psMap.set(pid, {
        commandLine: cmdLine,
        executablePath: firstToken && firstToken.startsWith('/') ? firstToken : null
      });
    }
  }

  const rows = [];
  const lines = String(lsofStdout || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^COMMAND\s+PID\b/i.test(trimmed)) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length < 8) {
      continue;
    }
    const processName = parts[0].replace(/\\x20/g, ' ');
    const pid = Number(parts[1]);
    const endpointMatch = /TCP\s+(.+):(\d+)(?:\s+\(LISTEN\))?\s*$/i.exec(trimmed);
    if (!endpointMatch || !Number.isInteger(pid)) {
      continue;
    }
    const rawAddr = endpointMatch[1].replace(/^\[|\]$/g, '');
    const port = Number(endpointMatch[2]);
    const psInfo = psMap.get(pid) || {};
    rows.push({
      port,
      pid,
      address: rawAddr === '*' ? '0.0.0.0' : rawAddr,
      processName,
      commandLine: psInfo.commandLine || null,
      executablePath: psInfo.executablePath || null
    });
  }

  return mergeByPortAndPid(rows);
}

export function mapListenerToWorkspace(listener, { projectsDir, portToRepo, caseInsensitive = true }) {
  const fromCmd = extractRepoFromText(listener.commandLine, projectsDir, caseInsensitive);
  if (fromCmd) {
    return {
      repo: fromCmd,
      workspacePath: joinWorkspacePath(projectsDir, fromCmd),
      matchSource: 'commandLine'
    };
  }

  const fromExe = extractRepoFromText(listener.executablePath, projectsDir, caseInsensitive);
  if (fromExe) {
    return {
      repo: fromExe,
      workspacePath: joinWorkspacePath(projectsDir, fromExe),
      matchSource: 'executablePath'
    };
  }

  const fromRegistry = portToRepo?.get(listener.port) || null;
  if (fromRegistry) {
    return {
      repo: fromRegistry,
      workspacePath: joinWorkspacePath(projectsDir, fromRegistry),
      matchSource: 'registry'
    };
  }

  return {
    repo: null,
    workspacePath: null,
    matchSource: null
  };
}

export function listListeners(options = {}) {
  const platform = options.platform || process.platform;
  const runner = options.runner || defaultRunner;
  const projectsDir = resolveProjectsDir(options);
  const registryPath = resolveRegistryPath(options);
  const registry = loadRegistry(registryPath);

  const portToRepo = new Map();
  for (const [key, entry] of Object.entries(registry.allocations || {})) {
    if (entry && Number.isInteger(entry.port)) {
      portToRepo.set(entry.port, entry.repo || key);
    }
  }

  let rawListeners = [];
  if (platform === 'win32') {
    const res = runner('powershell', ['-NoProfile', '-Command', WINDOWS_LISTENER_QUERY]);
    if (res.status !== 0 && !res.stdout) {
      throw new Error(`Failed to query Windows TCP listeners: ${(res.stderr || res.error?.message || 'unknown error').trim()}`);
    }
    rawListeners = parseWindowsListeners(res.stdout);
  } else {
    const lsofRes = runner('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN']);
    if (lsofRes.error && lsofRes.error.code === 'ENOENT') {
      throw new Error('lsof is required on non-Windows platforms to inspect listening TCP ports.');
    }
    // lsof exits with code 1 when zero listeners match; treat empty stdout as zero listeners.
    const parsedInitial = parseLsofListeners(lsofRes.stdout, '');
    const pids = Array.from(new Set(parsedInitial.map((item) => item.pid).filter((pid) => pid > 0)));
    let psStdout = '';
    if (pids.length > 0) {
      const psRes = runner('ps', ['-o', 'pid=,args=', '-p', pids.join(',')]);
      if (psRes && psRes.stdout) {
        psStdout = psRes.stdout;
      }
    }
    rawListeners = psStdout ? parseLsofListeners(lsofRes.stdout, psStdout) : parsedInitial;
  }

  const caseInsensitive = platform === 'win32' || /^[a-zA-Z]:/.test(projectsDir);
  const listeners = rawListeners.map((listener) => {
    const mapped = mapListenerToWorkspace(listener, { projectsDir, portToRepo, caseInsensitive });
    return {
      ...listener,
      ...mapped
    };
  });

  return {
    projectsDir,
    registryPath,
    count: listeners.length,
    listeners
  };
}
