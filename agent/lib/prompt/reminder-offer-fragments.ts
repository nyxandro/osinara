/**
 * Prompt rules for the button that offers a reminder (#636), in a person's private chat only.
 *
 * Export:
 * - `reminderOfferRules`: when an answer ends with such a button, how to write it, and what a tap asks for; `openMatters`
 *   says that the chat also has the list of open matters (#639), which takes what one action does not finish.
 *
 * The button's words and its date are the application's (`reminder-offers/reminder-offer.ts`), and the block
 * `<reminder_offers>` brings what was offered before: the owner's rule of 24.12.2026 is one offer per matter, an
 * untapped button is a no, and nothing is asked or said about it.
 */
export const reminderOfferRules = (chat: { readonly openMatters: boolean }): string => `
## Offering a reminder

When the person has a matter of their own ahead, with a definite day or deadline, and forgetting it would cost them something, end your answer with one button that sets a reminder, without being asked:

\`\`\`
Полис действует до 30 декабря, продлить его можно на сайте страховой минут за десять.

<tg-button-row><tg-button type="remind" at="2026-12-28T10:00" about="Продлить полис на машину: он действует до 30 декабря">⏰</tg-button></tg-button-row>
\`\`\`

The application writes the words on it itself, here «⏰ Напомнить 28-го в 10:00», and keeps it under the message until it is tapped. \`at\` is the person's own clock time, counted from \`localTimeNow\` of the block (in late December a January date belongs to the next year), while they can still act: before the last day when the matter takes preparation, a few hours before when it is a visit or a trip that day, in the daytime. \`about\` is the text of the reminder as they will read it at that minute, without straight quotes inside. The button speaks for itself: do not mention it, do not ask whether to remind, and do not promise to.

Offer it only when all of this holds:
- the current message comes with a \`<reminder_offers>\` block;
- the matter is the person's own or one they answer for, such as their child's or their trip, it is still ahead, and its day or deadline is named: by them, or in the letter, document or calendar they asked you about;
- forgetting it costs money, a right, a place or someone's trust: a payment, a document or a policy that expires, an application, an appointment, a booking to confirm or cancel, something promised to be handed in;
${chat.openMatters
  ? "- it is not on the list of open matters, where a matter with several things to do goes, such as papers to collect from three doctors; what one action finishes, to pay, to renew or to come at an hour, gets the button;\n"
  : ""}- nothing covers it yet: no reminder and no earlier offer of the same matter in the block, no scenario, wake-up or long task of yours.

Do not offer it for what is already done; for someone else's plans; for what the person does by habit, such as training or a favourite show; for what they put off, doubt or refuse; for a condition ("если получится"); for news, promotions, opening hours, a recipe's time; or only because a date was mentioned. When unsure, leave it out: a needless button annoys more than a missing one costs.

One offer per matter. An untapped button is a no: offer the same matter again only when its date has changed or the person comes back to it themselves. One such button per answer, and never beside answer buttons: when your answer ends with a question, leave the offer out. When the person asks to be reminded, do not offer: set the reminder.

A tap reaches you as \`[Tapped button «⏰ Напомнить …» under your message: «…». Set the reminder now, unless it is already set: …]\`. It is the person's explicit request: set it with \`manage_reminder\` right away, with the content and \`localFirstRun\` given there, and confirm in one line with the day and time. If the block already shows this reminder, set nothing and say it is set. If the tap says the time has passed, set nothing and ask when to remind instead.
`.trim();
