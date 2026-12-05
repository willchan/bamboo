// bamboo-tools (DESIGN §5.1, §5.2): the deterministic CLI that OpenClaw's bamboo skill and its
// command automations call. It reads links and PDFs and calls the engine; it never touches the
// database and never calls a model.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { routeText, sharedConfig, type ImportKind, type Notification } from "@bamboo/shared";
import { Api, ApiCallError, type Fetch } from "./api";
import { automation, NO_REPLY } from "./automation";
import { inForum, openclawDiscord, type Discord } from "./discord";
import { loadSettings, type Settings } from "./env";
import { uploadConversation, type Conversation } from "./importer";
import { PdfError, readPdf } from "./pdf";
import { markImportPending, recordPoll, repliesDue } from "./replies-gate";
import { readShareLink, ShareParseError } from "./share";

export const USAGE = `usage: bamboo-tools <command> [options]

  import --url <link> | --file <pdf> | --text-file <txt> [--channel-id <id>] [--message-id <id>]
      Upload a conversation's new turns. Prints JSON {import_id, turns_total, turns_new,
      conversation_title, reply}; the skill posts \`reply\` as it is.
  ask --text-file <txt> [--channel-id <id>] [--message-id <id>]
      A text message (H5): a pasted Gemini answer is imported (JSON as for import, plus
      "route": "paste"); a question prints {"route": "question", "question": …} and nothing is
      sent, so the agent answers it and then runs \`turn\`.
  turn --question-file <txt> --answer-file <txt> --message-id <id> [--channel-id <id>]
      Save one tutor question and its answer as a Bamboo turn (idempotent on the message id).
      Prints JSON {import_id, turn_new}; on failure {error, message, reply}.
  segment --url <link> | --file <pdf>
      Dry run: parse and print the title, turn count and first/last prompts. No API calls.
  replies
      Replies for finished imports, posted inside each one's #bamboo post (an OpenClaw command
      automation runs it); prints NO_REPLY, or what it couldn't place.
  nudge
      Today's review reminder, or NO_REPLY.

Settings: ~/.config/bamboo/agent.env (BAMBOO_API_URL, BAMBOO_AGENT_API_TOKEN) and
~/.config/bamboo/bamboo.config.json (BAMBOO_CONFIG); see agent/bamboo.config.example.json.`;

/** Every command the skill or an automation may name (checked by the skill test). */
export const COMMANDS = {
  import: ["url", "file", "text-file", "channel-id", "message-id"],
  ask: ["text-file", "channel-id", "message-id"],
  turn: ["question-file", "answer-file", "channel-id", "message-id"],
  segment: ["url", "file"],
  replies: [],
  nudge: [],
} as const satisfies Record<string, readonly string[]>;

export { NO_REPLY };

/** Replies the skill posts when an import can't go ahead (DESIGN §5.1, §5.2). */
export const FAILURE_REPLIES = {
  share_parse_failed: "⚠️ Couldn't read that link. Send the PDF instead.",
  pdftotext_missing: "⚠️ I can't read PDFs on the Mac yet. Send the share link instead.",
  pdf_unreadable: "⚠️ Couldn't read that PDF. Send the share link instead.",
  empty:
    "⚠️ I couldn't find any questions in that. Send a Gemini share link, a PDF, or a pasted answer.",
  not_configured: "⚠️ Bamboo isn't set up on the Mac yet; try again later.",
  wrong_channel: "Bamboo only reads conversations shared in #bamboo.",
  channel_check_failed: "⚠️ Couldn't check this post just now; send it again in a while.",
  api: "⚠️ Couldn't reach Bamboo just now; send it again in a while.",
  not_saved: "⚠️ Couldn't save this question to Bamboo just now; ask it again later to add it.",
} as const;

export interface CliResult {
  code: number;
  /** stdout: JSON for `import`, plain text otherwise. */
  out: string;
  /** stderr: diagnostics (never conversation text). */
  err?: string;
}

export interface Deps {
  env: NodeJS.ProcessEnv;
  readShare: (
    url: string,
  ) => Promise<Conversation & { unknownComponents?: Record<string, number> }>;
  readPdf: (file: string) => Promise<Conversation>;
  readText: (file: string) => string;
  fetch?: Fetch;
  retryDelayMs?: number;
  /** The clock for `replies`/`nudge` outage tracking (tests). */
  now?: () => Date;
  /** Forum lookups and replies inside posts; defaults to OpenClaw's CLI (./discord.ts). */
  discord?: Discord;
}

const discordOf = (deps: Deps) => deps.discord ?? openclawDiscord(deps.env);

export const defaultDeps: Deps = {
  env: process.env,
  readShare: (url) => readShareLink(url),
  readPdf: (file) => readPdf(file),
  readText: (file) => readFileSync(file, "utf8"),
};

class UsageError extends Error {}

function parse(command: keyof typeof COMMANDS, args: readonly string[]) {
  const options = Object.fromEntries(
    COMMANDS[command].map((k) => [k, { type: "string" as const }]),
  );
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals: false })
      .values as Record<string, string | undefined>;
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

type SourceFlag = "url" | "file" | "text-file";

function source(v: Record<string, string | undefined>, allowText: boolean) {
  const flags: SourceFlag[] = allowText ? ["url", "file", "text-file"] : ["url", "file"];
  const given = flags.filter((k) => v[k]);
  if (given.length !== 1)
    throw new UsageError(`give exactly one of --url, --file${allowText ? ", --text-file" : ""}`);
  const k = given[0]!;
  return { flag: k, value: v[k]! };
}

const KIND: Record<SourceFlag, ImportKind> = {
  url: "link",
  file: "pdf",
  "text-file": "text",
};

async function readConversation(deps: Deps, flag: SourceFlag, value: string) {
  if (flag === "url") return deps.readShare(value);
  if (flag === "file") return deps.readPdf(value);
  const text = deps.readText(value).trim();
  return { title: null, turns: text ? [{ user_text: "", reply_text: text }] : [] };
}

/** The error code for a failed read, or rethrow. */
function readFailure(e: unknown): keyof typeof FAILURE_REPLIES {
  if (e instanceof ShareParseError) return "share_parse_failed";
  if (e instanceof PdfError) return e.code;
  throw e;
}

const json = (v: unknown) => JSON.stringify(v);

function failure(code: keyof typeof FAILURE_REPLIES, message: string, exit = 1): CliResult {
  return {
    code: exit,
    out: json({ error: code, message, reply: FAILURE_REPLIES[code] }),
    err: `bamboo-tools: ${code}: ${message}`,
  };
}

function api(settings: Settings, deps: Deps): Api | string {
  if (!settings.apiUrl) return "BAMBOO_API_URL is not set (~/.config/bamboo/agent.env)";
  if (!settings.token) return "BAMBOO_AGENT_API_TOKEN is not set (~/.config/bamboo/agent.env)";
  return new Api({
    baseUrl: settings.apiUrl,
    token: settings.token,
    tokenSource: settings.tokenSource,
    fetch: deps.fetch,
    retryDelayMs: deps.retryDelayMs,
  });
}

/**
 * A `--channel-id` that is neither the #bamboo forum nor one of its posts, as a failure; null
 * when it's fine. The agent only sees a post's own id, so its forum is looked up (./discord.ts).
 */
async function channelFailure(
  deps: Deps,
  settings: Settings,
  channelId: string | null,
): Promise<CliResult | null> {
  if (!channelId || !settings.config) return null;
  try {
    if (await inForum(deps.env, discordOf(deps), settings.config.discord.channel_id, channelId))
      return null;
  } catch (e) {
    return failure("channel_check_failed", (e as Error).message);
  }
  return failure("wrong_channel", `channel ${channelId} is not #bamboo or one of its posts`);
}

async function cmdImport(args: readonly string[], deps: Deps): Promise<CliResult> {
  const v = parse("import", args);
  const { flag, value } = source(v, true);
  // Check the channel and settings before reading a link or a PDF (importConversation re-checks).
  const settings = loadSettings(deps.env);
  const early = await channelFailure(deps, settings, v["channel-id"] ?? null);
  if (early) return early;
  const client = api(settings, deps);
  if (typeof client === "string") return failure("not_configured", client);
  let conv: Conversation & { unknownComponents?: Record<string, number> };
  try {
    conv = await readConversation(deps, flag, value);
  } catch (e) {
    return failure(readFailure(e), (e as Error).message);
  }
  return importConversation(deps, conv, flag, value, v);
}

async function importConversation(
  deps: Deps,
  conv: Conversation & { unknownComponents?: Record<string, number> },
  flag: SourceFlag,
  value: string,
  v: Record<string, string | undefined>,
  extra: Record<string, unknown> = {},
): Promise<CliResult> {
  const settings = loadSettings(deps.env);
  const channelId = v["channel-id"] ?? null;
  const wrong = await channelFailure(deps, settings, channelId);
  if (wrong) return wrong;
  const client = api(settings, deps);
  if (typeof client === "string") return failure("not_configured", client);
  if (conv.turns.length === 0) return failure("empty", "no turns found");

  try {
    const outcome = await uploadConversation(client, conv, {
      kind: KIND[flag],
      sourceRef: flag === "url" ? value.trim() : flag === "file" ? basename(value) : null,
      channelId,
      messageId: v["message-id"] ?? null,
    });
    if (v["message-id"]) markImportPending(deps.env, automationCtx(deps).now());
    const unknown = conv.unknownComponents ?? {};
    return {
      code: 0,
      out: json({ ...extra, ...outcome }),
      err: Object.keys(unknown).length ? `unknown_component ${json(unknown)}` : undefined,
    };
  } catch (e) {
    if (e instanceof ApiCallError) return failure("api", e.message);
    throw e;
  }
}

/**
 * `ask` (H5, DESIGN §5.1): is this text a pasted Gemini answer or a question for the tutor?
 * `routeText` decides (shared/src/paste.ts). A paste is imported as `import --text-file` would;
 * a question goes nowhere yet: the agent answers it, then runs `turn`.
 */
async function cmdAsk(args: readonly string[], deps: Deps): Promise<CliResult> {
  const v = parse("ask", args);
  const file = v["text-file"];
  if (!file) throw new UsageError("give --text-file");
  const routed = routeText(deps.readText(file));
  if (!routed.text) return failure("empty", "no text");
  if (routed.route === "question") {
    const wrong = await channelFailure(deps, loadSettings(deps.env), v["channel-id"] ?? null);
    if (wrong) return wrong;
    return { code: 0, out: json({ route: "question" }) };
  }
  const conv = { title: null, turns: [{ user_text: "", reply_text: routed.text }] };
  return importConversation(deps, conv, "text-file", file, v, { route: "paste" });
}

/** `turn` (H5): save the tutor's question and answer as one turn (`POST /api/turns`). */
async function cmdTurn(args: readonly string[], deps: Deps): Promise<CliResult> {
  const v = parse("turn", args);
  const [qFile, aFile, messageId] = [v["question-file"], v["answer-file"], v["message-id"]];
  if (!qFile || !aFile || !messageId)
    throw new UsageError("give --question-file, --answer-file and --message-id");
  const settings = loadSettings(deps.env);
  const channelId = v["channel-id"] ?? null;
  const wrong = await channelFailure(deps, settings, channelId);
  if (wrong) return wrong;
  const client = api(settings, deps);
  if (typeof client === "string") return failure("not_configured", client);
  // The question file holds Will's message as written: drop an `ask:` marker.
  const question = routeText(deps.readText(qFile)).text;
  const answer = deps.readText(aFile).trim();
  if (!question || !answer) return failure("empty", "the question or the answer is empty");
  try {
    const res = await client.tutorTurn({
      user_text: question,
      reply_text: answer,
      discord_channel_id: channelId,
      discord_message_id: messageId,
      prompt_version: sharedConfig.tools.tutorPrompt,
    });
    return { code: 0, out: json(res) };
  } catch (e) {
    if (e instanceof ApiCallError) return failure("not_saved", e.message);
    throw e;
  }
}

const basename = (p: string) => p.split(/[\\/]/u).pop() ?? p;

function oneLine(s: string, n: number) {
  const t = s.replace(/\s+/gu, " ").trim();
  if (!t) return "(no prompt text: image-only)";
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

async function cmdSegment(args: readonly string[], deps: Deps): Promise<CliResult> {
  const v = parse("segment", args);
  const { flag, value } = source(v, false);
  const t0 = performance.now();
  let conv: Conversation & { unknownComponents?: Record<string, number> };
  try {
    conv = await readConversation(deps, flag, value);
  } catch (e) {
    const code = readFailure(e);
    return { code: 1, out: "", err: `bamboo-tools: ${code}: ${(e as Error).message}` };
  }
  const ms = Math.round(performance.now() - t0);
  const { previewPrompts: n, previewChars: chars } = sharedConfig.tools;
  const empty = conv.turns.filter((t) => !t.user_text.trim()).length;
  const lines = [
    `source:  ${KIND[flag]} (${ms} ms)`,
    `title:   ${conv.title ?? "(none)"}`,
    `turns:   ${conv.turns.length}${empty ? ` (${empty} with no prompt text)` : ""}`,
  ];
  const show = (label: string, list: Conversation["turns"], from: number) => {
    lines.push(label);
    list.forEach((t, i) => lines.push(`  ${from + i + 1}. ${oneLine(t.user_text, chars)}`));
  };
  show(`first ${Math.min(n, conv.turns.length)} prompts:`, conv.turns.slice(0, n), 0);
  if (conv.turns.length > n) {
    const start = Math.max(n, conv.turns.length - n);
    show(`last ${conv.turns.length - start} prompts:`, conv.turns.slice(start), start);
  }
  if (conv.unknownComponents && Object.keys(conv.unknownComponents).length)
    lines.push(`unknown components (dropped): ${json(conv.unknownComponents)}`);
  return { code: 0, out: lines.join("\n") };
}

/**
 * What `replies` prints for the imports it couldn't answer inside their post (no channel or
 * message id, e.g. a CLI import): the summaries, which OpenClaw announces to the #bamboo forum
 * as a new post. Each is followed by a link to its message when there is one.
 */
export function repliesText(notes: Notification[], guildId: string | null | undefined): string {
  if (notes.length === 0) return NO_REPLY;
  return notes
    .map((n) => {
      const link =
        guildId && n.discord_channel_id && n.discord_message_id
          ? `https://discord.com/channels/${guildId}/${n.discord_channel_id}/${n.discord_message_id}`
          : null;
      return link ? `${n.summary}\n↪ ${link}` : n.summary;
    })
    .join("\n\n");
}

const automationCtx = (deps: Deps) => ({ env: deps.env, now: deps.now ?? (() => new Date()) });

/** The engine client for an automation command; missing settings are an error to report. */
function automationClient(deps: Deps) {
  const settings = loadSettings(deps.env);
  const client = api(settings, deps);
  if (typeof client === "string") throw new Error(client);
  return { settings, client };
}

// `replies` and `nudge` run under OpenClaw command automations: errors are reported by
// `automation()` (transient ones not at all until they persist), never on stderr.
async function cmdReplies(args: readonly string[], deps: Deps): Promise<CliResult> {
  parse("replies", args);
  return automation("replies", automationCtx(deps), async () => {
    const { settings, client } = automationClient(deps);
    const now = automationCtx(deps).now();
    if (!repliesDue(deps.env, now)) return NO_REPLY;
    const { notifications: notes, alerts } = await client.notifications();
    recordPoll(deps.env, now, notes.length + alerts.length);
    // Engine alerts (neural TTS broken or back, §10 #118) have no message to reply to: they're
    // printed, and OpenClaw announces them to #bamboo. Marked first, as imports are.
    for (const a of alerts) await client.markAlertDelivered(a.alert_id);
    const discord = discordOf(deps);
    const unplaced: Notification[] = [];
    const failed: string[] = [];
    for (const n of notes) {
      // Mark before posting (as PandaBase does): a failed post loses that reply, not the import.
      await client.markNotified(n.import_id);
      if (!n.discord_channel_id || !n.discord_message_id) {
        unplaced.push(n);
        continue;
      }
      try {
        // Inside the post the import came from, as a reply to Will's message (§10 #96).
        await discord.reply(n.discord_channel_id, n.discord_message_id, n.summary);
      } catch (e) {
        failed.push((e as Error).message);
      }
    }
    if (failed.length)
      throw new Error(`couldn't post ${failed.length} of ${notes.length} replies: ${failed[0]}`);
    const text = repliesText(unplaced, settings.config?.discord.guild_id);
    if (alerts.length === 0) return text;
    const alertText = alerts.map((a) => a.text).join("\n\n");
    return text === NO_REPLY ? alertText : `${alertText}\n\n${text}`;
  });
}

async function cmdNudge(args: readonly string[], deps: Deps): Promise<CliResult> {
  parse("nudge", args);
  return automation("nudge", automationCtx(deps), async () => {
    const { client } = automationClient(deps);
    return (await client.nudge()) ?? NO_REPLY;
  });
}

export async function run(argv: readonly string[], deps: Deps = defaultDeps): Promise<CliResult> {
  const [command, ...args] = argv;
  if (command === undefined || command === "help" || command === "--help")
    return { code: 0, out: USAGE };
  try {
    switch (command) {
      case "import":
        return await cmdImport(args, deps);
      case "ask":
        return await cmdAsk(args, deps);
      case "turn":
        return await cmdTurn(args, deps);
      case "segment":
        return await cmdSegment(args, deps);
      case "replies":
        return await cmdReplies(args, deps);
      case "nudge":
        return await cmdNudge(args, deps);
      default:
        return { code: 2, out: "", err: `bamboo-tools: unknown command '${command}'\n\n${USAGE}` };
    }
  } catch (e) {
    if (e instanceof UsageError)
      return { code: 2, out: "", err: `bamboo-tools ${command}: ${e.message}\n\n${USAGE}` };
    return { code: 1, out: "", err: `bamboo-tools ${command}: ${(e as Error).message}` };
  }
}
