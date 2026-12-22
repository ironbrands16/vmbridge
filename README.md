# VM Bridge

![VM Bridge: T3 Code and OpenCode agents on cloud VMs](docs/social-preview.png)

VM Bridge runs your [T3 Code](https://github.com/pingdotgg/t3code) and
[OpenCode](https://opencode.ai) agents on cloud VMs. Repositories share VMs, idle VMs sleep, and
they wake when you send a message. It's free and open source, and you only pay your cloud provider.

Docs: [vmbridge.ordinity.com/docs](https://vmbridge.ordinity.com/docs)

Supported by [Instabox](https://go.instabox.sh/vmbridge), our recommended VM provider.
[Sign up for Instabox](https://go.instabox.sh/vmbridge) to get started.

On a budget? Agent37 is the cheapest provider VM Bridge supports.
[See Agent37 pricing](https://www.agent37.com/pricing?ref=vmbridge).

## Features

- Works with Instabox (recommended), Agent37 (cheapest), boxd, Daytona, Boat, Railway, E2B, Freestyle,
  Superserve, Kubi, Vast.ai, microsandbox, Cubicle and bead, several at once.
- VMs sleep when idle and wake when you send a message, so you only pay for what runs.
- Repositories share VMs with room, and VM Bridge makes a new one only when none has room.
- One dashboard for providers, GitHub, agent sign-ins, devices and your VMs.
- Environment variables, skills and your `AGENTS.md` / `CLAUDE.md` reach every VM.
- Monthly spending budget with a warning at 80%.
- Secrets are encrypted at rest.
- Reach it over Tailscale, Cloudflare Tunnel or your local network, or deploy it to Cloudflare
  Workers or Railway.

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/vkpdeveloper/vmbridge/main/install.sh | sh
```

This installs `vmbridge` (and `vb` as a short name) in `~/.local/bin`. Run `vmbridge update` to
update.

Or run it on Cloudflare with no machine of your own:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/vkpdeveloper/vmbridge)

See [docs/cloudflare.md](docs/cloudflare.md).

Or run it on Railway, with its own HTTPS address:

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/vm-bridge?utm_medium=integration&utm_source=button&utm_campaign=vm-bridge)

See [docs/railway.md](docs/railway.md).

## Get started

1. Run `vmbridge` and open the setup link it prints.
2. Set a dashboard password, add a provider and sign in your agents.
3. Under **Settings**, **Devices**, create a pairing link and paste it into T3 Code as a remote
   environment. For OpenCode, run `vb opencode` in a repository instead.

## Commands

```
vmbridge [run] [--host <address>] [--port 3774]   Start in this terminal
vmbridge stop                                     Stop, including the background service
vmbridge update [--check]                         Install the latest release and restart
vmbridge service install [--host] [--port]        Run in the background at login
vmbridge service uninstall                        Remove the background service
vmbridge password                                 Set a new dashboard password
vmbridge opencode [--branch <name>]               Open OpenCode on a VM, in a new worktree
vmbridge opencode resume [<id>]                   Open a worktree again, picked from a list
vmbridge login <pairing link>                     Sign this terminal in to another VM Bridge
```

Data lives in `~/.vmbridge` (set `VMBRIDGE_HOME` to move it).

AWS, which uses EC2 instances you already have, is experimental: it shows under **Accounts** only when
VM Bridge starts with `--enable-aws-provider` (on `run` or `service install`) or with
`VMBRIDGE_ENABLE_AWS_PROVIDER=1` set. See [docs/PROVIDERS.md](docs/PROVIDERS.md).

## OpenCode connections

Open a project's OpenCode address from the dashboard and sign in as `opencode` with the project
password. An authenticated `POST /api/pair` also creates a single-use code valid for five minutes.
Opening `/auth/connect/<code>` in a browser signs it in. An API client receives a session token instead.
Changing the project password revokes those sessions. Projects on one VM share the same OpenCode
server and filesystem. The project and worktree select the default directory.

On a shared hostname, the browser opens one project at a time at `/`. The dashboard stays at
`/dashboard`. For separate browser sessions, service workers and machine links that drop the project
path, set `VMBRIDGE_OPENCODE_DOMAIN` to a bare domain such as `oc.example.com` in the server
environment or Worker variables. Route `*.oc.example.com` to the bridge with wildcard DNS and TLS,
preserving the hostname and WebSocket upgrades. Use the new project addresses in the dashboard.

The bridge checks for active sessions, jobs and shells before idle sleep. It wakes the VM ahead of
scheduled OpenCode automations when the budget allows. Active event triggers keep the VM awake.

## More

- [Docs](https://vmbridge.ordinity.com/docs): shared VMs, sleep, skills, addresses, encryption and
  more
- [docs/PROVIDERS.md](docs/PROVIDERS.md): sizes and notes for each provider
- [docs/cloudflare.md](docs/cloudflare.md): running on Cloudflare Workers
- [docs/railway.md](docs/railway.md): running on Railway
- [docs/T3-COMPATIBILITY.md](docs/T3-COMPATIBILITY.md): which T3 Code methods and routes VM Bridge supports

## Sponsors and supporters

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)

## License

[MIT](LICENSE)
