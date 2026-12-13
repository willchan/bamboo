// Limits both sides of the API must agree on (CLAUDE.md: tunables live in config). The engine
// enforces them; the Mac side (bamboo-tools, worker) sizes its requests by them.
export const sharedConfig = {
  imports: {
    /** `POST /api/imports/known` accepts at most this many keys per call. */
    maxKnownKeys: 5000,
    /** `POST /api/imports` bodies above this many bytes are refused (413); the CLI chunks. */
    maxBodyBytes: 2 * 1024 * 1024,
  },
  extraction: {
    /**
     * `ExtractTurnResult.items` holds at most this many items. 12 since extract_turn.v4 (H4): the
     * per-turn caps were loosened (DESIGN §5.5.2, §10 #76), so a say turn can carry its sentence
     * plus several terms.
     */
    maxItems: 12,
    /**
     * Examples per term (the engine keeps at most `config.phrase.maxExamples`). 4 since
     * extract_turn.v9: a tagged term shows each way it changes (DESIGN §10 #120).
     */
    maxExamplesPerItem: 4,
    /** extract_turn.v9: usage tags per term (`USAGE_TAGS`). */
    maxUsageTags: 2,
    /** `english` is at most this long. */
    maxEnglishChars: 120,
    /** The engine keeps at most this many tags per item, all from `PHRASE_TAGS`. */
    maxTags: 3,
    /** `note` (who the wording is for, when that changes it) is at most this long. */
    maxNoteChars: 120,
    /** A breakdown has at most this many parts (one per character or word, DESIGN §5.5.4). */
    maxBreakdownParts: 40,
    /** A breakdown part's gloss is at most this long. */
    maxGlossChars: 60,
    /** A breakdown's `meaning` (terms) or `note` (sentences) is at most this long. */
    maxBreakdownSummaryChars: 160,
  },
  /** PDF-text segmentation (DESIGN §5.2 *PDF*), on `pdftotext -layout` output. */
  segment: {
    /** A user line is indented at least this much (Will's bubbles are right-aligned). */
    userIndentMin: 20,
    /** The first line after a user block is a reply line, indented less than this. */
    replyIndentMax: 8,
    /**
     * Whole lines (after `normalizeText`) that are page furniture, not conversation. Tested
     * against the trimmed line.
     */
    boilerplate: [
      /^Sign in$/u,
      /^Gemini may display inaccurate info/u,
      /^Google Privacy Policy/u,
      /Privacy Policy\s*(?:Opens in a new window)?$/u,
      /^Your privacy (?:&|and) Gemini Apps/u,
      /^Answering .*standard$/u,
      /^Created with .*Published/u,
      /^https?:\/\/(?:gemini\.google\.com\/share|g\.co\/gemini\/share|share\.gemini\.google)\//u,
      /^Source: /u,
    ] as readonly RegExp[],
    /** The suggestion-chip block header; it and its chips are dropped. */
    exploreHeader: /^Explore related\b/u,
    /** The chip block ends at a run of this many blank lines (or a page break). */
    exploreGapBlankLines: 2,
    /**
     * Gemini's PDF font maps English ligatures to stray symbols (`Simpli!ed`, `bo#le`, `&akes`,
     * `o%en`). Will's prompts usually have no hanzi, so their turn keys are their letters: a
     * damaged prompt would key differently from the same prompt read from a share link. Repaired
     * only next to letters (DESIGN §5.2).
     */
    ligatures: { "!": "fi", "#": "tt", "&": "fl", "%": "ft" } as Readonly<Record<string, string>>,
  },
  /** bamboo-tools on the Mac (DESIGN §5.1, §5.2). */
  tools: {
    /** Per HTTP request (share page, RPC, engine API). */
    requestTimeoutMs: 30_000,
    /** Engine calls retry network errors, 5xx and 409 `conflict` this many times. */
    apiRetries: 2,
    /** Pause before a retry, times the attempt number. */
    apiRetryDelayMs: 1_000,
    /** Share links redirect once (share.gemini.google → gemini.google.com); allow a few. */
    maxRedirects: 5,
    /** Google sends more header bytes than Node's 16 KB default (M0 Notes). */
    maxHeaderBytes: 256 * 1024,
    /** `segment` prints this many prompts from each end, cut to `previewChars`. */
    previewPrompts: 5,
    previewChars: 60,
    /**
     * `bamboo-tools ask` (H5, DESIGN §5.1): text in #bamboo is a pasted Gemini answer, not a
     * question, when it starts with `paste:` or has Chinese and is at least this long and this
     * many non-blank lines (Gemini's answers are long and structured; questions are short).
     * `ask:` forces a question.
     */
    paste: { minChars: 300, minLines: 4 },
    /**
     * The tutor prompt the #bamboo agent answers with (H5): `worker/prompts/<this>.md`, written
     * into the agent's AGENTS.md by `make agent-install`; `bamboo-tools turn` records it.
     */
    tutorPrompt: "tutor.v2",
    /**
     * `replies` and `nudge` under OpenClaw's command automations (DESIGN §5.1 *Automation
     * errors*). Transient engine errors (network, timeout, 5xx, 429) post nothing until the
     * engine has been unreachable this long; then one alert, and one line on recovery.
     */
    automation: {
      /**
       * `replies` runs every 5 min but only asks the engine while an import from this Mac may be
       * unfinished (the `pendingMinutes` after one), and once per `safetyPollMinutes` otherwise
       * (a missed import, another channel). Each idle call costs the engine Vercel CPU (§10 #110).
       */
      replies: { pendingMinutes: 30, safetyPollMinutes: 60 },
      outageAlertMinutes: 30,
      /** A gap this long with no failing run (the Mac was off) starts a new outage. */
      outageResetMinutes: 60,
      announceRecovery: true,
      /** The local log (`~/Library/Logs/bamboo/bamboo-tools.log`) rolls to `.1` past this size. */
      logMaxBytes: 1024 * 1024,
    },
    /**
     * `#bamboo` is a forum (DESIGN §5.1, §10 #96): bamboo-tools asks OpenClaw's CLI which forum a
     * post belongs to and posts `replies` inside each post. Each CLI call takes ~5 s to start;
     * posts already checked are remembered (the newest this many) so follow-ups skip the lookup.
     */
    discord: { cliTimeoutMs: 60_000, rememberPosts: 500 },
  },
  /** The Mac worker (DESIGN §1.2, §5.3, §8.3). Env vars override `defaults`. */
  worker: {
    defaults: {
      ollamaUrl: "http://localhost:11434",
      model: "qwen3.8:27b",
      pollIntervalSeconds: 15,
      /** `~` is the home of the account the worker runs as. `BAMBOO_WORKER_ENV` overrides it. */
      envFile: "~/.config/bamboo/worker.env",
      /**
       * Bamboo's Mac-side secrets (DESIGN §8.1, §5.5.7): the worker reads only
       * `BAMBOO_GEMINI_API_KEY_FREE` (alias `BAMBOO_GEMINI_API_KEY`) and
       * `BAMBOO_GEMINI_API_KEY_PAID` from it. `BAMBOO_AGENT_ENV` overrides the path.
       */
      agentEnvFile: "~/.config/bamboo/agent.env",
      /** The name deny-list (DESIGN §5.5.8), filled in by Will. `BAMBOO_NAMES_DENY` overrides it. */
      namesDenyFile: "~/.config/bamboo/names.deny",
    },
    /**
     * Gemini, the worker's extractor since H4 (DESIGN §5.5.2). The free tier's limits are set per
     * project in AI Studio (aistudio.google.com/rate-limit; Google's rate-limit page lists no
     * numbers), so these are conservative defaults that `GEMINI_RPM` / `GEMINI_RPD` in
     * worker.env override. A 429 is the backstop: the worker backs off, and a used-up daily
     * quota waits for the reset at midnight Pacific (no fallback for quota), unless the paid key
     * is set: a free run also holds it, for pinyin jobs and extraction overflow (§10 #125).
     */
    gemini: {
      model: "gemini-3.8-flash",
      apiUrl: "https://generativelanguage.googleapis.com/v1beta",
      requestsPerMinute: 5,
      requestsPerDay: 20,
      /**
       * The paid key's own limits (DESIGN §5.5.7, §10 #88), used only by a run started with
       * `--gemini-key=paid` (H7's backfill). Conservative defaults well under the paid tier's;
       * `GEMINI_PAID_RPM` / `GEMINI_PAID_RPD` in worker.env override them (H7 confirms them in
       * AI Studio and records them in its Notes).
       */
      paid: { requestsPerMinute: 60, requestsPerDay: 2000 },
      /** Daily quotas reset at midnight in this zone. */
      quotaTimeZone: "America/Los_Angeles",
      /** One request gives up after this long. */
      timeoutSeconds: 120,
      temperature: 0,
      /** A per-minute 429 without a `retryDelay` waits this long, doubling, up to `maxBackoffSeconds`. */
      backoffSeconds: 30,
      /** Per-minute 429s retried inside one job (the lease is 10 min). */
      maxRateLimitRetries: 3,
      /**
       * Gemini failing (network, 5xx, timeout, other 4xx) this many times in a row in one job
       * sends the job to Ollama, and Gemini rests for `downMinutes` before it's tried again.
       */
      failuresBeforeFallback: 2,
      retryPauseSeconds: 5,
      downMinutes: 10,
    },
    /**
     * Opt-in (default off): extract on Ollama while Gemini rests after a 5xx or network failure.
     * Off, the worker claims nothing and waits, like quota (DESIGN §5.5.2, §10 #124): the
     * fallback's examples are all dropped and it gets no Gemini pinyin. A worker with no Gemini
     * key still extracts on Ollama.
     */
    ollamaFallback: false,
    /** Heartbeat at startup and this often (Today calls the worker offline after 25 min). */
    heartbeatMinutes: 10,
    /** While the model isn't pulled (or Ollama is down), re-check this often; no claims meanwhile. */
    modelRecheckSeconds: 60,
    /**
     * While the queue is empty the wait between claims doubles from the poll interval up to this
     * (reset by a job or an error), so an idle worker doesn't spend the engine's Vercel free-tier
     * CPU on ~5,760 empty claims a day (DESIGN §10 #110). A new import waits at most this long.
     */
    idleMaxSeconds: 90,
    /** Back-off after an engine error (network, 5xx): doubles from the poll interval up to this. */
    maxBackoffSeconds: 300,
    /** A `complete` that fails on the network is retried after these delays (the lease is 10 min). */
    completeRetrySeconds: [5, 20, 60],
    /** One HTTP call to the engine gives up after this long. */
    apiTimeoutSeconds: 30,
    /**
     * One Ollama chat call gives up after this long: it may wait behind an OpenClaw reply (Ollama
     * answers one request at a time) or load the model. Under the 10-minute lease.
     */
    ollamaTimeoutSeconds: 300,
    /** Ollama request options (DESIGN §1.2). */
    ollama: { think: false, temperature: 0 },
    /**
     * `num_ctx` and `keep_alive` per model, the same as the host gives OpenClaw (and PandaBase) for
     * that model (§1.2, §10 #70). The request that loads a model sets its context for every later
     * caller (Ollama 0.40 ignores a later `num_ctx`), so a job that loaded the 27B at 8k would
     * leave OpenClaw's replies at 8k; and the last request's `keep_alive` wins. The tutor eval
     * uses the same `numCtx`. A model not listed gets `default`.
     */
    modelParams: {
      default: { numCtx: 8192, keepAlive: "2m" },
      "qwen3.8:27b": { numCtx: 32768, keepAlive: "30m" },
      "qwen3.5:9b": { numCtx: 8192, keepAlive: "2m" },
    } as Record<string, { numCtx: number; keepAlive: string }>,
    /**
     * The reply is cut to this many characters before it goes to the model, so prompt + reply
     * stay inside the smallest `numCtx` (8192 tokens). The engine checks verbatim against the whole turn either way.
     */
    maxReplyCharsForModel: 6000,
  },
  /** Pinyin merge (DESIGN §5.5.3b). */
  pinyin: {
    /**
     * Characters whose computed reading has tone sandhi (§4.2): Gemini's citation tone (yī, bù)
     * counts as agreeing with the computed sandhi tone (yí, bú).
     */
    sandhiChars: ["一", "不"],
    /** A `pinyin` job's context: the phrase plus at most this many of its examples. */
    maxContextExamples: 3,
  },
  /**
   * The tutor evaluation (docs/ROADMAP.md › Tutor): `GET /api/agent/eval/turns` and
   * `bamboo-eval` on the Mac (agent/tools/src/eval/). Flags override `defaultModels` etc.
   */
  /** H6: `POST /api/agent/reextract` (DESIGN §3.2, §5.5.6). */
  reextract: {
    /** The most turns one request may queue (prod has ~150 turns). */
    maxLimit: 1000,
    /**
     * H7: a turn whose latest finished job ran on a model without this prefix (the Ollama
     * fallback) is re-run again by `{all: true}`, so every turn ends up read by Gemini.
     */
    geminiModelPrefix: "gemini-",
  },
  tutorEval: {
    defaultLimit: 20,
    maxLimit: 50,
    defaultSeed: "bamboo",
    maxSeedChars: 100,
    /** Replayed one at a time, in this order. */
    /** The one model on the Mac (§10 #71); `--models` compares others, which must be pulled. */
    defaultModels: ["qwen3.8:27b"],
    /**
     * Keep a compared model loaded between questions; it's unloaded (`keep_alive: 0`) after its
     * last. A model in `worker.modelParams` (the host's shared 27B) gets the host's value instead.
     */
    keepAlive: "10m",
    /**
     * Thinking off by default (as the worker); `--think` sends `think: true`. qwen3.8 takes levels
     * (false/low/medium/xhigh), not just true/false (DESIGN §5.4). Sampling: model defaults.
     */
    think: false,
    /** One answer gives up after this long (the 27B answers slowly on the 32 GB Mac). */
    answerTimeoutSeconds: 600,
    /** Loading a model (the warm-up call before timing answers) gives up after this long. */
    loadTimeoutSeconds: 600,
    /** Default output directory, under the home of the account it runs as; never the repo. */
    outRoot: "~/bamboo-eval",
    /** docs/PROMPTS.md holds the tutor system prompt between `<!-- <marker>:start/end -->`. */
    promptMarker: "tutor-eval-system-prompt",
  },
} as const;

/** The reminder appended to link-import replies (DESIGN §5.1); share links stay public. */
export const PUBLIC_LINK_NOTE =
  "🔗 This share link is public; you can delete it in Gemini → Settings → Public links.";

/** The skill's immediate reply when an import has no new turns (the engine never sends one). */
export const NOTHING_NEW = "✅ Nothing new since last time.";
