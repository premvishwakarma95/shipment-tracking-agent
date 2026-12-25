# MDR Agent 3 — Engineering Brief

This is the authoritative, kept-in-sync doc for this repo — if something
here disagrees with the code, the code is what shipped; fix this file.

## Architecture in one paragraph

**Reactive, per-request. No dispatch engine, no cron loop, no cadence
logic.** MDR decides who to call, why, and when, and sends one contact +
one call's worth of instructions per HTTP request. This service's entire
job is: accept that request, place the call via Vapi, and — once Vapi's
`end-of-call-report` webhook arrives, minutes later — send the matching
event to MDR's webhook. It never decides the next contact, never retries
on its own, and never maintains its own cross-call history store: MDR
supplies `previous_summary`/`open_issue` (plus a `questions[]` list of
what it specifically wants answered) per shipment on every request
instead. **Do not add a scheduler/dispatcher back in** — there is nothing
left for this service to decide.

**CHANGED 2026-09-28 — multiple shipments per call.** MDR used to send
exactly one shipment per request; it now sends `shipments[]` (an array,
sometimes still length 1), so one phone call can cover several shipments
for the same contact in one conversation. `call_type` is still sent
(currently always `"SHIPMENT_GROUP"`) but is explicitly MDR-internal and
"may change" — it is stored/echoed back but never validated or branched
on. See "Multi-shipment calls" below for what this changed.

## Request lifecycle

Confirmed by MDR's "MDR Agent 3 – Voice API Integration Guide" — this is a
real contract now, not a placeholder guess (see
`docs/requirements-tracker.md` for what's still open within it).

1. `POST /mdr/call-requests` (`src/server/mdrCallRequest.ts`) — raw-captures
   the payload, validates loosely, creates a `CallRequest`, places the
   outbound call via `src/vapi/calls.ts`, responds `202
   {success: true, mdr_call_id, voice_call_id, status: "QUEUED"}`
   immediately.
2. Vapi calls the contact, runs the conversation per
   `src/assistant/prompt.ts`, calling one of the 4 tools in
   `src/assistant/tools.ts` if a special-case outcome comes up. The fixed
   opening (`FIRST_MESSAGE`) already includes asking permission to
   continue ("...May I ask you a few questions about the shipment?") —
   don't rely on a system-prompt instruction like "then continue in the
   same turn" to add scripted follow-up content after the static first
   message. A voice model is only invoked again once the CALLER says
   something; there is no second "assistant turn" to generate that content
   into if they stay silent. Confirmed empirically 2026-09-23
   (TEST-INTRO-001): an LLM-instruction-based version of this fix did
   nothing, the model just waited silently exactly like before. Bake
   guaranteed-to-be-spoken content into the static message itself instead.
3. `POST /vapi/tool-calls` (`src/server/index.ts` → `webhookHandlers.ts`)
   receives both Vapi's `tool-calls` events (writes `tool_flags` on the
   `CallRequest`) and its `end-of-call-report` (`classifyEventType` picks
   one of MDR's confirmed `event_type` values, `buildWebhookEvent` shapes
   the matching payload, `src/mdr/api.ts` sends it to MDR's webhook).

**Important: the MDR webhook is event-shaped, not one universal envelope.**
`NO_ANSWER`/`VOICEMAIL`/`BUSY`/`CALL_FAILED` are minimal
(`{event_type, mdr_call_id, voice_call_id}`), `CALL_DROPPED`/`CALL_HANG`
carry a `shipments[]` array of partial per-shipment results plus
`recording_url`/`transcript` (added 2026-10-12 at MDR's request),
`CALLBACK_REQUESTED` carries `callback_after_minutes`, `WRONG_CONTACT`
carries `referred_contact`, and `CALL_COMPLETED` carries a `shipments[]`
array of full per-shipment results (one entry per shipment MDR sent on the
request — see "Multi-shipment calls" below). See `src/mdr/types.ts`'s
`VoiceWebhookEvent` discriminated union — don't collapse these back into
one shape with a status field, that's the old (wrong) design. The whole
event (`event_type`, `mdr_call_id`, `voice_call_id`) is still call-level,
not per-shipment — confirmed by the user 2026-09-28.

See `docs/call-flow.md` for the diagram.

## Env vars

See `.env.example` — every non-obvious one has a comment explaining why it
exists. `MDR_API_BASE_URL`/`MDR_API_AUTH_TOKEN` are now live, confirmed
directly by the MDR team 2026-09-16 (`https://staging.mydrayrate.com` +
`/api/voice/check-call-completed`, endpoint path hardcoded as a constant in
`src/mdr/api.ts`; Bearer token auth). Both local `.env` and the staging
server's `.env` have the real values — this is no longer a placeholder, and
`CALL_COMPLETED`/etc. events now actually reach MDR's real system.

## Data model

Only two Mongo collections:

- `CallRequest` (`src/db/models/CallRequest.ts`) — intentionally thin. It
  exists only to bridge the gap between "we told Vapi to dial" and "Vapi's
  webhooks tell us what happened." It is NOT a history store — don't add
  cross-call queries against it the way the reference project's
  `callMemory.ts` did; MDR already sends `previous_summary`/`open_issue`
  per request. `lifecycle_status` (internal bookkeeping: have we heard back
  from Vapi yet?) and `event_type` (MDR-facing outcome: what happened on
  the call?) are deliberately separate fields — don't collapse them.
  `control_url` is Vapi's Live Call Control URL for this specific call,
  captured once at creation time (`call.monitor.controlUrl`) — used by
  `src/vapi/callControl.ts` to inject a message/hangup mid-call server-side
  (see "Wrong number vs. wrong contact" below). Per-call, not reusable
  across calls.
- `RawCapture` — unconditional, unparsed capture of every inbound payload
  (both MDR call requests and Vapi webhooks), written before any parsing.
  Audit safety net for payload shapes that aren't fully locked down yet.
  Never cleared by `npm run db:reset`.

## Tool calls vs. post-call extraction

In-call Vapi tools (`src/assistant/tools.ts`) exist ONLY for discrete,
call-level, flow-altering outcomes (wrong contact, callback requested,
email requested, human escalation) — never for data fields, and never
scoped to one shipment (tools.ts's hard rule: never accept an internal ID,
like a shipment_id, as an LLM-supplied tool parameter — the LLM can't be
trusted to get it right). Every field in each shipment's result object
(`src/mdr/types.ts`'s `CommonCallResult`, one per shipment) comes from
Vapi's post-call structured-data extraction (`src/assistant/resultSchema.ts`),
evaluated once per call against the full transcript, returning a
`shipments[]` array — one entry per shipment discussed, attributed by
`shipment_id` — with an explicit "null if unconfirmed, never infer, never
blend across shipments" instruction. If you're tempted to add a tool
parameter for a data value, don't — see the "Tool usage rules" section of
`prompt.ts` for why that breaks the never-fabricate requirement.

**CHANGED 2026-09-28 — `human_escalation_required`/`escalation_reason` are
now sourced from the extraction pass ONLY**, not OR'd with the mid-call
tool flag the way the old single-shipment code did. The `flagHumanEscalation`
tool is call-level and can't say which shipment it's about, so OR'ing it
into every shipment's result would falsely mark every shipment on a call
as escalated when only one actually had an issue. `tool_flags.human_escalation_required`
is still recorded on `CallRequest` for internal visibility/audit, just not
merged into the MDR-facing per-shipment result. See
`buildCommonResult` in `webhookHandlers.ts`. The exact escalation trigger
list is confirmed by MDR (see `docs/business-requirements.md`) and
duplicated in both `prompt.ts` and `resultSchema.ts`'s extraction prompt —
keep those two lists in sync if MDR ever revises it.

## CALL_DROPPED vs CALL_HANG

Added 2026-09-24 per MDR's request — splits what used to be one
`CALL_DROPPED` bucket into two event types, confirmed with the user:

- **`CALL_DROPPED`** — Vapi explicitly told us the connection itself
  failed (currently only `phone-call-provider-closed-websocket` in
  `ENDED_REASON_MAP`, `src/server/callOutcome.ts`). A genuine technical
  failure, not an inference.
- **`CALL_HANG`** — everything else that used to be `CALL_DROPPED`:
  `silence-timed-out` (we gave up waiting), an empty transcript (customer
  never spoke, then disconnected), and an abrupt mid-call
  `customer-ended-call` cutoff with `call_ended_abruptly: true`. Same
  payload shape as `CALL_DROPPED` (`shipments[]`/`call_summary`) —
  `buildWebhookEvent` in `webhookHandlers.ts` handles both with the same
  case block, only `event_type` differs.

**Known, accepted limitation:** Vapi gives the identical `endedReason`
string (`"customer-ended-call"`) whether a call ended normally, the line
technically dropped mid-conversation, or the customer hung up on purpose
— there is no reliable signal to tell "technical" apart from
"intentional" once conversation had already started. The default for
that ambiguous case is `CALL_HANG`; `CALL_DROPPED` is reserved for
endedReasons Vapi explicitly attributes to a connection/technical
failure. This means some genuine network drops that happen to look like
a clean hangup to Vapi will be misclassified as `CALL_HANG` — a real
accuracy ceiling given what Vapi actually reports, not a bug to chase
further without a better signal from Vapi.

Don't reclassify which `endedReason`/inference maps to which of the two
without the same kind of explicit MDR/user confirmation this split
required — it's not an obvious default either direction.

## Multi-shipment calls (SHIPMENT_GROUP)

CHANGED 2026-09-28, confirmed directly by the user. MDR moved from sending
one shipment per call request to `shipments[]` (an array, sometimes still
length 1) — one phone call can now cover several shipments for the same
contact, worked through one at a time. This retired the old
`CONTACT_UPDATE_REQUEST` call type (see below) and the old per-shipment
`call_type` question-set selection (see below) — both folded into the
general shape.

- **Inbound**: `mdr/types.ts`'s `CallRequestPayload.shipments: ShipmentInput[]`
  — each entry carries its own `status` (free text), `questions[]`,
  `previous_summary`, `open_issue`. These used to be call-level fields;
  they're per-shipment now. `CallRequest.shipments` (the Mongo field) is
  `Schema.Types.Mixed[]`, permissive on purpose — same philosophy as the
  old singular `shipment` field, don't lock it to a strict sub-schema.
- **Question-set selection moved from `call_type` to each shipment's
  `status`.** `call_type` (currently always `"SHIPMENT_GROUP"`) is
  explicitly MDR-internal and "may change" per MDR — it's stored/echoed
  back but never validated or branched on. Instead,
  `src/server/callVariables.ts`'s `resolveStatusKey` normalizes each
  shipment's `status` (uppercase, non-alphanumerics → underscore) and
  matches it directly against `prompt.ts`'s `STATUS_QUESTIONS` keys
  (renamed from `CALL_TYPE_QUESTIONS`) — e.g. `"OUT_FOR_DELIVERY"` matches
  exactly, and `"Out for Delivery"` normalizes to the same key. UPDATED
  2026-09-28: MDR is moving to sending `status` as this exact
  uppercase-with-underscore value (user is informing MDR); the old
  substring keyword matching (`STATUS_KEYWORD_MAP`) is kept only as a
  secondary fallback for wording that doesn't normalize cleanly. Falls
  back to `DEFAULT_STATUS_QUESTIONS` with a console warning if nothing
  matches either way. Question CONTENT was also updated 2026-09-28 with
  MDR's revised (shorter) lists for OUT_FOR_DELIVERY/PICKUP_TODAY/
  DISPATCHED/IN_TRANSIT — a couple of previously-confirmed behavioral
  nuances not restated in MDR's new lists (PICKUP_TODAY's "ask first if
  already picked up" branch, IN_TRANSIT's issue_type categorization) were
  deliberately RETAINED rather than dropped; flag to MDR if they intend
  those gone. `STATUS_QUESTIONS` also gained a `CONTACT_UPDATE_REQUEST`
  key (selected the same way, when a shipment's `status` IS
  `"CONTACT_UPDATE_REQUEST"`) — see the contact-detail bullet below.
- **Prompt**: `prompt.ts`'s system prompt now has a "Shipments to cover on
  this call" section built from `{{shipments_block}}`
  (`callVariables.ts`) — one rendered block per shipment (its ID, previous
  summary/open issue, MDR's specific questions, default status
  questions). The model is instructed to work through shipments ONE AT A
  TIME, in order, explicitly stating the shipment ID when switching to a
  new one, and never blending answers across shipments. Validated
  empirically 2026-09-28 (throwaway transient-assistant test call, 3 fake
  shipments discussed back-to-back with near-identical phrasing) that this
  works reliably — see chat history for the raw extraction result.
- **Extraction**: `resultSchema.ts`'s `RESULT_SCHEMA` now extracts a
  `shipments[]` ARRAY (one entry per shipment, each with its own
  `shipment_id`, all the same fields the old flat result had, plus the
  folded-in contact fields below), instead of one flat object per call.
  `call_ended_abruptly` stays a single top-level field (whole-call signal,
  not per-shipment).
- **Outbound**: `VoiceWebhookEvent`'s `CALL_COMPLETED`/`CALL_DROPPED`/
  `CALL_HANG` variants all carry `shipments[]` now (see "Request
  lifecycle" above) — `webhookHandlers.ts`'s `buildShipmentResults` builds
  one entry per shipment MDR sent on the ORIGINAL inbound request (not per
  extraction entry) — a shipment the call never reached still gets an
  entry (`call_summary: "Not discussed on this call.", confidence_score:
  0`, everything else null) rather than silently vanishing from the
  response. Matching between inbound shipments and extracted results is by
  `shipment_id`.
- **`status` in the response is a pure passthrough**, echoing exactly what
  MDR sent on the matching inbound shipment — confirmed by the user
  2026-09-28 as MDR-internal bookkeeping only, never computed, mapped, or
  validated.
- **Contact-detail collection (formerly `CONTACT_UPDATE_REQUEST`) is now
  just part of the common result.** That call type no longer exists
  separately — `src/assistant/contactUpdateResultSchema.ts` is deleted,
  and its fields (`driver`/`dispatcher: {name, phone, email} | null`,
  `contacts_confirmed`) were folded directly into `CommonCallResult` as
  optional/nullable additions, available on ANY shipment's result. MDR
  signals a shipment needs contact info the same way it asks anything
  else: via that shipment's `questions[]` (e.g. "Can you confirm the
  driver information?"). The email/phone spell-out-and-read-back
  discipline that used to be `CONTACT_UPDATE_REQUEST`-only prompt content
  is now a general "Capturing contact details" section in `prompt.ts`,
  applying whenever any shipment's questions ask for it.
  `assistantOverrides.analysisPlan`'s per-call-type override (in
  `calls.ts`/`mdrCallRequest.ts`) is gone too — every call now uses the
  one shared `analysisPlan`.
- `contact.type: "CARRIER_REPRESENTATIVE"` (a `CONTACT_TYPES` value, kept)
  — MDR's own example payload once sent `"CARRIER REPRESENTATIVE"` with a
  space, which doesn't match this enum's `SCREAMING_SNAKE_CASE` convention
  and will fail validation. MDR needs to send the underscore version; flag
  this if a real request comes in with the space variant and gets
  rejected. UPDATED 2026-10-06: it is now rejected with an immediate `400`
  that lists the accepted values (it used to hang, see "MDR multi-shipment
  feedback changes").
- MDR's `communication: "voice"` field on the inbound payload is
  deliberately ignored — confirmed by the user as MDR-internal reference
  only, not something to validate or branch on.
- **Contact-detail question content restored 2026-09-28, then scoped back
  to status-only the same day.** Initially the actual driver/dispatcher
  name+phone+email question CONTENT (not just the read-back behavior) was
  dropped entirely when `CONTACT_UPDATE_REQUEST` was retired — a real gap,
  caught via testing. First fix added TWO trigger paths (status-driven AND
  a keyword match on a differently-statused shipment's own `questions[]`,
  e.g. a `"Dispatched"` shipment asking "Can you confirm the driver
  information?" auto-expanding to the full checklist) — but the user
  explicitly rejected the keyword path once they saw it fire on a
  `DISPATCHED` shipment in a real test call: **`CONTACT_UPDATE_REQUEST`
  must stay fully separate, never auto-blended into another status.** The
  keyword path (`needsContactDetailQuestions`/`CONTACT_DETAIL_KEYWORDS` in
  `callVariables.ts`) was removed. Current state: `prompt.ts`'s
  `CONTACT_DETAIL_QUESTIONS` is selected ONLY via
  `STATUS_QUESTIONS.CONTACT_UPDATE_REQUEST`, when a shipment's `status` IS
  literally `"CONTACT_UPDATE_REQUEST"` — a `DISPATCHED` (or any other
  status) shipment whose own questions mention driver info now just gets
  asked that literal question, nothing auto-expanded. Don't reintroduce
  the keyword path without the same kind of explicit confirmation this
  reversal required.
- **Not yet confirmed by MDR**: the exact `shipments[]` shape for a
  partial `CALL_DROPPED`/`CALL_HANG` (no worked example exists for the
  multi-shipment case) — `webhookHandlers.ts` mirrors `CALL_COMPLETED`'s
  per-shipment shape as the most consistent assumption. See
  `docs/requirements-tracker.md`.
- **Structured-data extraction reliability — under active investigation,
  2026-09-28.** Two different real multi-shipment test calls on the SAME
  assistant config showed the post-call extraction failing in two
  different ways: one returned invented field names instead of ours
  (`delivery_eta` instead of `eta`, etc. — data captured but silently
  lost since `webhookHandlers.ts` reads by exact name), another returned
  NO `structuredData` at all (`analysis` had only `summary`/
  `successEvaluation`). First fix attempted: flattened the nested
  `driver`/`dispatcher` objects in `resultSchema.ts` into flat
  `driver_name`/`driver_phone`/`driver_email`/`dispatcher_*` fields (see
  that file's header comment) — nested objects are a known LLM
  structured-output reliability risk, and were the only nesting left in
  an otherwise-flat 27-field-per-shipment schema. `webhookHandlers.ts`'s
  `contactInfoFromFlatFields` reconstructs the nested `ContactInfo` shape
  for the OUTBOUND MDR contract, which is unchanged. **Not yet verified
  whether this fixes the underlying reliability issue** — retest with
  real multi-shipment calls before trusting this. If still unreliable,
  the next step under consideration is Vapi's newer Structured Outputs
  API, which their own docs recommend over `analysisPlan` for this kind
  of extraction — not yet investigated in depth.

  **Retest 2026-09-28 (after flattening): field names/structure held up**
  (no more invented names, no more total dropout) — but surfaced a THIRD,
  different problem: clear yes/no answers ("Has a driver been assigned?
  Yes.") were coming back `null` in their matching field while the same
  fact was correctly described in that shipment's `call_summary` prose.
  The model understood the conversation, it just wasn't reliably encoding
  clear answers into their structured fields. Also surfaced a genuine
  schema gap: DISPATCHED's "Is the scheduled pickup date still correct?"
  had no matching field at all (this is exactly why real test calls had
  invented an `pickup_date_correct`-style field before — see above).

  **Fix attempted 2026-09-29**: added `scheduled_pickup_date_correct`
  (boolean, nullable) to the schema/`CommonCallResult`/
  `buildCommonResult`, and added an explicit "CRITICAL" block to
  `RESULT_EXTRACTION_PROMPT` — a plain-language question→field mapping
  table (e.g. "Has a driver been assigned?" -> Yes/No ->
  `driver_assigned: true/false`) plus an instruction that a clear answer
  must never be left null just because it's already in `call_summary`.

  **Retest 2026-09-29: total dropout STILL happened** (2 of ~3 same-day
  retests came back with `analysis.structuredData` completely absent from
  the end-of-call-report webhook, confirmed both via the raw Vapi API and
  directly in Mongo — `structured_result: undefined`) — so flattening
  alone did not fix the underlying issue; this is a genuine intermittent
  problem, not solved by further schema tuning.

  **Root cause theory + fix, 2026-09-29**: Vapi's own docs say
  structured-data analysis "typically completes within a few seconds"
  after the call ends, but `end-of-call-report` fires immediately at call
  end — the empty result is consistent with a RACE, our webhook handler
  reading before Vapi's own extraction pass finishes, not an extraction
  failure per se. Investigated migrating to Vapi's newer Structured
  Outputs API (their docs recommend it over `analysisPlan` for
  reliability) but rejected it: its docs are internally contradictory
  about persistence/webhook delivery (one page says results are stored
  and retrievable via `GET /call/{id}`, another explicitly says "NOT
  stored... webhook access only"), with no confirmed webhook payload
  shape — too risky to build the actual fix for a reliability problem on
  top of an unverifiable mechanism.

  Implemented instead: `webhookHandlers.ts`'s `pollForStructuredData` — if
  the webhook's `structuredData` is missing/empty (checked via
  `hasStructuredShipments`), poll `GET /call/{id}` (the SAME well-proven
  endpoint used throughout this project's manual debugging) up to 4 times,
  3s apart, before giving up. Since this can add ~12s of latency in the
  worst case, `index.ts`'s `end-of-call-report` case was changed to ACK
  Vapi immediately (200) and run `handleEndOfCallReport` in the
  background instead of awaiting it — avoids risking Vapi's own webhook
  delivery timing out and retrying while we poll. The `mdr_pushed_at`
  idempotency guard already made a genuine Vapi retry safe regardless.
  Retested 2026-09-29 with 2-3-shipment calls: 7+ consecutive clean
  `CALL_COMPLETED` results, no dropout — but the retry-poll itself never
  actually needed to fire in any of them (structuredData was present on
  the first webhook every time), so this only ruled OUT the race-condition
  theory for those calls, it didn't prove the poll mechanism works.

  **New failure mode found 2026-09-29 (TEST-MULTISHIP-018, 5 shipments in
  one call): every shipment's `structured_result` entry came back as the
  "not reached" placeholder** (`call_summary: "Not discussed on this
  call.", confidence_score: 0`, everything null) despite the transcript
  showing all 5 shipments fully discussed with clear answers. Confirmed
  via direct `GET /call/{id}` well AFTER call end that
  `analysis.structuredData` was genuinely absent (not a timing issue —
  ruled out `pollForStructuredData` race theory for this case).
  `analysis.summary`/`successEvaluation` (much shorter completions)
  succeeded fine on the same call — points at the structured-data
  completion itself (5 shipments x 27 required fields, much bigger JSON
  output than any earlier 2-3-shipment test) exceeding
  `structuredDataPlan`'s default `timeoutSeconds` and getting dropped.
  Vapi's own docs recommend raising `timeoutSeconds` (no value was ever
  set before this, so it was on whatever Vapi's low default is) when
  extraction times out. **Fix applied**: `create.ts`'s
  `structuredDataPlan` now sets `timeoutSeconds: 30` explicitly. **Not yet
  retested against a real 4-5-shipment call — requires `npm run
  assistant:create` (user-run only) then a new test call before trusting
  this.** If 30s still isn't enough for 5 shipments, consider raising
  further or reconsider whether a single call should realistically cover
  that many shipments at all.

## MDR multi-shipment feedback changes (2026-10-06)

A batch of fixes from MDR's testing of the multi-shipment flow, done one at
a time and each verified on real calls (local server + `npm run
assistant:create`). Where each lives, so the next person doesn't undo it:

- **Single-shipment wording.** With exactly one shipment the agent asks
  questions directly — no "First"/"Second"/"next", no "for a different
  shipment", no shipment ID. `callVariables.ts`'s `shipmentWordingRule`
  fills `{{shipment_wording_rule}}` in `prompt.ts` (it overrides the
  multi-shipment "say the ID once" rule). Because the ID is no longer
  spoken, the extraction pass returns `shipment_id: ""` for that call —
  `webhookHandlers.ts`'s `buildShipmentResults` pairs the lone extracted
  entry with the lone inbound shipment directly instead of reporting it as
  "not reached" (regression found and fixed 2026-10-06). Multi-shipment
  calls still match by `shipment_id`.
- **Never re-ask what was already answered** (general rule in
  `prompt.ts`, plus an inline condition on OUT_FOR_DELIVERY's "Has delivery
  happened yet?", which is asked ONLY if the caller hasn't given an ETA,
  mentioned a delay, or said it was delivered — an inline condition is
  followed far more reliably than the general rule alone). A stated delivery
  ETA with no "already delivered" means `delivery_completed: false`
  (extraction rule, confirmed by the user). Unclear/garbled/partial
  answers are re-asked ONCE, then accepted as unknown; an ETA with only a
  day or something vague ("tomorrow", "soon") gets one "What time would
  that be?". The agent must never call `endCall` mid-question or before
  every shipment is covered (a real multi-shipment call was cut off after
  "Tomorrow" because it called `endCall` in the same turn as a question).
- **Delay cause.** After "yes" to a delay the agent asks "...traffic,
  weather, a mechanical problem, or something else?" for EVERY status
  (general rule). Extraction: `delay_reason` = the caller's words,
  `issue_type` = exactly one of `traffic`/`weather`/`mechanical`/`other`.
  MDR's 09-28 shorter lists had silently dropped this question; it was
  restored. Only the cause is asked, not the duration (`delay_minutes`
  fills only if volunteered).
- **`null` unless actually asked/stated.** The extraction model kept
  filling `delay`, `delivery_completed`/`pickup_completed` with `false`
  for things never discussed; explicit rules in `resultSchema.ts` now
  force `null`. `false` means the caller said no.
- **Contact-type awareness.** `callVariables.ts`'s `describeContact` passes
  who is on the call into the system prompt (`{{contact_context}}`) and the
  extraction prompt (`{{contact_summary_note}}`, so `call_summary` says
  "the dispatcher said the driver..."). `DISPATCHER` and
  `SECONDARY_DISPATCHER` get `DISPATCHER_STATUS_QUESTIONS` (third-person
  "Where is the driver currently?" / "What is the driver's current ETA?" /
  "Is there any delay with the delivery?") for OUT_FOR_DELIVERY and
  IN_TRANSIT; every other contact type (`DRIVER`, `CARRIER_MAIN`,
  `AFTER_HOURS`, `CARRIER_REPRESENTATIVE`) gets the normal wording.
  PICKUP_TODAY/DISPATCHED already speak about "a driver" in the third
  person. **Don't put the contact's NAME in the extraction note** — it was
  copied into `dispatcher_name`, fabricating a captured dispatcher.
- **Timestamps: `YYYY-MM-DD HH:MM:SS`, 24-hour, UTC** for `eta`,
  `pickup_completed_at` and the new `delivery_completed_at`
  (`src/server/timeFormat.ts`). Each call gets `{{call_start_utc}}`
  (`callVariables.ts`) so the extraction can resolve "in 2 hours" (call
  time + 2h), "5 PM" (today), "tomorrow 3 PM", "an hour ago" (past, for
  completed-at fields); vague answers are `null`. **ETA is computed in CODE, not by the extraction model
  (2026-10-08, MDR feedback):** the model only classifies what the caller
  said (`eta_kind`: `explicit` / `late` / `same` / `from_now` /
  `clock_time`, plus `eta_offset_minutes` / `eta_clock_time`; `eta` itself
  only for `explicit`), and `src/server/etaCalc.ts`'s `computeEta` builds
  the timestamp: explicit date+time as stated; "N hours late" = the
  shipment's scheduled delivery (PICKUP_TODAY: scheduled pickup, see "Tone,
  calling_from…" below) (`estimated_delivery_date` +
  `delivery_appointment`, `timeFormat.ts`'s `parseScheduledDelivery`) plus
  the delay, or call time + delay when there is no usable schedule; "same
  as before"/"on time" = the scheduled time (`null` if none); "in N hours"
  = call start + N; a bare clock time ("5 PM") = that time on the scheduled
  DATE, else the call's date. A scheduled date earlier than the call date
  is stale and ignored. "Call time" is Vapi's `startedAt`. This replaced a
  prompt-only version in which the model, even when handed the schedule,
  answered "2 hours late" with call time + 2h. The agent accepts "2 hours
  late"/"same as before" as a complete ETA answer. `normalizeMdrTimestamp`
  re-validates in code — anything not matching the exact format (or not a
  real date) is sent as `null`, never as free text. **Known, accepted
  limitation (user's decision):** a spoken clock time is treated AS UTC
  with no timezone conversion, since the contact's timezone isn't known —
  e.g. a caller in India saying "2 PM" produces `14:00:00` UTC, which can
  even be later than the call itself.
- **`delivery_completed_at`.** When the caller says it's delivered, the
  agent asks once "What date and time was it delivered?" (skipped if
  already given; a vague answer gets one follow-up). Only set when
  `delivery_completed` is true. Delivery times go ONLY in this field — the
  extraction once put one in `pickup_completed_at`; schema descriptions
  and an explicit warning in `resultSchema.ts` guard against that.
- **DISPATCHED / PICKUP_TODAY driver flow** (`prompt.ts`'s
  `DRIVER_ASSIGNED_FOLLOW_UP`, spliced into both lists): "Has a driver been
  assigned?" -> no: continue; yes: "Is the driver contact information
  updated?" -> yes: don't ask name/phone; no: ask the driver's name, then
  phone (read back to confirm, no email). Maps to `driver_assigned`;
  `driver_confirmed` (true = contact info is current, false = it isn't,
  `null` = no driver assigned / not asked); `driver: {name, phone,
  email: null}` (the existing nested shape, no new flat fields).
  PICKUP_TODAY skips "What is the driver's ETA to pickup?" when no driver
  is assigned. Delay wording now matches MDR's lists ("...with the
  shipment?" / "...with the pickup?").
- **Phone numbers carry a country code** (`src/server/phoneFormat.ts`,
  applied to driver and dispatcher phones): 10 digits -> `+1`; an explicit
  `+` keeps its own code; 11-15 digits with no `+` are treated as already
  including a country code; a `+1` number that isn't exactly 11 digits, or
  anything too short/long, becomes `null`. The extraction writes digits
  exactly as spoken and must NOT add `+1` itself (it once turned a
  spoken 91... number into an invalid `+191...`).
- **`POST /mdr/call-requests` robustness** (`mdrCallRequest.ts`). Express 4
  doesn't forward a rejected async handler to the error middleware, so an
  invalid `contact.type` (e.g. `"CARRIER"` or `"CARRIER REPRESENTATIVE"`
  with a space) used to leave the request with NO response — MDR saw a
  timeout. Now: `contact.type` must be an exact `CONTACT_TYPES` value and
  `contact.name`/`contact.phone` are required, else an immediate `400
  {error: "invalid contact", details, allowed_contact_types}`; the handler
  is wrapped so any other failure returns `400` (Mongoose validation) or
  `500` instead of hanging. `CARRIER` stays rejected (user's decision).
- **Response time.** The `RawCapture` write now starts first but overlaps
  the other work (awaited just before every response, never rejects), and
  each successful request logs `[mdrCallRequest] <id> timings ms:
  db_create=… vapi_create_call=… db_save=… total=…`. Measured: our own
  work is small; Vapi's create-call (0.4-1.5s) and network distance
  dominate. The final `save()` is deliberately still awaited before the
  ack (the Vapi call ID must be stored before webhooks arrive).
- **Voice latency / opening.** Per-reply latency on real calls is ~1.4-2.5s
  (model ~0.55-0.7s, `eleven_v3` voice ~0.6-1.0s with spikes to ~2s,
  transcriber/endpointing ~0.1-0.7s). **The voice model stays
  `eleven_v3`** (user's decision — a flash/turbo model would cut ~0.5s but
  changes how the agent sounds). The opening "Hello." script is unchanged
  and works as MDR specified; with `assistant-speaks-first` anything the
  caller says in the first ~1-2s before the agent's "Hello." is ignored
  (switching to `assistant-waits-for-user` was considered, NOT done — it
  would drop the "Hello." script MDR asked for). The introduction was
  shortened to exactly two sentences (saves only ~1s).
- **Closing pause.** Superseded 2026-10-09: the closing now ends with a
  `[short pause]` tag, see "Tone, calling_from, recordings, closing" below.

## Tone, calling_from, recordings, closing (2026-10-09)

MDR/client feedback: the questions stay exactly the same, only the delivery
changes. All of it lives in `src/assistant/prompt.ts` unless noted.

- **Polite tone.** "Tone" section is warm/unhurried; "Phrasing the questions
  politely" gives soft wordings with a lead-in ("Could you tell me where you
  are right now?", "And about when do you expect to get there?", "And are you
  running into any delays or issues at the moment?"; dispatcher versions talk
  about the driver). A bare "Where…/When…/Are…" is avoided — if the voice
  clips a sentence's first word it still makes sense. Each turn is a 1-3 word
  acknowledgement ("Got it.", "Okay.") + the question; the agent must NOT
  echo the caller's answer back ("Okay Valley", "About 2 hours") unless it
  is unsure it heard it. Question lists, order and skip rules are unchanged.
- **`calling_from`** (top-level field of the call request, optional). Stored
  on `CallRequest.calling_from`, exposed to the prompt as `{{calling_from}}`
  (`callVariables.ts`; "our company" when absent). It replaced every
  hardcoded company name (intro, voicemail message, caller Q&A). The word
  "broker" is never spoken; "who is this shipping for?" / "what company are
  you calling on behalf of?" / "where are you calling from?" are all the same
  question and get "I'm Everly, calling on behalf of <calling_from> for a
  quick operational update on your shipment(s)."
- **Caller questions.** Each shipment block carries "Shipment details" (status,
  pickup date, estimated delivery date, delivery appointment, carrier,
  `callVariables.ts`) the agent may share ONLY when asked; anything missing →
  "I don't have that detail in front of me". It admits being an AI when asked.
  After answering a caller's question it asks the pending question again and
  must never call `endCall` in that turn (a real call ended after answering
  "How many shipments?" with a shipment still unasked).
- **Closing.** `END_CALL_MESSAGE` = "Thanks for the update.{{closing_wish}}
  Goodbye. [short pause]"; `closing_wish` is " Drive safe." for `DRIVER`
  contacts, " Have a good day." otherwise (Vapi fills it from
  `variableValues`, like `{{shipment_ids_text}}` in the voicemail message).
  `[short pause]` is an eleven_v3 tag that stops the hang-up cutting off
  "Goodbye." — `[long pause]` was too long.
- **Names/phones.** A garbled driver name ("Same", "M") is re-asked and
  confirmed; the phone is read back digit by digit and a number that is not 10 digits
  is re-asked, never confirmed (see "Status-based calling scripts"); a number that can't be made E.164 is kept as the
  spoken digits instead of `null` (`contactInfoFromFlatFields`).
- **`recording_url` is public** (`webhookHandlers.ts` `buildPlayableRecordingUrl`
  → `src/server/recordings.ts`): `<PUBLIC_BASE_URL>/recordings/<vapi_call_id>?key=<RECORDINGS_PROXY_SECRET>`,
  plays inline, `&download=1` downloads. The route calls Vapi's
  `/call/{id}/stereo-recording` server-side with the Vapi key (Vapi's own
  recording URL is private). Same approach as Agent-1/2.
  **Copy-paste tolerance (2026-11-05):** MDR twice copied the link out of the raw JSON, so it ended with `%22,%22voice_call_id%22:…` and the key never matched (401). `recordings.ts` `keyMatches` accepts the exact key, or the exact key followed by a quote / comma / brace / bracket / semicolon / whitespace; anything else (a longer key, extra letters or digits, junk before the key, a truncated or wrong key) is still 401, compared in constant time. The proper fix is on MDR's side: read `recording_url` as a parsed JSON field.
- **Latency is the voice, not the model.** Per-turn: model ~0.4-0.8s, but
  `eleven_v3` voice spikes 6-10s on some turns (worse on 2026-10-09) and
  Deepgram occasionally 5-9s. Not fixable in prompt/code; the only real lever
  is a faster voice model, which the user has declined so far.
- **Greeting by name.** The introduction opens "Hi{{greeting_name}}, this is
  Everly…" — `greeting_name` is the first name from `contact.name`
  (`callVariables.ts`; titles like Dr./Mr. skipped; empty -> plain "Hi,"). The
  name is used once, in the intro only. "No, I'm not John" is NOT a wrong
  number: the agent says "No problem. Could you help me with some information
  about the shipment?" and continues; only "can't help" / "no connection" /
  "wrong number" go to the existing `reportWrongContact` flow. The contact
  name still must NOT be copied into `driver`/`dispatcher` results.
- **Greeting reliability (`create.ts`).** `firstMessageInterruptionsEnabled:
  true` so a caller who says "Hello" over/just after our "Hello." is heard
  (it used to be ignored, then "Hello? Are you there?" 14s later). The 14s
  check-in is now `messagePlan.idleMessages` (idleTimeoutSeconds 14, max 1)
  instead of a `customer.speech.timeout` hook — the hook counted from the
  caller's last words, so a slow agent reply (voice spikes) fired "Hello? Are
  you there?" mid-conversation; an idle message only counts silence after the
  agent has finished speaking. The 30s give-up hook stays.
- **"Who is this shipping for?"** is the SAME question as "what company are
  you calling on behalf of?" (MDR confirmed) — answered with `calling_from`,
  never "I don't have that detail" (a competing "no shipper/consignee" rule
  made the model pick the wrong answer on staging; removed).
- **Pickup ETA (MDR feedback 2026-10-09).** For a `PICKUP_TODAY` shipment the
  ETA is the driver's ETA to PICKUP, so "N hours late" / "same as before" /
  a bare clock time are measured against the scheduled PICKUP:
  `pickup_date` + its time. MDR sends `pickup_date` as `YYYY-MM-DD HH:MM:SS`
  (a plain date also works but then "late" falls back to call time + delay).
  Other statuses still use `estimated_delivery_date` + `delivery_appointment`.
  `etaCalc.ts` (`isPickupShipment`) + `timeFormat.ts` (`parseScheduledPickup`).
- **Previous summary / open issue (2026-10-12).** When a shipment carries a
  `previous_summary` or `open_issue`, its block in `{{shipments_block}}` gets an
  inline instruction (`callVariables.ts`, `PREVIOUS_CONTEXT_RULE`): don't ask
  the questions it answers cold; say what it states and ask whether it is
  still correct ("Earlier we were advised the ETA was about 2:30 PM — is that
  still correct?", "Earlier there was a traffic delay — is that still the
  case?"), take a changed answer, ask the rest normally, and on a
  multi-shipment call still say the shipment ID first. The general rule far
  below in the prompt was NOT enough (the agent asked everything cold and only
  mentioned the delay when the caller asked). A caller confirming the
  previously stated ETA is extracted as `clock_time` of that time (see
  `resultSchema.ts` "ETA FIELDS"). Put the DATE in `previous_summary` if the
  old ETA wasn't on the shipment's scheduled date — a bare clock time lands on
  the scheduled date (or the call's date).
- **ETA classification.** `explicit` needs a calendar date or day name from
  the CALLER ("tomorrow 3 PM"); a bare time ("2:30 PM", "2 30"), even if the
  agent said "today" while confirming, is `clock_time` and is written exactly
  as spoken, no time-zone shift (a call stored 14:30 as 19:30 otherwise).
- **Shipment matching fallback.** Results are matched to inbound shipments by
  `shipment_id`. If the agent never spoke a shipment's ID the extraction
  returns it empty and that shipment used to be reported "Not discussed on
  this call." (LOCAL-PREV-002). `buildShipmentResults` now hands extraction
  entries whose ID matches no inbound shipment, in order, to the inbound
  shipments with no match (multi-shipment calls only; shipments are worked in
  order). Genuinely unreached shipments are still "Not discussed".
- **MDR bearer token** (`MDR_API_AUTH_TOKEN`) for staging was replaced on
  2026-10-09 in both the local and staging-server `.env`.

## Status-based calling scripts (2026-10-14, deployed)

MDR's "Status-Based Calling Scripts": the QUESTIONS are unchanged, only the
calling pattern is — which question to ask or skip from the payload data and
the caller's earlier answers, per status AND per contact type (driver vs
dispatcher). Everything is in `src/assistant/prompt.ts` (question sets) and
`src/server/callVariables.ts` (per-shipment rendering). Because the question
sets are rendered per call into `{{shipments_block}}`, a change to them is
live as soon as the local server restarts; the extraction prompt
(`resultSchema.ts`), system prompt and closing lines live in the Vapi
assistant and need `npm run assistant:create`.

- **New optional payload fields per shipment:** `pickup_location`,
  `delivery_location` (`"COLUMBIA,SC,USA"` -> spoken "Columbia, South
  Carolina", `shipmentFacts.ts` `formatLocation`) and `driver` (`{name,
  phone}`; an array / `drivers` is accepted, first usable entry wins). The
  full phone is never put in the prompt — only "ending in 1234" — and is read
  out only if the caller asks. `driverOnRecord()` in `shipmentFacts.ts`.
- **Introduction** names the shipment ID (digit count is checked so the last
  digit is never dropped), route and the relevant scheduled time before any
  question: pickup for PICKUP_TODAY/DISPATCHED, delivery for OUT_FOR_DELIVERY/
  IN_TRANSIT (`spokenSchedule`, `shipmentOpening`). Date-only schedules are
  spoken as "Monday"; a scheduled date earlier than the call date is ignored.
- **Driver on record.** PICKUP_TODAY/DISPATCHED no longer ask "Has a driver
  been assigned?" cold when the payload names a driver: they ask "Is Jim
  still the assigned driver, and is the number ending in 2525 still correct?"
  (`driverOnRecordBlock`, swapped in by `withDriverOnRecord`). Yes ->
  `driver_assigned` + `driver_confirmed` true, no contact questions; a
  different driver / wrong number -> `driver_confirmed` FALSE + new
  name/phone; no driver -> `driver_assigned` false. `driver_assigned`/
  `driver_confirmed` stay null in statuses that never ask a driver question.
- **OUT_FOR_DELIVERY** (driver + dispatcher wording): one opening question
  "delivered already, or still on track for <time>?"; delivered -> ask date/
  time only (relative times like "20 minutes ago" accepted); "on track/on
  schedule/on time" answers the ETA AND the delay question (user decision) so
  nothing else is asked; a time/distance without "on track" is the ETA and
  the delay question is still asked; late -> new ETA (skipped if the amount
  was given) + cause; unsure -> location, then ETA.
- **PICKUP_TODAY:** driver check, then ONE on-schedule question instead of
  "What is the driver's ETA?" ("on schedule" answers ETA + delay), then the
  appointment question is ALWAYS asked (`appointment_status` only from a clear
  answer, else null), no-driver branch asks "Do you expect to have a driver
  available in time?" -> `open_issue`, delay only if a driver is assigned and
  not already on schedule.
- **DISPATCHED** (`dispatchedQuestions(toDispatcher)`): driver check ->
  equipment (not assigned: what is pending / does it affect pickup) -> ONE
  combined "pickup still correct and appointment confirmed?" (a half answer
  gets the other half asked once; changed date -> revised date/time; not
  confirmed -> "When do you expect the appointment to be confirmed?" goes to
  `open_issue`, never `eta`) -> delay (reason + revised pickup time). A new
  time the caller gives is the new scheduled PICKUP (never "already
  happened"; `pickup_completed` stays null). For DISPATCHED the ETA fields mean
  the expected pickup time (`etaCalc.ts` `isPickupShipment` covers PICKUP_TODAY
  and DISPATCHED).
- **IN_TRANSIT** (`inTransitQuestions(toDispatcher, hasSchedule)`): "still on
  track for <day + time>?" (on schedule answers ETA + delay: no ETA/delay
  question, and no substitute "any other updates?") -> location -> delay only
  if the opening gave a time/distance or was unsure; late -> new arrival +
  cause; several days away -> confirm the schedule, no precise time forced;
  NO scheduled delivery time in the payload -> `callVariables.ts` swaps in the
  no-schedule variant that asks "What delivery date and approximate arrival
  time are you currently expecting?" (stored as an estimate in `eta`).
- **CONTACT_UPDATE_REQUEST** (`contactUpdateQuestions`): contact accuracy only
  — never ETA/location/delay/equipment/appointment. Dispatcher: driver check
  (on record, or "Who is the current driver?" when none) -> only if wrong:
  name, phone (read back), optional email -> "still the best dispatcher?" ->
  "is your phone and email still correct?" (must be asked) -> done. Driver:
  still assigned driver? -> still your best number? -> email on file? ->
  still the same dispatcher? (if not: name/number/email; if the driver can't
  say, `open_issue` flags the dispatcher details for verification). Email is
  optional and never blocks completion. Confirmed contacts -> `driver_confirmed`
  true and ALL contact fields null (the greeted contact name must not be copied
  into `dispatcher`).
- **Phone numbers.** "double 8" = 8 8, "triple 5" = 5 5 5; digits are counted
  BEFORE reading back and anything that is not 10 digits is re-asked ("I only
  caught 9 digits — could you say the full number again?") instead of being
  read back and confirmed (a real call confirmed a 9-digit number). Country
  code is added by the system (+1 default).
- **ETA kinds** gained `early` ("10 minutes before the 6 PM pickup" ->
  scheduled minus the offset) in `etaCalc.ts`/extraction.
- **Delay questions are skipped** when the caller already said late/delayed,
  or the ETA is same/unchanged/on time/on schedule/on track (`DELAY_ALREADY_KNOWN`);
  distance-only answers do NOT count as on track. A garbled delay cause
  ("issue process") is stored as null, with the summary saying it was unclear.
- **Silence mid-call stays `CALL_COMPLETED`** (MDR's choice, 2026-10-14): when
  the caller stops talking and the agent gives up ("Okay, I'll try again later.
  Thank you." + "Goodbye."), the closing line decides the event type; the
  extraction prompt requires `call_summary` to say the caller stopped
  responding and which questions went unanswered. A CALL_HANG for this was
  tried and reverted. Escalation `appointment will definitely be missed` needs
  the caller to say it — an appointment that is merely unconfirmed is not enough.
- **Open with MDR:** flat `driver_name`/`driver_number` vs nested `driver` in
  the response; driver array handling; question-configuration acceptance #7
  (edited/disabled/reordered questions per status/contact type); "unable to
  reach driver" escalation; time zone of spoken/scheduled times (all UTC today);
  a date-only schedule with "on schedule" gives `eta` at `00:00:00`.

## Carrier representative script (2026-10-23, deployed)

MDR's revised Everly script for `contact.type: "CARRIER_REPRESENTATIVE"` ONLY
(`CARRIER_MAIN` and every other type are unchanged — MDR confirmed). The rep is
neither driver nor dispatcher, so the call is an introduction + options menu +
three paths instead of a status script per shipment. Calling window is NOT
ours: MDR handles it on their side (Agent 1 uses Mon-Fri 8-17 in the carrier's
local time; we do not implement or need that).

- **Where:** `prompt.ts` `carrierRepScript()` (spliced in at
  `{{carrier_rep_script}}`, empty for other contacts) and
  `carrierRepShipmentGuide()` (per shipment); `callVariables.ts` builds both,
  plus `closing_line` and `carrierRepOpening()`; `describeContact` returns
  `isCarrierRep` (third-person driver wording, summary says "the carrier
  representative said…").
- **Flow:** (1) "Hi <name>, this is Everly calling on behalf of <calling_from>.
  How are you doing today?" then the purpose line with the shipment COUNT
  ("already tried the drivers and dispatchers by email and phone…", "quick
  moment?"). (2) Options: updates now / contact changes / the emailed update
  link (can be resent). (3) Updates: per shipment "Perfect! Let's start with
  shipment <ID>, going from <A> to <B>. It's currently showing as <status>.
  Could you tell me where things stand?" (later ones: "the next one is… Do you
  have an update?"). Delivered -> date/time only; late -> cause, then new
  arrival; anything else -> only the items of MDR's status-wise `questions[]`
  (our dispatcher-style defaults as fallback) the answer didn't cover. (4)
  Contact changes: confirm the shipment, then new driver (name, phone) or
  dispatcher (name, phone, email, spelled back); applies only to that shipment;
  same phone/name read-back rules. (5) Email: "already sent"; resend ->
  confirm the address on record or a new one -> `reportEmailRequested` -> "I've
  had the email resent. You should receive it shortly." (6) Closing. The agent
  never claims more than that — MDR sends the emails.
- **Never ask about time zones** ("central time") — a real call invented that.
- **`email_requested`** (agreed with MDR 2026-10-23; no new event type, the
  event stays `CALL_COMPLETED`): each shipment's result always carries
  `email_requested` and `requested_email` — `true` + the address only when
  `tool_flags.email_requested` is set, otherwise `null` (MDR asked for null
  rather than omission, 2026-10-26; `driver`/`dispatcher` were already null
  when nothing was collected). See `buildCommonResult`, `CommonCallResult`.
  The tool must be called ONLY when the rep asks for the email to be sent/resent
  or gives a new address — NOT when they merely say they will reply by email (a
  real call set the flag wrongly; prompt, special-case rule and the tool
  description in `tools.ts` were tightened). A shipment the extraction returned
  nothing for, on a call with `email_requested`, reads "The contact asked for
  the update email to be resent; no shipment update was given…" instead of "Not
  discussed" (code fallback); the extraction prompt also asks for an entry per
  shipment on email-only calls.
- **`dispatcher`** result object already existed (same shape as `driver`); the
  carrier-rep extraction mapping fills it per shipment (and `driver_confirmed:
  false` with the new driver), never copying the rep's own name/phone/email.
  `contact.email` is now stored on `CallRequest.contact` so the agent can
  confirm it.
- **Closing:** `END_CALL_MESSAGE` is now `"{{closing_line}} [short pause]"`;
  carrier reps get "Thanks so much for your help! We really appreciate you
  taking the time to get these shipments updated. Have a great day!", everyone
  else the previous line. `callOutcome.ts` `COMPLETION_SIGNAL` also matches
  "have a great day" (without it these calls would read `CALL_HANG`).
- **Contact check for a carrier rep (CONTACT_UPDATE_REQUEST shipments,
  2026-10-26):** `carrierRepContactQuestions()` — confirm the driver on record
  in the third person (name/phone/optional email only if wrong), then "Is the
  dispatcher information we have for this shipment still correct?" (name, phone,
  email if not). It NEVER asks the rep whether they are the best dispatcher or
  for their own phone/email (the dispatcher set did, wrongly), and a number the
  agent read out from the record is not a correction (a real call saved the
  read-out number, minus its country code, as a "corrected" driver phone).
  `callVariables.ts` picks it before the generic contact-update set; an IN_TRANSIT
  shipment with no schedule now also uses the carrier guide (with the no-schedule
  questions) instead of bypassing it.
- **Email resend rules:** the address is spelled back letter by letter only when
  it is unclear/garbled/corrected (an address on record needs only a yes); then
  `reportEmailRequested` is called, and the server speaks the resend line + the
  closing and ends the call (see "Resend wrap-up is done by the SERVER").
- **Email in the menu (2026-10-26):** when the payload has `contact.email` the
  menu says "We've also sent an email to <address> with an update link" (said
  naturally, not spelled out); without it the generic "We've also sent an email
  with an update link". The resend flow must call `reportEmailRequested` BEFORE
  saying "I've had the email resent"; an address on record needs only a yes. A
  real staging call said the line without calling the tool, so MDR got no flag —
  `handleEndOfCallReport` now has a backstop: if the transcript has "had the email
  resent" and `tool_flags.email_requested` is unset, it sets it (address on
  record) and logs a warning.
- **Resend wrap-up is done by the SERVER (2026-10-28):** for a
  `CARRIER_REPRESENTATIVE`, `applyToolCall` (`reportEmailRequested`) calls
  `sayAndEndCall()` with `EMAIL_RESENT_LINE` + `CARRIER_REP_CLOSING` (constants in
  `prompt.ts`) and returns a tool result telling the model to say nothing and call
  no tool. MDR wants the call to simply wrap up after a resend request — no "would
  you like to give updates / reply by email?" and no spelling unless the address
  is unclear (address on record: a yes is enough). Why not the model: it called
  `endCall` right after the tool without saying the line (call 01a18204), and a
  tool-level `messages` request-complete line made it wait silently for ~15 s
  (call 01a18214) — that tool message was removed. Side effect handled: Vapi ends
  such a call with `endedReason: "assistant-ended-call-after-message-spoken"`,
  which `callOutcome.ts` now maps to `CALL_COMPLETED` (it was unmapped ->
  `CALL_FAILED`, which would have sent MDR no results and no flag, call 01a1821e);
  the closing-line check still applies (no closing -> `CALL_HANG`). Trade-off: a
  resend request always ends the call, skipping any unfinished shipment updates.
- **Voicemail detection, second tightening (2026-10-28):** `maxRetries` 5 -> 3
  (startAtSeconds 6, frequencySeconds 5) — a tester silent ~25 s after the
  introduction, whose phone also announced "This call is now being recorded", was
  judged voicemail at ~31 s, played the voicemail script and the call ended as
  `VOICEMAIL` (call 01a1820d). Detection now stops after ~16-21 s. Still a
  heuristic; retest a real voicemail.
- **Shipment ID is read in groups** in the carrier opening ("1 3 1, 9 5 4, 1 4
  7", `spokenIdForCarrier`): read as one run, the model "corrected" 131954147 to
  the familiar 1 3 1 9 4… pattern and dropped the 5 in 4 of 7 calls.
- **Voicemail detection relaxed (`create.ts`, 2026-10-26):** `backoffPlan`
  startAtSeconds 6 / frequencySeconds 5 (was 2 / 2.5). A person who answered
  late ("Hello?" at ~9 s) was misread as voicemail and got the voicemail script
  ("Hello. This is Everly, the AI assistant calling on behalf of … regarding
  shipment updates") instead of the introduction. The voicemail message cannot be
  interrupted by speech. Heuristic, not a guarantee — a real voicemail must still
  be detected (MDR relies on the `VOICEMAIL` event); retest both cases.
- **Interruption (not changed yet, deferred by the user 2026-10-26):**
  `stopSpeakingPlan.numWords` is 2, so a single "Hello?" does not stop the
  agent; MDR's tester reported the AI keeps talking when interrupted. Likely
  fix: numWords 0 (or 1) — trade-off is that noise and "yeah"/"uh-huh" will cut
  the agent off.
- **Voice quirks seen, not ours:** the brand name is sometimes pronounced "My
  Dre Rate" (MDR can send `calling_from` as "My Dray Rate"), a shipment ID digit
  is occasionally dropped when read, idle "Hello? Are you there?" lines fire
  during slow turns.

## Wrong number vs. wrong contact (both via reportWrongContact)

One tool, two outcomes, distinguished by whether a referral was given —
`reportWrongContact` called with `referred_name`/`referred_phone` both
empty means a flat wrong number (no one to refer), populated means an
actual referral. Both still send MDR's confirmed `WRONG_CONTACT` event
type (there is no separate `WRONG_NUMBER` in the confirmed contract —
don't invent one without asking MDR first; `referred_contact: {name:
null, phone: null}` is how a wrong-number call is distinguished from a
real referral on MDR's side).

The wrong-number case does NOT go through the normal `endCall` tool /
`endCallMessage` flow. MDR gave an exact required closing line, different
from the normal goodbye — but Vapi's `endCallMessage` is one static string
for the whole assistant, always spoken on every `endCall` invocation
regardless of context, so it can't carry two different scripted farewells.
Having the LLM speak the custom line itself and then simply not call
`endCall` (relying on the caller to hang up) was tried and rejected: the
call just sat open — confirmed empirically 2026-09-23 (TEST-WrongNumb-004,
caller had to manually hang up after ~40s). The actual fix, in
`webhookHandlers.ts`'s `applyToolCall`: when `reportWrongContact` fires
with no referral, the server calls `sayAndEndCall()`
(`src/vapi/callControl.ts`) against the call's Live Call Control
`control_url` (captured on `CallRequest.control_url` at call-creation time,
`src/vapi/calls.ts`/`mdrCallRequest.ts`) — this injects MDR's exact
`WRONG_NUMBER_MESSAGE` (`prompt.ts`) via Vapi's `POST {controlUrl}
{type: "say", content, endCallAfterSpoken: true}` and ends the call in one
deterministic step, entirely outside the LLM's turn-generation loop. The
prompt instructs the LLM to say NOTHING itself in this branch — the system
handles both the message and the hangup.

## Known gaps / don't repeat these

- **`EMAIL_REQUESTED` has no event_type, by agreement (2026-10-23): MDR gets the `email_requested` flag in the shipment results instead (see "Carrier representative script").** Older note: The confirmed
  integration guide's webhook event list doesn't include it (only
  NO_ANSWER/VOICEMAIL/BUSY/CALL_FAILED/CALL_DROPPED/CALLBACK_REQUESTED/
  WRONG_CONTACT/CALL_COMPLETED). We still capture it via
  `reportEmailRequested`/`tool_flags.email_requested` for visibility, but
  it currently isn't sent to MDR as its own event. Don't invent an event
  type for it — ask MDR first (`docs/requirements-tracker.md`).
- **`VOICEMAIL`/`BUSY`/`CALL_FAILED` payload shape is assumed, not shown.**
  The integration guide only gives a worked example for `NO_ANSWER`
  (minimal `{event_type, mdr_call_id, voice_call_id}`) and groups the other
  three alongside it in prose. We send the same minimal shape for all four.
  If MDR says otherwise, only `buildWebhookEvent` in `webhookHandlers.ts`
  needs to change.
- **`next_action` in `CommonCallResult` is unconfirmed.** It's named in the
  guide's prose (§7) but absent from the one worked `CALL_COMPLETED`
  example. Kept for now; drop it if MDR says it's not wanted.
- There is no retry queue for a failed push to MDR
  (`mdr.sendVoiceWebhookEvent` failing leaves `mdr_pushed_at` null for
  manual reconciliation). Don't add one speculatively — get a retry policy
  from MDR first (`docs/requirements-tracker.md`).
- **Multi-shipment `CALL_DROPPED`/`CALL_HANG` `shipments[]` shape is an
  assumption, not confirmed by MDR.** See "Multi-shipment calls" above.
- **Per-shipment `human_escalation_required` relies entirely on the
  post-call extraction pass** (see "Tool calls vs. post-call extraction"
  above) — there's no way to attribute the mid-call `flagHumanEscalation`
  tool to a specific shipment. If real multi-shipment calls show the
  extraction missing an escalation the tool caught, this trade-off needs
  revisiting.
- **A silent call that disconnects must never come back `CALL_COMPLETED`.**
  `classifyEventType` (`src/server/callOutcome.ts`) already disambiguates
  Vapi's ambiguous `"customer-ended-call"` endedReason (same string for a
  normal goodbye AND a mid-call drop) via the post-call extraction's
  `call_ended_abruptly` judgment — but that judgment can't be trusted on a
  blank transcript, there's nothing for the LLM to judge from. Confirmed
  empirically 2026-09-23 (TEST-SILENT-005: transcript `""`, extraction
  still reported `CALL_COMPLETED`). Fixed with a deterministic check ahead
  of the LLM signal: if the transcript has zero content, force
  `CALL_DROPPED` regardless of what `call_ended_abruptly` says. Don't
  revert to trusting the extraction alone for this case.
- **Closing line beats the extraction's "abrupt" guess (2026-10-12).** In
  `classifyEventType`, if the transcript contains the closing line the call is
  `CALL_COMPLETED` regardless of `call_ended_abruptly`; no closing line ->
  `CALL_HANG`. A real staging call (A3-C1HFCSUV1IFY) had the full closing but
  a messy ending, the extraction guessed "abrupt", and it was reported
  `CALL_HANG` with no transcript for MDR.
- **Closing-line detection (changed 2026-10-09).** The closing line is now
  "Thanks for the update. Drive safe. Goodbye." (drivers) / "Thanks for the
  update. Have a good day. Goodbye." (others), so the old first-sentence
  match is gone. `callOutcome.ts`'s `COMPLETION_SIGNAL` looks for an AI line
  containing "goodbye", "drive safe" or "have a good day" (the final
  "Goodbye." is sometimes cut off by the hang-up). Don't use "Thanks for the
  update" as the signal: the agent says it mid-call as an acknowledgement.
- **A call cut short after the closing line still reads `CALL_COMPLETED`.**
  The completion check is only "closing line present in the transcript",
  not "every shipment's questions were covered".
- **Escalation on an unclear answer.** A garbled but important answer
  (e.g. the driver's location) can set `human_escalation_required: true`
  via MDR's own "cannot confidently understand an important answer" rule.
  Left as MDR's rule.
- **Spoken times are treated as UTC** (see the timestamp bullet above).
- **Manual test pass still pending for:** `SECONDARY_DISPATCHER` and the
  non-driver contact types, multi-shipment calls with the new scripts, and a
  staging run of all five statuses (the 2026-10-14 scripts were tested on
  local calls only; see `docs/test-cases.md`).

## Voicemail detection provider (2026-10-30)
`voicemailDetection.provider` changed `vapi` -> `google` (transcript-based). The audio-based detector classified answered calls as voicemail when the callee's phone played "This call is now being recorded" (production calls 01a18b48 / 01a18b4b), playing the voicemail script mid-conversation. Re-verify a real voicemail still produces a `VOICEMAIL` event; revert to `vapi` if not.

## IVR (phone menu) navigation (2026-11-03; live on staging and production since 2026-11-16, commit `fa75625`)
When the callee line is an automated phone menu, the agent navigates it instead of speaking the script. Deployed: staging 2026-11-06, production 2026-11-16 (`fa75625`, then `npm run assistant:create` against the production assistant). Production was fast-forwarded from the staging checkout on the same server because the GitHub token had been revoked (401); same commit as GitHub `main`. Production check (`PROD-IVR-TEST-001`, simulator menu, call 01a1e31f): menu -> key 2 -> person -> normal script, `CALL_COMPLETED`, `ivr_navigation.outcome = REACHED_PERSON`, delivered to MDR's live webhook; only filler words ("Give me a moment.", "Just a sec. Hello?") seen around the menu. A mid-call hang-up is `CALL_HANG` (existing `classifyEventType` logic), not `NO_ACTION`; `NO_ACTION` is only for menus that failed or where no person came on the line.
- **MDR rules:** applies to every contact type; the LLM picks the closest option; nested menus allowed; dispatch / carrier services / load status / shipments options always beat generic ones; never enter extension, account, PRO or shipment numbers; when a person answers after the menu, the normal script starts from the beginning.
- **Tools** (`src/assistant/tools.ts`): Vapi built-in `dtmf` (presses the key; not sent to our webhook), `reportIvrStep` (records level, menu options, key, option selected, confidence) and `reportIvrFailure` (reason `IVR_NO_MATCH` | `IVR_DEAD_END` | `IVR_LOOP`; ends the call silently through `endCallSilently` in `src/vapi/callControl.ts`).
- **Prompt:** "Automated phone menus (IVR)" section in `src/assistant/prompt.ts` (silent while the menu plays, only offered options, unrelated menus such as booking / billing / sales are NOT a match, one generic "other / operator" press allowed, then fail). `contact_type_note` variable added in `callVariables.ts`.
- **Limits** (`webhookHandlers.ts`): `IVR_MAX_DEPTH` 4, `IVR_MAX_PRESSES` 6, the same menu 3 times = loop.
- **Authoritative key presses** come from Vapi's end-of-call `artifact.messages` (`toolCalls[].function.name === "dtmf"`), because the model sometimes skips `reportIvrStep`. They are merged by position with the model-reported options / confidence (`option_selected` and `confidence` are `null` when the model skipped the report); levels are renumbered 1..n.
- **Data:** `tool_flags.ivr_steps` (array) and `tool_flags.ivr_failure_reason` on the CallRequest; `NO_ACTION` added to `EVENT_TYPES`.
- **Events:** `ivr_failure_reason` set -> `NO_ACTION` (checked first in `classifyEventType`); payload is `{call_summary, recording_url, transcript}`, every `structured_result.call_summary` is the IVR summary, `call_ended_abruptly` is `null`. A menu that ends in voicemail stays `VOICEMAIL`. The optional `ivr_navigation {detected, outcome (REACHED_PERSON | VOICEMAIL | IVR_NO_MATCH | IVR_DEAD_END | IVR_LOOP), reason, steps[]}` is attached to any event where a menu was navigated. MDR (Manas) accepted `NO_ACTION` and `ivr_navigation`; he will say if edits are needed.
- **Tested locally:** simulator assistant (Vapi number +13184089314, menu 1 sales / 2 carrier services & dispatch / 5 accounting / 6 other, nested to a person "Mike"): single press, nested 2 -> 2 -> 2, correct reach of a person then normal script (LOCAL-IVR-104/105); Red Bus line: `IVR_NO_MATCH` / `IVR_DEAD_END` as `NO_ACTION`; a normal non-IVR call is unchanged (empty `ivr_steps`).
- **Not tested yet:** a menu ending in voicemail, `IVR_LOOP`, the 6-press limit, a menu asking for an extension / account number, real freight IVRs (BBL Freight).
- **Hold after a key press (2026-11-04, real BBL Freight call 01a1a4fe):** pressing 2 correctly led to >2 min of recorded marketing messages and no person; the agent said "Hello? Can you hear me?" and the call came out `CALL_HANG`. Fixes: prompt rule (recorded messages / hold music after a press are NOT a person, say nothing) and an end-of-call fallback in `handleEndOfCallReport`: steps recorded, no failure reason, no agent introduction ("this is Everly") in the FINAL transcript, not `voicemail` -> `IVR_NO_ANSWER`, so it is `NO_ACTION` not `CALL_HANG`. `IVR_NO_ANSWER` is a `ivr_navigation.outcome` value MDR was told about; its summary says "no person came on the line after the menu".
- **Do NOT add a server-side hold timer (2026-11-06, learned the hard way):** a timer started at `reportIvrStep` that ended the call after 90 s unless the live transcript showed the introduction cut a good staging call off at ~145 s (MDR test, call 01a1ad03) and marked it `NO_ACTION`. Vapi's live `GET /call/{id}` has NO transcript or messages while a call runs (probed), so nothing can judge "has a person spoken?" mid-call. Only the final transcript (end-of-call report) is reliable. A hold with no person now ends via Vapi's silence timeout / the other side hanging up / `maxDurationSeconds`, and the end-of-call fallback classifies it.
- **Premature failure guard (2026-11-06, call 01a1a7f4):** the model called `reportIvrFailure(IVR_NO_MATCH)` at ~12 s, on BBL's greeting + extension notice, before any option ("press 2 for carrier services…") was read, and the call ended with no key pressed. `applyToolCall` now refuses `IVR_NO_MATCH` / `IVR_DEAD_END` when no step exists yet and less than `IVR_MIN_SECONDS_BEFORE_FAILURE` (25 s) have passed since the call was created, replying "Not yet — keep listening". Nested menus (a step exists) and `IVR_LOOP` are not delayed. The prompt also says a greeting / extension notice is not the menu and no failure may be reported before a "press …" option is heard. The tool-call webhook payload's contents are not known to carry the transcript, hence the time-based guard.
- **Filler after a press:** the `reportIvrStep` tool result now tells the model to give the introduction immediately if a person has spoken (call 01a1ad03: "B b l freight." was answered with "Give me a moment. Hello? Can you hear me?"). Prompt-level, not guaranteed.
- **Known gap:** the agent still sometimes says a filler ("Give me a moment.", "1 moment.", "Hello? Can you hear me?") around the menu; prompt-only mitigation so far. The interruption fix (`stopSpeakingPlan.numWords`) stays deferred.

## shipment_update / contact_update (2026-11-04, MDR, CONTACT_UPDATE_REQUEST)
Two new booleans on every shipment result (`CommonCallResult`): `shipment_update`, `contact_update`. They are `null` unless the shipment's status is `CONTACT_UPDATE_REQUEST` (`resolveStatusKey`); for that status they are always true/false. Derived IN CODE in `buildCommonResult` (`webhookHandlers.ts`), not by the extraction model, so no `assistant:create` is needed:
- `contact_update` = new/changed driver or dispatcher details were captured (`driver` / `dispatcher` not null). Confirming unchanged contacts (`contacts_confirmed`, contact fields null) is NOT an update.
- `shipment_update` = any shipment info was given: location, ETA, delay (flag / minutes / reason), delivery or pickup completed (+ time), equipment, or an appointment status other than UNKNOWN. `driver_assigned` / `driver_confirmed` are contact answers and do not count.
- Neither given = `false` / `false`; a shipment the call never reached = `false` / `false`; both given = `true` / `true`.
- Booleans (`true`/`false`), like every other flag; MDR said "yes/no" — confirm the format on the call.


## BROKER_CALL contact (2026-11-24, MDR; live on staging and production, `e5684cb`, 2026-11-26)
MDR added a `BROKER_CALL` call type: the flow and the response are the same as `CONTACT_UPDATE_REQUEST`. MDR confirmed (2026-11-24): the shipments carry `status: CONTACT_UPDATE_REQUEST` and `contact.type` is `BROKER_CALL`. So no `call_type` branching was added (`call_type` is still only stored/echoed); the existing status-based flow and `shipment_update` / `contact_update` (see above) apply unchanged.
- `BROKER_CALL` is a `CONTACT_TYPES` value (`CallRequest.ts`); before, such a request was rejected with a 400.
- A broker contact is neither driver nor dispatcher, so `callVariables.ts` renders `carrierRepContactQuestions(onRecord, "a broker contact …")` (prompt.ts, now with a `speaker` parameter): confirm the driver on record, then "is the dispatcher information still correct?"; never the broker's own phone/email/dispatcher role. `describeContact` has `isBroker` (third-person wording, summary says "the broker contact said…"); the word "broker" is never spoken. Other (non contact-update) statuses on a broker contact use the dispatcher-style third-person defaults. Closing is the default line (not the carrier-rep one); the carrier-rep menu script and email-resend flow stay CARRIER_REPRESENTATIVE only.
- `resultSchema.ts` extraction line for contact-update shipments now covers "a carrier representative or a broker contact"; changing it needs `npm run assistant:create`.
- Open: MDR's answer on whether we still confirm the driver and dispatcher on record for a broker ("No need to ask because it's already provided by MDR") was ambiguous; implemented as confirm-on-record, same as the carrier rep. true/false vs "yes"/"no" for the two update fields is still unconfirmed.

**UPDATE 2026-11-25 (MDR): broker calls now use the full carrier-representative flow.** MDR: `contact.type` is `BROKER` (`BROKER_CALL` is still accepted), `call_type` is `BROKER_CALL` (MDR typed "BROKER_CLL"; `call_type` is never validated, so any value is stored/echoed), and "call flow will be the same as carrier rep". `describeContact` therefore returns `isCarrierRep: true` for `BROKER` / `BROKER_CALL` (intro + options menu + updates / contact changes / email resend, carrier-rep closing, server-side wrap-up after a resend request in `applyToolCall`), with `isBroker` only changing the wording (the word "broker" is never spoken; contact-update shipments use `carrierRepContactQuestions` with the broker speaker). The earlier "same as CONTACT_UPDATE_REQUEST, default closing" behaviour described above is superseded. The extraction note in `resultSchema.ts` now says "carrier representative or broker contact" — needs `npm run assistant:create`. Deployed: staging and production (`e5684cb`, `assistant:create` run on both). Broker calls' purpose line also names the carrier representative ("we've already tried the driver, the dispatcher and the carrier representative…", MDR 2026-11-25, `carrierRepScript` `broker` option); MDR tested on staging and approved.

**`requested_email` priority (2026-11-25, MDR):** `resolveRequestedEmail` (`webhookHandlers.ts`, `reportEmailRequested`) — an address the contact gives on the call wins (spoken "name at example dot com" is normalised to `name@example.com`); if the contact only confirms the one on file the model passes nothing and `requested_email` is `contact.email` (it used to be `null`); no address given and none on file -> `null`. A given but unusable address is still sent as `null` (never silently replaced by the on-file one). Code only, no `assistant:create`.

## EMPTY_AT_WAREHOUSE / EMPTY_RETURN statuses (2026-12-24, MDR; on GitHub `main` `2b4886e`, tested locally, NOT deployed to staging or production yet)
Two new shipment statuses (request body unchanged; `status` is matched like every other status, `"Empty at warehouse"` and `EMPTY_AT_WAREHOUSE` both resolve). Same contact types as the other statuses (driver, dispatcher, carrier rep, broker); the questions are about the container, so one wording serves all of them (`DISPATCHER_STATUS_QUESTIONS` has no entry on purpose). MDR confirmed: the opening just names the shipment ID (no container number), and the "NO" branch of Empty Return asks for the expected return date.
- **EMPTY_AT_WAREHOUSE:** "Has the empty container been picked up from the warehouse for return to the terminal?" YES -> "When was it picked up (date and time)?" -> `empty_pickup_date`, then "When do you expect it to be returned to the terminal?" -> `empty_return_expected_date`. NO -> "When do you expect it to be picked up?" -> `empty_pickup_expected_date`. `empty_pickup_confirmed` true/false.
- **EMPTY_RETURN:** "Has the empty container been returned to the terminal?" YES -> "When was it returned (date and time)?" -> `empty_return_date`. NO -> "When do you expect it to be returned?" -> `empty_return_expected_date`. No yes/no field for this question (not requested by MDR; `empty_pickup_confirmed` stays null).
- **Only those questions** — never ETA/location/delay/equipment/appointment; those fields stay null.
- **Response:** `empty_pickup_confirmed`, `empty_pickup_date`, `empty_return_expected_date`, `empty_pickup_expected_date`, `empty_return_date` are on EVERY shipment result (`null` for other statuses and for unreached shipments). Dates are `YYYY-MM-DD HH:MM:SS` UTC (same as `eta`, `normalizeMdrTimestamp`), resolved by the extraction model from the call time (past for pickup/return, future for expected); a day with no time (asked once) is written `00:00:00`; vague = null. Spoken times are treated as UTC, as everywhere.
- **Where:** `prompt.ts` `STATUS_QUESTIONS`, `callVariables.ts` (`STATUS_KEYWORD_MAP`, `CARRIER_STATUS_PHRASE`, `STANDARD_QUESTION_PATTERNS`), `resultSchema.ts` (fields + mapping), `types.ts`, `buildCommonResult`. The extraction schema changed -> `npm run assistant:create` on every environment.
- **Open with MDR:** exact status spelling (assumed `EMPTY_AT_WAREHOUSE` / `EMPTY_RETURN`, other casing/spacing also resolves); whether they also want an `empty_return_confirmed` boolean.
