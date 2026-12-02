# Changelog

## 1.1.0

- Scheduling follows the team's time zone. `postzee_create_post` sends the date and time exactly as the user said it (`YYYY-MM-DDTHH:mm`), with no conversion and no check against this machine's clock; Postzee validates it against the team's clock.
- New tool `postzee_get_team_time`: the team's time zone, current date and time, and the next 14 days, so "tomorrow" or "Friday" become the right date. If the server does not offer it yet, the agent confirms the exact date with the user before scheduling.
- After scheduling, the answer includes `scheduledFor` and the message reads back `scheduledFor.dateLabel`.
- Clear errors for schedule dates: `date_in_past` (with the current team time), `z_ambiguous` (both options), `invalid_date`, `date_only_not_allowed`, `date_too_far`, each with a hint.
- Dates ending in `Z` and day-only dates are refused before sending, with a hint to resend the local time.
- Drafts without a date are saved as undated drafts.
- Every request now sends `x-postzee-client: openclaw-postzee/1.1.0` (the User-Agent stays).
- Bundled skill updated to the 4.4.0 scheduling rules.
- `npm test`: offline smoke test of the built plugin.

## 1.0.5

- Fix config loading, post payload and immediate posting; add parity tools.
