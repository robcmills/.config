import { readFileSync } from "node:fs";
import { parseBoolean, parseNamedArgs, parsePositiveInteger, requireArg } from "./args.ts";
import type { NamedArgs } from "./args.ts";
import {
  closeAgent, detachAgent, interruptAgent, KEY_PATTERN, newAgent, parseFrom, sendToAgent, tailAgent,
} from "./control.ts";
import { formatTsv } from "./format.ts";
import { buildInventory, reconcileOnly } from "./inventory.ts";
import {
  filterByState, formatPickerLines, openPickerSession, parseStateFilter, pickAgent, PICKER_ROWS_FLAG, resolvePicked,
} from "./picker.ts";
import { validateConfig } from "./sort.ts";
import { emptyPickerNotification, focusAndSwitch, notifyTmux } from "./switch.ts";
import type { Agent, AgentState, InventoryResult, Provider } from "./types.ts";
import { PROVIDERS } from "./types.ts";

const HELP = `Usage:
  agents                 Print live agents as stable TSV
  agents --json          Print live agents as JSON
  agents -i [state=<s>]  Pick and switch to a live agent. Rows update when an
                         agent changes state; ctrl-r reloads by hand.
                         state= lists only agents in that state (e.g.
                         waiting); one that leaves it drops out
  agents -i --pause-on-error
                         Keep an interactive popup open on fatal errors
  agents switch <key>    Switch directly to one live agent
  agents switch key=<k>  Same, named form
  agents doctor          Print complete inventory diagnostics
  agents reconcile       Repair delegation links only, skipping tmux discovery;
                         prints nothing but warnings
  agents --help          Show this help

  agents new socket=<path> cwd=<dir> [prompt=<text>|prompt-file=<path>]
             [model=<m>] [effort=<e>] [name=<n>] [provider=claude|codex|gemini]
             [focus=true|false] [from=auto|none|<key>] [permission-mode=<m>]
                         Open a cc.nvim instance in that Neovim; prints its key.
                         from= picks its parent: auto (default) links it to the
                         agent running this command, if any. Warns when the
                         link cannot be tracked. A Claude agent starts in its
                         Claude parent's live permission mode unless
                         permission-mode= is given, so its messages to the
                         parent are not held
  agents send key=<k> prompt=<text>|prompt-file=<path> [from=auto|none|<key>]
                         Queue a prompt; refuses while the agent is mid-turn.
                         Links an unlinked agent to from= (default: the caller);
                         a linked one keeps its parent
  agents tail key=<k> [n=<lines>]
                         Print the agent's last assistant message
  agents interrupt key=<k>
                         Interrupt the agent's current turn, like <C-c>; the
                         process stays alive. Exits 1 if nothing was interrupted
  agents close key=<k>   Close the agent
  agents detach key=<k>  Release the agent from its parent

Keys are <nvim-pid>:<output-bufnr>, as printed by \`agents\`.

Delegation: an agent with a linked child that is busy (starting, working,
waiting, interrupting, monitoring, or itself delegating) shows \`delegating\`.
The parent's cc.nvim owns the link: \`new\` and \`send\` register the child
there and install a forwarder in the child's Neovim, an autocmd on
CcStateChanged that pushes the child's state to the parent. The child needs
no delegation code. Links persist across idle turns until detach or close.
Each child has one parent. Every inventory, and \`reconcile\`, repairs stale
links: it re-pushes stale states, reinstalls missing forwarders, prunes
children whose Neovim is dead or no longer has them, and rebuilds a restarted
parent's links from the children's forwarders by session id. When a session
is open in two Neovims (an old tmux session survived a restart), links move to
the copy with a live Claude process, the most recently active if several have
one; with none, they stay put. Inventories warn about every such session.
Neovim runs \`reconcile\` when a cc.nvim instance starts or resumes.`;

function stderr(message: string) {
  console.error(`agents: ${message}`);
}

async function inventory(emitWarnings = true, build = buildInventory): Promise<InventoryResult> {
  let config;
  try {
    const configSource = (await import("../config.ts")).default as unknown;
    config = validateConfig(configSource);
  } catch (error) {
    throw new Error(`invalid config: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = await build(config);
  if (emitWarnings) {
    for (const warning of result.warnings) stderr(`warning: ${warning}`);
  }
  return result;
}

async function pauseForAcknowledgement(): Promise<void> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") return;
  console.error("\nPress Enter or Escape to close.");
  const wasRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  await new Promise<void>((resolve) => {
    const onData = (chunk: Buffer | string) => {
      const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (![...data].some((byte) => byte === 10 || byte === 13 || byte === 27)) return;
      process.stdin.off("data", onData);
      resolve();
    };
    process.stdin.on("data", onData);
  });
  process.stdin.setRawMode(Boolean(wasRaw));
  if (!wasRaw) process.stdin.pause();
}

function printDoctor(result: InventoryResult): void {
  console.log(`Switchable agents: ${result.agents.length}`);
  if (result.warnings.length === 0) {
    console.log("Inventory warnings: none");
    return;
  }
  console.log(`Inventory warnings: ${result.warnings.length}`);
  result.warnings.forEach((warning, index) => {
    console.log(`\n${index + 1}. ${warning}`);
  });
}

async function run(args: string[]): Promise<number> {
  if (args.includes("--pause-on-error")) {
    args = args.filter((arg) => arg !== "--pause-on-error");
  }
  if (args.length === 1 && args[0] === "doctor") {
    printDoctor(await inventory(false));
    return 0;
  }
  if (args.length === 1 && args[0] === "reconcile") {
    await inventory(true, reconcileOnly);
    return 0;
  }
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(HELP);
    return 0;
  }
  if (args.length === 0 || (args.length === 1 && args[0] === "--json")) {
    const result = await inventory();
    if (args[0] === "--json") console.log(JSON.stringify(result.agents, null, 2));
    else {
      const output = formatTsv(result.agents);
      if (output) console.log(output);
    }
    return 0;
  }
  // Internal: the picker's manual (ctrl-r) fzf reload.
  if (args[0] === PICKER_ROWS_FLAG) {
    const state = parseStateFilter(args.slice(1));
    process.stdout.write(formatPickerLines(filterByState((await inventory(false)).agents, state)));
    return 0;
  }
  if (args[0] === "-i") return runPicker(parseStateFilter(args.slice(1)));
  if (args[0] === "switch") {
    const parsed = parseNamedArgs(args.slice(1), { keys: ["key"], allowPositional: true });
    const key = parsed.values.get("key") ?? parsed.positional[0];
    if (parsed.positional.length > 1 || (parsed.values.has("key") && parsed.positional.length > 0) || !key) {
      stderr("usage: agents switch <key> | agents switch key=<k>");
      return 2;
    }
    if (!validKey(key)) return 2;
    const result = await inventory();
    const agent = result.agents.find((candidate) => candidate.key === key);
    if (!agent) {
      stderr(`live agent not found: ${key}`);
      return 1;
    }
    await focusAndSwitch(agent);
    return 0;
  }
  if (args[0] === "new") return runNew(args.slice(1));
  if (args[0] === "send") return runSend(args.slice(1));
  if (args[0] === "tail") return runTail(args.slice(1));
  if (args[0] === "interrupt") return runInterrupt(args.slice(1));
  if (args[0] === "close") return runClose(args.slice(1));
  if (args[0] === "detach") return runDetach(args.slice(1));
  stderr("invalid arguments\n" + HELP);
  return 2;
}

/** `agents -i [state=<s>]`: pick and switch; a state keeps only its agents. */
async function runPicker(state: AgentState | undefined): Promise<number> {
  const agentsNow = async () => filterByState((await inventory(false)).agents, state);
  // Listen before the first inventory, so a change during it is not lost.
  const session = openPickerSession({ inventory: agentsNow });
  let shown: Agent[];
  let key: string | null;
  try {
    const result = await inventory(false);
    shown = filterByState(result.agents, state);
    if (shown.length === 0) {
      await notifyTmux(emptyPickerNotification(result.agents.length, result.warnings.length, state));
      return 0;
    }
    key = await pickAgent(shown, result.warnings.length, session, state);
  } finally {
    // Before switching, which itself changes agent states.
    session.close();
  }
  if (key === null) return 0;
  const agent = await resolvePicked(key, [session.latest(), shown], agentsNow);
  if (!agent) throw new Error(`the picked agent is gone: ${key}`);
  // focus_instance verifies that the selected agent still exists, so a
  // second full inventory would only duplicate discovery and RPC work.
  await focusAndSwitch(agent);
  return 0;
}

function validKey(key: string): boolean {
  if (KEY_PATTERN.test(key)) return true;
  stderr(`invalid agent key '${key}'; expected <nvim-pid>:<output-bufnr>`);
  return false;
}

/** Exactly one of prompt= / prompt-file=. Returns undefined when neither is given. */
function readPrompt(parsed: NamedArgs): string | undefined {
  const inline = parsed.values.get("prompt");
  const file = parsed.values.get("prompt-file");
  if (inline !== undefined && file !== undefined) {
    throw new Error("pass either prompt= or prompt-file=, not both");
  }
  if (file !== undefined) {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`cannot read prompt-file '${file}': ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return inline;
}

const controlDependencies = { inventory: () => inventory() };

/** Modes `claude --permission-mode` accepts. */
const PERMISSION_MODES = ["acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"];

async function runNew(args: string[]): Promise<number> {
  const parsed = parseNamedArgs(args, {
    keys: ["socket", "cwd", "prompt", "prompt-file", "model", "effort", "name", "provider", "focus", "from", "permission-mode"],
  });
  const provider = parsed.values.get("provider");
  if (provider !== undefined && !PROVIDERS.includes(provider as Provider)) {
    stderr(`invalid provider '${provider}'; expected ${PROVIDERS.join(", ")}`);
    return 2;
  }
  const permissionMode = parsed.values.get("permission-mode");
  if (permissionMode !== undefined && !PERMISSION_MODES.includes(permissionMode)) {
    stderr(`invalid permission-mode '${permissionMode}'; expected one of ${PERMISSION_MODES.join(", ")}`);
    return 2;
  }
  const key = await newAgent({
    socket: requireArg(parsed, "socket"),
    cwd: requireArg(parsed, "cwd"),
    prompt: readPrompt(parsed),
    model: parsed.values.get("model"),
    effort: parsed.values.get("effort"),
    name: parsed.values.get("name"),
    provider: provider as Provider | undefined,
    focus: parseBoolean(parsed.values.get("focus"), "focus"),
    from: parseFrom(parsed.values.get("from")),
    permission_mode: permissionMode,
  }, { inventory: () => inventory(false) });
  console.log(key);
  return 0;
}

async function runSend(args: string[]): Promise<number> {
  const parsed = parseNamedArgs(args, { keys: ["key", "prompt", "prompt-file", "from"] });
  const key = requireArg(parsed, "key");
  if (!validKey(key)) return 2;
  const text = readPrompt(parsed);
  if (text === undefined) throw new Error("missing required argument 'prompt=' or 'prompt-file='");
  await sendToAgent(key, text, controlDependencies, parseFrom(parsed.values.get("from")));
  return 0;
}

async function runTail(args: string[]): Promise<number> {
  const parsed = parseNamedArgs(args, { keys: ["key", "n"] });
  const key = requireArg(parsed, "key");
  if (!validKey(key)) return 2;
  const text = await tailAgent(key, parsePositiveInteger(parsed.values.get("n"), "n"), controlDependencies);
  console.log(text);
  return 0;
}

async function runInterrupt(args: string[]): Promise<number> {
  const parsed = parseNamedArgs(args, { keys: ["key"] });
  const key = requireArg(parsed, "key");
  if (!validKey(key)) return 2;
  await interruptAgent(key, controlDependencies);
  console.log(`interrupt sent to ${key}`);
  return 0;
}

async function runClose(args: string[]): Promise<number> {
  const parsed = parseNamedArgs(args, { keys: ["key"] });
  const key = requireArg(parsed, "key");
  if (!validKey(key)) return 2;
  await closeAgent(key, controlDependencies);
  return 0;
}

async function runDetach(args: string[]): Promise<number> {
  const parsed = parseNamedArgs(args, { keys: ["key"] });
  const key = requireArg(parsed, "key");
  if (!validKey(key)) return 2;
  const agent = await detachAgent(key, controlDependencies);
  console.log(`${key} detached from ${agent.delegator?.key}`);
  return 0;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const pauseOnError = args.includes("--pause-on-error");
  try {
    const exitCode = await run(args);
    if (pauseOnError && exitCode !== 0) await pauseForAcknowledgement();
    return exitCode;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    if (pauseOnError) await pauseForAcknowledgement();
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
