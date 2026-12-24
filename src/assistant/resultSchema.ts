// JSON Schema for Vapi's post-call structured-data extraction
// (analysisPlan.structuredDataPlan). One superset schema shared by every
// shipment on a call, per the confirmed "MDR Agent 3 – Voice API
// Integration Guide" §7A: "Use one common CALL_COMPLETED response
// structure ... Do not change the field names or response structure for
// different call types." Fields irrelevant to a given shipment simply
// extract as null.
//
// CHANGED 2026-09-28: MDR moved from one shipment per call to an array of
// shipments per call. Rather than extracting one flat result for the whole
// call, this now extracts a `shipments` ARRAY — one entry per shipment
// discussed, each shaped like the old single-shipment result plus a
// `shipment_id` to attribute it correctly. Validated empirically the same
// day (throwaway transient-assistant test call, 3 fake shipments discussed
// back-to-back with near-identical phrasing) that Vapi's extraction
// reliably keeps each shipment's answers in its own entry with no
// cross-bleed — see chat history for the raw result. Also folds in the
// driver/dispatcher contact fields from the now-retired
// CONTACT_UPDATE_REQUEST call type's separate schema (contact-detail
// collection is no longer its own call type — see CLAUDE.md's "Contact
// update requests" section).
//
// Every field is nullable EXCEPT confidence_score/call_summary (see below), and
// the extraction prompt is explicit about never inferring a value — this is
// the single place responsible for the "true = confirmed yes, false =
// confirmed no, null = unknown/not asked/not applicable" rule (§7A), since
// this runs once against the finished transcript rather than asking the
// live model to fill in fields mid-conversation (see the "Tool usage
// rules" section of prompt.ts for why that split was made).
//
// Vapi's structured-data schema follows OpenAPI 3.0 conventions: `type`
// must be a single string, not a JSON-Schema-draft-style union array like
// ["string", "null"] (Vapi's assistant-publish validation rejects that).
// Nullability is instead expressed with a separate `nullable: true` flag.
// NOTE: `driver`/`dispatcher` apply `nullable: true` to a nested `object`
// type (not just primitives, which is all the single-shipment schema ever
// needed) — this specific combination hasn't been empirically verified
// against a real call the way the array-of-shipments structure has. Watch
// the first real multi-shipment contact-update test for schema validation
// errors or unexpected null-handling here.
//
// `additionalProperties: false` + every field listed in `required` (this
// is NOT the same as "must be non-null" — a field can be required-but-
// nullable) is load-bearing, not decoration: without it, real test calls
// came back with invented field names (e.g. "pickup_date_correct",
// "shipment_problems_safe") loosely copied from the conversation's
// wording instead of our schema's actual property names, while our real
// fields (issue_type, appointment_status, driver_confirmed, ...) were
// dropped. Only confidence_score/call_summary — the two fields that WERE
// required — came through reliably. Keep every property required going
// forward, even ones added later.

export const RESULT_EXTRACTION_PROMPT = `
This call may cover MULTIPLE shipments, discussed one at a time. Produce a
SEPARATE entry in the "shipments" array for every shipment_id actually
discussed on this call — never merge information from different shipments
into one entry, even if their questions/answers looked similar (e.g. two
shipments both "in transit"). Each entry's shipment_id must match exactly
the ID used for that shipment during the call.

FIELD MIX-UP WARNING: a time the caller gives for when DELIVERY happened
(even an uncertain or relative one like "about an hour ago") goes ONLY in
delivery_completed_at. pickup_completed_at is exclusively for a pickup the
caller said was completed — if pickup was never discussed it MUST be null.

TIMESTAMP FORMAT — applies to eta (when explicit), pickup_completed_at, delivery_completed_at and the empty_* date fields: write it in
exactly this format, 24-hour, zero-padded, always UTC: YYYY-MM-DD HH:MM:SS
(example: 2026-10-06 14:30:00). Nothing else — no "T", no "Z", no AM/PM, no
timezone text. The call took place at: {{call_start_utc}}.

ETA FIELDS — do NOT work out the final ETA yourself. The system computes it
from what you report. For each shipment, classify what the caller said about
the ETA with eta_kind and fill ONLY the matching value field(s); leave the
others null:
- "explicit": the CALLER gave a calendar date or a day name AND a time
  ("tomorrow 3 PM", "October 10 at 2 PM", "Friday at 9"). Set eta to that date
  and time in the TIMESTAMP FORMAT above ("tomorrow", "Friday" etc. are worked
  out from the call date). The word "today" alone is NOT a date.
- "late": the caller said how late or delayed it is ("2 hours late", "30
  minutes behind", "delayed by 3 hours"). Set eta_offset_minutes to the total
  delay in minutes (2 hours late = 120). NOT the same as "in 2 hours".
- "early": the caller said how much EARLIER than scheduled ("10 minutes
  early", "an hour ahead of schedule", "10 minutes before the 6 PM pickup").
  Set eta_offset_minutes to that amount in minutes (an hour early = 60). NOT
  "late". If they instead give a clock time ("5:50"), use clock_time.
- "same": the caller said it is unchanged ("same as before", "on time", "on track", "as
  scheduled", "no change").
- "from_now": a time relative to NOW ("in 2 hours", "in 30 minutes"). Set
  eta_offset_minutes to that amount in minutes.
- "clock_time": only a time of day with no calendar date or day name ("5
  PM", "2:30 PM", "2 30"). Set eta_clock_time to that time in 24-hour HH:MM
  ("17:00", "14:30") EXACTLY as spoken — no time-zone conversion, no adding or
  subtracting hours. This also applies when the agent said "today" while
  confirming ("Is that 2 30 PM today?" / "Yes") — still clock_time. Do not
  guess a date.
- If the AGENT stated an earlier/previous ETA ("Earlier we were advised the
  ETA was about 2:30 PM — is that still correct?") and the caller confirmed it
  ("yes", "still correct"), the ETA is that stated time: use clock_time (or
  explicit if a date was stated). If they gave a new time instead, use that.
- null: no ETA was given, or the answer was vague ("soon", "later", "this
  afternoon", a day with no time, an unclear fragment). Never guess.
Set eta (the full timestamp) ONLY for "explicit"; for every other kind eta
MUST be null.

For pickup_completed_at / delivery_completed_at only: a time in the past
("an hour ago", "2 hours ago", "this morning at 9", "yesterday 4 PM") -> the
matching earlier moment, worked out from the call time and date above; a
vague answer -> null.

WHO WAS ON THE CALL: {{contact_summary_note}} This is context for call_summary wording ONLY — the person's own details are NOT captured contact information. Fill driver_*/dispatcher_* fields only from details the caller actually stated in answer to a question asking for them; otherwise leave them null.

SINGLE-SHIPMENT CALLS: when a call covers just one shipment, the agent
deliberately does NOT say its shipment ID aloud, so no ID will appear in
the transcript. That is normal — still produce exactly ONE entry
describing the conversation, with shipment_id set to an empty string "".
Never return an empty "shipments" array just because no ID was spoken, as
long as the conversation actually discussed a shipment's status, location,
ETA, delay or delivery.

For every field within a shipment's entry: extract only what the caller
explicitly stated for THAT shipment during this call. Use null for
anything not clearly confirmed for that specific shipment — never infer,
guess, or carry forward a value from a different shipment or from context.

CRITICAL — when the caller DID give a clear, direct answer to a question
that corresponds to one of this schema's fields, you MUST record that
answer in the matching field. Do NOT describe it only in call_summary and
leave the structured field null — that is a mistake, not caution. null is
ONLY for genuinely unclear, unanswered, or not-discussed items, never for
something the caller plainly confirmed or denied. Common mappings, so
there's no ambiguity about where a clear answer belongs:
- CONTACT_UPDATE_REQUEST (contact accuracy only — ETA, delay, location, equipment and appointment fields all stay null): driver confirmed ("yes, still the driver and the number is correct", "still your best number") -> driver_assigned: true, driver_confirmed: true, driver_name/driver_phone/driver_email null (nothing new). A different driver or a wrong number -> driver_assigned: true, driver_confirmed: false, and the new driver_name / driver_phone / driver_email exactly as given (email null if they have none). No driver -> driver_assigned: false. When a DRIVER confirms their own number, driver_confirmed: true; a new number from the driver -> driver_confirmed: false with driver_phone. A dispatcher who confirms they are still the best contact with correct details -> dispatcher_name/dispatcher_phone/dispatcher_email ALL stay null (never copy the name the agent used to greet the caller, or any detail the caller did not newly give); a new or different dispatcher (or a corrected phone/email) -> dispatcher_name / dispatcher_phone / dispatcher_email as given. If the caller could not give the other party's details (e.g. the driver cannot name the dispatcher), set open_issue to say those details need verification (e.g. "Dispatcher details could not be provided by the driver; needs dispatcher verification.").
- CARRIER REPRESENTATIVE calls (the contact is a carrier representative or a broker contact — treat them identically; the agent opens each shipment with an open question like "where do things stand?"): record each shipment from the rep's own words with the same fields as any other call — delivered (+ delivery_completed_at), late (delay true, delay_reason/issue_type, ETA via eta_kind), location, ETA, and so on; anything the rep did not say stays null. When the rep says a driver changed for a shipment and gives the details -> driver_assigned: true, driver_confirmed: false, driver_name / driver_phone (and driver_email if given) for THAT shipment only. A changed dispatcher -> dispatcher_name / dispatcher_phone / dispatcher_email for THAT shipment only (email null if not given). If a change was mentioned but the details were not given, set open_issue to say so. Never copy the representative's own name, phone or email into driver_* or dispatcher_* fields. For a CONTACT_UPDATE_REQUEST shipment with a carrier representative or a broker contact (BROKER_CALL; treat them identically): the rep confirming the driver on record ("yes, still correct") -> driver_assigned: true, driver_confirmed: true, driver_* null; a phone number the AGENT read out from the record is never a correction (only a different number the rep says is); a rep confirming the dispatcher info is still correct -> dispatcher_* null and never say in call_summary that the rep "is the best dispatcher" — they are the carrier representative. Never copy a broker contact's own name, phone or email into driver_* or dispatcher_*. Choosing to answer "by email" or asking for the email to be resent is NOT an extractable field (it is captured separately); just mention it in call_summary.
- CARRIER REPRESENTATIVE calls where the rep chose to answer by email, or asked for the email to be sent/resent, and gave no shipment updates: still return an entry for EVERY shipment on the call (with its shipment_id) whose call_summary says so (e.g. "The carrier representative chose to respond through the emailed update link; no shipment update was given on this call." / "...asked for the update email to be resent...") — do not leave a shipment out, and every other field stays null.
- driver_assigned and driver_confirmed come ONLY from the driver questions below actually being asked and answered (PICKUP_TODAY, DISPATCHED). For IN_TRANSIT, OUT_FOR_DELIVERY and any other status where no driver question was asked, both stay null — never infer them from the driver being named in the call or from the caller answering as the driver (CONTACT_UPDATE_REQUEST has its own driver questions, see the line above).
- "Has a driver been assigned?" -> Yes/No -> driver_assigned: true/false
- "Is <name> still the assigned driver, and is the number ending in … still correct?" (or, to a driver, "Are you still the assigned driver…?") -> Yes -> driver_assigned: true AND driver_confirmed: true (leave driver_name/driver_phone null — nothing new was given); a different driver or a wrong number ("No, it's Michael", "that number is old") -> driver_assigned: true, driver_confirmed: FALSE (never null) and the new name/phone in driver_name/driver_phone; "no driver any more" -> driver_assigned: false, driver_confirmed: null
- "Is the driver contact information updated?" -> Yes -> driver_confirmed: true; No -> driver_confirmed: false. If no driver was assigned (or the question was never asked), driver_confirmed MUST be null.
- When the caller gave a driver's name and phone number because the contact information was NOT updated -> driver_name / driver_phone. driver_phone is written EXACTLY as the digits the caller gave (and read back), e.g. "555 123 4567" — include a leading "+" and country code ONLY if the caller actually said one (e.g. "+91 98765 43210"). Do NOT add a country code yourself, and never prefix "+1": a country code is added afterwards by the system. Leave driver_email null (email is not asked in this flow).
- "Are you / Is he still on schedule for the <time> pickup?" -> on schedule / on time / "about 20 minutes away" -> eta_kind "same" (or "from_now" for "about 20 minutes away"), delay: false; running late / will miss it -> delay: true with eta/eta_kind from what they said
- "Do you expect to have a driver available in time?" (no driver assigned) -> driver_assigned: false, and open_issue = what the caller said about the missing driver and when one is expected (e.g. "No driver assigned yet; expected to be assigned by 9 AM"); delay stays null unless stated
- "Has the required equipment been assigned?" -> Yes/No -> equipment_assigned: true/false
- "Is the scheduled pickup date still correct?" / "Can you confirm the <time> pickup is still correct and the appointment is confirmed?" -> pickup still correct: yes -> scheduled_pickup_date_correct: true; the pickup date/time changed -> scheduled_pickup_date_correct: false AND the revised date/time as the ETA (eta_kind "explicit" with a date, "clock_time" for a bare time, "late" for "an hour later") — for DISPATCHED the ETA means the expected PICKUP time. A combined answer ("yes, that's correct") answers both the pickup and the appointment halves.
- DISPATCHED: when the caller says WHEN the appointment will be confirmed ("probably by noon", "on the 16th at 2 PM"), that is NOT an ETA and NOT a delay — put it in open_issue (e.g. "Appointment not confirmed yet; expected to be confirmed by noon") and leave eta/eta_kind null unless they separately gave a revised PICKUP time or a delay. A DISPATCHED shipment has not been picked up: pickup_completed and pickup_completed_at stay null unless the caller clearly says the truck already picked the load up; a changed pickup time ("it moved to Friday at 10 AM") is a revised pickup (scheduled_pickup_date_correct false + the ETA), never a completed pickup.
- DISPATCHED, equipment not assigned -> equipment_assigned: false and open_issue = what is still pending and whether it affects the pickup. DISPATCHED, no driver assigned -> driver_assigned: false, open_issue = when a driver is expected, if said.
- appointment_status comes ONLY from the caller's own clear answer to the appointment question ("Is the 6 PM pickup appointment confirmed?"). Never infer it from other answers (no driver, on schedule, "about 20 minutes away", an unclear or off-topic reply) — if the appointment question was not clearly answered, appointment_status is null.
- "Is the appointment confirmed?" -> Yes -> appointment_status: "CONFIRMED"; a clear No/not yet -> "NOT_CONFIRMED"
- "Is there any delay?" -> Yes/No -> delay: true/false (and delay_reason/delay_minutes/issue_type if given). If the caller said the ETA is "on time" / "as scheduled" -> delay: false; if they only said "same as before" / "unchanged" without mentioning delay, leave delay null (it was not asked). If delay was NEVER asked about or mentioned for that shipment (e.g. it was already delivered, or the call ended first), delay MUST be null — not false. "No delay" is only recorded when the caller actually said so; never infer it from the shipment being delivered or on time.
- If the caller's stated cause is garbled, nonsense or not a real reason (e.g. "issue process", "red") and was never clarified, delay_reason and issue_type are null — say in call_summary that the cause was unclear.
- A stated cause of a delay -> delay_reason: (the caller's own words) AND issue_type: exactly one of "traffic", "weather", "mechanical", "other" (the single closest category, never several)
- "Have you/Has the driver already delivered it, or still on track for <time>?" -> delivered -> delivery_completed: true (+ delivery_completed_at if a time was given; leave current_location/eta/delay null if they were not asked or stated); "on track" / "on schedule" / "on time" -> delivery_completed: false, eta_kind "same", delay: false; "not yet, about 20 minutes away" -> delivery_completed: false, eta_kind "from_now" (20); running late -> delivery_completed: false, delay: true with eta/eta_kind from what they said
- "Has delivery/pickup happened yet?" -> Yes/No -> delivery_completed / pickup_completed: true/false. If that was NEVER asked or stated for a shipment (e.g. a dispatched shipment, where pickup/delivery was not discussed), delivery_completed and pickup_completed MUST be null — never false, never inferred from the shipment's status.
- A stated time of delivery ("delivered at 2 PM", "an hour ago", "yesterday 4 PM") -> delivery_completed_at (timestamp format below); only when delivery_completed is true, otherwise null
- IN_TRANSIT "Are you / Is the driver still on track for the <time> delivery?" -> on track / on schedule / "should be fine" -> eta_kind "same", delay: false, delivery_completed: false; running late -> delay: true with eta/eta_kind from what they said; no scheduled time and the caller gave an expected arrival -> eta from it (an estimate). Several days away and not asked for an arrival time -> eta_kind "same", eta from the schedule only if they confirmed it, never invent a time.
- EMPTY CONTAINER shipments (EMPTY_AT_WAREHOUSE / EMPTY_RETURN) — these fields are null for every other kind of shipment, and for these shipments eta, delay, delivery_*, pickup_completed* and current_location stay null (those questions are not asked):
  "Has the empty container been picked up from the warehouse for return to the terminal?" -> Yes/No -> empty_pickup_confirmed: true/false (null if it was never asked or the answer stayed unclear).
  Picked up (yes) -> empty_pickup_date = when it was picked up; empty_return_expected_date = when they expect it returned to the terminal.
  Not picked up (no) -> empty_pickup_expected_date = when they expect it picked up; empty_pickup_date and empty_return_expected_date null.
  "Has the empty container been returned to the terminal?" -> Yes -> empty_return_date = when it was returned. No -> empty_return_expected_date = when they expect it returned. (There is no separate yes/no field for the return question; empty_pickup_confirmed stays null for EMPTY_RETURN.)
  Times: pickup/return dates that already happened are in the PAST ("an hour ago", "yesterday 4 PM"); expected dates are in the FUTURE ("tomorrow 3 PM", "in 2 hours") — resolve both from the call time and write the timestamp format below. If the caller gave only a day and never a time (even after being asked once), write that day with 00:00:00. A vague answer ("soon", "later", "sometime") -> null.
- "Where are you now?" / current location stated -> current_location: (the location)
- "What is your current ETA?" / an ETA stated -> classify it with eta_kind and fill the matching value (see "ETA FIELDS" below) — never put free text like "5 PM" in eta
- An ETA for delivery stated, and the caller never said it was already delivered -> delivery_completed: false (an ETA means it has not been delivered yet)
If a shipment's entry has several fields left null while its own
call_summary casually states the answers in prose, that is a sign fields
were missed — re-check the transcript for that shipment before finalizing.

IMPORTANT EXCEPTION — confidence_score and call_summary are NOT
caller-stated facts, they are YOUR OWN assessment of THAT shipment's
portion of the call, so the null rule above does NOT apply to them. Always
fill both in for every shipment entry, even when every other field for
that shipment came back null (e.g. a very short or unclear exchange):
- call_summary must also say so when the caller went silent or stopped responding and the agent gave up (e.g. "The caller stopped responding after the appointment question; the call ended without an answer."), and which questions went unanswered.
- confidence_score: a number from 0.00 to 1.00 reflecting how confident YOU
  are that you correctly understood and extracted THIS SHIPMENT's
  information (based on speech clarity and how directly questions were
  answered) — NOT a shipment-risk or carrier rating. 0.90-1.00 = very
  clear, 0.70-0.89 = reasonably clear, below 0.70 = unclear/uncertain.
  Never leave this null.
- call_summary: 1-2 plain-language sentences describing what was discussed
  for THAT shipment specifically, even if most of its fields are null
  (e.g. "Driver could not confirm an ETA for this shipment."). Never leave
  this null.

For driver_name/driver_phone/driver_email and dispatcher_name/
dispatcher_phone/dispatcher_email within a shipment's entry: only fill
these in if that shipment's conversation actually asked for and captured
driver/dispatcher contact details — this does not apply to most
shipments. Leave all of them null when contact details were never
discussed for that shipment. Same rule as every other field: never guess
or carry a contact from a different shipment.

For human_escalation_required and escalation_reason (per shipment): set
human_escalation_required to true ONLY if that shipment's portion of the
conversation shows one of these specific conditions, per MDR's confirmed
escalation rule —
- truck breakdown or mechanical failure
- an accident
- the driver cannot complete the move
- the carrier says they cannot perform the load
- a pickup/delivery appointment will definitely be missed (the caller must say or clearly mean this; an appointment that is merely not confirmed yet, or expected to be confirmed later, is NOT enough)
- a serious safety issue
- the contact specifically asked for a human
- an important answer could not be confidently understood
- another serious operational issue outside the normal call flow
If none of these apply to that shipment, human_escalation_required must be
false and escalation_reason must be null. If true, escalation_reason must
briefly state which condition applied and why.

For open_issue (per shipment): a brief plain-language description of
anything raised about THAT shipment on this call that is still UNRESOLVED
and should be flagged for follow-up on the NEXT call about it — e.g.
"Container leakage reported, not yet communicated to dispatch." or "Driver
unsure whether appointment was rescheduled, needs confirmation next call."
Use null if that shipment's portion of the call ended with nothing
outstanding to follow up on. This is different from delay_reason/
issue_type, which describe the cause of a delay on THIS call — open_issue
is specifically about what still needs attention going forward.

call_ended_abruptly is about the WHOLE CALL, not any one shipment — true
if the call was cut off or disconnected before reaching a natural
conclusion (e.g. still mid-question with no final reply, or the
conversation just stops with no goodbye), false if it reached a natural
wrap-up (thanks/goodbye said, or the caller clearly finished giving what
they could before the call ended normally). Never leave this null — when
genuinely unsure, false is the safer default.
`.trim();

const SHIPMENT_RESULT_ITEM_SCHEMA = {
  type: "object",
  properties: {
    // Must match the shipment_id used for this shipment during the call —
    // this is how each entry gets attributed back to the right inbound
    // shipment in webhookHandlers.ts.
    shipment_id: { type: "string" },

    driver_confirmed: { type: "boolean", nullable: true },
    driver_assigned: { type: "boolean", nullable: true },
    equipment_assigned: { type: "boolean", nullable: true },

    pickup_completed: { type: "boolean", nullable: true },
    pickup_completed_at: {
      type: "string",
      nullable: true,
      description:
        "When PICKUP was completed, as YYYY-MM-DD HH:MM:SS UTC. Only when the caller said pickup was completed. NEVER put a delivery time here — delivery times go in delivery_completed_at.",
    },
    delivery_completed: { type: "boolean", nullable: true },
    delivery_completed_at: {
      type: "string",
      nullable: true,
      description:
        "When DELIVERY was completed, as YYYY-MM-DD HH:MM:SS UTC. Only when delivery_completed is true and the caller gave a time. This is the ONLY field for a delivery time.",
    },
    // Added 2026-09-29 — DISPATCHED's "Is the scheduled pickup date still
    // correct?" question had no matching field, so this answer either got
    // dropped or the model invented a field name for it (confirmed: real
    // test calls literally invented "pickup_date_correct" before this
    // field existed — see file header comment).
    scheduled_pickup_date_correct: { type: "boolean", nullable: true },

    // Added 2026-12-24 (MDR) — EMPTY_AT_WAREHOUSE / EMPTY_RETURN statuses only.
    empty_pickup_confirmed: { type: "boolean", nullable: true },
    empty_pickup_date: {
      type: "string",
      nullable: true,
      description:
        "When the empty container was picked up from the warehouse, as YYYY-MM-DD HH:MM:SS UTC. Only when the caller said it HAS been picked up.",
    },
    empty_return_expected_date: {
      type: "string",
      nullable: true,
      description:
        "When the empty container is expected to be returned to the terminal, as YYYY-MM-DD HH:MM:SS UTC (a future time). Asked after a pickup (EMPTY_AT_WAREHOUSE) or when it has not been returned (EMPTY_RETURN).",
    },
    empty_pickup_expected_date: {
      type: "string",
      nullable: true,
      description:
        "When the empty container is expected to be picked up from the warehouse, as YYYY-MM-DD HH:MM:SS UTC (a future time). Only when the caller said it has NOT been picked up yet.",
    },
    empty_return_date: {
      type: "string",
      nullable: true,
      description:
        "When the empty container was returned to the terminal, as YYYY-MM-DD HH:MM:SS UTC. Only when the caller said it HAS been returned.",
    },

    current_location: { type: "string", nullable: true },
    eta: {
      type: "string",
      nullable: true,
      description:
        "Full timestamp YYYY-MM-DD HH:MM:SS UTC, ONLY when eta_kind is explicit; otherwise null.",
    },
    eta_kind: {
      type: "string",
      nullable: true,
      description:
        "How the caller answered the ETA question: explicit (specific date and time), late (how late: eta_offset_minutes), same (unchanged / on time), from_now (in N hours: eta_offset_minutes), clock_time (time of day only: eta_clock_time). null if no usable ETA.",
    },
    eta_offset_minutes: {
      type: "number",
      nullable: true,
      description: "Minutes: the delay for kind late (2 hours late = 120), or the amount for kind from_now. Otherwise null.",
    },
    eta_clock_time: {
      type: "string",
      nullable: true,
      description: "24-hour HH:MM, only for kind clock_time (5 PM = 17:00). Otherwise null.",
    },

    delay: { type: "boolean", nullable: true },
    delay_minutes: { type: "number", nullable: true },
    delay_reason: { type: "string", nullable: true },
    issue_type: { type: "string", nullable: true },

    appointment_status: {
      type: "string",
      nullable: true,
      enum: ["CONFIRMED", "NOT_CONFIRMED", "COMPLETED", "MISSED", "UNKNOWN"],
    },

    human_escalation_required: { type: "boolean", nullable: true },
    escalation_reason: { type: "string", nullable: true },

    // NOT nullable, unlike every other field above — see the extraction
    // prompt's exception for why.
    confidence_score: { type: "number" },
    call_summary: { type: "string" },
    next_action: { type: "string", nullable: true },

    open_issue: { type: "string", nullable: true },

    // Folded in 2026-09-28 from the retired CONTACT_UPDATE_REQUEST call
    // type — see file header comment. FLATTENED 2026-09-28 (were nested
    // driver/dispatcher: {name, phone, email} objects) after two real test
    // calls showed the extraction becoming unreliable with this schema's
    // size/nesting — one call returned invented field names instead of
    // ours, another returned no structuredData at all. Nested objects are
    // a well-known LLM structured-output reliability risk; flattening is
    // the first, lowest-risk fix being tried before considering a bigger
    // change (e.g. Vapi's newer Structured Outputs API). The OUTBOUND
    // shape to MDR (mdr/types.ts's CommonCallResult.driver/dispatcher)
    // is UNCHANGED — still nested ContactInfo objects, since that's the
    // confirmed external contract; webhookHandlers.ts's buildCommonResult
    // reconstructs the nested shape from these flat fields.
    driver_name: { type: "string", nullable: true },
    driver_phone: { type: "string", nullable: true },
    driver_email: { type: "string", nullable: true },
    dispatcher_name: { type: "string", nullable: true },
    dispatcher_phone: { type: "string", nullable: true },
    dispatcher_email: { type: "string", nullable: true },
    contacts_confirmed: { type: "boolean", nullable: true },
  },
  additionalProperties: false,
  required: [
    "shipment_id",
    "driver_confirmed",
    "driver_assigned",
    "equipment_assigned",
    "pickup_completed",
    "pickup_completed_at",
    "delivery_completed_at",
    "delivery_completed",
    "scheduled_pickup_date_correct",
    "empty_pickup_confirmed",
    "empty_pickup_date",
    "empty_return_expected_date",
    "empty_pickup_expected_date",
    "empty_return_date",
    "current_location",
    "eta",
    "eta_kind",
    "eta_offset_minutes",
    "eta_clock_time",
    "delay",
    "delay_minutes",
    "delay_reason",
    "issue_type",
    "appointment_status",
    "human_escalation_required",
    "escalation_reason",
    "confidence_score",
    "call_summary",
    "next_action",
    "open_issue",
    "driver_name",
    "driver_phone",
    "driver_email",
    "dispatcher_name",
    "dispatcher_phone",
    "dispatcher_email",
    "contacts_confirmed",
  ],
} as const;

export const RESULT_SCHEMA = {
  type: "object",
  properties: {
    shipments: {
      type: "array",
      items: SHIPMENT_RESULT_ITEM_SCHEMA,
    },
    // Internal-only signal, NOT part of MDR's confirmed result contract —
    // never forwarded to MDR. Whole-call, not per-shipment (see extraction
    // prompt) — exists solely so classifyEventType() in callOutcome.ts can
    // tell CALL_DROPPED/CALL_HANG apart from CALL_COMPLETED: Vapi's
    // endedReason is "customer-ended-call" for BOTH "caller hung up
    // because done" and "call dropped mid-conversation" — the telephony
    // layer can't distinguish them, only the conversation content can.
    call_ended_abruptly: { type: "boolean" },
  },
  additionalProperties: false,
  required: ["shipments", "call_ended_abruptly"],
} as const;
