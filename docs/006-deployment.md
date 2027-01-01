# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot for chat requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. To run as a GitHub App instead, see [GitHub App identity](#github-app-identity).
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

#### GitHub App identity

The agent can act as a GitHub App's bot account through an installation token that the CLI wrapper supplies, for example `GH_TOKEN="$(cat /run/token)" exec gh "$@"`. An installation token cannot read `user` or the account's notifications, and reports no push permission on the repository. Set these keys on the GitHub Source:

| Key | Example | Effect |
| --- | --- | --- |
| `login` | `my-app[bot]` | The agent's login. A login ending in `[bot]` is taken without reading `gh api user` and skips the push check: the App installation's permissions decide. Any other login must match the account `gh api user` reports. |
| `userId` | `"41898282"` | The bot account's user ID, from `gh api 'users/my-app[bot]' --jq .id`. Set it together with `login`. Commits use `<userId>+<login>@users.noreply.github.com`. |
| `notifications` | `false` | Skips reading notifications. Switch on `observeIssues`, `observePulls` and `observeComments` so requests still arrive. |

A comment addresses the bot when it mentions `@my-app` or `@my-app[bot]`. Leave both empty for a user account.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.4.0-rc.2
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Back it up before upgrades. One dsh-superagent runs per state directory; a start waits up to 45 seconds for the lock of a process that was killed to go stale |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |
| `managed` | no | Settings and team prompt sections this configuration manages, see [Managed settings](#managed-settings) |
| `remoteWorkers`, `repositoryWorkspaces`, `authenticatedPanel` | no | Off by default; for a host whose Sessions run their tools in remote sandboxes, see [Running under dsh-yawn](#running-under-dsh-yawn) |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. To serve more repositories with the same agent account, list them under **Additional repositories**; see [Several repositories](#several-repositories). Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Managed settings

A deployment that keeps its configuration in files can manage settings from the plugin configuration instead of the panel. The `managed` block is applied at every start, before setup, through the same saves the panel makes: each block's schema validates it, a policy change takes effect as a panel save's would, and the history names the plugin configuration as its source. A block or Source that fails validation is left as stored and logged; the others still apply. Without `managed`, nothing changes.

```yaml
- id: dsh-superagent
  config:
    stateDir: /srv/superagent
    managed:
      sources:
        github: { config: { repository: acme/widgets, cli: /usr/local/bin/gh-agent, observeIssues: false } }
        # With more repositories: { config: { ..., repositories: [acme/gadgets, other/tools] } }
        # As a GitHub App: { config: { ..., login: "my-app[bot]", userId: "41898282", notifications: false, observeIssues: true, observePulls: true, observeComments: true } }
      policy:
        sources:
          github: { allowed: [{ id: alice }] }
      eval: { mode: observe }
      executor: { maxWorkers: 1 }
      prompts:
        delivery: { append: "Create the branch agent/$DSH_SUPERAGENT_NAME before your first commit." }
        skills:
          delivery: |
            ---
            name: dsh-superagent-delivery
            description: How to finish a ticket before opening its PR.
            ---

            Run the full test suite before you open the PR.
```

- `sources.<id>`: `enabled` and the keys of `config` set on that Source's block, applied once its kind is registered.
- `policy`: `rules` replaces the rules; `sources.<id>` sets the named keys of that Source's part, such as `allowed` and `admission`, also once its kind is registered. A Source whose roster sync is ready, such as Feishu with a sync chat, owns its `allowed` list: a managed `allowed` for it is skipped with a warning, and its other keys still apply. GitHub has no roster sync.
- `eval` and `executor`: the named keys of those blocks.
- `prompts.<section>` for `communication`, `scope` and `delivery`: the whole section text, or `{ append: text }` for the built-in section followed by `text`.
- `prompts.skills.<name>`: a team skill, registered in every Session as `dsh-superagent-<name>`; other team skills stay as stored. The text may be a SKILL.md whose frontmatter holds `name: dsh-superagent-<name>` and `description`, which the skill catalog shows; without frontmatter, the catalog shows the text's first 120 characters.

Each named key replaces the stored value whole; nested values such as `eval.model`, `executor.blockedCommands` or a policy part's `allowed` list are not merged. A managed change to a Source's account or repository restarts dsh-superagent once to run setup again, as the same panel change does.

Keys left out stay editable in the panel. The panel does not mark managed keys; a panel change to one is reset at the next start.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository`, `repositories` as `[{"repository": "owner/name"}]` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI, and optionally `messageLines` as `[{"repository": "owner/name", "line": "…"}]`: the line that begins the agent's comments, replies and pull request descriptions in that repository, none when empty, and `This is by an automated agent, not a human.` in a repository not listed; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `maxWorkersPerWorkspace` (at most this many Tickets of one repository Workspace run at once; `null`, the default, sets no limit beyond `maxWorkers`), `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

### Several repositories

One GitHub Source can serve several repositories with one agent account. `repository` is the primary; `repositories` lists the others. Each repository's notifications, streams and default-branch CI are read in turn, with the same switches, allowed list and polling interval. Everything about the primary keeps its unqualified names: Thread `github:12`, resource `github/issues/12`. The others are qualified by their name: Thread `github:owner/name#12`, resource `github/owner/name/issues/12`, and their read positions likewise. Changing the primary therefore makes old numbers refer to the new primary, as before.

A worker names Threads from where its Ticket works: when it follows `github:12` for context, that is number 12 of its Ticket's repository, and it writes `github:owner/name#12` for another repository, the primary included. A repository the Source does not list is refused. At startup, a Thread that only Tickets of one additional repository followed for context by a bare number, that received no Trigger and that the primary answers 404 for, moves its Subscriptions to that repository's Thread.

Setup fails when the primary cannot be read or pushed to. An additional repository that fails the same check, or that GitHub now names differently after a rename or transfer, is left out: the GitHub health shows an error naming it, the other repositories are still polled, and every poll checks it again. A Trigger from a repository taken off the list is no longer received, its Tickets' Mandates no longer hold, a reply to it is dropped, and its read positions and CI baselines are forgotten; listed again, it reads notifications no further back than two weeks.

Each repository a round reads costs a notifications request, up to three stream requests (answered 304, free of rate limit, while nothing changed) and, with `observeCi`, about four CI requests. At a 60-second interval with everything on, that is roughly 500 requests an hour per repository, against 5,000 an hour for a user token or a GitHub App installation.

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do, unless `remoteWorkers` is on. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, then each additional repository, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Running under dsh-yawn

[dsh-yawn](https://github.com/zhming0/dsh-yawn) runs DeepSeek Harness as one shared control plane whose Sessions run their file and shell tools in a sandbox per Session. Three flags adapt dsh-superagent to it; with both off it runs as described above.

Install a pinned commit into the control plane's `web` profile:

```sh
dsh plugin --profile web add "github:<owner>/dsh-superagent#<commit>"
```

pnpm builds a Git install through the `prepare` script and blocks it until allowed: add the key pnpm prints under `allowBuilds` in the profile's `pnpm-workspace.yaml`, then run the command again.

Configure the entry in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-superagent
  config:
    stateDir: /data/.dsh-superagent
    remoteWorkers: true
    repositoryWorkspaces: true
    authenticatedPanel: true
```

`remoteWorkers: true`:

- Setup runs the agent and bot CLIs on the control plane with `execFile` instead of the subprocess service, which dsh-yawn serves only inside an agent turn. Variables whose names contain KEY, PASSWORD, SECRET or TOKEN are still removed, and the worker shims are left off `PATH`.
- The process environment stays unchanged: no shims on `PATH`, no `GIT_CONFIG_GLOBAL`. Worker shells run in the sandbox and use its own `gh` and `git`. Blocked commands are not enforced there.
- A Ticket directory is an empty directory on the control plane that anchors the worker's Session. The prepare command does not run; the sandbox clones the repository, and the worker starts on its default branch, so the team prompt sections should tell workers to create the ticket branch.
- Sessions start without DeepSeek Harness's permission presets, which dsh-yawn disables; its sandboxes always run with full access.
- dsh-superagent Sessions refuse every tool outside their own and the work tools, including tools dsh-yawn adds to each Session such as `create_session`. Workers and their subagents may also use the `searxng` and `context7` MCP servers' tools. A worker whose ticket started from a Linear epic in split mode, and its subagents, may also use the `linear` MCP server's `get_issue`, `list_issues`, `list_comments`, `list_issue_labels`, `list_issue_statuses` and `save_issue`, where `save_issue` only creates sub-issues of that epic. Any other worker of a Linear ticket, and its subagents, may use `get_issue` and `list_comments` on that ticket's own issue only, named by its id or identifier. It may also use `get_document` on the Linear documents that issue's description links, and on no other: the Linear Source lists their ids in the ticket's Trigger (`meta.documents`) when the ticket starts, and a call must name one of them by its link, its `<slug>-<id>` or its bare id. Only the first 20 entries of the list count. A Trigger without that list, as from a Linear Source before it wrote one, admits no `get_document`; `list_documents` is never admitted. Every Linear ticket's worker may also use `prepare_file_upload` for PNG, JPEG or WebP images up to 10 MiB; no other worker gets a Linear tool. Linear renamed its tools, and both names of each are admitted, so the gateway and dsh-superagent can be updated in either order. The current names are `RetrieveEntities` (with `DescribeEntityTypes`) for the reads above, `ListIssues`, `ListIssueLabels`, `CreateIssue` and `PrepareFileUpload`. `RetrieveEntities` reads only the types `Issue` and `Document` under the same limits, or `Issue` and `Team` in split mode, and a nested field `select` is refused outside `comments` and `replies`, because it could follow a relation to another entity. Each id must be a plain id or a linear.app link of the requested type, without query or fragment, because Linear ignores the type when an id is a link. `CreateIssue` must name the epic by its UUID as `parent.id` and may not set `state`, `assignee`, `delegate` or fields that share the issue. An upload may name only the ticket's own issue; the gateway refuses any, so workers leave it out. The gateway's own allow list must admit these names too: a Linear worker without any Linear tool is logged as a warning at its start and again after 60 seconds, with the tools the `linear` server serves instead. A worker that has some Linear tools after 60 seconds, but not the upload tool, or in split mode not the one that creates issues, is logged as a warning too. A subagent dsh-superagent cannot trace to a live ticket gets no tools. The main Session cannot save settings or prompts; use the panel.

`repositoryWorkspaces: true`, with `remoteWorkers`:

- Each Ticket works in one GitHub repository: the one its origin Trigger came from, else the one the main Session names when it accepts a request from elsewhere, such as a chat, else the primary. A Ticket of an additional repository records its name; a Ticket of the primary records none, so it follows the primary when it is renamed or another one is configured. `DSH_SUPERAGENT_GITHUB_REPOSITORY` gives it.
- A new worker Session starts in the dsh-yawn repository Workspace of `https://github.com/<owner>/<name>`, which dsh-superagent registers through the sandbox manager when needed. dsh-yawn clones that repository into the Session's sandbox and gives it that Workspace's secrets, such as a `GITHUB_TOKEN` scoped to it. Register those secrets under the same URL, without `.git`.
- Every Ticket of a repository shares its Workspace's directory as `DSH_SUPERAGENT_DIR`, so nothing belonging to one Ticket alone belongs there; each Session still has its own sandbox and clone. A Session created before keeps its directory and sandbox.
- A Workspace dsh-yawn cannot create fails the launch, as a failed prepare command does; a passing network error is retried. Without dsh-yawn's sandbox manager, the flag fails every launch of a Ticket that records a repository. Launches of one repository wait for one Workspace creation.
- A Ticket whose additional repository was taken off the GitHub Source's list fails its next launch.
- Switched off again, or without `remoteWorkers`, a new Session starts in its Ticket's own directory; one that started in a Workspace stays there.

`authenticatedPanel: true`:

- The Web server may bind a non-loopback address, such as the pod IP.
- Each `/orchestrator/api/` request must pass DeepSeek Harness's own Connection check. Its Host must be a loopback name, the bind address or one of `trustedHosts`, and an `Origin`, when sent, must match it. The browser sign-in cookie, which dsh-yawn's passcode or OIDC sign-in sets, is always required, also on loopback: requests without it, such as `scripts/dsh-superagent status`, are refused by DeepSeek Harness with 401. The `x-orchestrator-request` header is still required.

On the dsh-yawn side:

- **Sandbox repository.** Without `repositoryWorkspaces`, dsh-superagent's Session directories are under `stateDir`, not dsh-yawn repository Workspaces, so dsh-yawn clones the sandbox manager's `repository` setting into their sandboxes. Set it to the HTTPS URL of the GitHub Source's repository. It applies to every Session outside a repository Workspace.
- **`GITHUB_TOKEN`.** Store the agent account's token in dsh-yawn's secret store, scoped to that repository's URL. Sandboxes receive it: `gh` reads it, and git uses it through dsh-yawn's credential helper.
- **Agent CLI.** The GitHub Source's agent CLI runs on the control plane, for setup, polling and replies. It must be an absolute path to a `gh` wrapper that signs in as the agent account, for example by exporting `GH_TOKEN` from a mounted secret file before running `gh`, since setup removes `GH_TOKEN` and `GITHUB_TOKEN` from its environment.

### Following a worker in the log

The control plane's container log names each ticket by its Linear issue, or its GitHub Issue or pull request, and by the ticket id, whose first 12 characters end the worker's branch name. It never holds the text of a message, question, command or result.

| Line | When |
| --- | --- |
| `ticket CIV-392 (<id>) in <repository> is queued` · `started` · `asks a person a question` (with `and goes on with its default` when it does not wait) · `handed back: ready` (or `blocked`, `failed`) · `waits for a message` · `ended: <outcome>` | At once, each followed by `load:` with the running and queued tickets of every repository |
| `ticket CIV-392 (<id>) in <repository> summary: outcome=merged queued_s=120 total_s=5400 assignments=1 human_messages=2 pulls=1` | The ended ticket in numbers: seconds until its worker first started and until its end, its assignments, the messages people sent it and the pull requests it opened. |
| `ticket CIV-392 (<id>) in <repository> runs in sandbox <name>` | After the worker's first tool call that needed its sandbox, and when it gets another one. On Kubernetes the pod has the sandbox's name |
| `ticket CIV-392 (<id>): <stage>; last tool call 3m20s ago; running bash; background jobs: 1; sandbox <name>` | Every 5 minutes for each ticket that holds a worker slot; its subagents' tool calls count too |
| `load: <repository> 3 running, 2 queued` | Every 5 minutes while a ticket runs or is queued |

`running no tool` with an old last tool call means the model is working, or its background jobs are.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker and router presets move shell commands to the background after 5 seconds. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

Both presets mount their own native tool registry, so they work when the deployment's default registry is PTC. A worker's subagents run under DeepSeek Harness's `standard` preset: in a deployment whose default registry is PTC they get no tools, and dsh-superagent logs a warning naming the Session.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
