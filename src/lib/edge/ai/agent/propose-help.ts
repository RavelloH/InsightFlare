import {
  MAX_FUNNEL_STEPS,
  MIN_FUNNEL_STEPS,
} from "@/lib/edge/analytics/contract/funnel-config";

/** The tool, as the model gets it. */
export const PROPOSE_HELP = `Prepares something new for the user to save: a goal, a funnel, an annotation on the charts, or a dashboard. The user sees it below your answer with what it gives on the present data, can change it, and saves it or not. You save nothing, so never write that it was created. Use it only when the user asks to create, save, track or annotate something. Never use it to get a number for an answer: a question such as how many people paid asks for no funnel. Look up the real event names and pages first, and ask when it is not clear what should count. To correct a proposal, make it again. The proposal shows its conditions and numbers, so your text only says in one or two sentences what the user has to know to decide.

"site" is a name; without it, the site of the page. "name" is short and in the language of the question, whatever the language of the data.
{"id":"signup","kind":"goal","name":"…","filter":"event.name eq \\"signup\\""} — a condition as for --filter
{"id":"buy","kind":"funnel","name":"…","steps":[{"name":"…","filter":"page.path eq \\"/cart\\""},{"name":"…","filter":"event.name eq \\"@purchase\\""}]} — ${MIN_FUNNEL_STEPS} to ${MAX_FUNNEL_STEPS} steps in order, within one session; with "within_hours":168 a visitor may come back for the later steps
{"id":"release","kind":"annotation","name":"…","text":"…","at":"2026-12-20T14:00"} — "at" is a day or a minute, in the time zone of the user; "text" can be left out
{"id":"board","kind":"dashboard","name":"…","cards":["trend","sources"]} — a private dashboard of the cards you made in this conversation, by their ids
You cannot delete, edit what is saved, or change settings, members, alerts and scheduled reports. The dashboard has all of these: say that the user can do it there, with alerts and reports under the notifications of the team.`;
