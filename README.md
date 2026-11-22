# portmap

Zero-dependency Node 24 ESM CLI and library to map listening TCP ports to local project workspaces, deterministically allocate collision-free ports, and safely terminate runaway dev-server listeners.

## Requirements

- Node.js `>=24`
- Windows (`Get-NetTCPConnection` + `Win32_Process` via PowerShell) or Linux/macOS (`lsof` fallback)

## Usage

```bash
# List active TCP listeners mapped to D:\Codex\Projects\<repo> or ~/.portmap/ports.json
node ./bin/portmap.js ls
node ./bin/portmap.js ls --projects-dir D:\Codex\Projects --json

# Allocate a deterministic, collision-free free port in 4300-4999
node ./bin/portmap.js alloc my-service
node ./bin/portmap.js alloc my-service --range 4300-4999 --json

# Identify listener PIDs by port or repo name (dry-run by default)
node ./bin/portmap.js kill 4300
node ./bin/portmap.js kill my-service

# Terminate matched listener process trees
node ./bin/portmap.js kill my-service --apply
```

## Configuration

- `--projects-dir <dir>` or `PORTMAP_PROJECTS_DIR`: root workspace folder (default: `D:\Codex\Projects`).
- `--registry <path>` or `PORTMAP_REGISTRY`: JSON port reservation file (default: `~/.portmap/ports.json`).
- `--range <min-max>`: port range for `portmap alloc` (default: `4300-4999`).

## Testing

```bash
npm.cmd test
```

## License

MIT
