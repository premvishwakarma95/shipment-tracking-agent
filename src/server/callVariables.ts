import type { CallRequestDoc } from "../db/models/CallRequest.js";
import { describeUtcNow } from "./timeFormat.js";
import { formatLocation, driverOnRecord, shipmentOpening, spokenSchedule, idDigitCount } from "./shipmentFacts.js";
import {
  STATUS_QUESTIONS,
  DISPATCHER_STATUS_QUESTIONS,
  inTransitQuestions,
  contactUpdateQuestions,
  carrierRepScript,
  carrierRepShipmentGuide,
  carrierRepContactQuestions,
  CARRIER_REP_CLOSING,
  DEFAULT_STATUS_QUESTIONS,
  DRIVER_ASSIGNED_BLOCK,
  driverOnRecordBlock,
} from "../assistant/prompt.js";

// Maps a CallRequest into the flat object of every {{variable}} referenced
// in src/assistant/prompt.ts, passed as assistantOverrides.variableValues
// on call creation (Vapi does the {{var}} substitution at call time).
// Must be kept in sync with prompt.ts.
//
// CHANGED 2026-09-28: MDR moved from one shipment per call to an array of
// shipments per call. The old flat per-call variables (shipment_id,
// call_type, call_type_questions, mdr_questions_text,
// previous_summary_text, open_issue_text) are retired in favor of
// {{shipments_block}} — one rendered block per shipment, each with its own
// context/questions — plus {{shipment_ids_text}} for the voicemail
// message, which can't reasonably itemize per-shipment detail.
export function buildCallVariables(doc: CallRequestDoc): Record<string, string> {
  const shipments = (doc.shipments ?? []) as ShipmentLike[];
  const contact = describeContact(doc.contact);
  const now = new Date();

  return {
    // Company name from the payload's calling_from; generic wording if MDR
    // didn't send one (no company name is hardcoded anywhere).
    calling_from: doc.calling_from?.trim() || "our company",
    // Who is being called, for the phone-menu (IVR) choice in the prompt.
    contact_type_note:
      ({
        DRIVER: "a driver",
        DISPATCHER: "a dispatcher",
        SECONDARY_DISPATCHER: "a secondary dispatcher",
        CARRIER_REPRESENTATIVE: "a carrier representative",
        BROKER_CALL: "a broker contact",
        BROKER: "a broker contact",
      } as Record<string, string>)[doc.contact?.type ?? ""] ?? "a carrier contact",
    // Spoken at the very end of the call, drivers only.
    closing_wish: contact.isDriver ? " Drive safe." : " Have a good day.",
    // The whole spoken closing (END_CALL_MESSAGE = "{{closing_line}} [short pause]").
    closing_line: contact.isCarrierRep
      ? CARRIER_REP_CLOSING
      : `Alright, thanks for the update.${contact.isDriver ? " Drive safe." : " Have a good day."} Goodbye.`,
    // CARRIER_REPRESENTATIVE only: MDR's revised script (empty for everyone else).
    carrier_rep_script: contact.isCarrierRep
      ? carrierRepScript({
          count: shipments.length,
          broker: contact.isBroker,
          callingFrom: doc.calling_from?.trim() || "our company",
          greetingName: greetingName(doc.contact?.name),
          email: typeof doc.contact?.email === "string" && doc.contact.email.trim() ? doc.contact.email.trim() : null,
        })
      : "",
    // Name from the payload's contact.name, for greeting the person by first name.
    contact_name: contactName(doc.contact?.name),
    greeting_name: greetingName(doc.contact?.name),
    call_start_utc: describeUtcNow(now),
    contact_context: contact.promptContext,
    contact_summary_note: contact.summaryNote,
    shipment_ids_text: shipments.map((s, i) => shipmentId(s, i)).join(", "),
    shipments_block: shipments.map((s, i) => renderShipmentBlock(s, i, contact.isDispatcher || contact.isCarrierRep || contact.isBroker, shipments.length > 1, now, contact.isDriver, contact.isCarrierRep, contact.isBroker)).join("\n\n"),
    shipment_wording_rule: shipmentWordingRule(shipments.length),
    // Single shipment: the exact "about shipment …, route, scheduled …" text for
    // the introduction. Several shipments: none (the intro stays generic and each
    // shipment is named when the agent reaches it, see shipments_block).
    single_shipment_id_note:
      shipments.length === 1
        ? `The shipment ID has ${idDigitCount(shipmentId(shipments[0]!, 0))} digits — say ALL of them, including the last one.`
        : "",
    single_shipment_intro:
      shipments.length === 1
        ? shipmentOpening(shipments[0]!, shipmentId(shipments[0]!, 0), resolveStatusKey(String(shipments[0]!.status ?? "")), now)
        : "",
  };
}

// Added 2026-10-06 after MDR feedback: with a single shipment the agent
// said "First, can you tell me where you are now?" — ordinal/transition
// wording only makes sense when there's more than one shipment. Rendered
// as a variable (not static prompt text) so the single-shipment case can
// explicitly override the multi-shipment "say its shipment ID once"
// instruction above it.
function shipmentWordingRule(count: number): string {
  if (count === 1) {
    return `This call covers exactly ONE shipment. Ask its questions directly, one at a time. Do NOT use ordinal or sequencing words such as "first", "second", "next", "then" or "finally" to introduce a question, do NOT say "for a different shipment", and do NOT repeat the shipment ID in questions (it is said once, in the introduction) — this overrides any instruction above to say the ID. Just ask, e.g. "Where are you now?" or "What is your current ETA?".`;
  }
  return `This call covers ${count} shipments. Use sequencing words such as "first", "second" or "next" only to move between shipments, never between questions within the same shipment.`;
}

interface ShipmentLike {
  shipment_id?: unknown;
  status?: unknown;
  questions?: unknown;
  previous_summary?: unknown;
  open_issue?: unknown;
  [key: string]: unknown;
}

function shipmentId(shipment: ShipmentLike, index: number): string {
  return typeof shipment.shipment_id === "string" && shipment.shipment_id
    ? shipment.shipment_id
    : `unknown-${index + 1}`;
}

// Added 2026-10-12: with a previous summary on a shipment the agent still asked
// every question cold (a real call, LOCAL-PREV-001) and only mentioned the
// earlier delay when the caller asked. An inline instruction on that shipment
// is followed far more reliably than the general rule further down the prompt.
const PREVIOUS_CONTEXT_RULE = `USE THE PREVIOUS SUMMARY / OPEN ISSUE ABOVE for this shipment: do NOT ask the questions it already answers cold. Instead say what it states and ask whether it is still correct, e.g. "Earlier we were advised the ETA was about 2:30 PM — is that still correct?" or "Earlier there was a traffic delay — is that still the case?". If the answer changed, take the new answer (ask a normal follow-up if needed). Anything the previous summary does NOT cover, ask normally. Keep it to one short sentence per question. (On a call with several shipments, still say this shipment's ID first when you start it, then use the previous summary.)`;

// PICKUP_TODAY / DISPATCHED: when MDR already named the driver, confirm that driver
// instead of asking "Has a driver been assigned?" cold.
function withDriverOnRecord(
  questions: string,
  statusKey: string | null,
  driver: ReturnType<typeof driverOnRecord>,
  speakingToDriver: boolean,
): string {
  if (!driver || (statusKey !== "PICKUP_TODAY" && statusKey !== "DISPATCHED")) return questions;
  if (!questions.includes(DRIVER_ASSIGNED_BLOCK)) return questions;
  return questions.replace(DRIVER_ASSIGNED_BLOCK, driverOnRecordBlock(driver, speakingToDriver));
}

const DIGIT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const CARRIER_STATUS_PHRASE: Record<string, string> = {
  OUT_FOR_DELIVERY: "out for delivery",
  PICKUP_TODAY: "scheduled for pickup today",
  DISPATCHED: "dispatched",
  IN_TRANSIT: "in transit",
  CONTACT_UPDATE_REQUEST: "needing a contact update",
  EMPTY_AT_WAREHOUSE: "an empty container at the warehouse",
  EMPTY_RETURN: "an empty container return",
};

// The script's per-shipment opening for a carrier representative: ID, route
// and the status we currently show.
function carrierRepOpening(shipment: ShipmentLike, id: string, statusKey: string | null, first: boolean): string {
  const from = formatLocation(shipment.pickup_location);
  const to = formatLocation(shipment.delivery_location);
  const route = from && to ? `${first ? "going " : ""}from ${from} to ${to}` : "";
  const phrase = (statusKey && CARRIER_STATUS_PHRASE[statusKey]) || "";
  const showing = phrase ? (first ? `It's currently showing as ${phrase}.` : `We're showing this one as ${phrase}.`) : "";
  const lead = first ? "Perfect! Let's start with shipment" : "Alright, the next one is shipment";
  const text = `${lead} ${spokenIdForCarrier(id)}${route ? `, ${route}` : ""}. ${showing}`.trim();
  const words = spokenIdForCarrier(id)
    .split("")
    .map((ch) => (/\d/.test(ch) ? DIGIT_WORDS[Number(ch)] : ch === "," ? "," : ""))
    .filter(Boolean)
    .join(" ")
    .replace(/ ,/g, ",");
  return `When you start this shipment, say this, starting with "${lead}" (every digit of the ID, including the last — the ID has ${idDigitCount(id)} digits, said in groups; in words: ${words}; never skip, merge or change a digit — read exactly these digits, not a similar-looking ID): "${text}" This overrides any "Now, for a different shipment…" wording elsewhere. Then ask the open question below.`;
}

// Digits in groups ("1 3 1, 9 5 4, 1 4 7"): read as one run, the model kept
// "correcting" the real ID 131954147 to the more familiar 1 3 1 9 4 … pattern
// and dropped the 5 (4 of 7 local calls, 2026-10-26).
function spokenIdForCarrier(id: string): string {
  const digits = id.replace(/\D/g, "");
  if (!digits) return id;
  const size = digits.length % 3 === 0 ? 3 : 4;
  const groups: string[] = [];
  for (let i = 0; i < digits.length; i += size) groups.push(digits.slice(i, i + size).split("").join(" "));
  return groups.join(", ");
}

function renderShipmentBlock(
  shipment: ShipmentLike,
  index: number,
  isDispatcher: boolean,
  multi: boolean,
  now: Date,
  speakingToDriver: boolean,
  carrierRep = false,
  broker = false,
): string {
  const id = shipmentId(shipment, index);
  const status = typeof shipment.status === "string" ? shipment.status.trim() : "";

  const previousSummary =
    typeof shipment.previous_summary === "string" && shipment.previous_summary
      ? shipment.previous_summary
      : "None on file — this is the first contact for this shipment.";

  const openIssue =
    typeof shipment.open_issue === "string" && shipment.open_issue
      ? shipment.open_issue
      : "None.";

  const hasPrevious =
    (typeof shipment.previous_summary === "string" && shipment.previous_summary.trim() !== "") ||
    (typeof shipment.open_issue === "string" && shipment.open_issue.trim() !== "");
  const previousUse = hasPrevious ? `\n${PREVIOUS_CONTEXT_RULE}\n` : "";

  // MDR's own questions[] repeats "Has a driver been assigned?" — with a
  // driver already on record that one must not be asked cold (see
  // withDriverOnRecord), so drop it from MDR's list for PICKUP_TODAY/DISPATCHED.
  const keyForQuestions = resolveStatusKey(status);
  const driverKnown =
    driverOnRecord(shipment) !== null && (keyForQuestions === "PICKUP_TODAY" || keyForQuestions === "DISPATCHED");
  const mdrQuestions = renderMdrQuestions(shipment.questions, driverKnown, STANDARD_QUESTION_PATTERNS[keyForQuestions ?? ""]);
  const details = renderShipmentDetails(shipment, status, now);
  const opening = carrierRep
    ? `\n${carrierRepOpening(shipment, id, resolveStatusKey(status), index === 0)}\n`
    : multi
    ? `\nWhen you start this shipment, name it like this and say ALL of it — the ID (say every digit, including the last), the route and the schedule (say it naturally, once): "${shipmentOpening(shipment, id, resolveStatusKey(status), now)}".\n`
    : "";
  const statusKey = resolveStatusKey(status);

  const onRecord = driverOnRecord(shipment);
  const noScheduleTransit = statusKey === "IN_TRANSIT" && !spokenSchedule(shipment, statusKey, now);
  const statusDefaults = (dispatcherWording: boolean) =>
    noScheduleTransit ? inTransitQuestions(dispatcherWording, false) : questionsForStatusKey(statusKey, dispatcherWording);
  let defaultQuestions: string;
  if (statusKey === "CONTACT_UPDATE_REQUEST") {
    // A broker contact (BROKER_CALL) is, like a carrier rep, neither the driver
    // nor the dispatcher: only the driver and dispatcher on record are checked.
    defaultQuestions = broker
      ? carrierRepContactQuestions(onRecord, "a broker contact (never say the word \"broker\" aloud)")
      : carrierRep
      ? carrierRepContactQuestions(onRecord)
      : contactUpdateQuestions(isDispatcher, onRecord);
  } else if (carrierRep) {
    defaultQuestions = carrierRepShipmentGuide({
      first: index === 0,
      isPickup: statusKey === "PICKUP_TODAY" || statusKey === "DISPATCHED",
      defaults: statusDefaults(true),
    });
  } else {
    defaultQuestions = statusDefaults(isDispatcher);
  }

  return `
## Shipment ${index + 1}: ${id}${status ? ` — status: ${status}` : ""}
${opening}
Shipment details (share ONLY if the caller asks about them):
${details}

Previous summary: ${previousSummary}
Open issue to reconfirm: ${openIssue}
${previousUse}
Questions MDR specifically wants answered for this shipment:
${mdrQuestions}

Default questions for this shipment's status:
${withDriverOnRecord(defaultQuestions, statusKey, driverOnRecord(shipment), speakingToDriver)}
`.trim();
}

// Plain facts from the call request that a caller may ask about mid-call
// ("what's the pickup date?"). Only fields MDR actually sent are listed.
const DETAIL_FIELDS: Array<[string, string]> = [
  ["pickup_date", "Scheduled pickup date"],
  ["estimated_delivery_date", "Estimated delivery date"],
  ["delivery_appointment", "Delivery appointment time"],
  ["carrier_name", "Carrier"],
];

function renderShipmentDetails(shipment: ShipmentLike, status: string, now: Date): string {
  const lines: string[] = [];
  if (status) lines.push(`- Status: ${status.replace(/_/g, " ").toLowerCase()}`);
  const sched = spokenSchedule(shipment, resolveStatusKey(status), now);
  if (sched) lines.push(`- Scheduled ${sched.kind} time (say it like this): ${sched.phrase}`);
  const from = formatLocation(shipment.pickup_location);
  const to = formatLocation(shipment.delivery_location);
  if (from && to) lines.push(`- Route: from ${from} to ${to}`);
  else if (from) lines.push(`- Picks up in: ${from}`);
  else if (to) lines.push(`- Delivers to: ${to}`);
  const driver = driverOnRecord(shipment);
  if (driver) {
    const who = driver.name ?? "name not on record";
    const phone = driver.phoneLast4 ? `, phone number ending in ${driver.phoneLast4}` : "";
    lines.push(`- Driver on record: ${who}${phone}`);
    if (driver.phoneSpoken) {
      lines.push(
        `- Driver's full phone number (read it out ONLY if the caller asks for it, digit by digit${
          driver.name ? ` — it is ${driver.name}'s number` : ""
        }; otherwise just say "ending in ${driver.phoneLast4}"): ${driver.phoneSpoken}`,
      );
    }
  }
  for (const [key, label] of DETAIL_FIELDS) {
    const v = shipment[key];
    if (typeof v === "string" && v.trim()) lines.push(`- ${label}: ${v.trim()}`);
  }
  return lines.length ? lines.join("\n") : "- (no extra details were provided)";
}

// Statuses whose default questions are now a decision tree (prompt.ts). MDR's
// questions[] repeats the old flat defaults for that status ("Where is the driver
// currently?", "What is the driver's current ETA?", ...); listing them again would
// make the agent ask them regardless of the tree, so they are dropped here and only
// genuinely extra MDR questions are kept.
const STANDARD_QUESTION_PATTERNS: Record<string, RegExp> = {
  PICKUP_TODAY: /\beta\b|arriv|delay|appointment (is )?confirmed|pickup appointment/i,
  CONTACT_UPDATE_REQUEST: /driver|dispatcher|name|phone|number|email|contact/i,
  IN_TRANSIT: /where|location|\beta\b|arrival|delay|on track|on schedule/i,
  DISPATCHED: /equipment|pickup (date|time)|appointment|delay/i,
  OUT_FOR_DELIVERY: /where|location|\beta\b|arrival|delay|deliver(y|ed)\b.*\b(happen|yet|complete)|has delivery/i,
  EMPTY_AT_WAREHOUSE: /empty|container|pick(ed)? ?up|return|terminal/i,
  EMPTY_RETURN: /empty|container|return|terminal/i,
};

function renderMdrQuestions(questions: unknown, dropDriverAssigned = false, dropStandard?: RegExp): string {
  if (!Array.isArray(questions) || questions.length === 0) {
    return "None beyond the default questions below.";
  }
  const kept = questions
    .filter((q) => !(dropDriverAssigned && /driver.*(assigned|been assigned)|assigned.*driver/i.test(String(q))))
    .filter((q) => !(dropStandard && dropStandard.test(String(q))));
  if (kept.length === 0) return "None beyond the default questions below.";
  return kept.map((q) => `- ${String(q)}`).join("\n");
}

// CHANGED 2026-09-28: MDR is moving to sending `status` as an exact
// uppercase-with-underscore value matching STATUS_QUESTIONS's keys
// directly (e.g. "OUT_FOR_DELIVERY") rather than free text — confirmed by
// the user, who is informing MDR of this expected format. Primary match is
// now an exact normalized-key lookup (uppercase, non-alphanumerics ->
// underscore), which also happens to still match the old free-text style
// ("Out for Delivery" normalizes to "OUT_FOR_DELIVERY") for backward
// compatibility during any transition. Substring keyword matching is kept
// only as a secondary fallback for wording that doesn't normalize to an
// exact key (e.g. "Out for Delivery Today"). Falls back to a generic
// question set (with a warning) rather than asking nothing for a shipment
// whose status doesn't match anything known.
const STATUS_KEYWORD_MAP: Array<{ keywords: string[]; key: keyof typeof STATUS_QUESTIONS }> = [
  { keywords: ["empty at warehouse", "empty at the warehouse", "empty warehouse"], key: "EMPTY_AT_WAREHOUSE" },
  { keywords: ["empty return", "empty container return", "return empty"], key: "EMPTY_RETURN" },
  { keywords: ["out for delivery"], key: "OUT_FOR_DELIVERY" },
  { keywords: ["pickup", "pick up", "pick-up"], key: "PICKUP_TODAY" },
  { keywords: ["dispatch"], key: "DISPATCHED" },
  { keywords: ["transit"], key: "IN_TRANSIT" },
  { keywords: ["contact update", "contact_update", "update contact"], key: "CONTACT_UPDATE_REQUEST" },
];

function normalizeStatusKey(status: string): string {
  return status
    .toUpperCase()
    .trim()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function resolveStatusKey(status: string): keyof typeof STATUS_QUESTIONS | null {
  if (!status) return null;

  const normalized = normalizeStatusKey(status);
  if (normalized in STATUS_QUESTIONS) {
    return normalized as keyof typeof STATUS_QUESTIONS;
  }

  const lower = status.toLowerCase();
  for (const { keywords, key } of STATUS_KEYWORD_MAP) {
    if (keywords.some((k) => lower.includes(k))) {
      return key;
    }
  }

  return null;
}

function questionsForStatusKey(key: keyof typeof STATUS_QUESTIONS | null, isDispatcher: boolean): string {
  if (!key) {
    console.warn("[callVariables] shipment status didn't match any known question set — using default");
    return DEFAULT_STATUS_QUESTIONS;
  }
  if (isDispatcher && key in DISPATCHER_STATUS_QUESTIONS) {
    return DISPATCHER_STATUS_QUESTIONS[key];
  }
  return STATUS_QUESTIONS[key];
}

// The summaryNote deliberately omits the contact's NAME: when it included
// it, the extraction pass copied it into dispatcher_name even though no
// contact details were ever collected (confirmed 2026-10-06,
// LOCAL-DISPATCHED-TEST-015: dispatcher {name: "Test Dispatcher"} appeared
// in the result on a call that never asked for it).
//
// Added 2026-10-06 per MDR feedback: the model was never told who it was
// talking to, so a dispatcher's call could be summarized as "the driver
// confirmed ...". DISPATCHER and SECONDARY_DISPATCHER get the dispatcher
// question wording (DISPATCHER_STATUS_QUESTIONS); every other contact type
// (DRIVER, CARRIER_MAIN, AFTER_HOURS, CARRIER_REPRESENTATIVE) gets the
// default driver-facing wording — confirmed with the user 2026-10-06.
const NAME_TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "mx"]);

function contactName(name: unknown): string {
  return typeof name === "string" && name.trim() ? name.trim() : "the contact";
}

// " John" (leading space) so the prompt can say "Hi{{greeting_name}}," and
// read "Hi," when MDR sent no usable name.
function greetingName(name: unknown): string {
  if (typeof name !== "string") return "";
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts.find((p) => !NAME_TITLES.has(p.replace(/\./g, "").toLowerCase()));
  return first && /^[\p{L}'’-]+$/u.test(first) ? ` ${first}` : "";
}

function describeContact(contact: CallRequestDoc["contact"] | undefined): {
  isDispatcher: boolean;
  isDriver: boolean;
  isCarrierRep: boolean;
  isBroker: boolean;
  promptContext: string;
  summaryNote: string;
} {
  const type = contact?.type ?? "";
  const name = contact?.name?.trim() || "the contact";
  const isDispatcher = type === "DISPATCHER" || type === "SECONDARY_DISPATCHER";

  const role = (
    {
      DRIVER: "driver",
      DISPATCHER: "dispatcher",
      SECONDARY_DISPATCHER: "dispatcher",
      CARRIER_MAIN: "carrier representative",
      CARRIER_REPRESENTATIVE: "carrier representative",
      AFTER_HOURS: "after-hours contact",
      BROKER_CALL: "broker contact",
      BROKER: "broker contact",
    } as Record<string, string>
  )[type] ?? "contact";

  // MDR (2026-11-25): a broker contact gets the SAME call flow as a carrier
  // representative (intro, options menu, updates / contact changes / email), so
  // isCarrierRep is true for it too; isBroker only changes the wording (never
  // say "broker" aloud).
  const isBroker = type === "BROKER" || type === "BROKER_CALL";
  const isCarrierRep = type === "CARRIER_REPRESENTATIVE" || isBroker;

  const promptContext = isBroker
    ? `You are speaking with ${name}, a broker contact — NOT the driver or the dispatcher (never say the word "broker" aloud). Refer to "the driver" and "the dispatcher" in the third person; "you" always means the person you are speaking with.`
    : isCarrierRep
    ?`You are speaking with ${name}, a carrier representative — NOT the driver or the dispatcher. Whenever you ask about a driver (location, ETA, delay, delivery), refer to "the driver" in the third person; "you" always means the carrier representative.`
    : isDispatcher
    ? `You are speaking with ${name}, the ${role} — NOT the driver. Whenever you ask about the driver (location, ETA, delay, delivery), refer to "the driver" in the third person; "you" always means the ${role}.`
    : `You are speaking with ${name}, the ${role}. "You" in the questions below refers to them.`;

  const summaryNote = isDispatcher || isCarrierRep || isBroker
    ? `The person on this call is the ${role} — NOT the driver. In every call_summary, attribute what they said to "the ${role}" (e.g. "The ${role} said the driver is ..."), and never call them "the driver".`
    : `The person on this call is the ${role}. In every call_summary, attribute what they said to "the ${role}", not to a different role.`;

  return { isDispatcher, isDriver: type === "DRIVER", isCarrierRep, isBroker, promptContext, summaryNote };
}
