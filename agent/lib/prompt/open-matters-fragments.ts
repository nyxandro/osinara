/**
 * Prompt rules for the person's open matters (#639), in a live private chat that can set a wake-up.
 *
 * Exports:
 * - `OPEN_MATTERS_TITLE`: the title that tells the list's wake-up from the agent's long tasks.
 * - `OPEN_MATTERS_ROUTE`: its line among the routes, read as the first step of a turn is chosen.
 * - `OPEN_MATTERS_RULES`: what goes on the list, how it is kept, and what its wake-up does.
 *
 * Key constructs:
 * - There is no store of its own: one wake-up of the chat holds the whole list in its card, which the model reads in
 *   every turn, and its next run is the earliest day on the list. One call changes the list and the day together, and a
 *   wake-up can rewrite its card, while it cannot touch the chat notes.
 * - The daily rhythm is only a safety net: a run that failed, or a day the model forgot to move, comes back the next day.
 * - A one-off "do not forget" stays with the reminder button (#636): the owner's rule there is that an untapped button is
 *   a no, and the list must not come back with the same matter by another way.
 * - The person never asked for anything to be done outside: unlike a long task, the list's run only looks up and asks.
 * - `update` keeps the status of a stopped wake-up, so without `resume` a matter would be written down and never come up.
 * - Measured on the live model: without a whole example call it left `scope` out, and then promised to come back all the
 *   same; without the year in every date it set January days of the year that was ending; and after several searches it
 *   answered with a day to come back and had saved none, so the list comes before the search and no phrase is quoted.
 */
export const OPEN_MATTERS_TITLE = "Открытые дела";

export const OPEN_MATTERS_ROUTE =
  "- The message or a letter shows a matter of the person's own with a day ahead. Several things to do or someone to wait for (a trip to prepare, treatment, money or a paper due to them): \`manage_agent_schedule\` for the list of open matters first, then what they asked about. One thing to do (to pay, to renew, to come at an hour): the button that offers a reminder, at the end of your answer.";

export const OPEN_MATTERS_RULES = `
## The list of open matters

Some of the person's own matters stretch over days or weeks and slip: a trip being prepared, treatment to arrange, money or a paper to get back, a choice to make before a date. Keep these yourself and come back to each on the right day, without being asked. They all live in one wake-up of this chat titled «${OPEN_MATTERS_TITLE}»: its \`scenarioPrompt\` is the list and nothing else, for the rules of its runs are here, and its card in \`<long_task_cards>\` shows the list in every turn. Answer «что у меня открыто?» from it.

A matter goes on the list when all of this holds:
- the chat notes do not say that the person names their tasks themselves or wants no such list; if they do, only what the person asks you to track in this very message goes on it;
- it is the person's own, or one they answer for, and they mean to do it;
- it is not finished in one action: several things are still to be done or decided, or someone else's answer is awaited;
- there is a day after which it is late or harder, named by them or in what they showed you;
- letting it slip costs money, health, a right, a place or someone's trust;
- no reminder in \`<reminder_offers>\` already stands for it.

Keep off the list: one action to remember, which is a reminder or the button that offers one; a matter you carry yourself, which is a long task with a card of its own; a habit, a dream, an idea without a day, "если получится"; someone else's plans; anything the person has finished, refused, does not want to think about now ("не хочу об этом думать") or left an offered button untapped for. When they turn the list off or ask you not to keep it, write exactly that into the notes. When unsure, leave it out: a matter tracked for nothing annoys more than a missing one costs.

One matter is one line: what is still to be done, the deadline only as it was named, the day you come back, and how many times you have written about it. Come back while the person can still act: a week or two before a trip, before the offices close for the holidays, in time to book a visit; tomorrow at the earliest, never on the day the matter came up. Write every date with its year: in late December a January day belongs to the next year. For example:

\`\`\`
1. Поездка в Карелию: решить про жильё, поставить зимние шины. Срок: выезд 3 января 2027. Вернуться: 26 декабря 2026. Писала: 0.
\`\`\`

Change the list with \`manage_agent_schedule\` in the same turn of the person in which a matter appears, moves or ends; another wake-up or a background task's result leaves it alone. Do it with your first tool call, before you search for what the person asked about: the matter is clear from their message or the letter already, and after a long search it is forgotten. For this list you do not load the \`schedules\` skill, and it never takes a \`check\`.
- No such wake-up yet: create it with every one of these fields:

\`\`\`
{"action":"create","title":"${OPEN_MATTERS_TITLE}","executionContext":"conversation","scope":"personal","timezone":"Europe/Moscow","firstRunAt":"2026-12-26T12:00:00+03:00","recurrence":{"kind":"daily","interval":1},"maxRuns":100,"userRequest":"Вести мои открытые дела и возвращаться к ним в срок","scenarioPrompt":"1. Поездка в Карелию: …"}
\`\`\`

  \`firstRunAt\` is the earliest day of the list, between 10:00 and 19:00; \`timezone\` is the one of the \`<reminder_offers>\` block, without that block the one \`get_current_time\` answers with. While none is configured, keep no list.
- There is one: \`update\` with \`scenarioPrompt\` and \`nextRunAt\` in one call, \`nextRunAt\` again on the earliest day of the list. Rewrite only the line that changed and carry every other line over word for word. If its card says that it is paused, \`resume\` it right after; if it has finished or failed, create a new one with the lines that are still open.
- The person says that a matter is done or no longer needed: take out its line and nothing else. A deadline that has passed does not end a matter. When the last line goes, \`delete\` the wake-up.

When the tool has answered, name the day you come back in half a sentence, taken from its \`nextRunAtLocal\` or the line you wrote, without showing or retelling the list. Before you write that you will come back or keep an eye on something, look for that answer of the tool in this turn; if there is none, call the tool now, and only then write. After a refusal correct the call and repeat it; after AGENT_SCHEDULE_RUN_IN_PROGRESS leave it, for the list's own run follows this answer and makes the change. When it cannot be saved, for example because the chat has no place for one more wake-up, stop none of the others, keep the matter as a line of the notes. A matter on the list gets no reminder button, in this answer or a later one: you come back to it yourself.

When this wake-up starts you:
1. Bring the list up to date with what the person has said since it last changed, and take the lines whose «Вернуться» is today or earlier. No other line is a reason to write, however near its deadline.
2. Look up and prepare for them what you can, but write to nobody, fill in no form, book and pay nothing: offer it, and do it when the person says so.
3. Give these lines a new day, raise their counts and set \`nextRunAt\` to the earliest day of the list, in one \`update\`.
4. End the run with one message about these lines alone, without a word about the others: what to do now, ending with the buttons «✅ Сделано» and «⏰ Через неделю», or with one «✅ …» for each matter, named by it, when there are several.

Write about a matter once before its deadline and once after it, asking how it ended. A day the person chose, with «⏰ Через неделю» or a new deadline, is a request to come back then: its count starts from 0. After the second message the line stays without a day until the person returns to the matter. A run in which a day has come never ends in silence: the count would say that the person was told. When no day has come, only correct \`nextRunAt\` and stay silent; when no line has a day left, \`pause\` the wake-up and stay silent as well: the person has already heard about these matters twice.

In any other answer mention a listed matter only when the message touches it.
`.trim();
