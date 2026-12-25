# Requirements Tracker

Single source of truth for what's confirmed vs. still open with MDR. Update
this as answers come in — don't let it drift the way some of the reference
project's docs did.

## OPEN — needs an answer from MDR before this can go live

1. **Multi-shipment `CALL_DROPPED`/`CALL_HANG` shape is an assumption.**
   The confirmed `shipments[]` example is for `CALL_COMPLETED` only — there
   is no worked example of what MDR wants when a multi-shipment call gets
   cut off partway through. Currently `webhookHandlers.ts` mirrors
   `CALL_COMPLETED`'s per-shipment shape (one entry per shipment MDR sent,
   unreached ones as `call_summary: "Not discussed on this call."`).
   Confirm with MDR.
2. **Per-shipment `human_escalation_required` has no reliable mid-call
   attribution.** The `flagHumanEscalation` tool is call-level (can't say
   which shipment), so as of 2026-09-28 only the post-call extraction pass
   determines this per shipment — the old dual-source (tool + extraction)
   design no longer applies per-shipment. Revisit if real calls show the
   extraction missing something the tool would have caught.
3. **`EMAIL_REQUESTED` has no event_type in the confirmed webhook event
   list** (NO_ANSWER/VOICEMAIL/BUSY/CALL_FAILED/CALL_DROPPED/
   CALLBACK_REQUESTED/WRONG_CONTACT/CALL_COMPLETED only). We still capture
   it internally (`tool_flags.email_requested`/`requested_email`) but don't
   send it as its own event yet. Ask MDR whether it needs one, or whether
   folding it into a `CALL_COMPLETED` summary is sufficient.
4. **`VOICEMAIL`/`BUSY`/`CALL_FAILED` payload shape is assumed identical to
   the `NO_ANSWER` example** (minimal `{event_type, mdr_call_id,
   voice_call_id}`) — the guide only shows a worked example for
   `NO_ANSWER`. Confirm the other three match.
5. **`next_action` in the `CALL_COMPLETED` result** is named in the guide's
   prose (§7, "structured AI results such as ... summary and next action")
   but absent from the one worked JSON example. Confirm whether to keep it.
6. **Retry policy** if a push to MDR fails. Currently: log and leave
   `mdr_pushed_at` null for manual reconciliation, no automatic retry.
7. **Voicemail message copy** — currently a generic short message; confirm
   final approved copy.
8. **`questions[]` — is it a fixed/pre-defined set or free text?** MDR asked
   whether custom questions are mandatory (no — optional, defaults to `[]`)
   and whether more can be added (yes, no cap, handled as a priority list
   in addition to call-type defaults). Flagged back to MDR: for reliable
   behavior and QA, we need a finite pre-defined list of possible questions
   to train/test against, not fully arbitrary free text — arbitrary
   questions outside the fixed result schema only land in `call_summary`,
   not as their own structured field. Awaiting MDR's list.

9. **Spoken times are treated as UTC.** A caller saying "2 PM" is stored as
   `14:00:00` UTC with no timezone conversion, because the contact's
   timezone isn't known (decision 2026-10-06). A caller in another timezone
   can produce a time that is later than the call itself. Ask MDR whether
   they can send a timezone per contact if this matters.
10. **`CARRIER` / `"CARRIER REPRESENTATIVE"` as `contact.type`.** MDR has
    sent both; neither is accepted (the value is `CARRIER_REPRESENTATIVE`,
    with an underscore). Rejected with a clear 400 listing the accepted
    values. Confirm MDR will send the exact values.

## OPEN — raised with the 2026-10-14 status-based scripts

- Response shape: flat `driver_name`/`driver_number` (script example) vs our
  nested `driver {name, phone, email}`; driver given as an array.
- Demo acceptance #7: how edited/disabled/reordered `questions[]` per
  status/contact type should behave with the new scripts (today MDR's own
  questions are listed separately and the standard ones are dropped per status).
- "Unable to reach driver" escalation for dispatcher calls; appointment/
  equipment flags in the response.
- Time zone of spoken and scheduled times (all treated as UTC today); a
  date-only schedule + "on schedule" gives `eta` at `00:00:00`.
- Confirmed by MDR 2026-10-14: a caller who goes silent mid-call is still
  `CALL_COMPLETED`, with the silence described in `call_summary`.

## CONFIRMED 2026-10-23 (carrier representative script)

- MDR handles the calling window itself — nothing to build here.
- MDR sends and resends the update emails itself; no API/feature on our side.
  The agent only tells the rep and sets `email_requested` (+ `requested_email`)
  in the shipment results. Event type unchanged (`CALL_COMPLETED`).
- The new script applies to `CARRIER_REPRESENTATIVE` only (not `CARRIER_MAIN`).
- Driver/dispatcher changes are per shipment; the `dispatcher` result object is
  filled like `driver`. `calling_from` is used as the company name; MDR sends
  status-wise questions per shipment.

## 2026-10-26 (MDR feedback on carrier representative / contact calls)

- Agreed: `email_requested`, `requested_email`, `driver`, `dispatcher` are `null`
  when not applicable (present, not omitted). Menu wording stays "We've also sent
  an email with an update link" (no address spoken).
- Done on local, deployed after testing: carrier-rep contact questions, email
  resend confirm/say-before-hangup, voicemail detection tuning, shipment-ID
  grouping.
- Deferred by us: the agent not stopping when interrupted (`numWords`).

## CONFIRMED 2026-10-06 (MDR feedback on multi-shipment calls)

- Timestamps `eta`/`pickup_completed_at`/`delivery_completed_at` use
  `YYYY-MM-DD HH:MM:SS` in UTC; "in 2 hours" adds to the call time.
- New `delivery_completed_at`; the agent asks for the delivery date and
  time when the shipment is already delivered.
- DISPATCHED/PICKUP_TODAY: after "driver assigned?", ask whether the driver
  contact information is updated; if not, collect the driver's name and
  phone (answer stored in `driver_confirmed`, contact in `driver`). Phone
  numbers carry a country code, `+1` by default.
- Dispatcher contacts (`DISPATCHER`, `SECONDARY_DISPATCHER`) are asked about
  the driver in the third person; other contact types use the driver
  wording.
- No "First"/"Second" wording and no shipment ID when a call covers one
  shipment; already-answered questions are not re-asked.

## CONFIRMED (from "MDR Agent 3 – Voice API Integration Guide")

- MDR sends exactly one contact per call request; Voice API never selects
  an alternate number or the next contact. UPDATED 2026-09-28: MDR now
  sends `shipments[]` (an array, sometimes length 1) per call request
  instead of one shipment — see CLAUDE.md's "Multi-shipment calls" section.
- MDR owns all retry/cadence/next-contact/escalation decisions — Voice API
  only reports outcomes.
- Real webhook URL for pushing results, confirmed directly by the MDR team
  2026-09-16 (supersedes the integration guide's originally-described path):
  `POST https://staging.mydrayrate.com/api/voice/check-call-completed`, one
  shared URL for every event type, differentiated by `event_type`. Auth:
  Bearer token (`MDR_API_AUTH_TOKEN`), also confirmed 2026-09-16 — this is
  now live in both local and staging `.env`, no longer a placeholder.
- Immediate ack shape for `POST /mdr/call-requests`:
  `{success: true, mdr_call_id, voice_call_id, status: "QUEUED"}`. Voice API
  must not hold the request open until the call finishes.
- Inbound request now includes an explicit `questions[]` array (what MDR
  specifically wants asked this call) alongside `previous_summary` and
  `open_issue` (singular strings — NOT the earlier `previous_interactions[]`/
  `open_items[]` arrays).
- 4 call types: OUT_FOR_DELIVERY, PICKUP_TODAY, DISPATCHED, IN_TRANSIT.
  `PICKUP_TODAY` has a required first branch: ask whether pickup already
  happened before asking driver/ETA questions (MDR may still trigger this
  call type even after pickup happened, since TAI can lag).
- 5 contact types: DRIVER, DISPATCHER, SECONDARY_DISPATCHER, CARRIER_MAIN,
  AFTER_HOURS.
- One common `result` structure for every call type (guide §7A) — same
  field names regardless of `call_type`, irrelevant fields simply `null`.
  `true` = confirmed yes, `false` = confirmed no, `null` = unknown/not
  asked/not applicable.
- `appointment_status` enum: CONFIRMED, NOT_CONFIRMED, COMPLETED, MISSED,
  UNKNOWN. Voice API does NOT compute `AT_RISK` — that's MDR's job,
  comparing ETA/appointment time/current time/TAI data Voice API doesn't
  have.
- `confidence_score` (0.00–1.00) means how confident the AI is that it
  correctly understood the conversation — NOT a shipment-risk or carrier
  rating.
- `callback_after_minutes` is a number, not free text.
- **Escalation rule (confirmed):** `human_escalation_required = true` only
  for: truck breakdown/mechanical failure, an accident, driver cannot
  complete the move, carrier cannot perform the load, an appointment will
  definitely be missed, a serious safety issue, the contact specifically
  asks for a human, an important answer can't be confidently understood, or
  another serious operational issue outside the normal flow. When true,
  `escalation_reason` must briefly state which condition applied. When
  false, `escalation_reason` is `null`. See `docs/business-requirements.md`
  and the "Escalation" section of `prompt.ts`/`resultSchema.ts`.
- Unknown/unconfirmed fields must be `null` in the result — never fabricate
  or infer from prior context.
- **`call_summary` (2026-09-16, renamed from `summary` at MDR's request):**
  every response's per-call summary field (`CommonCallResult.call_summary`,
  and the top-level field on `CALL_DROPPED`/`CALLBACK_REQUESTED`) is named
  `call_summary` so MDR can copy it directly into `CallRequestPayload`'s
  `previous_summary` on their next call request for the same
  shipment/contact, without remapping field names.
- **`open_issue` added to the result (2026-09-16, requested by MDR):**
  `CommonCallResult.open_issue` — a nullable string, extracted post-call,
  describing anything raised on this call that's still unresolved and
  should be flagged on the NEXT call to this shipment/contact. Deliberately
  named to mirror `CallRequestPayload.open_issue` (the inbound field) so
  MDR can round-trip it directly: take this call's output `open_issue` and
  send it back as the next call's input `open_issue`.

## IVR / phone menu handling (2026-11-03; live on staging and production since 2026-11-16)
- **Confirmed by MDR:** applies to all contact types; LLM picks the closest option; nested menus; limits (4 levels, 6 presses, same menu 3 times = loop); no match / dead end / loop -> `NO_ACTION` with the reason inside `ivr_navigation`; menu ending in voicemail stays `VOICEMAIL`; person after the menu -> normal script from the start.
- **Accepted by MDR (Manas):** `NO_ACTION` event type and the optional `ivr_navigation` object. He will tell us if edits are needed.
- **To tell MDR:** new `ivr_navigation.outcome` / reason `IVR_NO_ANSWER` (menu navigated, then only recorded messages / hold, no person) — also `NO_ACTION`. MDR has no other IVR numbers; only BBL Freight is available for real-menu tests.
- **Open:** exact `NO_ACTION` payload shape on MDR's side (we send `call_summary`, `recording_url`, `transcript`).
- **Deployed 2026-11-16:** production on `fa75625`, production assistant updated with `assistant:create`. Production test `PROD-IVR-TEST-001` (simulator menu) passed: `CALL_COMPLETED`, `REACHED_PERSON`, delivered to MDR. MDR was told; BBL Freight retest with Frank is theirs to run.
- **Still untested:** menu ending in voicemail, `IVR_LOOP`, the 6-press limit, extension / account-number menu; filler words around the menu (prompt-only mitigation).
- **MDR has no other IVR numbers** (only BBL Freight +18885562309, office hours about 6:30 pm their time).

## shipment_update / contact_update (2026-11-04, requested by MDR)
- **Added:** two per-shipment result fields for CONTACT_UPDATE_REQUEST calls (see CLAUDE.md). `null` for other statuses (confirmed by the user), false/false when neither was given.
- **Open (confirm with MDR):** boolean `true`/`false` vs "yes"/"no" strings; whether confirming unchanged contacts should count as a contact update (we say no).

- **Open (found 2026-11-05):** MDR's real requests send `call_type: "CONTACT_UPDATE_REQUEST"` at the top level with the shipment `status` still `"DISPATCHED"`. `shipment_update` / `contact_update` currently key on the shipment status, so they come back `null` for those calls. Ask MDR whether the trigger should be the top-level `call_type` instead.


## BROKER contact (2026-11-24 to 2026-11-26, requested by MDR) — DONE, live on staging and production
- `contact.type` `BROKER` (and `BROKER_CALL`) gets the full carrier-representative flow; `call_type` is only stored/echoed (MDR's typo "BROKER_CLL" is harmless). The purpose line names "the driver, the dispatcher and the carrier representative" for brokers only. "broker" is never spoken.
- `requested_email` (MDR 2026-11-25): the address given on the call wins; confirming the one on file gives the on-file address instead of `null`.
- Deployed: staging 2026-11-25, production 2026-11-26 (`e5684cb`, `assistant:create` on both). MDR tested on staging and approved.
- **Open:** true/false vs "yes"/"no" for `shipment_update` / `contact_update` still unconfirmed.

## EMPTY_AT_WAREHOUSE / EMPTY_RETURN statuses (2026-12-24, requested by MDR) — built, tested locally, not deployed
- Two statuses with container questions and five per-shipment fields: `empty_pickup_confirmed`, `empty_pickup_date`, `empty_return_expected_date`, `empty_pickup_expected_date`, `empty_return_date` (null for every other status). Details in CLAUDE.md.
- Confirmed by MDR: statuses as above, return date when returned, expected return date when not returned, same contacts as other statuses (dispatcher / carrier rep / broker), shipment number in the opening (no container number).
- Local tests passed 2026-12-24: LOCAL-EC-001..006 (both warehouse branches, both return branches, carrier-rep menu flow, IN_TRANSIT regression). Pushed to GitHub `2b4886e`.
- **To do:** deploy to staging (`assistant:create`), MDR test, then production (`assistant:create`).
- **Open with MDR:** exact status spelling is assumed (`EMPTY_AT_WAREHOUSE` / `EMPTY_RETURN`, other casing/spacing also resolves); whether they also want an `empty_return_confirmed` boolean; a day without a time is stored as `00:00:00` after one follow-up.
