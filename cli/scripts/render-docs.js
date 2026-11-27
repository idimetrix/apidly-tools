import { readFileSync } from "node:fs";
import { CLI_VERSION } from "../src/constants.js";
import { GROUP_ORDER, LIMITED_COMMANDS, LIMITED_LABEL } from "../src/meta.js";

/**
 * The shared map of admin feature switches to API operations and CLI commands (also read by gen-docs.mjs and
 * scripts/gen-api-reference.mjs). The page keeps what belongs to a switch on lines of its own, so gen-docs.mjs can give
 * those lines a `<!--feature:NAME-->` marker and the site drops them while the switch is off.
 * @type {{ operations: Record<string, string>, cli: { commands: Record<string, string> } }}
 */
export const FEATURE_GATES = JSON.parse(
  readFileSync(
    new URL(
      "../../../apps/web/src/lib/content/feature-gates.json",
      import.meta.url
    ),
    "utf8"
  )
);

/**
 * Every piece of prose on the page goes through a translator: `t(key, english, vars)`. The English page uses the
 * default one below; gen-docs.mjs builds one per locale from packages/cli/scripts/docs-i18n/<locale>.json. Keys are
 * stable ids (`cmd.deploy.summary`, `cmd.deploy.opt.plan`, `group.Servers`, `p.install.init`, `tpl.shortcut`), the
 * English text is the source. Command names, usage lines, flags, code blocks and API operations are never passed through
 * it: they come from the registry and are the same on every page.
 * @typedef {(key: string, english: string, vars?: Record<string, string>) => string} Translate
 */

/** Fills `{name}` placeholders. @param {string} text @param {Record<string, string>} [vars] */
export const fill = (text, vars) =>
  vars ? text.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m) : text;

/** @type {Translate} */
export const english = (_key, text, vars) => fill(text, vars);

/**
 * Splits items into the ones of no switch and the ones of each switch (in first-seen order).
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string | undefined} featureOf
 */
function bySwitch(items, featureOf) {
  /** @type {T[]} */
  const plain = [];
  /** @type {Map<string, T[]>} */
  const gated = new Map();
  for (const it of items) {
    const f = featureOf(it);
    if (f) {
      gated.set(f, [...(gated.get(f) ?? []), it]);
    } else {
      plain.push(it);
    }
  }
  return { plain, gated: [...gated.values()] };
}

/** A usage line like `apidly servers create|start|reserve ...` with its switched alternatives on lines of their own. @param {Command} c */
function usageLines(c) {
  const routes = c.routes ?? {};
  const gate = FEATURE_GATES.cli.commands;
  return c.usage.flatMap((line) => {
    const m = /^apidly (\S+) ([\w-]+(?:\|[\w-]+)+) (\.\.\..*)$/.exec(line);
    if (!m || gate[c.name]) {
      return [line];
    }
    const { plain, gated } = bySwitch(
      /** @type {string} */ (m[2]).split("|"),
      (w) => gate[/** @type {Record<string,string>} */ (routes)[w] ?? ""]
    );
    return [plain, ...gated]
      .filter((alts) => alts.length > 0)
      .map((alts) => `apidly ${m[1]} ${alts.join("|")} ${m[3]}`);
  });
}

/** @typedef {import("../src/helpers.js").Command} Command */

/** "--plan SLUG", "-f, --file FILE". @param {string} k @param {any} o */
const flagText = (k, o) =>
  `${o.short ? `-${o.short}, ` : ""}--${k}${o.type === "string" ? " VALUE" : ""}`;

/** Escape a table cell. @param {string} s */
const cell = (s) => s.replace(/\|/g, "\\|");

/**
 * "Shortcuts: ..." with the shortcuts to a switched command on a line of their own (same paragraph).
 * @param {Command} c @param {[string, string][]} routes @param {Translate} t
 */
function shortcutLines(c, routes, t) {
  const gate = FEATURE_GATES.cli.commands;
  const text = (/** @type {[string, string][]} */ rs) =>
    rs
      .map(([w, to]) =>
        t("tpl.shortcut", "{from} runs {to}", {
          from: `\`apidly ${c.name} ${w}\``,
          to: `\`apidly ${to}\``,
        })
      )
      .join(t("tpl.shortcutSep", "; "));
  const { plain, gated } = gate[c.name]
    ? { plain: routes, gated: [] }
    : bySwitch(routes, ([, to]) => gate[to]);
  const first = (/** @type {[string, string][]} */ rs) =>
    t("tpl.shortcuts", "Shortcuts: {list}.", { list: text(rs) });
  const more = (/** @type {[string, string][]} */ rs) =>
    t("tpl.shortcutsMore", "{list}.", { list: text(rs) });
  return [
    ...(plain.length ? [first(plain)] : []),
    ...gated.map((rs, i) => (plain.length || i > 0 ? more(rs) : first(rs))),
  ];
}

/** "API: ..." with the operations of each switch in a paragraph of their own. @param {Command} c */
function apiLines(c) {
  const ops = c.covers ?? [];
  const fmt = (/** @type {string[]} */ list) =>
    `API: ${list.map((op) => `\`${op}\``).join(", ")}.`;
  if (FEATURE_GATES.cli.commands[c.name]) {
    return [fmt(ops)];
  }
  const { plain, gated } = bySwitch(ops, (op) => FEATURE_GATES.operations[op]);
  return [plain, ...gated]
    .filter((l) => l.length > 0)
    .flatMap((l, i) => (i === 0 ? [fmt(l)] : ["", fmt(l)]));
}

/** The one-line summary of a command. @param {Command} c @param {Translate} t */
const summaryOf = (c, t) => t(`cmd.${c.name}.summary`, c.summary);

/**
 * One command as a reference section. A shortcut to a hidden command (a deprecated name) is left out of the list.
 * @param {Command} c @param {Translate} t @param {Set<string>} [hidden] names of hidden commands
 */
function commandSection(c, t, hidden = new Set()) {
  const routes = Object.entries(c.routes ?? {}).filter(
    ([, to]) => !hidden.has(to)
  );
  const options = Object.entries(c.options ?? {});
  return [
    `#### \`apidly ${c.name}\``,
    "",
    t("tpl.summary", "{summary}.", { summary: summaryOf(c, t) }),
    ...(c.aliases?.length
      ? [
          "",
          t("tpl.alsoAvailable", "Also available as {names}.", {
            names: c.aliases
              .map((a) => `\`apidly ${a}\``)
              .join(t("tpl.listSep", ", ")),
          }),
        ]
      : []),
    "",
    "```text",
    ...usageLines(c),
    "```",
    ...(routes.length ? ["", ...shortcutLines(c, routes, t)] : []),
    ...(options.length
      ? [
          "",
          `| ${t("label.option", "Option")} | ${t("label.optionDoes", "What it does")} |`,
          "| --- | --- |",
          ...options.flatMap(([k, o]) => {
            const flag = `\`${flagText(k, o)}\``;
            const name = o.multiple
              ? t("tpl.repeatable", "{flag} (repeatable)", { flag })
              : flag;
            const row = `| ${name} | ${cell(t(`cmd.${c.name}.opt.${k}`, o.description ?? ""))} |`;
            if (!o.whileOff) {
              return [row];
            }
            // The wording for while a switch is off (`<!--feature:!NAME-->`); the full row gets the switch's own marker
            // from the generator's line rules (apps/web/src/lib/content/feature-gates.json, `cli.lines`).
            const off = `| ${name} | ${cell(t(`cmd.${c.name}.opt.${k}.off`, o.whileOff.description))} | <!--feature:!${o.whileOff.feature}-->`;
            return [row, off];
          }),
        ]
      : []),
    ...(c.covers?.length ? ["", ...apiLines(c)] : []),
    "",
  ].join("\n");
}

/** The command reference, grouped. @param {Command[]} commands @param {Translate} [t] */
export function renderReference(commands, t = english) {
  const known = new Set(GROUP_ORDER);
  const lines = [];
  for (const group of GROUP_ORDER) {
    const cmds = commands.filter((c) => c.group === group);
    if (cmds.length === 0) {
      continue;
    }
    lines.push(`### ${t(`group.${group}`, group)}`, "");
    const hidden = new Set(commands.filter((c) => c.hidden).map((c) => c.name));
    for (const c of cmds) {
      lines.push(commandSection(c, t, hidden));
    }
  }
  const stray = commands.filter(
    (c) => !known.has(/** @type {string} */ (c.group))
  );
  if (stray.length) {
    throw new Error(
      `Commands without a known group: ${stray.map((c) => c.name).join(", ")}`
    );
  }
  return lines.join("\n").trimEnd();
}

/** One-line index of every command. @param {Command[]} commands @param {Translate} [t] */
export function renderIndex(commands, t = english) {
  const visible = commands.filter((c) => !c.hidden);
  return [
    `| ${t("label.command", "Command")} | ${t("label.commandDoes", "What it does")} |`,
    "| --- | --- |",
    ...visible
      .filter((c) => !LIMITED_COMMANDS.has(c.name))
      .map((c) => `| \`apidly ${c.name}\` | ${cell(summaryOf(c, t))} |`),
    // Features not switched on for every account: listed last and labelled (see LIMITED_COMMANDS in src/meta.js).
    ...visible
      .filter((c) => LIMITED_COMMANDS.has(c.name))
      .map(
        (c) =>
          `| \`apidly ${c.name}\` | ${cell(
            t("tpl.limited", `{summary} (${LIMITED_LABEL.toLowerCase()})`, {
              summary: summaryOf(c, t),
            })
          )} |`
      ),
  ].join("\n");
}

/**
 * The whole docs page, in English or (with a locale's translator) in another language. The narrative is written here;
 * every command section comes from the registry, so the page cannot drift from the CLI (a test compares the file with
 * this output, and gen-docs.mjs --check compares every translated page with its translator's output).
 * @param {Command[]} commands
 * @param {Translate} [t]
 */
export function renderDocs(commands, t = english) {
  return `---
title: ${JSON.stringify(t("page.title", "Command-line tool"))}
description: ${JSON.stringify(t("page.description", "Install the apidly command, sign in with an API key and manage servers, endpoints, storage, keys, billing and teams from your terminal or scripts."))}
updated: 2026-11-21
slug: cli
---

# ${t("page.title", "Command-line tool")}

${t("p.intro", "The `apidly` command does from a terminal what the console does: list prices, deploy servers, open SSH sessions, read logs, run serverless endpoints, manage storage, keys, budget and billing. It uses the [public API](/docs/api-reference) and an [API key](/docs/api-keys), and covers every operation in the API. It needs Node 18 or newer and has no other dependencies.")}

<!-- This page is generated from the command registry by packages/cli/scripts/gen-docs.mjs. Edit the narrative in packages/cli/scripts/render-docs.js and its translations in packages/cli/scripts/docs-i18n, not here. -->

## ${t("h.install", "Install and sign in")}

${t("p.install.download", "The CLI is not on the npm registry yet. Download it from this site, check it against the checksum list and install the file. You need Node 18 or newer.")}

\`\`\`bash
curl -fsSLO https://apidly.com/downloads/SHA256SUMS
curl -fsSLO https://apidly.com/downloads/apidly-cli-${CLI_VERSION}.tgz
grep -F apidly-cli-${CLI_VERSION}.tgz SHA256SUMS | sha256sum -c -    # macOS: shasum -a 256 -c -
npm install -g ./apidly-cli-${CLI_VERSION}.tgz
apidly --version
apidly init
\`\`\`

${t("p.install.checksum", "The checksum catches a damaged or truncated download. The file and the list come from the same site, so it is not a defence against that site itself being compromised. `https://apidly.com/downloads/latest.json` lists the current version and the hash of every file; to update, repeat the commands with the new file name.")}

${t("p.install.npm", "npm 11 and older can also install straight from the address that always points at the newest release; npm 12 refuses remote addresses unless you add `--allow-remote=root`:")}

\`\`\`bash
npm install -g --allow-remote=root https://apidly.com/downloads/apidly-cli.tgz
\`\`\`

${t("p.install.planned", "Packages on the npm registry (`@apidly/cli`) and on PyPI are planned; this page will change when they exist.")}

${t("p.install.init", "`apidly init` is the guided first run. It says where to create a key in the console (API keys), asks for it (the text is hidden), checks it, and saves it in `~/.config/apidly/config.json`, readable only by you. If you have no SSH key registered yet it offers to upload `~/.ssh/id_ed25519.pub` (or the file you name with `--ssh-key-file`), then shows your balance and the cheapest server in stock. When stdin is not a terminal it asks nothing: pass `--key KEY` (or set `APIDLY_API_KEY`) and `--upload-ssh-key` if you want the key uploaded; without a key it stops with exit code 1. `apidly login` only saves a key. For CI, set the `APIDLY_API_KEY` environment variable instead. `apidly logout` removes the saved key.")}

${t("p.install.scopes", "What a command may do depends on the scope of the key: `read` lists and shows, `servers` also starts, stops and deploys, `full` does everything its creator may do. See [API keys](/docs/api-keys).")}

${t("p.install.doctor", "Something not working? Run `apidly doctor`. It checks the version, your saved key, the connection to the API, your balance and your SSH keys, and says how to fix what is wrong. `apidly doctor --offline` skips the checks that need the network.")}

## ${t("h.up", "From a goal to a running server")}

\`\`\`bash
apidly up chat --hours 2
apidly up images --budget 0.50
apidly up notebook --hours 4 --yes
apidly status
apidly stop --all
\`\`\`

${t("p.up.goal", "`apidly up GOAL` chooses the app and the server the same way Quick start in the console does: the goals are `chat`, `images`, `notebook`, `train` and `api` (also `transcribe` and `server`). It prints the server, the price per hour while it runs, the cost for the hours you asked for (`--hours`, default 2) and what the disk costs while the server is stopped, and asks before it starts anything (`--yes` skips the question). `--budget` is the most you want to pay per running hour, disk included; when nothing fits within it, the cheapest server that fits is shown and marked as over the budget.")}

${t("p.up.autostop", "The server gets an automatic stop after `--hours` of running (`--no-auto-stop` leaves it off; the disk is kept when it stops). The command then waits with one progress line and prints the address to open and the sign-in. Ctrl-C ends the waiting only: the server keeps starting, and the command prints how to stop it. `--detach` does not wait at all.")}

${t("p.up.status", '`apidly status` is one screen: balance and how long it lasts, every server with its cost so far and when it stops by itself, and what needs you: a low balance, a running server without an automatic stop, a launch that failed with "Try instead" commands for servers that are in stock.')}

${t("p.up.all", "`apidly stop --all` and `apidly destroy --all` list the servers they would touch and what keeps costing money (a stopped server still pays for its disk) before they ask. `--older-than 2h` keeps only servers created at least that long ago.")}

## ${t("h.deploy", "Deploy a server")}

\`\`\`bash
apidly plans --available --min-vram 24 --sort price
apidly templates
apidly ssh-keys add ~/.ssh/id_ed25519.pub
apidly deploy --plan rtx-4090-1x --template pytorch --ssh-key ssh_abc123 --label training --env-file .env --wait
apidly ssh ins_abc123
\`\`\`

${t("p.deploy.confirm", "Before it sends anything, `deploy` shows the hourly price and the storage price and asks you to confirm. Add `--yes` to skip the question in scripts. If your organization [requires approval](/docs/why-was-my-request-reviewed) for new servers, the command says the request is waiting; nothing is charged until an owner or admin approves it.")}

${t("p.deploy.env", "`--env-file FILE` reads `KEY=VALUE` lines (comments, `export` and quotes are understood); `--env K=V` overrides single values. Placement flags (`--region`, `--hosting`, `--min-cpu`, `--min-ram`, `--min-down`, `--min-up`, `--min-cuda`, `--direct-ports`) narrow which machines may be used. `--wait` (also on `start` and `stop`) polls until the server is `running` or `stopped`; it stops with an error if the server fails or if `--timeout` seconds (default 600) pass. Progress goes to stderr, so a script can still read stdout.")}

${t("p.deploy.idempotency", "`deploy` and `topup` send an `Idempotency-Key` so a retry cannot create a second server or checkout. The command makes one up; pass `--idempotency-key KEY` to reuse your own.")}

${t("p.deploy.filters", "The plan catalogue is filtered in two places. The API applies `--gpu`, `--min-vram`, `--min-ram`, `--min-cpu`, `--max-price`, `--region`, `--hosting`, `--min-perf` and `--availability`, and orders by `recommended`, `price`, `perf`, `perf-per-dollar` or `vram`. `plans` applies `--gpus`, `--tier`, `--min-disk`, `--available`, `--limit` and the remaining sort keys (`price-desc`, `ram`, `cpu`, `gpus`, `name`) itself on what comes back.")}

## ${t("h.bulk", "Several servers at once")}

${t("p.bulk.ids", "`start`, `stop`, `restart`, `reboot`, `recreate` and `destroy` take any number of ids. They run in order, a failure does not stop the rest, and the exit code is `1` if any id failed. `apidly servers start|stop|...` is the same command; `servers` also routes `create`, `logs`, `exec`, `ssh`, `scp` and `automation`.")}

\`\`\`bash
apidly stop ins_a ins_b ins_c
apidly destroy ins_a ins_b --yes
apidly servers --json | jq -r '.servers[] | select(.status=="stopped") | .id' | xargs apidly destroy --yes
\`\`\`

${t("p.bulk.reboot", "`reboot` is `restart`: the API has one restart action.")}

## ${t("h.secrets", "Secrets are never arguments")}

${t("p.secrets.intro", "Values for secrets and registry tokens are read from a hidden prompt or from stdin, never from an argument, because arguments end up in shell history and the process list:")}

\`\`\`bash
printf %s "$HF_TOKEN" | apidly secrets set HF_TOKEN
printf %s "$TOKEN" | apidly registries add ghcr.io --username me
\`\`\`

${t("p.secrets.printed", "The only secrets the CLI ever prints are the ones the API returns once, when you create them: a new API key (`api-keys create`) and a webhook signing secret (`webhooks add`). Store them then.")}

## ${t("h.reference", "Command reference")}

${renderIndex(commands, t)}

${t("p.reference.confirm", "Commands that delete or revoke something ask you to confirm on a terminal and need `--yes` in a script. `apidly COMMAND --help` prints the same usage and options as below.")}

${renderReference(commands, t)}

## ${t("h.output", "Lists, pages and output")}

${t("p.output.pages", "Every list command takes `--limit N` (default 50), `--all` to follow every page, and `--cursor C` to continue from a `nextCursor`. When a list is cut short the command says so on stderr.")}

${t("p.output.formats", "`--output table` is the default. `--output json` (or `--json`) prints the API's own JSON, including `nextCursor`. `--output yaml` prints the same data as YAML. Errors go to stderr, as JSON when the output is not a table. Exit code `0` is success, `1` a failure, `2` a typing mistake, `3` from `apidly plan --detailed-exitcode` when applying would change something, and `130` when Ctrl-C interrupted a wait (the server is left as it is).")}

\`\`\`bash
id=$(apidly deploy --plan rtx-4090-1x --template pytorch --ssh-key ssh_abc --yes --json | jq -r '.server.id')
apidly servers --all --json | jq -r '.servers[].id'
\`\`\`

## ${t("h.completion", "Shell completion")}

${t("p.completion", "Generated from the same command table, so new commands and flags appear without any change to the scripts.")}

\`\`\`bash
source <(apidly completion bash)    # add to ~/.bashrc
source <(apidly completion zsh)     # add to ~/.zshrc
apidly completion fish > ~/.config/fish/completions/apidly.fish
\`\`\`

## ${t("h.errors", "Errors")}

${t("p.errors.intro", "Every API error prints the API's own sentence, the error code, a `Next:` line with the command to run where there is one, a help link when the API sends one, and the request id to quote to support. `--debug` also prints the raw response (address, status, headers and body). An unknown command suggests the closest one.")}

- ${t("li.errors.key", "Key missing or rejected: run `apidly init`.")}
- ${t("li.errors.balance", "Balance too low: the message links to the billing page in the console. See [billing and balance](/docs/billing-and-balance).")}
- ${t("li.errors.rate", "Too many requests: the message says how many seconds to wait. Limits are in the [API reference](/docs/api-reference#rate-limits).")}

${t("p.errors.delete", "Deleting a server needs a key created by an owner or admin.")}

## ${t("h.settings", "Settings")}

${t("p.settings", "`APIDLY_API_KEY` overrides the saved key. `--api-url`, `APIDLY_API_URL` or `apidly config set api-url URL` sets the address of the service, for example when you use your own domain.")}

${t("p.settings.sdks", "For code instead of a shell, see the [SDKs](/docs/sdks).")}
`;
}
