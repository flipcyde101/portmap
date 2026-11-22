import { defaultRunner, listListeners } from './listeners.js';

export function defaultKiller(pid, options = {}) {
  const platform = options.platform || process.platform;
  const runner = options.runner || defaultRunner;
  if (platform === 'win32') {
    const args = ['/PID', String(pid), '/T', '/F'];
    const res = runner('taskkill', args);
    return {
      pid,
      ok: res.status === 0,
      exitCode: res.status ?? 1,
      command: `taskkill ${args.join(' ')}`,
      stdout: (res.stdout || '').trim(),
      stderr: (res.stderr || '').trim()
    };
  }

  const args = ['-TERM', String(pid)];
  const res = runner('kill', args);
  return {
    pid,
    ok: res.status === 0,
    exitCode: res.status ?? 1,
    command: `kill ${args.join(' ')}`,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim()
  };
}

export function killTarget(target, options = {}) {
  const rawTarget = String(target ?? '').trim();
  if (!rawTarget) {
    throw new Error('Target port number or repository name is required for "portmap kill".');
  }

  const isPort = /^\d+$/.test(rawTarget);
  let targetPort = null;
  if (isPort) {
    targetPort = Number(rawTarget);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new Error(`Invalid port number "${rawTarget}". Expected 1-65535.`);
    }
  }

  const platform = options.platform || process.platform;
  const runner = options.runner || defaultRunner;
  const killer = options.killer || defaultKiller;
  const apply = Boolean(options.apply);
  const selfPid = options.selfPid ?? process.pid;

  const { projectsDir, registryPath, listeners } = listListeners({
    ...options,
    platform,
    runner
  });

  const matches = listeners.filter((item) => {
    if (isPort) {
      return item.port === targetPort;
    }
    return Boolean(item.repo) && item.repo.toLowerCase() === rawTarget.toLowerCase();
  });

  const pids = Array.from(
    new Set(
      matches
        .map((item) => item.pid)
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== 4 && pid !== selfPid)
    )
  );

  const results = [];
  if (apply) {
    for (const pid of pids) {
      results.push(killer(pid, { platform, runner }));
    }
  }

  return {
    target: isPort ? targetPort : rawTarget,
    targetType: isPort ? 'port' : 'repo',
    dryRun: !apply,
    applied: apply,
    projectsDir,
    registryPath,
    matches,
    pids,
    results
  };
}
