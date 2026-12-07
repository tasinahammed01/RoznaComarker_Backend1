# Similarity Reporting: deployment and operation

Teacher-only "Match Overview" for essays: an overall similarity percentage, numbered sources with their own percentages, highlighted
passages, and exclude/restore. Students and guests never see a report, a source or a provider name.

## What it compares

- **Internal (always, no third party):** other marked essays in Rubrilo, by hashes of 5-word sequences (no text is stored in the index).
  Never the essay itself, or the same student's (or guest email's) essay for the same assignment. Words of the assignment brief, of its
  active reference files, inside quotes (`SIMILARITY_EXCLUDE_QUOTES`, default on), and phrasing found in 30% or more of the assignment's
  essays (with at least 5 essays) never count. A match needs `SIMILARITY_MIN_MATCH_WORDS` (8) words in a row.
- **External (optional):** an internet/repository search by the provider in `SIMILARITY_PROVIDER`, only for essays that carry the
  notice (`essay-similarity-2026-11`) or that the teacher uploaded and confirms permission for. Words inside quotes and the teacher's
  material (brief, reference files) never count here either; phrasing common to the assignment's essays **does** count (several students
  copying the same web page is still reported). A source whose matched words were all removed by those exclusions shows why instead of
  "Found but not compared": "Matched text excluded: inside quotation marks" or "... from the assignment material".

The overall percentage is always computed by Rubrilo: the union of matched words of the sources that are not excluded, divided by the
essay's words. Provider percentages are never used.

Who sees what for an internal match: a submission in the teacher's own class shows "Another submission in Rubrilo", its matched passages
and an Open link; any other submission shows only that label and its percentage.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `SIMILARITY_ENABLED` | off | `true` turns everything on (routes, worker, indexing). Off: every route answers 404. |
| `SIMILARITY_PROVIDER` | `none` | `copyscape`, `copyleaks`, `stub` (local QA only) or `none` (internal only). |
| `SIMILARITY_DAILY_CHECKS_PER_TEACHER` | 20 | Checks per teacher per UTC day. |
| `SIMILARITY_CHECKS_PER_SUBMISSION` | 3 | Checks per essay (a retry of a failed external check does not count). |
| `SIMILARITY_MAX_WORDS` | 2500 | Longer essays cannot be checked. |
| `SIMILARITY_DAILY_SPEND_USD` | 5 | Global stop on the estimated provider spend per UTC day; past it the external check is skipped. |
| `SIMILARITY_MIN_MATCH_WORDS` | 8 | Shortest match. |
| `SIMILARITY_EXCLUDE_QUOTES` | true | Quoted text never counts. |
| `SIMILARITY_INTERNAL_SCOPE` | `all` | `all`, `institution` or `own` (the teacher's own classes). |
| `SIMILARITY_COMMON_SHARE_PERCENT`, `SIMILARITY_COMMON_MIN_ESSAYS` | 30, 5 | Common phrasing rule. |
| `SIMILARITY_PROVIDER_TIMEOUT_MS` | 30000 | Per provider request. |
| `SIMILARITY_PROVIDER_DEADLINE_MINUTES` | 60 | An asynchronous check waits this long, asks for the webhook again once, then is marked expired (the internal result stays). |
| `COPYSCAPE_USERNAME`, `COPYSCAPE_API_KEY` | none | Copyscape Premium API. |
| `COPYSCAPE_TEST_MODE` | false | `true`: free test searches (x=1) of Copyscape's example text, never of the essay. Only with `NODE_ENV` `development` or `test`. |
| `SIMILARITY_FULL_COMPARISONS` | 10 | Copyscape `c`: how many results get their matched text (needed for highlights). |
| `COPYLEAKS_EMAIL`, `COPYLEAKS_API_KEY` | none | Copyleaks API account. |
| `COPYLEAKS_SANDBOX` | false | `true`: Copyleaks sandbox (mock results, no credits). Only with `NODE_ENV` `development` or `test`. |
| `SIMILARITY_COPYLEAKS_USD_PER_CREDIT` | none | Your plan's price per credit (1 credit = 250 words). Copyleaks does not run without it. |
| `SIMILARITY_COPYLEAKS_RETENTION_HOURS` | 24 | Copyleaks keeps a scan this long (we also delete it after its export). |
| `SIMILARITY_COPYLEAKS_MONTHLY_CREDITS` | 90 | The app's own stop on Copyleaks credits per UTC calendar month; past it the internet check is skipped (`monthly_credits_reached`). |
| `SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK` | 4 | An essay that needs more credits (more than 4 x 250 = 1,000 words) gets no internet check (`too_long_for_internet`). |
| `SIMILARITY_WEBHOOK_BASE_URL` | none | Public HTTPS base of this API, e.g. `https://api.example.com` (Copyleaks only). |
| `SIMILARITY_WEBHOOK_SECRET` | none | 32+ random characters (Copyleaks only). |
| `SIMILARITY_WEBHOOK_BODY_LIMIT` | 10mb | JSON limit of the webhook routes (export files can be large). |

Invalid values are ignored (the default is used) and reported by variable name only.

**Test modes never run in production.** `COPYSCAPE_TEST_MODE`, `COPYLEAKS_SANDBOX` and `SIMILARITY_PROVIDER=stub` do not check the essay.
They work only when `NODE_ENV` is exactly `development` or `test`. Anywhere else (also when `NODE_ENV` is missing) nothing is sent, no real
check is made in its place, reports say "Compared with other essays in Rubrilo only", and the start log has
`similarity_test_mode_blocked` with the name of the setting. Remove that setting and restart.

## Steps to turn it on (production)

1. `npm run migrate:similarity-indexes` (production runs with autoIndex off; idempotent).
2. Optional: index existing marked essays for the internal comparison:
   `node scripts/backfillSimilarityFingerprints.js --dry-run`, then without `--dry-run` (add `--limit=N` to go in batches). Counts only.
3. Set `SIMILARITY_ENABLED=true` and the provider settings, then restart (PM2). With `SIMILARITY_PROVIDER=none` only the internal
   comparison runs.
4. Frontend: deployed with the backend; the panel and the notice appear only when the API answers (404 while off).

Rollback: `SIMILARITY_ENABLED=false` and restart. Data stays in `similarityreports`, `similarityfingerprints`, `similarityusages`.

## Copyscape

Synchronous: one POST per check (`o=csearch`, `f=json`, `c=SIMILARITY_FULL_COMPARISONS`, a hard spend limit `l` of the estimate + 2 cents).
Price: 3 cents for the first 200 words, 1 cent per extra 100 words or part. Copyscape returns no positions: the matched text (`textmatched`)
is located on the essay. Results without a full comparison are listed as "Found but not compared" (no highlight, no percentage).
Not documented by Copyscape: text length limits, whether `c` costs extra, data retention, rate limits. Get a written answer on retention
before real use.

**Cost trial (your own key, at most $0.10):**

    SIMILARITY_TRIAL=call-copyscape node scripts/similarityCostTrial.js --max-usd 0.10

It sends only a synthetic 200-word text and prints counts, field names and dollar amounts: a free test-mode call, the balance, one
check with `c=0`, the same with `c=5`, and the balance again (about 6 cents). Send me the printed lines.

## Proving that Copyscape checks the internet

`scripts/similarityCopyscapeProof.js` makes **one paid check** of a text you provide, through the app's own code, and prints the request
(without the username and key), the reply's fields, each result's URL and words, what our app kept or dropped and why, and the cost.
**Never use student work**: only text from a public web page, or your own.

    node scripts/similarityCopyscapeProof.js --file /tmp/page.txt --source-url https://example.com/page --max-usd 0.10 --dry-run
    node scripts/similarityCopyscapeProof.js --file /tmp/page.txt --source-url https://example.com/page --max-usd 0.10

The first line sends nothing. The second asks you to type a phrase first, works only in a terminal, and sends one request. If it refuses, it
says why. Use 350 to 450 words in a row (about $0.05) from a public, long-standing English page with normal HTML text, no quotation marks or
inch marks. Use the page only if Google finds two of its sentences searched in quotes. Not the Declaration of Independence (Copyscape's
example text). In the Copyscape account, check "Ignore sites" (always applied), the spend limit and the credit first.

| Conclusion | Meaning |
|---|---|
| `WORKED` | Copyscape found pages and our app counted at least one. |
| `COPYSCAPE FOUND NOTHING` | A valid count of 0, no results, the expected words, and a cost. Try another page and check the account. |
| `COPYSCAPE FOUND IT, BUT OUR APP DROPPED IT` | Results, none counted. Each has its reason: `PAGE_NOT_READ` and `NO_FULL_COMPARISON` (Copyscape gave no full matched text), `TEXT_NOT_FOUND_IN_ESSAY`, `TOO_SHORT`, `ONLY_IN_QUOTES` (our rules). |
| `THE CALL NEVER HAPPENED` | Nothing was sent: a setting, the file, the amount or the confirmation (see "Why"). |
| `CAN'T TELL` | The reply was not valid in every part (see "Why"). It proves nothing, and the request may have been charged. |

The script uses the settings of this shell and `backend/.env`. The running server can have others (PM2, or no restart after a change), and the
script does not cover the upload, the reading of the file, the notice, the daily and per-essay limits, or the rules that need the assignment
or other essays. To see what the live app did, run a check in the app with a test student and your own copy of a public text, then
`node scripts/similarityReportDiagnose.js --submission <id>`: `externalState` `completed`, `queryWords` close to `wordsAtCheck`, `costUsd` above
0, and `percent.external`. The script's cost is not part of the app's daily total.

## Copyleaks (built from the documentation; NOT verified against the live service)

Asynchronous, webhooks only (Copyleaks has no polling endpoint for results). Flow: login (token cached 48 h; login is limited to 12 per
15 minutes) -> `PUT /v3/scans/submit/file/{scanId}` (text as base64, internet only, never the Shared Data Hub, quotes excluded, minimum
words) -> `completed` webhook -> one export of the results and the crawled text -> Copyleaks uploads them to our webhook routes ->
export-completed webhook -> the report is completed and the scan deleted (`PATCH /v3.1/scans/delete`, purge).

What it needs before it can run:

- A **public HTTPS endpoint** reaching this API: `SIMILARITY_WEBHOOK_BASE_URL` + `/api/similarity/webhooks/copyleaks/...`.
  Nginx (backend vhost, before `location /`; the same block is in `deploy/nginx/rozna-comarker.conf.example`): bodies up to 10 MB, the
  same proxy settings as `location /`. The route itself parses JSON up to `SIMILARITY_WEBHOOK_BODY_LIMIT` (10mb).

      location /api/similarity/webhooks/ {
          client_max_body_size 10m;
          proxy_pass http://127.0.0.1:5000;
          proxy_http_version 1.1;
          proxy_set_header Host $host;
          proxy_set_header X-Real-IP $remote_addr;
          proxy_set_header X-Forwarded-For $remote_addr;
          proxy_set_header X-Forwarded-Proto $scheme;
          proxy_set_header X-Forwarded-Host $host;
          proxy_set_header Upgrade $http_upgrade;
          proxy_set_header Connection $connection_upgrade;
          proxy_connect_timeout 10s;
          proxy_send_timeout 300s;
          proxy_read_timeout 300s;
      }

- A **shared secret** `SIMILARITY_WEBHOOK_SECRET` (32+ characters). Every callback must carry it in `X-Similarity-Webhook-Secret`
  (we set it on the status webhook, every export upload and the export-completed webhook); status events must also carry the signed
  `developerPayload` (HMAC of the scan id). Anything else gets 404. Optional extra hardening: Copyleaks client certificates or, on
  Enterprise, its static IP list in the firewall.
- `SIMILARITY_COPYLEAKS_USD_PER_CREDIT` from your plan.

Until all of these are set, the provider reports "not configured" and the webhook routes answer 404. While a provider is selected but not
set up, students and guests see no percentage (it would cover Rubrilo only); the teacher still sees it.

### How a Copyleaks check behaves

- **Privacy:** every submit says explicitly `scanning.copyleaksDb: { includeMySubmissions: false, includeOthersSubmissions: false }` and
  `indexing.copyleaksDb: false`: the essay is never compared with, or added to, the Shared Data Hub. If the account refuses that (error 46
  `no_repos_or_db_to_index`), the check fails with that code.
- **One scan id per check,** kept across retries: a submit that timed out and is sent again is never scanned (or charged) twice.
- **The scan is deleted** at Copyleaks (purge) at every end: export done, error, no results, retries used up, expired.
- **Partial results:** when part of the export did not arrive, the report completes with what did; the teacher sees `partial_results`, the
  student sees no percentage. The crawled text (Copyleaks' copy of the essay, which every position points into) never arriving, or
  arriving without a word, counts the same: no source is compared, and diagnose shows `provider.crawled` `missing` or `empty` (hint
  `CRAWLED_TEXT_EMPTY` for empty).
- **Out of credits** (`insufficient_credits`, `no_credits`, `institution_subscription_expired`, `msg_team_error`): the check shows
  `out_of_credits` and Copyleaks is paused until the next UTC day. **Sign-in refused:** `service_unavailable`, paused 15 minutes. The pause
  is stored in the database (`similarityusages`, scope `pause:copyleaks`), so a PM2 restart does not clear it: lift it with the limits
  script below once credits are bought.
- **Credits:** a check reserves `ceil(words / 250)` credits (at least 1) in this UTC month's counter before it is sent, and the counter is
  settled to the credits Copyleaks reports for the scan; nothing charged, nothing counted. The counter is the app's safety stop by UTC
  calendar month: the Copyleaks billing month may start on another day, and **the balance at Copyleaks is the source of truth**.
- **Unchanged essay checked again:** the same submission's own last full internet result is reused (no scan, no credit; reason
  `reused_unchanged_text`) when the text is unchanged, the provider is the same and it was not a sandbox result. Never another
  submission's result, even with identical text. A retry always scans again. Each completed internet check stores the internet-result
  version (`providerAudit.resultVersion`, now 2: common phrasing no longer excludes internet matches). A Copyleaks result with no
  version or an older one **and** at least one source found but not compared is not reused: the next check scans again (one normal
  check: the per-check maximum, the monthly credit stop and the daily spend stop apply; if a stop is reached the internet part is
  skipped with that reason). Every other stored result (all sources compared, no internet source, Copyscape) is reused as before.
  Diagnose shows the stored version as `provider.resultVersion` (a number, or `null` for checks made before it).
- **Short matches:** Copyleaks positions on the essay are joined across up to 2 words Copyleaks did not mark to decide whether a match
  reaches `SIMILARITY_MIN_MATCH_WORDS` (counting only marked words); the gap words are never highlighted or counted.

### Tools (read only unless stated)

    node scripts/similarityReportDiagnose.js --submission <id>    one report: state, reason, provider, test mode, partial, credits, hints
    node scripts/similarityReportDiagnose.js --copyleaks-balance  the Copyleaks account's credit balance, the number only
    node scripts/similarityCopyleaksLimits.js                     the pause, this month's counter and the two limits
    node scripts/similarityCopyleaksLimits.js --lift-pause        removes the pause (asks you to type: lift pause)
    node scripts/similarityCopyleaksLimits.js --set-credits <n>   sets this month's counter (asks you to type: set credits <n>)

`--copyleaks-balance` is limited by Copyleaks to 10 calls per 15 minutes. Diagnose lists the **names** of missing Copyleaks settings
(`environment.missingSettings`), never their values. Its `locate.passagesKept` / `locate.passagesDropped` count the Copyleaks passages
inside and outside the crawled text (checks run before these counters existed show `null`). Then, by stage: `passagesDirect` /
`passagesSearched` (the crawled text is ours, or the passages were searched for), `wordsMarked` (summed over sources), `wordsBlocked` and why
(`blockedQuote`, `blockedBrief` = the teacher's instructions and reference files; `blockedCommon` stays 0, as common phrasing no longer
excludes internet matches),
then `runsBelowMin` / `runsLocated`. `exclusions` works the exclusions out now for the essay (counts only): `quoteWords`, `briefWords`,
`commonWords`, `anyWords`, `otherEssaysInAssignment`, `commonApplies` (the task has 5 or more essays). Every marked word blocked
(`wordsBlocked` = `wordsMarked`, no run) means the matches were excluded, not lost. `perSource[].notComparedReason` (`excluded_quotes`,
`excluded_assignment_material`), `sources.webExcludedMatches` and the hint `MATCHES_EXCLUDED` say which sources that happened to.

**Temporary export shape log (`SIMILARITY_COPYLEAKS_SHAPE_LOG=true`, off by default; to be removed).** Each Copyleaks export upload and
the export-completed webhook write one warning line, event `similarity.copyleaks.export_shape`: the shape of what arrived (every text as
`{ type, length }`, numbers as they are), how many times each upload arrived, whether the crawled text was there, and at completion how each
passage falls on the crawled text. No essay text, matched text, title, URL, secret or key. Turn it on for one check, then off again
(`pm2 restart <app> --update-env` after each change).

**Copyleaks sandbox check (once the webhook is public; on a development server, `NODE_ENV=development`):** set `COPYLEAKS_SANDBOX=true`, `SIMILARITY_PROVIDER=copyleaks`, run one check on a
synthetic essay, and confirm the report completes. Sandbox results are mock data; then one real check on a synthetic essay to confirm
credits and highlights. Repositories (Private Cloud Hubs, paid) and the Shared Data Hub are not used; both would store student essays at
Copyleaks and need a separate consent decision.

## Privacy

- Notice shown on the essay upload page (students and guests) while the feature is on; its version is stored on the submission. Essays
  submitted before it (no notice) get the internal comparison only. A teacher upload needs the teacher's confirmation for the external check.
- The report records which checks sent the essay out (`checks[].permitted`, provider audit). Provider names, scan ids and costs stay in a
  teacher-only audit block; the PDF never names the provider.
- The internal index holds hashes only. Another teacher's essay never shows its text, id, student or teacher.

## Caps and costs per check (estimates)

Copyscape: 300 words 4 cents, 500 words 6 cents, 1,000 words 11 cents. Copyleaks: 1 credit per 250 words at your plan's price. The daily
caps bound one teacher to `SIMILARITY_DAILY_CHECKS_PER_TEACHER` checks; the global stop bounds everyone together. For Copyleaks the
monthly stop (`SIMILARITY_COPYLEAKS_MONTHLY_CREDITS`) and the per-check maximum (`SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK`) apply too.
