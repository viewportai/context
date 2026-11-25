---
name: slack-posting
description: "Post to Slack on the user's behalf: new channel messages, threaded replies and emoji reactions, written to fit the channel. Use when the user asks to announce, reply, acknowledge or share an update in Slack."
tools: [slack_post_message, slack_reply_to_thread, slack_add_reaction]
requires: [slack-catchup]
---

# Posting to Slack

Messages go to real people instantly and cannot be quietly unsent. Draft, show, then post, unless the user gave the exact text.

## Steps

1. Get context with `slack-catchup`: the channel ID, and the thread `ts` if replying.
2. Pick the right shape:
   - Reply in the thread (`slack_reply_to_thread`) when answering a question or following up. Keeps the channel readable.
   - New message (`slack_post_message`) for announcements and new topics.
   - Reaction (`slack_add_reaction` with `reaction` like `white_check_mark` or `eyes`, no colons) to acknowledge without noise.
3. Write for the channel: lead with the point, use short lines, bold sparingly, link instead of pasting long logs.
4. Post and return the message timestamp.

## Update template

```
*Deploy status: billing-api 4.2.0*
Done: canary at 10% since 14:05, error rate flat.
Next: 50% at 15:00 if it stays flat.
Need: nothing yet.
```

## Pitfalls

- `@channel` and `@here` page everyone. Never use them unless told to.
- Slack mrkdwn is not Markdown: single asterisks for bold, no headings.
- Check the channel before posting; a status update in the wrong channel is worse than none.
- Never post secrets, customer data or anything the user marked private.
