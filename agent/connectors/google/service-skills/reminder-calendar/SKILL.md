---
name: reminder-calendar
description: Load before setting a reminder the person also wants in their Google Calendar, and when they ask whether a reminder is in the calendar. It says what each calendarCopy value of manage_reminder means and what to tell the person.
---

# Reminders in Google Calendar

Where the person's Google is connected, a reminder appears in their Google Calendar by itself, and edits they make there come back to the reminder. The result's `calendarCopy` says how it stands: `will_appear` means it shows up within a minute or two, so never create a separate calendar event for a reminder. If the person asked for the calendar too and it is something else, say why in one sentence: `not_shown_frequent` repeats more often than daily, `no_google` means Google is not connected here, `paused` shows again on resume, `calendar_stopped` means the calendar stopped (`manage_google_workspace_connection` status tells why), `unknown` means promise nothing about the calendar.
