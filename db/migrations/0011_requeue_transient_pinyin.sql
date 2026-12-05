-- DESIGN §10 #116: pinyin jobs that died only because Gemini was unavailable (503, timeout,
-- network, rate limit, daily quota) get their attempts back. Data only, expand-safe and idempotent
-- (it matches `failed` rows only, and they become `queued`); schema untouched. `invalid_result`,
-- a refusal and the rest stay failed. Logs `pinyin_jobs_requeued {count}` when it requeued any.
-- No `HAVING` without `GROUP BY`: Turso's server parser rejects it (it failed the prod build).
INSERT OR IGNORE INTO `event` (`id`, `type`, `data`, `at`)
SELECT
	'requeue-transient-pinyin-0011',
	'pinyin_jobs_requeued',
	json_object('count', n),
	CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
FROM (
	SELECT count(*) AS n
	FROM `pinyin_job`
	WHERE `status` = 'failed'
		AND (`error` LIKE 'gemini: HTTP 5%' OR `error` LIKE 'gemini: timed out%'
			OR `error` LIKE 'gemini: network error%' OR `error` LIKE 'gemini: still rate limited%'
			OR `error` LIKE 'gemini: daily quota used up%' OR `error` = 'gemini unavailable')
)
WHERE n > 0;
--> statement-breakpoint
UPDATE `pinyin_job`
SET `status` = 'queued', `attempt` = 0, `finished_at` = NULL, `lease_expires_at` = NULL
WHERE `status` = 'failed'
	AND (`error` LIKE 'gemini: HTTP 5%' OR `error` LIKE 'gemini: timed out%'
		OR `error` LIKE 'gemini: network error%' OR `error` LIKE 'gemini: still rate limited%'
		OR `error` LIKE 'gemini: daily quota used up%' OR `error` = 'gemini unavailable');
