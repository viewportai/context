---
name: slack-catchup
description: "Catch up on Slack: find the right channels, read recent history and threads, and figure out who said what. Use when the user asks what they missed, wants a channel summarized, or needs to find a discussion or a person."
tools: [slack_list_channels, slack_get_channel_history, slack_get_thread_replies, slack_get_users, slack_get_user_profile]
---

# Slack catch-up

Summaries are only useful if they surface decisions, asks and blockers. Chatter can go.

## Steps

1. **Find channels.** `slack_list_channels` with `limit: 100`; follow `cursor` until you find the names the user mentioned. Keep the channel IDs.
2. **Read history.** `slack_get_channel_history` with `channel_id` and `limit` sized to the window (50 covers a quiet day; busy channels need more).
3. **Open threads that matter.** Messages with replies often hold the actual decision. `slack_get_thread_replies` with the parent message `ts` as `thread_ts`.
4. **Resolve names.** Messages carry user IDs. `slack_get_users` once to map IDs to names; `slack_get_user_profile` for a title or timezone when it matters ("who on the team owns billing?").
5. **Summarize** in this order:
   - Decisions made
   - Questions or requests aimed at the user (with links or timestamps)
   - Blockers and incidents
   - Everything else in one line

## Example output

> **#payments, since Monday**
> - Decided: refunds move to the new queue on Dec 2 (Ana, thread at 10:14).
> - For you: Lee asked whether the retry limit can go to 5.
> - Incident: webhook delays Tuesday 14:00 to 14:40, resolved.

## Pitfalls

- Only public or invited channels are visible. Say so if a channel is missing.
- Timestamps are Unix seconds as strings; convert to the user's timezone before quoting times.
- Do not quote private messages into other channels.
