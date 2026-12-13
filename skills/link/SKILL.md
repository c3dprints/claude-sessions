---
name: link
description: Links this chat with another chat in Claude Sessions so the two can message each other. Run only when the user types /link.
disable-model-invocation: true
argument-hint: "<chat name>"
---

# Link this chat to another chat

The user typed `/link $ARGUMENTS`.

1. If no chat name was given, call the `team_info` tool of the `sessions-team` server, tell the user in one line which chats this one is linked with (if any), and ask which chat to link. Stop there.
2. Otherwise call the `link_chat` tool of the `sessions-team` server with `chat` set to the name exactly as the user typed it.
3. If it answers that several chats match, or none, show its list in a few lines and ask which one. Do not guess.
4. When it links, say in one or two lines who you are linked with and that you can now message it with `send_message`. Do not message the other chat unless the user asks you to.

If there is no `sessions-team` server, this chat was not started in Claude Sessions or messages between chats are off. Tell the user to turn on "Sessions in a group can message each other" in Claude Sessions Settings and reopen this chat, or to right-click the chat there and pick "Link to chat…".
