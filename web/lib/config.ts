// Engine tunables (CLAUDE.md: no magic numbers in domain code). Domain functions take the slice
// they need as a parameter, defaulting to these values, so tests can vary them.

export interface SessionConfig {
  roundSize: number;
  newPerDay: number;
  extraNewBatch: number;
  newEvery: number;
  learnAheadMinutes: number;
  secondsPerCard: number;
  keepGoingMinQueue: number;
}

export interface RankConfig {
  /** Frames have no weight: they're retired (DESIGN §10 #77). */
  kindWeight: Record<"term" | "sentence", number>;
  turnWeight: Record<"decode" | "say" | "errand" | "other", number>;
  heardAs: number;
  askedAgain: number;
  usefulnessPivot: number;
  usefulness: number;
  frequency: number;
  frequencyPivot: number;
  frequencyRange: number;
  householdTags: readonly string[];
  lengthFreeChars: number;
  lengthPenalty: number;
  weeklyDecay: number;
}

export interface FrequencyConfig {
  unknownZipf: number;
}

export interface ExtractionConfig {
  errandMaxItems: number;
  sayMaxTerms: number;
  promoteExampleSentence: boolean;
}

export interface NudgeConfig {
  defaultLocalTime: number;
  minRounds: number;
  lookbackDays: number;
  leadMinutes: number;
  earliestLocalTime: number;
  latestLocalTime: number;
}

/**
 * `BAMBOO_TEST_NEW_PER_DAY`: a smaller daily new-card limit for the e2e servers, whose tests and
 * seed are built around a cap they can use up in a few cards. Ignored in production builds.
 */
function testNewPerDay(): number | null {
  if (typeof process === "undefined" || process.env.NODE_ENV === "production") return null;
  const n = Number(process.env.BAMBOO_TEST_NEW_PER_DAY);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export const config = {
  /** ts-fsrs 6 `DefaultScheduler` options (DESIGN §4.3). FSRS-7, the library default model. */
  fsrs: {
    version: "FSRS-7",
    desiredRetention: 0.85,
    maximumInterval: 365,
    enableFuzz: true,
    enableShortTerm: true,
    /**
     * One step since §10 #102: Good on a new card graduates it, Again (and Hard) bring it back in
     * a minute, inside the round. Two steps (["1m", "10m"]) showed every new card twice an
     * evening, about twice the daily cards for the same new words.
     */
    learningSteps: ["1m"],
    relearningSteps: ["10m"],
    /** FSRS-7 may otherwise skip the learning steps above; keep them as designed. */
    allowModelOverride: false,
  },

  /** Household day and rounds (DESIGN §4.3–4.4). */
  day: {
    /** The day starts at 04:00 local: bedtime practice after midnight counts for the evening. */
    startHour: 4,
    defaultTimeZone: "America/Los_Angeles",
  },

  session: {
    roundSize: 10,
    /**
     * New cards a day: 30 since H2 (DESIGN §10 #79), Will's choice from the H2a FSRS estimate
     * (about a 3-week burst through the backlog, then intake-driven). Was 5 (§10 #64), 3 before.
     */
    newPerDay: testNewPerDay() ?? 30,
    /**
     * "Learn N more" (opt-in, once today's new cards are used up): a round may introduce this many
     * new cards beyond `newPerDay`. Each new card adds future reviews, so it's never automatic.
     */
    extraNewBatch: 3,
    /** One new card per this many cards in a round (DESIGN: "roughly one per 3"). */
    newEvery: 3,
    /** Learning cards due within this many minutes count as due now (Anki's "learn ahead"). */
    learnAheadMinutes: 20,
    /** Rough time per card, to decide whether an Again's learning step lands inside the round. */
    secondsPerCard: 15,
    /**
     * Keep going (§4.4, §10 #102): while at least this many phrases are queued (a backlog of more
     * than a day of new cards) and today's `newPerDay` has room, the round's end starts the next
     * round, new cards first, instead of offering "Another round". Below it, steady state.
     */
    keepGoingMinQueue: 30,
  } as SessionConfig,

  /**
   * Ranking (DESIGN §4.6). Rebalanced in the 2026-11 ranking review (DESIGN §10 #64); sentences
   * weigh like frames and aren't penalized for length until they're long (§10 #66).
   */
  rank: {
    kindWeight: { term: 1, sentence: 2 },
    turnWeight: { decode: 2, say: 1, errand: -3, other: -1 },
    heardAs: 1,
    askedAgain: 3,
    usefulnessPivot: 3,
    usefulness: 1.5,
    /** Points per Zipf unit above `frequencyPivot` (the phrase's rarest word, §4.6). */
    frequency: 1.5,
    /** Zipf 3.5 sits between ordinary (奶瓶, 3) and common (冰箱, 4). */
    frequencyPivot: 3.5,
    /** The Zipf difference is clamped to ±this before weighting. */
    frequencyRange: 2,
    /**
     * Baby and feeding words are rarer in subtitles and chat than in Will's home (拍嗝, 辅食), so
     * phrases with these tags don't lose points for rarity (they still gain for being common).
     */
    householdTags: ["feeding", "baby", "toddler"],
    /** Length is free up to `phrase.longChars` (20): only phrases flagged `long` lose points. */
    lengthFreeChars: 20,
    lengthPenalty: 0.2,
    /** `effective_score` loses this much per week since the phrase was last asked about. */
    weeklyDecay: 0.25,
  } as RankConfig,

  /** The frequency signal (DESIGN §4.6, `web/lib/domain/frequency.ts`). */
  frequency: {
    /** A word missing from the bundled list (Zipf < 2) counts as this rare. */
    unknownZipf: 1.5,
  } as FrequencyConfig,

  /**
   * Caps the engine applies to each extract_turn result (DESIGN §4.6 step 1), whatever the
   * prompt says: the model's order decides which items stay. Loosened in H4 (DESIGN §5.5.2,
   * §10 #76) from 1 and 2, which were set for the local model: decks Gemini made from the same
   * conversations showed Bamboo missing real words (PLAN H4 Notes).
   */
  extraction: {
    errandMaxItems: 3,
    sayMaxTerms: 5,
    /**
     * A say turn the model returned without a sentence gets one: the shortest example (with
     * English) of its kept terms, already verbatim-checked (§4.6, §10 #67).
     */
    promoteExampleSentence: true,
  } as ExtractionConfig,

  /** The extract_turn job queue (DESIGN §3.2, §5.3). */
  jobs: {
    leaseMinutes: 10,
    /** A job that fails this many attempts is `failed` (Retry failed on Imports requeues it). */
    maxAttempts: 3,
  },

  /** Imports (DESIGN §2.2, §5.1). */
  imports: {
    /** `turn.reply_text` is cut to this many characters (after the turn key is computed). */
    replyMaxChars: 12_000,
    /** "Next up: …" in an import's summary names this many of its queued phrases. */
    nextUpCount: 3,
    /**
     * Discord's message limit. A summary that would pass it names fewer Next-up phrases (each
     * with its pinyin) rather than dropping pinyin.
     */
    discordMaxChars: 2000,
    /** The Imports page lists this many recent imports. */
    recentCount: 20,
  },

  /** The evening reminder in `#bamboo` (DESIGN §4.9). Times are local minutes after midnight. */
  nudge: {
    /** Until there's enough history: 21:00. */
    defaultLocalTime: 21 * 60,
    /** The adaptive time needs at least this many practice days in the lookback window. */
    minRounds: 5,
    lookbackDays: 14,
    /** Remind this long before the median start time. */
    leadMinutes: 15,
    earliestLocalTime: 18 * 60,
    latestLocalTime: 23 * 60,
  } as NudgeConfig,

  /** The Stats page (DESIGN §7). */
  stats: {
    weeks: 4,
    /** PRD §6 targets, shown next to each measure. */
    habitDaysPerWeek: 5,
    retentionTarget: 0.8,
    notUsefulMax: 0.15,
    extractionDropMax: 0.05,
  },

  /** Telemetry retention (DESIGN §3.2 cron). */
  events: {
    retainDays: 180,
  },

  /** The Mac worker heartbeats every 10 min; Today calls it offline after this much silence. */
  worker: {
    offlineAfterMinutes: 25,
  },

  phrase: {
    /** 4 since extract_turn.v9: a tagged term shows each way it changes (§10 #120). */
    maxExamples: 4,
    /** Flag `long` above this many key characters. */
    longChars: 20,
    /** Phrases' live search waits this long after the last keystroke (DESIGN §6). */
    searchDebounceMs: 250,
    /**
     * An example with a run of at least this many Latin letters, one of them lowercase, spells a
     * word in romanization or English (“qincai”, dòujiǎo, “(beef)”) and isn't kept or shown; letter words in caps
     * (A菜, B超, AA制, KTV) stay (§4.6 step 3).
     */
    romanizedMinLetters: 2,
    /**
     * Two examples are near-duplicates (one rewords the other) when one contains the other, or,
     * leaving out the term, this share of the shorter one's character pairs is also in the longer
     * one; the shorter is kept (§4.6 step 3, §10 #103). Rewordings of one question share about
     * 40% of their pairs; examples that use the word differently share few.
     */
    exampleOverlapMax: 0.35,
    /** ... compared that way only with at least this many pairs besides the term. */
    exampleOverlapMinPairs: 4,
    /**
     * extract_turn.v7 writes a term's examples (§10 #103). One not found in the turn is kept only
     * from a model whose name starts with this (Gemini, not the Ollama fallback) ...
     */
    writtenExamplesModelPrefix: "gemini",
    /** ... and only up to this many key characters: a short, everyday sentence. */
    writtenExampleMaxChars: 18,
  },

  /**
   * A term's usage tags (extract_turn.v9, §4.6 step 3b, §10 #120): a tag is kept only when one of
   * the term's examples shows it, by these markers.
   */
  usage: {
    /** A separable term split apart has 1 to this many characters between its halves (下大雨). */
    maxSplitGap: 4,
    /** `complement`: one of these inside the term (吃不完, 吃得完). */
    complementMarkers: ["得", "不"],
    /** `adjective`: an example with one of these (比 to compare, 得 to intensify). */
    adjectiveMarkers: ["比", "得"],
    /** `needs-preposition`: one of these before the term (跟他结婚). */
    prepositions: ["跟", "给", "向", "对"],
    /** `soften`: one of these after the term starts (等一下), or the verb doubled (看看). */
    softeners: ["一下"],
    /** Examples shown on the card back before the rest fold under "+N more" (§6). */
    shownExamples: 2,
  },

  /** The review screen (DESIGN §6 *Review*). */
  review: {
    /** A grade that fails to save is retried this many times (backoff doubling from saveRetryMs). */
    saveRetries: 3,
    saveRetryMs: 1000,
    /**
     * The next card shows as soon as a grade is tapped; taps on it within this long don't reveal
     * it (a double tap on Good would otherwise show the next answer).
     */
    revealGuardMs: 400,
  },

  /** Stale pages and client error reports (DESIGN §6 *Saving*, §8.5). */
  client: {
    /** Reload at most once per this long for a newer deploy, so a mismatch can't loop. */
    reloadGuardMs: 60_000,
    /** `/api/client-log` lines per server instance per minute; the rest are dropped. */
    logPerMinute: 30,
  },

  /** Device TTS (DESIGN §6 *Audio*). */
  audio: {
    lang: "zh-CN",
    rate: 0.9,
    /**
     * Slow replay. iOS (WebKit → AVSpeechSynthesizer) compresses the rate range, so 0.6 sounded
     * almost like 0.9 there, and 0.45 was better but still not slow enough (DESIGN §6 *Audio*).
     */
    slowRate: 0.3,
    /** Voices whose names contain these sound best on iOS. */
    preferredVoiceHints: ["Enhanced", "Premium", "Tingting", "Ting-Ting"],
    /**
     * Neural TTS (DESIGN §6.1, T1's choices): Azure AI Speech speaks SSML pinned to the card's
     * displayed pinyin. Off without `AZURE_SPEECH_KEY`/`AZURE_SPEECH_REGION`; Web Speech is the
     * fallback either way.
     */
    neural: {
      /**
       * Xiaoxiao since §10 #121. T1's ear pick was Xiaoyi, which drops the -ng of a lone 4th-tone
       * -eng syllable (秤 cheng4 sounded like che4).
       */
      voice: "zh-CN-XiaoxiaoNeural",
      /** What T1's listening clips used. */
      outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      /** Slow replay: `playbackRate` on the normal clip (T1: indistinguishable from SSML -30%). */
      slowRate: 0.7,
      /** The slot `…` becomes this pause. */
      breakMs: 300,
      /** Client: no audio within this long → Web Speech. */
      timeoutMs: 3000,
      /** Client: after a failure, use Web Speech straight away for this long (airplane mode). */
      failCooldownMs: 60_000,
      /** Server: one Azure request's timeout. No retries in the request path. */
      requestTimeoutMs: 8000,
      /** Warming: one request per this long (T1: F0 had no 429 at 3.2 s, an unpaced burst did). */
      paceMs: 3200,
      /** Warming: wait this long after a 429, then try that clip again… */
      throttleWaitMs: 15_000,
      /** …at most this many times. */
      throttleRetries: 2,
      /** Warming stops after this long; the rest are made when first played. */
      warmBudgetMs: 50_000,
      /** The daily cron deletes clips not played for this long. */
      retainDays: 90,
      /**
       * TTS health (§6.1, §10 #118): when recent `tts_synth` events mean neural audio is broken,
       * the engine queues one Discord alert, and one more on recovery.
       */
      health: {
        /** One of these after the last ok is broken at once: the key or region is wrong. */
        authStatuses: [401, 403],
        /** Throttling (429) and no answer (0, a timeout) neither count nor reset the run. */
        transientStatuses: [0, 429],
        /** This many other failures in a row, with no ok since, are broken too. */
        consecutiveFailures: 5,
        /** Events older than this are never read (a first check after deploy, a long gap). */
        lookbackHours: 48,
        /** At most this many newest events are read per check. */
        maxEvents: 1000,
      },
    },
  },
} as const;

export type Config = typeof config;

/** `HOUSEHOLD_TZ`, defaulting to America/Los_Angeles. */
export function householdTimeZone(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env.HOUSEHOLD_TZ || config.day.defaultTimeZone;
}
