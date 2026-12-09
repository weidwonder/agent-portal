# agent-portal

[简体中文](README.md) | **English**

**Share the Claude on your machine with colleagues and friends — through a single link.** Someone opens the link in the AI client on their own computer (WorkBuddy, for example) and talks to a dedicated Claude Code agent running, confined, on your machine until one job is done: writing a PRD and a clickable prototype with a product manager, answering customer questions, walking a tester through a test plan… What the agent does is decided by a *scenario*; switch the scenario and you get a different assistant.

![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![Version](https://img.shields.io/badge/version-0.1.0-orange)
![Platform](https://img.shields.io/badge/platform-macOS-lightgrey?logo=apple)
![Tests](https://img.shields.io/badge/tests-569%20%2B%2059%20e2e-brightgreen)
![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)

- **Nothing to install on their side**: the link itself is the "skill". Their AI reads the instructions behind the link and knows how to check in, send messages, wait for replies and exchange files.
- **One scenario, one directory**: a scenario is just a few instruction files and tools under `scenarios/<name>/`. The core knows no scenario by name; write one more instruction set and you have one more kind of assistant.
- **The agent can't reach beyond the project**: every link gets its own clone of the project, the agent session is started through dwc with directory confinement, and a safety guard is injected that no scenario can override.
- **You always have the last word**: when the agent is unsure, the question lands in your help inbox. You can take over the conversation, chime in, or hand it back at any time, and results are merged into a new branch of the source repository only after you confirm.

## How it works

```mermaid
sequenceDiagram
    participant PM as Them (WorkBuddy)
    participant P as agent-portal (your Mac)
    participant A as Dedicated agent (dwc confined session)
    participant You as You (admin console)
    You->>P: Create link (scenario + project + branch + lifetime)
    P->>P: Clone the project into an isolated workspace
    PM->>P: Open the link, check in and talk as instructed
    P->>A: Start a session with the safety guard + scenario instructions
    A-->>P: Reply / send files / register a prototype
    P-->>PM: Relay the reply and the LAN prototype link
    PM->>P: Annotate directly on the prototype page
    P->>A: Annotation event, the agent revises accordingly
    A->>You: Anything it can't decide goes to the help inbox
    You->>P: Revoke the link and confirm the merge
    P->>P: Results committed to a new branch portal/<link> in the source repo
```

The admin console and chat page are shown in the final prototype: [docs/prototype/agent-portal-原型.html](docs/prototype/agent-portal-原型.html) (download it and open in a browser; UI text is Chinese).

## Scenarios

The repository currently ships one scenario, `prd`. Other uses (customer Q&A, remote guided testing, document collation…) each become one directory — see "Writing a new scenario" below.

### Built in: PRD and prototype conversation

`scenarios/prd` lets a product manager and the agent talk in plain business language: the agent first reads the current state of the project, asks questions in batches (each with options and a recommendation), writes the PRD and builds a clickable HTML prototype. The product manager annotates elements directly on the prototype page and the agent revises automatically. Once finalized, the PRD and prototype land in `docs/spec/` of the clone, and you merge them back.

Pace observed in a real end-to-end test (seat 2nd, project DemoProject): about 20 seconds for the current-state summary and the first batch of questions, about 70 seconds for a PRD draft and prototype, and about 20 seconds from a page annotation to the agent starting its revision.

## Prerequisites

- macOS with Node 22 or later (`node -v`). The service stays resident via launchd; system notifications go through `osascript`, or through terminal-notifier when it is installed (`brew install terminal-notifier`), in which case clicking a notification opens the matching admin console page.
- dwclaude's `dwc` installed, and the current user can run `dwc sub run --help`. Agent sessions are started only through dwc.
- For others to open prototypes, allow the preview port pool through dwc's pf anchor as described in [deploy/README.md](deploy/README.md) (Chinese); not needed when `preview_proxy` is on and previews go through the portal.

## Quick start

From the repository root (bash/zsh):

```sh
npm ci                                   # no build step; tsx loads the TypeScript entry directly
cp config.example.json config.json       # fill in public_base, projects, skills_dir, runner.dwc.seats
printf '%s\n' '<password, at least 8 characters>' | npm run -s cli -- init-admin --config config.json
npm run -s cli -- check-config --config config.json
npm start                                # foreground trial run; for resident deployment see deploy/README.md
```

Open `http://127.0.0.1:7301/admin/` in a browser, log in to the admin console, click "新建链接" (New link) and send the generated link to the other person. Their AI client starts working as soon as it reads the link; without an AI client, they can also open the link in a browser and chat there.

## Key configuration

See [config.example.json](config.example.json) for a complete `config.json`. These are the keys you must fill in for your machine:

| Key | Meaning | Example / default |
|---|---|---|
| `public_base` | Link prefix sent to others (LAN or EasyTier address; the proxy's https address when behind a reverse proxy) | `http://192.168.50.20:7300` |
| `listen.client` / `admin` / `agent` | Public client port; the admin and agent interfaces must listen on loopback or startup is refused | `0.0.0.0:7300` / `127.0.0.1:7301` / `127.0.0.1:7302` |
| `preview_ports` | Prototype preview port pool, one port per link | `7310`–`7349` |
| `inbound.cidrs` | Networks allowed to view previews and write back annotations | `192.168.0.0/16`, `10.20.0.0/24` |
| `trusted_proxies` | Trusted reverse proxies in front of the client port (IPs or CIDRs); requests from them take their source from `X-Real-IP` | `[]` |
| `preview_proxy` | Serve previews through the client port at `/pv/<preview key>/` (turn on when deployed behind a public reverse proxy; needs a restart) | `false` |
| `preview_public_base` | Separate host for previews (e.g. `https://pv.example.com`): with `preview_proxy` on, preview URLs use it; `/pv/` only answers on that host (except direct loopback requests on the portal machine, see `deploy/README.md`) and `/l/` never does; empty means same as `public_base` | `""` |
| `projects` | Projects that older scenarios (`type: project` params) can create links for (name → git repository path); new scenarios declare a `type: dir` param with `roots` and `git` in `scenario.json` | `{"Example": {"path": "/path/to/git/repo"}}` |
| `skills_dir` | Skills directory handed to the agent read-only | `/path/to/skills` |
| `runner.dwc.seats` | dwc seats that may host agent sessions; with several seats, one is picked by remaining quota | `["seatA", "2nd"]` |
| `link_limits` | Per-link caps on daily turns, disk, single file and exchanged files | unlimited turns (`daily_turns` omitted or `null` means no cap) / `2048` MB / `50` MB / `500` MB |
| `sensitive_patterns` | Sensitive file patterns purged from clones and excluded from merges | `.env*`, `*.pem`, `.ssh/`, … |

The admin password is stored only as a scrypt hash in `admin.password_hash`. Change it day to day in the admin console under 设置 → 管理口令 (Settings → Admin password); the change takes effect immediately.

## Writing a new scenario

The core contains no scenario names. A new scenario lives in `scenarios/<name>/` and carries everything it needs. The repository tracks only `scenarios/prd/`; every other directory under `scenarios/` is ignored by `.gitignore` and stays on your machine (a scenario's own config and credentials live inside its directory and are therefore never committed):

| File | Purpose |
|---|---|
| `scenario.json` | Title, card text, link parameters (such as project and branch), workspace kind, read-only directories, hosted services (such as the preview), deliverable paths `deliverables`, transfer directory `transfer_dir`, merge hint |
| `instruction.md` | Work instructions for the agent; may use template variables such as `{repo}`, `{preview_dir}`, `{agent_cli}`, `{params.<key>}`. Unknown variables make link creation fail outright |
| `client.md` | Extra instructions appended for the other person's AI (tone, caveats) |
| `tools/` | Scenario tools, read-only and executable for the agent |

When `scenario.json` declares a `hosted_service` (such as the preview server), the portal launches it as an argument array and manages its lifecycle. Exit code 3 from that command means the link has ended and exit code 4 means it refused to start; the portal restarts it in neither case.

Exchanged files (uploaded by the other side, sent by the agent) are stored by default under `.tmp/transfer/<date>-<label>-<link id>/` of the project directory the scenario selected, in separate `收到` (received) and `发出` (sent) subdirectories; same-name files are never overwritten. A scenario may point elsewhere with `transfer_dir` (for example `"{param:project}"`, `"~/shared"`, or a fixed absolute path); with no directory parameter and no declaration they stay in the portal `data/`. The directory may not be inside the portal `data/` or `scenarios/`. If it is a git repository whose `.gitignore` does not ignore `.tmp/`, the link-created page reminds you to add it yourself; the portal never edits `.gitignore`. Cleaning up a link's workspace does not delete these files.

`scenario.json` can also declare a few generic capabilities that are independent of any particular scenario:

- **Host actions** (`host_actions`): a set of fixed commands (argument arrays, no shell) that the portal runs as the host on the agent's behalf. The agent can only call them by name and never sees the credentials they use. Calls are serialized per link, rate-limited per minute, killed on timeout, output-truncated, and logged with their input. The task brief lists the actions automatically; the agent calls `{agent_cli} action <name> --input <JSON file>`. Data shared across links goes in the directory behind the `{scenario_data}` variable, which the agent cannot see.
- **Progress panel**: the agent or an action reports a few lines with `status`; the admin console shows them at the top of the link detail page and the list gains a column with the first line.
- **Notices**: `notice` sends the admin a heads-up that needs no answer (written to `events.log`, pushed to the console and as a system notification).
- **Outbound forbidden words** (`outbound_forbidden`): points at a rules file (terms, patterns and strict patterns). When an agent reply, help-request holding text, file note or artifact title matches, it is not sent; the agent is asked to rewrite it, and for replies only if the rewrite still matches does a fixed holding phrase go out; the agent is then asked once more to re-send in different words, and if that still matches nothing more is sent and the admin is alerted to handle it by hand. `admin_display_name` replaces the admin's name in the help-request holding text.

Inside its session the agent calls the portal through `{agent_cli}` with these commands: `ask` (ask the admin for help and block until answered), `say`, `send-file`, `register` (register a prototype or other artifact), `event`, `action`, `status`, `notice` and `whoami`. The directory contract and every template variable are specified in the [core eng-spec](docs/spec/2026-11-28-agent-portal-core-eng-spec.md) (Chinese).

## Security boundaries

- Everyone using a link is treated as an outside user. Every agent session gets the safety guard in [core-text/guard.md](core-text/guard.md) injected; scenarios can neither override nor disable it.
- The agent reads and writes only inside its link's workspace. Hard isolation comes from dwc's directory confinement; the prompt is only the first line of defense.
- The admin interface accepts only loopback `Host` values. A reverse proxy may sit in front of the client port, but its address must be listed in `trusted_proxies` and it must overwrite `X-Real-IP`; otherwise IP locking and per-source rate limits are keyed on the proxy's address (see [deploy/README.md](deploy/README.md)).
- Merging happens in a temporary repository owned by the portal, never by running git inside the agent-writable clone; sensitive files and extra excluded directories never enter the commit.

## Development

```sh
npm run typecheck   # tsc --noEmit
npm test            # unit + integration (fake runner, no real dwc)
npm run test:e2e    # admin console smoke tests and the full PRD flow
npm run test:real   # cases against real dwc; requires seats configured on this machine
```

Design decisions are in [docs/设计要点.md](docs/设计要点.md), trade-off records in [docs/decisions/](docs/decisions/), changes in [CHANGELOG.md](CHANGELOG.md), deployment and day-to-day operations in [deploy/README.md](deploy/README.md) (all in Chinese).

## License

[PolyForm Noncommercial 1.0.0](LICENSE): free to use, modify and distribute for personal study, research, hobby projects and non-profit organizations. **Any commercial use requires a separately purchased commercial license** — contact the repository owner on GitHub.
