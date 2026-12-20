---
name: handoff
description: Hands a task to the chat in Claude Sessions that works on it (another app or project). Finds that chat, links to it and sends it the task as a prompt. Run only when the user types /handoff.
disable-model-invocation: true
argument-hint: "[app or project] <the task>  (empty: hand over the work this chat just found that belongs elsewhere)"
---

# Hand a task to the chat that handles it

The user typed `/handoff $ARGUMENTS`.

1. **The task.** If the arguments give one, that is it. If they are empty, it is the work this
   conversation just found that belongs to another app or project. If you cannot tell, ask in one line.
2. **Find the chat.** Call `find_chat` (sessions-team) with a few words naming the app or project,
   for example "pocketz android app", not the whole task.
3. **Pick one.** Use the best match only when its name, project or folder clearly fits and it was
   active recently. Otherwise show the top 3 in one line each and ask which one; stop until the user answers.
4. **Link.** Call `link_chat` with the chosen chat's id (Claude Code may ask the user to allow it).
5. **Send.** Call `send_message` to the role `link_chat` gave you. The other chat cannot see this
   conversation, so write the prompt to stand on its own:
   - what to change and why, in the user's words where you have them;
   - what is already known: files, functions, versions, what was tried, what this chat changed on its side;
   - what done looks like, and that it should reply here with send_message when finished or if it is blocked.
   Keep it under about 250 words. Say it comes from this chat.
6. **Tell the user** in two lines: which chat got it and what was sent. Do not do the task here.
