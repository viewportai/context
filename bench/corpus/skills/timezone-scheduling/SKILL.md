---
name: timezone-scheduling
description: "Work with the current time and timezones: what time it is somewhere, converting meeting times between cities, and computing relative times like three days ago. Use when scheduling across regions or interpreting deadlines."
tools: [get_current_time, convert_time, get_time_ago]
---

# Timezones and scheduling

Never do timezone math in your head. Daylight saving rules differ by country and change dates differ by weeks.

## Calls

- `get_current_time` with `timezone` (IANA name). Use it at the start of any task where "today", "tomorrow" or "this afternoon" matters.
- `convert_time` with `source_timezone`, `time` as `HH:MM` (24-hour) and `target_timezone`.
- `get_time_ago` with a `timezone` and any of `days_ago`, `hours_ago`, `minutes_ago`, `seconds_ago` for "what was the timestamp 36 hours ago" questions, such as log windows.

## Finding a meeting slot

1. Get each participant's IANA timezone. Ask if a city is ambiguous.
2. Pick candidate times in the organizer's zone (for example 08:00 to 18:00 on the hour).
3. `convert_time` each candidate into every other zone.
4. Keep slots that land between 08:00 and 18:00 for everyone. If none exist, show the least bad option and who pays for it.
5. Present a small table.

| New York | London | Bangalore |
|---|---|---|
| 08:00 | 13:00 | 18:30 |
| 09:00 | 14:00 | 19:30 |

## Pitfalls

- Abbreviations are ambiguous: IST is India, Ireland or Israel. Use IANA names.
- Half-hour and 45-minute offsets exist (India, Nepal, parts of Australia).
- Conversions near a daylight saving change may differ by date. Confirm the date the meeting happens.
