# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims at [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with the `0.x` caveats spelled out in [Versioning](#versioning) below.

Read [Versioning](#versioning) before you take a version number to mean
anything. There are two of them in this repository and they move
independently, on purpose.

## [Unreleased]

## [0.2.2] — 2026-12-30

Package version `0.2.2`. Contract version `0.1.0`, unchanged.

### Changed

- The web page's text is smaller, so the intro and the prompt fit on a laptop screen.

### Removed

- The web page's Discord link. We no longer use that server, and it is now spam.

## [0.2.1] — 2026-12-30

Package version `0.2.1`. Contract version `0.1.0`, unchanged.

### Changed

- `POST /constructor` no longer writes a summary on every turn, which doubled its
  model calls. Ask for one with `POST /v1/construct/summary` before `/identity` or
  `/chat`, and again after further turns: until then they use the older one.

### Fixed

- Chat sent your first message to the model twice.
- In the web page, a command whose reply failed was saved anyway and sent again with
  the next one.
- An unknown `/api/` or `/v1/` address answers 404 instead of the web page.
- `docker compose up` works without a `.env`, and the image uses the Bun that CI tests.

Thanks to @newerasolanamaxi for reporting these in #32.

## [0.2.0] — 2026-12-30

Package version `0.2.0`. Contract version `0.1.0`, unchanged.

### Added

- `sessionRoutes()`, for a host whose users call the model from the browser: the
  session routes without the model ones, plus `POST /messages` to save a turn.
- `yousim web`: opens the web page in your browser, on a free port when 3000 is
  taken.
- **Every command works in constructor and chat mode in the terminal.** `help`,
  `mode`, `export`, `sessions`, `reset` and the rest were simulator-only; elsewhere
  they went to the model as an answer.
- Standalone binaries for macOS, Linux and Windows, which need neither Node nor Bun
  and serve the web page too.
- A notice when a newer version is on npm, checked at most once a day.
  `YOUSIM_NO_UPDATE_CHECK=1` turns it off.
- Releases are published from GitHub Actions, with npm provenance.

### Fixed

- `model <id>` lasts through a switch of mode in the terminal.
- Answering "Yes" to "Would you like to chat with this identity?" quit and lost it.
  In the terminal's constructor and chat, leaving now asks before dropping anything.
- On Windows, opening the browser could run a program from the current folder.
- An empty line in the constructor asks again instead of being sent as an answer.
- The README said an installed `yousim` runs with only Bun. It needs Node on `PATH`.
- The server could look for its page outside its own package.
- In the web page, text stays selected after dragging over it, and long words wrap
  instead of being cut off.

## [0.1.0] — 2026-12-29

First functional release of the `yousim` package. The only thing on npm under
this name is `0.0.1`, a three-file placeholder published to hold the name that
prints a "not released yet" notice and does nothing else. So there is no
upgrade path to describe and no older layout to migrate from; everything below
is "how it arrives", not "what changed".

Package version `0.1.0`. Contract version `0.1.0`.

### Added

- **Constructor mode, chat mode and `model` in the web UI**, not only the CLI.
  Reloading returns to the latest session in the mode it was in.
- `yousim` as a single published binary: `yousim` (interactive CLI),
  `yousim server` (local API plus the web UI on the same origin),
  `yousim connect`, `yousim config`, `yousim --version`.
- **BYOK via OpenRouter OAuth (PKCE).** `yousim connect` obtains a key that is
  yours; the tool stores it and never holds one on your behalf.
- **Credential storage** in the macOS Keychain, falling back to a `0600` file
  at `<configHome>/credentials.json` — deliberately not `config.json`, which
  gets pasted into issues and committed to dotfile repos.
- **One config resolver** with documented precedence: flags > shell env >
  `./.yousim.json` (provider and model only) > `<home>/config.json` >
  `<home>/.env` > defaults. `yousim config` prints the resolved values and
  where each came from.
- **Local persistence** of CLI conversations under `<dataHome>`, so a restart
  does not lose a session. SQLite for the CLI, in-memory for anything that
  wants no disk.
- **`@yousim/core` contract surface** (`src/core/src/contract.ts`), exporting
  `CONTRACT_VERSION` — a platform-free entrypoint importable from a browser or
  an edge runtime.
- **`/v1/construct`** on the local API, and the skill that wraps it.

### Changed

- The tool is local-only. Auth and the hosted storage backend were removed:
  every request is the local owner, and there is no server-side user concept.
- `src/frontend` became `src/web`.
- Model credentials are resolved per call rather than at module load, so one
  process can serve a browser holding its own key, a CLI reading env, and a
  server handling a different caller on every request.

### Fixed

- **The current directory can no longer execute code or redirect inference.**
  A `bunfig.toml` in the directory you launch from could `preload` arbitrary
  code before the first line of `yousim` ran, and a `./.env` could point
  `OPENAI_BASE_URL` at an attacker's endpoint with your credential attached.
  Both are closed, and the published command is tested by launching it out of
  a directory built to be hostile.
- **`yousim config` no longer moves anything.** Config resolution used to
  perform a filesystem migration on every launch, so a command whose entire
  job is to print where values came from could relocate a live credential out
  of `~/.yousim`. The migration is gone and a test keeps it gone.
- **No cross-provider key fallback.** `OPENROUTER_API_KEY` no longer falls
  back to `OPENAI_API_KEY`, which is commonly a placeholder for a local
  OpenAI-compatible server and produced a 401 that read as a broken connect
  flow.
- **A missing credential throws**, naming `yousim connect`, instead of being
  papered over with a placeholder key and surfacing as a confusing 401 much
  later.
- **A retired default model id.** The OpenRouter default was
  `anthropic/claude-3.5-sonnet`, which began 404ing when Claude 3.x was
  dropped — a wrong default makes the tool look broken rather than
  misconfigured.
- **Storage ownership guard**: writing a message into a session belonging to
  another `userId` now fails instead of silently orphaning the data.
- **`yousim server` uses the account you connected.** It ignored both the
  provider and the key saved by `yousim connect`, and asked for an Anthropic key.
  As in the CLI, a connected account is now used even when another provider's key
  is exported; set `PROVIDER` to choose.
- **The web UI says why a reply failed** instead of showing a blank one, including
  when it is cut off partway. Other clients of the streaming routes will see the
  reason in the text, after an ASCII record separator (`\x1e`).
- **The published web UI works on any port.** The API address from the
  developer's `.env` was being baked into the build.
- **Web UI commands answer where you typed them.** `help` and `banner` used to
  appear above the whole conversation. `sessions` and `export` now work there too,
  and `connect` and `exit` say what to do instead of being sent to the model. In the simulator, as in the CLI, a
  line whose first word is a command runs it; elsewhere it must be the whole line.
- The web UI's `help` lists only commands it has, and its banner shows the real
  version.
- **A pasted identity summary keeps every line.** Chat mode dropped all but the
  first. Blank lines between paragraphs no longer end it.
- **Over-long input is refused** with the limit and the actual length: 200
  characters for a name, 32,000 for a command, message or pasted summary.
- **`/identity` is now a `POST`.** It makes paid model calls, and as a `GET` it
  was outside the cross-origin guard, so any open page could trigger it.
- Retrying a first command that failed still sends the simulator its opening.
- **Pages on other localhost ports can no longer use the local server.** Any of
  them could read sessions and spend model credit. Only the server's own page can.
  A domain re-pointed at `127.0.0.1` is refused too; list any other name the
  server is reached by, such as `host.docker.internal`, in `YOUSIM_ALLOWED_HOSTS`.
- **Session metadata accepts only `name`, `insights` and `mode`.** A client could
  store its own `identity_prompt`, which later `/chat` calls followed. A `prompt`
  sent to `/chat` now applies to that request only, so send it every time or not
  at all. Existing chat sessions rebuild theirs once.
- Naming a session no longer drops its mode, which hid it from the web UI.
- **Request bodies over 1 MiB are refused** with a 413, and bodies that do not
  declare a length with a 411.
- **`GET /user` is removed.** It wrote to the database, and nothing needed it.
- The session id is sanitized before it is used in an export's filename.
- **Rate limits and provider outages are explained.** Both showed "Failed after 3
  attempts" instead of what to do.
- **An empty reply is reported as an error** instead of being saved as a blank turn.
- **Stopping a reply stops the model.** Ctrl-C in the CLI, or closing the page or
  dropping any API request, left the provider generating a reply nobody would see.
  Leaving `/constructor` while it writes the summary keeps the turn, not the summary.
- **`yousim disconnect` no longer claims success when the keychain kept the key.**
  It says so, exits with 1, and can be run again.
- **A failed model call no longer ends the constructor or chat mode.** Neither is
  saved, so everything typed was lost. The prompt comes back instead.
- **A failed command no longer ends the conversation**, such as `export` in a
  folder that can't be written to.
- **Exports of two sessions with the same name no longer overwrite each other.**
  The filename now includes the start of the session id.
- `yousim` exits with 1 when a session fails to start, and so does
  `yousim resume` with an unknown id. Both exited with 0.
- **A new key is used even if the keychain refused it.** The key was saved to the
  file, but the older one still in the keychain was loaded.
- A `credentials.json` that is valid JSON but not credentials no longer crashes.
- The latest summary is the latest even when two were saved in the same millisecond.
- The database file is released on close under Bun, so Windows can move or delete it.
- Unknown CLI flags are rejected rather than ignored.
- The local server binds `127.0.0.1` rather than Bun's wildcard default, and
  CORS is scoped to local origins instead of reflecting any `Origin` back with
  `Allow-Credentials`.

### Security

The items under **Fixed** marked as directory-, credential- or bind-related
are security fixes; see [SECURITY.md](SECURITY.md) for what is in scope. The
code has had one external audit, whose findings are addressed in this release.

## Versioning

### Two versions, moving independently

There are two numbers, and neither is derived from the other:

| number             | lives in                       | describes                                     |
| ------------------ | ------------------------------ | --------------------------------------------- |
| package version    | `src/launcher/package.json`    | the published `yousim` binary and its CLI     |
| `CONTRACT_VERSION` | `src/core/src/contract.ts`     | the stable surface `@yousim/core` exports      |

They are allowed to diverge, and they will. A CLI flag, a prompt, a storage
detail or a bug fix moves the package version and leaves the contract
untouched. Equally, the contract can gain an export in a release whose
user-visible behaviour is identical. **Do not read a package version bump as a
contract change, or a quiet package release as proof the contract held.** The
entries in this file are the only place that answers that question — which is
why every release section states both numbers explicitly, even when only one
of them moved.

`CONTRACT_VERSION` follows semver on its own terms:

- **patch** — no surface change; behaviour of an existing export fixed.
- **minor** — an export added. Existing exports keep their signatures and
  their meaning.
- **major** — an export removed, renamed, or changed in signature or meaning,
  including a type narrowing that was previously accepted. Also: the contract
  gaining a requirement on its host — anything that makes it stop being
  importable from a browser or an edge runtime is a breaking change to the
  contract even if no export moved.

### If you consume the contract by pinned git submodule

Not every consumer installs `@yousim/core` from npm. Only `yousim` is
published; `@yousim/core` is `private` in this workspace and is inlined into
the launcher's bundle rather than uploaded. A consumer that needs the contract
therefore vendors this repository at a pinned commit — a git submodule — and
imports `src/core/src/contract.ts` from it.

Advancing that pin is not covered by a package version, because no package
version is involved: you are moving from one commit to another. So this file
carries what you need to decide instead. For every release section:

- Both numbers are stated at the top. **If `CONTRACT_VERSION` is unchanged
  from your current pin, the surface you compile against is unchanged** and
  advancing the pin is a behaviour question, not a compatibility one — read
  **Fixed** and **Changed** for anything you rely on.
- A `CONTRACT_VERSION` change always gets its own entry under a **Contract**
  heading, naming the exports added, removed, or changed, and — for a major —
  what the migration is. If a release has no **Contract** heading, the
  contract did not move.
- Changes below the contract that a submodule consumer can still feel — the
  platform-free constraint, the shape of `ModelConfig`, whether a credential
  is required at call time — belong under **Contract** as well, even when no
  export name changes. A submodule consumer compiles our source, so our
  internal file layout is closer to their problem than it is to an npm
  consumer's.

Two invariants make that promise keepable, and both are enforced by tests
rather than by review: `contract.ts` never transitively imports a
platform-only module, and no provider client is constructed at module load.
[AGENTS.md](AGENTS.md) explains both. A change that breaks either is a
breaking change for you even if the export list is untouched.

### Pre-1.0

While the package is `0.x`, a minor bump may carry a breaking CLI or config
change. Anything breaking is called out in its release section. Only the
latest release is supported; see [SECURITY.md](SECURITY.md).

[Unreleased]: https://github.com/plastic-labs/yousim/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/plastic-labs/yousim/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/plastic-labs/yousim/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/plastic-labs/yousim/releases/tag/v0.1.0
