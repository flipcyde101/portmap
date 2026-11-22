import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_RANGE = '4300-4999';

export function resolveRegistryPath(options = {}) {
  if (options.registryPath) {
    return path.resolve(options.registryPath);
  }
  if (process.env.PORTMAP_REGISTRY) {
    return path.resolve(process.env.PORTMAP_REGISTRY);
  }
  return path.join(os.homedir(), '.portmap', 'ports.json');
}

export function parseRange(rangeSpec = DEFAULT_RANGE) {
  const raw = String(rangeSpec || DEFAULT_RANGE).trim();
  const match = /^(\d+)-(\d+)$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid port range "${raw}". Expected <min>-<max>, e.g. 4300-4999.`);
  }
  const min = Number(match[1]);
  const max = Number(match[2]);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 65535 || min > max) {
    throw new Error(`Invalid port range "${raw}". Ports must satisfy 1 <= min <= max <= 65535.`);
  }
  return { min, max, label: `${min}-${max}` };
}

export function hashRepoName(repoName) {
  const digest = crypto.createHash('sha256').update(String(repoName)).digest();
  return digest.readUInt32BE(0);
}

export function loadRegistry(registryPath) {
  if (!fs.existsSync(registryPath)) {
    return { version: 1, allocations: {} };
  }
  const raw = fs.readFileSync(registryPath, 'utf8').trim();
  if (!raw) {
    return { version: 1, allocations: {} };
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.allocations !== 'object' || parsed.allocations === null) {
    return { version: 1, allocations: {} };
  }
  return {
    version: 1,
    allocations: { ...parsed.allocations }
  };
}

export function saveRegistry(registryPath, registry) {
  const dir = path.dirname(registryPath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify({ version: 1, allocations: registry.allocations || {} }, null, 2)}\n`;
  const tmpPath = `${registryPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  try {
    fs.renameSync(tmpPath, registryPath);
  } catch {
    fs.writeFileSync(registryPath, serialized, 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
  }
}

function tryBindOnce(listenOptions) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (err) => {
      if (err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL')) {
        resolve(true);
        return;
      }
      resolve(false);
    });
    server.listen(listenOptions, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function isPortFree(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  const probes = [
    { port, host: '127.0.0.1', exclusive: true },
    { port, host: '0.0.0.0', exclusive: true },
    { port, host: '::1', exclusive: true },
    { port, host: '::', ipv6Only: true, exclusive: true }
  ];
  for (const probe of probes) {
    const ok = await tryBindOnce(probe);
    if (!ok) {
      return false;
    }
  }
  return true;
}

export async function allocPort(repoName, options = {}) {
  const cleanedRepo = String(repoName ?? '').trim();
  if (!cleanedRepo) {
    throw new Error('Repository name is required for port allocation.');
  }
  if (/[/\\]/.test(cleanedRepo) || cleanedRepo === '.' || cleanedRepo === '..') {
    throw new Error(`Invalid repository name "${cleanedRepo}". Pass a repository name without path separators.`);
  }

  const registryPath = resolveRegistryPath(options);
  const { min, max, label } = parseRange(options.range || DEFAULT_RANGE);
  const checkPort = options.checkPort || isPortFree;
  const registry = loadRegistry(registryPath);

  const reservedByOthers = new Set();
  let existingKey = null;
  for (const [key, entry] of Object.entries(registry.allocations)) {
    if (key.toLowerCase() === cleanedRepo.toLowerCase()) {
      existingKey = key;
      continue;
    }
    if (entry && Number.isInteger(entry.port)) {
      reservedByOthers.add(entry.port);
    }
  }

  if (existingKey) {
    const existing = registry.allocations[existingKey];
    const existingPort = existing?.port;
    if (
      Number.isInteger(existingPort) &&
      existingPort >= min &&
      existingPort <= max &&
      !reservedByOthers.has(existingPort) &&
      (await checkPort(existingPort))
    ) {
      return {
        repo: existing.repo || cleanedRepo,
        port: existingPort,
        range: label,
        registryPath,
        reused: true
      };
    }
  }

  const span = max - min + 1;
  const startOffset = hashRepoName(cleanedRepo) % span;

  for (let i = 0; i < span; i += 1) {
    const candidate = min + ((startOffset + i) % span);
    if (reservedByOthers.has(candidate)) {
      continue;
    }
    if (!(await checkPort(candidate))) {
      continue;
    }

    if (existingKey && existingKey !== cleanedRepo) {
      delete registry.allocations[existingKey];
    }
    registry.allocations[cleanedRepo] = {
      repo: cleanedRepo,
      port: candidate,
      range: label,
      updatedAt: new Date().toISOString()
    };
    saveRegistry(registryPath, registry);

    return {
      repo: cleanedRepo,
      port: candidate,
      range: label,
      registryPath,
      reused: false
    };
  }

  throw new Error(`No free ports available in range ${label} for "${cleanedRepo}".`);
}
