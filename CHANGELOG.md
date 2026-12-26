# Changelog

Newest first. The top heading must match `version` in package.json (a test checks it).

## 1.5.55

- Put the chats in the sidebar in your own order: drag a chat up or down its list (In this app, or In Windows Terminal) and a line shows where it will land. On the phone, or without dragging, right-click (or long-press) a chat for Move to top of list, Move up and Move down. The order is saved on the PC, so the phone shows the same. New chats join at the bottom of their list.

## 1.5.54

- New PDF builder in the sidebar, on the PC and the phone: add or drop one or more PDFs and every page shows as a picture. Drag pages (or use the arrows) to put them in order, turn them, and take out the ones you don't want, one at a time or by typing page numbers like 2, 5-7. Undo goes back a step. Save on PC puts the new PDF in Documents\PDF builder, Download saves it from the browser, and Add to chat sends it to a chat's prompt for Claude to read. Your original files are not changed. Uses pdf-lib (MIT) and pdf.js (Apache-2.0), kept in the app.

## 1.5.53

- Drop a PDF on a chat, or pick one with Upload image (on the PC or the phone), and it is saved on the PC and its path typed into the prompt, so Claude can read it. Say what to look for and send. PDFs up to 300 MB; the file is checked to be a real PDF and kept 30 days.

## 1.5.52

- Drop .stl and .3mf models on a chat (or pick them with Upload image, on the PC or the phone) to have Claude review them. The file is saved on the PC under its own name and its path is typed into the prompt; add what you want checked and send. Models up to 300 MB, with a progress count while they upload, kept 30 days like images.

## 1.5.51

- An idle chat says when it finished: "Idle · 5:10 PM" in the sidebar and on its card (the day too when it was not today).

## 1.5.50

- A picture viewer in the app, on the PC and the phone. A picture path a chat prints (a preview it rendered, a sketch, a photo) opens in it: click it on the PC, tap it on the phone. Zoom with the wheel, a pinch, + and −, or double-click / double-tap; Fit swaps fit-to-window and actual size; Esc or ✕ closes it.
- Pages lists the pictures chats named that are still on this PC, with thumbnails ("Pictures" in the menu). View opens them in the viewer, and the arrows or a swipe go through the rest of the list. On the PC, Show in folder opens their folder.

## 1.5.49

- Pages now lists every web address Claude gave you in any chat (a dev server, a tailnet link, a download, a store or docs page), one entry each with the chat it came from and the line it was on. Pick "Links in chats" to see only those. Open sends it to your browser (Chrome on the phone), and Copy link and Hide work like on other pages. The search box at the top finds them too.

## 1.5.48 (2026-12-19)

- In the Portals app 1.4.10 and later, **every link you tap in a chat opens in Chrome**, including your PC's own pages, and Portals stays on the chat. Older Portals versions keep the 1.5.46 behaviour.

## 1.5.47 (2026-12-19)

- **`/handoff <task>`** hands work to the chat that handles it. When one chat finds work for another app (for example a Portals change while working on Claude Sessions), type `/handoff` (or `/handoff pocketz: open every link in Chrome`). The chat finds the chat that works on that app, links to it and sends it the task as a full prompt, and the answer comes back the same way. If it is not sure which chat, it shows the best three and asks.
- Chats get a **find_chat** tool: it lists the chats that work on a topic, best first, by their name, project, folder and what they wrote. `/link` also takes the id it gives.

## 1.5.46 (2026-12-19)

Fixes for using a chat on a phone (in Chrome or the Portals app):

- **Message box under the chat.** Type in it and press Send (or the keyboard's send key) to message Claude. Typing straight into the terminal doubled letters with phone keyboards; tapping the terminal no longer opens the keyboard. Send with the box empty presses Enter (for picking an option). Long or multi-line messages arrive as one paste.
- **The chat stops jumping when the keyboard opens or closes.** The terminal keeps its size and slides up so the prompt stays in view, instead of resizing the session each time (every resize made Claude Code redraw and repeat its text). Turning the phone still resizes it.
- **Web links open when you tap them.** In the Portals app, outside sites open in Chrome and your PC's own pages open inside Portals (Back returns to the chat). A `localhost` link points at the PC.

## 1.5.45 (2026-12-13)

- **Link two chats** so they can message each other: right-click a chat, pick **🔗 Link to chat…**, type a few letters of the other chat's name and click it. Or type `/link <chat name>` in a chat. Linked chats share a group (named after both), so either one can ask the other something with send_message. A closed or sleeping chat is reopened, and a chat already in a group brings the other into it. To unlink, right-click and take it out of the group.
- `/link` comes with the app: it is copied into your Claude skills folder, and a copy you change yourself is left alone. Claude Code asks you before a chat links itself.

## 1.5.44 (2026-12-10)

- **Apps board** at the top of All sessions: a card for each project you are building. It shows:
  - **Status:** Working now, Needs you, Active (worked on in the last 30 days) or Quiet.
  - **Activity:** its version, how many updates (git commits) it had in 30 days, and a strip with one block per day it was worked on.
  - **Last change:** the newest commit.
  - **Chats:** its latest ones, each with the last thing Claude said, so you can see where each one is. Click a chat to go to it, or to reopen it if it is closed. Click the app's name for its project page.
  - Projects that cover your whole home folder are left off. The section folds closed with its arrow.
- **Fold Projects and Groups** in the sidebar: click the heading to fold the list into one line, which still says how many there are and how many need you.

## 1.5.43 (2026-12-10)

- **Chats keep to their project.** A chat started or reopened in the app for a project (picked by hand or by its folder) is now told which project it is for. It works only on that project, and if you ask it for something that belongs to another project (say a MakerQ change in the Pulse chat), it says so and asks you to take it to that project's chat instead of doing it there. A catch-all project that holds your whole home folder is left alone. **Keep each chat to its project** in Settings turns it off. Chats already open get it the next time they are reopened.

## 1.5.42 (2026-12-10)

- **📌 Pin a chat so it never sleeps.** Right-click a chat and pick **Pin (never sleeps)**. Putting idle chats to sleep and **Sleep all idle chats now** both skip it, and it shows 📌 in the sidebar. **Unpin** in the same menu lets it sleep again.

## 1.5.41 (2026-12-09)

- **Trusting folders works again with Claude Code 2.1.341.** The newest Claude Code writes "enter to confirm" in lower case on its "trust this folder?" question, so the Trust folders automatically setting stopped spotting it and new chats in a new folder sat waiting. It answers it again.

## 1.5.40 (2026-12-09)

- **Automatic updates no longer get stuck.** An open "Updated to" window used to stop the next update from installing by itself. Now the update replaces that window, and if an open app window has not installed it within 90 seconds (another window is open, or the tab is asleep), the PC installs it on its own.

## 1.5.39 (2026-12-09)

- **Right-click a project** in the sidebar (long-press on a phone) for Open, Rename…, Edit project… and Delete project. Rename changes the name right there in the menu: type it and press Enter. Delete asks for a second click, and only the project goes; its sessions keep running and stay in your lists.

## 1.5.38 (2026-12-06)

- **Updates can install and restart by themselves**, even with the app open. With **Install updates by themselves and restart the app** on in Settings, a new version installs without asking: an open window shows the progress bar and reloads, and phones reload to the new version too. Sessions keep running. The app now looks for updates every hour instead of every 6.

## 1.5.37 (2026-12-06)

- **Upload image** above the chat: pick one image or many at once and they go into the prompt. On a phone, **＋ Image** at the start of the key row opens the photo picker. Big phone photos are shrunk to 2400 px (Claude scales them down anyway) so they send quickly over Tailscale, and HEIC or AVIF photos are turned into JPEG. If one image fails, the rest still go in, and the message says which one failed and why.

## 1.5.36 (2026-12-03)

- **Web links open in your default browser.** A link in a chat, on a card or on a page now opens in the browser your computer uses, even when this app's window is a different one. Web addresses written out in a chat can be clicked too.

## 1.5.35 (2026-11-30)

- **Search all chats** (top right): finds the words in what you and Claude said in every saved chat. Each chat shows its matching lines with the words marked; click one to go to it, or reopen it if it is closed. Pages that match show above the chats. Arrow keys and Enter work too.
- **Pages** (under Wiki): every web page your chats made, so you can go back to them. Pages Claude hosted for you on claude.ai (with Open and Copy link), Docs, and HTML files chats saved on this PC (Open in your browser, Show in folder). Each one says when it was made or updated and links to the chat that made it. Filter, and Hide the ones you do not need.

## 1.5.34 (2026-11-29)

- **Notifications** (Settings): when a chat finishes, and when a chat needs you (a question or a permission). Each kind has its own switch.
  - **This computer**: Turn on asks the browser for permission. They pop up while the app window is open, and as Windows notifications (macOS on a Mac) when it is closed.
  - **Phones**: Turn on in Settings on the phone. They arrive as push notifications even with the app closed, while the PC is on. Phones only allow this over HTTPS, so set up HTTPS under Phone access first; on an iPhone, add the app to the Home Screen. The message ("Chat finished" and the chat's name) goes through the phone's own push service, encrypted so only that phone can read it. Forgetting a phone turns its notifications off.
  - **Send a test** checks it all.

## 1.5.33 (2026-11-29)

- **RAM meter** at the top: how much of the computer's memory is in use, with the part the Claude chats use in the accent color and their total beside it. It turns yellow at 75% and red at 90%. Click it for the Memory settings, where idle chats can be put to sleep. It replaces the small RAM count next to the session counts.

## 1.5.32 (2026-11-29)

- **Quick keys** (Settings): a key combination that types a command into the chat you are in. Ctrl+S types /shop to start with. Add your own: click the key box, press the keys (Ctrl, Alt or Cmd with a letter or digit, or F1 to F12), write what it types, and tick **Enter** to send it straight away. They work in every chat in the app, side by side and in groups, and show as buttons above the keyboard on a phone.

## 1.5.31 (2026-11-28)

- **Memory**: each open chat card shows how much memory it uses (Claude Code plus the programs it started), and the top bar shows the total.
- **Put idle chats to sleep** (Settings, Memory): after 15 minutes to 8 hours idle, a chat running in the app is ended to free its memory. The conversation is kept: it waits under Recently closed marked asleep, and **Wake** picks it up where you left off. Chats that are working or asking you something, chats in a group and chats in Windows Terminal are left alone. Off by default.
- **Sleep** on an idle chat card, and **Sleep all idle chats now** in Settings, do it by hand.
- The Scanlines switch no longer shows on the System, Dark and Light themes.

## 1.5.30 (2026-11-27)

- **Guidelines** on each project page: write what Claude should know and follow in that project (what it is, how you like the work done, what to avoid). It is saved as CLAUDE.md in the project folder, which Claude reads at the start of every chat there and in the folders inside it, in this app or anywhere else. A project with several folders has a folder picker. An existing CLAUDE.md (or .claude/CLAUDE.md) is opened as it is, its line endings are kept, and a change Claude made to it meanwhile is never overwritten.

## 1.5.29 (2026-11-19)

- **Side by side** in the sidebar: run 2, 3 or 4 conversations next to each other. Each pane has a dropdown to pick its conversation: one running in the app, one in Windows Terminal (moved into the app), a closed one (reopened in that pane), or a new chat in one of your folders. Lay them out side by side, stacked, or as a grid two across. A conversation can only be in one pane at a time. Your panes and picks are remembered on that screen, and a pane whose session ended offers **Reopen it here**.

## 1.5.28 (2026-11-16)

- Two cyberpunk app themes from Repoz in Settings, Appearance: **Night City** (neon yellow) and **Netrunner** (neon cyan), with Orbitron headings, Rajdhani text, a soft neon glow and scanlines (a **Scanlines** switch turns them off on that screen). Matching **Night City** and **Netrunner** terminal colors are under Popular themes. The fonts ship with the app (SIL Open Font License), so nothing loads from the internet.

## 1.5.27 (2026-11-11)

- **Close out** button in a session's top bar (sessions in the app): it types `/closeout` into the session, so a closeout skill can save decisions, tasks and answers before you close it. The bar shows **Closing out…** while Claude works, then **Report ready** with **End session** (and **Keep it**), so you read the report first. It only starts when the session is idle. You need a skill named `closeout` in `~/.claude/skills`; without one, Claude says it does not know the command and the bar offers End session after 20 seconds.

## 1.5.26 (2026-11-11)

- **Fold the sidebar into icons**: the button at the bottom of the sidebar (next to Settings) shrinks it to a narrow rail so terminals and chats get the width. The views keep their icons; sessions, projects and groups show as letter badges (a session's ring is its status color, a project or group's is its color), and hovering one shows its name and state. **+** still starts a new session. The same button unfolds it, and the app remembers the choice. Phones keep the slide-out list.

## 1.5.25 (2026-11-11)

- **Share this app** in Settings: a ready-to-send message with the Windows and Mac download links and the GitHub page. **Copy message** and **Copy link** copy plain text only, so it pastes cleanly into a text, email or chat; **Share…** opens the system share sheet where the browser has one.
- **Cleaner copies from a terminal**: copying a selection drops the padding spaces at line ends and the indent every line shares (Claude indents its answers), so pasted text is not full of trailing blanks.

## 1.5.24 (2026-11-08)

- **Update window**: when a new version is ready the app opens a window titled **Update ready** that lists what changed in it (its CHANGELOG entries, every version since yours). Click **OK, install** to install it: a progress bar follows the install and the restart, and the page reloads by itself once the new version answers. **Later** asks again after 6 hours; the dot on the update icon opens the window any time. If the install does not finish, the window says why and offers **Try again**.
- With **Install updates by themselves** on, the app no longer installs while a window is open; it asks first. An update installed while the app was closed shows its notes the next time you open it.

## 1.5.23 (2026-11-08)

- **Pasting screenshots works in more cases**: Ctrl+V with a screenshot on the clipboard now reaches the session on screen even when the terminal does not have the focus (after clicking the sidebar, say). When the browser is handed neither a picture nor text, which happens with some screenshot tools' clipboard formats, the app reads the PC's clipboard itself (PowerShell on Windows, AppleScript on a Mac) and adds the picture; image files copied in Explorer are added the same way. Reading the PC's clipboard is not offered over phone access.

## 1.5.22 (2026-11-08)

- **Click a file location to open it**: paths Claude prints in a built-in terminal (full ones like `C:\...` or `~\...`, spaces and all, and ones relative to the session's folder like `lib/x.js`) are underlined on hover; clicking one opens its folder in Explorer (Finder on a Mac) with the file picked out, or opens the folder itself. Only paths that exist on this computer become links. A session's folder on its card, in History, in a group pane and in the terminal's top bar opens the same way. On a phone this is off, since it opens on the PC.

## 1.5.21 (2026-11-07)

- **Trust the folder by itself works again**: Claude Code 2.1.319 draws the pointer in its folder trust question as a plain `>` instead of `❯`, so the app no longer saw which answer was picked and left the question waiting. It now knows both.

## 1.5.20 (2026-11-06)

- **New chats inside a project's folders**: a project's page now offers **+ New chat in** for the folders its sessions ran in too, so a project made by putting sessions in it by hand (no folders set) can start chats. **+ New chat in a folder inside…** walks down from those folders (hidden folders and `node_modules` left out) and starts a chat in the one you pick; it joins the project. The sidebar's **+ New session** menu, the group dialog and Edit project list those folders as well.
- The server accepts a new chat's folder only when it is on those lists or is an existing folder inside one of them, written out in full (no `..`, and no link leading outside).

## 1.5.19 (2026-11-05)

- **Claude Sessions.app** is now a native macOS window (`native/mac-app.swift`, built with swiftc) instead of a Chrome app window, so it has its own Dock icon and no longer leaves Chrome processes behind. Closing the window quits the app; the server and sessions keep running. It has the usual menus, so Cmd+C, Cmd+V, Cmd+R (reload) and Cmd+Q work.
- **+ Image** and **Add image…** open the file picker in the Mac window.
- A file dropped outside a terminal no longer opens in place of the app.
- An image added to a session that was already running when the app restarted now attaches, instead of showing as a path in the prompt.
- A Mac app icon (`native/mac-icon.svg`): three session rows with their status dots, sized and shadowed like other macOS icons. It is rendered with AppKit so its corners stay transparent (the 1.5.0 icon was flattened onto a white square).

## 1.5.18 (2026-11-04)

- **Pinning to the taskbar shows the app's icon** (Windows): the app now keeps a **Claude Sessions** shortcut in the Start menu carrying the window's app ID, so Windows takes the taskbar button's icon, and what pinning it makes, from that shortcut instead of from Edge or Chrome. It is made or fixed each time the app window opens. A pin made before this (it shows the Edge icon, often named "Microsoft Edge (2)") has to be unpinned once; then pin the app's own button, or right-click **Claude Sessions** in the Start menu and pick **Pin to taskbar**.

## 1.5.17 (2026-11-04)

- **Take one chat out of a group**: right-click a session that is in a group (its pane, or its entry in the sidebar) and pick **Take out of "<name>"**. Only that chat leaves: it keeps running and opens on its own, and the rest of the group keeps its layout and pane sizes. Messages still waiting for it are dropped. A group left with nobody in it goes too.

## 1.5.16 (2026-11-04)

- **Remove a group from the right-click menu**: right-click a group in the sidebar (or a group chip on a project page) for **Open**, **Edit group…** and **Remove group**, and a session that is in a group now has **Remove group "<name>"** too. It asks for a second click. Only the group goes: its chats keep running and stay in your lists.

## 1.5.15 (2026-11-03)

- **Trust the folder by itself** (Settings, **New chats**, off by default): when Claude Code asks whether you trust the folder of a session the app starts, the app picks **Yes, I trust this folder** for you, so a new chat goes straight to the prompt. Claude Code 2.x lists **No, exit** first with the pointer on it, so the app reads the screen and moves the pointer to Yes before pressing Enter; it never presses Enter anywhere else. It stops watching after a minute.

## 1.5.14 (2026-11-03)

Images in prompts, and new chats that join their project.

- **Add images to a prompt**: paste one (Ctrl+V), drop image files on a terminal, click **+ Image** above the terminal, or right-click a session in the app and pick **Add image…** (handy in groups). It works from a phone too. The image is saved in the app's data folder (`images`, kept 30 days) and its path is pasted into the prompt, which Claude Code shows as `[Image #1]`. PNG, JPEG, GIF and WebP up to 15 MB; the file is checked by its contents, not its name.
- **New chat from a project**: the buttons on a project's page now read **+ New chat in <folder>**, and **+ New chat in another folder…** offers any recent folder. A chat started there joins the project as soon as Claude gives it a session id, even when its folder belongs to another project or to none. The project folders in the sidebar's **New session** menu do the same.

## 1.5.13 (2026-11-02)

A Mac installer too.

- **ClaudeSessionsSetup-mac.zip** on the GitHub release page holds **Install Claude Sessions.command**. Double-click it: it starts the Xcode command line tools installer if they are missing, installs Node.js with Homebrew or the official nodejs.org installer if it is missing, warns when Claude Code is not found, then installs the app, builds Claude Sessions.app and opens it.
- The README and the wiki Install page explain how to open it (it is not signed by Apple, so macOS asks once in Privacy & Security).
- `npm run release` attaches the Mac zip as well as the Windows exe.

## 1.5.12 (2026-11-02)

Easier to install.

- **ClaudeSessionsSetup.exe** on the GitHub release page: double-click to install. It offers to install Node.js and Git with winget when they are missing, warns when Claude Code is not found, then installs the app, makes the Desktop shortcut and opens it.
- The README starts with **Get started**: the exe, a one-line PowerShell install, a one-line Mac install, and running from a clone.
- The install script says plainly when Git or Node.js is missing.
- `npm run release` now also publishes a GitHub release with the exe and these notes.

## 1.5.11 (2026-11-01)

Clean up In this app, and lay out groups freely.

- **Remove from In this app**: right-click an entry under In this app. An ended one (like a blank New session) has **Remove from this list**; a running one has **End and remove from this list** (asks once more), which ends it and takes it off at once. **Remove all ended** clears every ended entry in one go. A session Claude had started stays under Recently closed, so it can still be reopened.
- Right-clicking one of two terminals that run the same session now acts on the one you clicked.
- **Groups hold up to 9 sessions.**
- **Grid** is a real grid now: up to 3 by 3 (pick 2, 3 or 4 across). Drag any line between columns or rows to resize them; a short last row is filled by its last pane.
- **Free** layout: drag a pane by its title bar anywhere, and resize it from any edge or corner. Panes snap to each other and to the edges, the pane you touch comes to the front, and **Tidy** puts them back in a neat grid. Both layouts are kept.

## 1.5.10 (2026-10-31)

Right-click a session.

- **Right-click** (or long-press on a phone) any session in the sidebar, an Open now card, or a Recently closed or History row for a menu: Open (or Go to tab, or Reopen), Rename, **Move to project**, **Pause**, **End session**, **Hide** and **Archive**.
- **Pause** stops what Claude is doing in a session in the app (like pressing Esc); the session stays open and **Continue** in the same menu picks up where it stopped. Messages from a group wait while a session is paused.
- **End session** now works for sessions in Windows Terminal too. Ending or archiving an open session asks once more in the menu.
- **Hide** takes a session off the sidebar and lists; it keeps running. **Archive** ends it if it is open and files it away. Both are listed under **Archived and hidden** at the bottom of All sessions, with Unhide and Unarchive, and are kept there however old they are.

## 1.5.9 (2026-10-30)

- The app is open source under the MIT license (LICENSE).
- New installs start with no wiki folder; pick one under Wiki, **Folders**. A folder you already use is kept.

## 1.5.8 (2026-10-30)

Groups: sessions side by side that work together.

- **Groups** (sidebar, under Projects): give a group a name, an optional project, and up to 6 sessions, each with a role like Research or Build. Start new sessions for it in any project or recent folder, or take sessions already running in the app. A project's page lists its groups and has **+ New group**.
- A group opens all its sessions in one window: **Side by side**, **Stacked** or **Grid**. Drag a pane's title bar onto another pane to swap them, and drag the gap between two panes to resize them. The layout is kept. **⤢** opens one session full size. On a phone a group is a list with an Open button for each session.
- **Sessions in a group can message each other.** Sessions started in the app get two tools, `team_info` and `send_message` (a small MCP server, allowed without asking). A message is typed into the teammate's session as a prompt once that session is idle, never into a question it is asking you. **Messages** shows everything they sent each other.
- **Pass reply ▸** on a pane sends that session's last answer to another one by hand.
- After 20 messages in a row with nobody typing, the group pauses until you click **Let them continue**, so two sessions can not keep each other busy forever.
- A session started before this version has no team tools; **Connect** restarts it (same conversation, once it is idle) with them. Settings, Groups, turns the tools off for new sessions.
- A session that ends or is reopened keeps its place in the group.

## 1.5.7 (2026-10-30)

The phone layout fits the screen.

- The phone keyboard now shrinks the app instead of covering it. Android Chrome used to lay the keyboard over the page and let it pan around behind, which showed empty space around the app; now the terminal and the key row sit right above the keyboard.
- The page no longer zooms, bounces or pulls to refresh like a web page, and its height follows the browser's address bar as it shows and hides.
- On phones the header is one row (menu, name, plan meter), so the terminal gets more of the screen. The open, working and idle counts are left out there; the session list shows each state.

## 1.5.6 (2026-10-30)

Scroll the chat on a phone.

- Swiping up or down in a terminal now scrolls Claude's chat on touch screens. Claude Code asks for mouse reports and scrolls its own chat on mouse wheel events; a mouse wheel sends those, a finger swipe sent nothing, so on a phone earlier parts of the chat could not be reached. A vertical swipe now sends the same wheel steps a mouse does (or scrolls the terminal's own history when the program is not listening to the mouse). Tapping to type works as before.

## 1.5.5 (2026-10-29)

The taskbar shows the app's icon again.

- Since 1.5.2 the page asks for the app's own taskbar button every time it loads, but that never took effect: the helper was started without a console window, and Windows PowerShell quits at once and does nothing when started that way. The window stayed grouped under Edge (or Chrome) with the browser's icon. The server now starts the helper normally, hidden, and it works.
- The launcher no longer starts the helper itself; it quit right after opening the window, which would have stopped the helper too. The page's own request covers it.

## 1.5.4 (2026-10-29)

A paired phone stays paired.

- Opening the app on the phone from a link in another app (a message, a note, a chat) showed the pairing page again, although the phone was still paired. The phone's cookie is now SameSite=Lax instead of Strict, so the browser sends it on those visits too. Changes still need a same-origin request with the app's header, so this opens nothing to other sites.
- If the pairing page shows up anyway, it checks in the background and goes straight into the app when the phone is paired after all. Phones paired on an older version switch to the new cookie on their next visit, no pairing needed.
- Each visit renews the cookie for another year.
- Opening the PC by its tailnet name (like http://pc:8930) now goes to the tailnet address. Browsers keep a separate cookie for each address, so the name used to ask for pairing again.

## 1.5.3 (2026-10-29)

Install the app on your phone.

- The app can now be added to a phone's home screen with its own icon and opens full screen, without the browser bar (app manifest, phone icons, a small service worker that caches nothing).
- **Set up HTTPS** in Settings, Phone access: phones only offer **Install app** over HTTPS, so this turns on Tailscale Serve, which gives the PC an https://<name>.<tailnet>.ts.net address with a real certificate, visible only on your tailnet. If HTTPS certificates are off for your tailnet, Settings says where to switch them on. Phones on that address still have to pair, exactly like on the plain address; requests through it never get the trust a request from the PC itself gets.
- Over the plain http address, **Add to Home screen** still makes a shortcut (it opens in the browser).

## 1.5.2 (2026-10-29)

- Fix: the taskbar button could fall back to a plain browser icon (and group with an old Edge pin) after the page reloaded, for example after an update or F5. Edge puts its own app ID back on a reload, so the page now asks the app to restore its own button and icon every time it loads. The launcher also waits up to 60 seconds (was 20) for a slow-starting browser window.

## 1.5.1 (2026-10-29)

Use the app from your phone over Tailscale.

- **Phone access** in Settings (off until you turn it on): shows this PC's Tailscale IP, the port and the address to open on the phone, plus the MagicDNS name, each with a Copy button.
- Phones pair once with a 6 digit code from **Pair a phone**. A code works once, lasts 5 minutes and dies after 5 wrong tries. Paired devices are listed with when they were last used, and **Remove** locks one out right away.
- The app only listens on the Tailscale address, never on the home network or the internet, and it answers only devices on your tailnet. Pairing controls work on the PC only.
- On a phone-sized screen the sidebar opens from a menu button, and terminals get a row of keys a phone keyboard lacks: Esc, Tab, Shift+Tab, arrows, Enter and Ctrl+C.

## 1.5.0 (2026-10-29)

Runs on macOS too. Windows works as before.

- **Built-in terminals** on a Mac use a small C pseudo terminal bridge (`native/pty-bridge.c`, same protocol as the ConPTY one), compiled on first use with the Xcode command line tools' `cc`. Sessions run in the login shell, so PATH matches a Terminal window. The session host listens on a Unix socket (mode 600) in the data folder.
- **Terminal** stands in for Windows Terminal: reopen and new session open a Terminal.app tab, the sidebar jumps to a session's tab in Terminal or iTerm2 (found by its tty), and **Move here** ends the Terminal session and continues it in the app.
- **Start at login** (a LaunchAgent) replaces Start with Windows. App data lives in `~/Library/Application Support/ClaudeSessions`.
- Cmd+C copies and Cmd+V pastes; Ctrl+C always reaches Claude; an image on the clipboard is sent as Ctrl+V, the key Claude Code reads images on in macOS.
- `scripts/build-mac.sh` builds **Claude Sessions.app** into `~/Applications`; `scripts/install-mac.sh` installs from the newest release tag, like `install.ps1`.
- The status line command quotes its paths (the Mac data folder has a space) and names node in full.
- The wiki folder list starts empty on a Mac (the default share is a Windows path).

## 1.4.1 (2026-10-29)

- **+ New session** moved from the top right to the bottom left of the sidebar, just above Settings. Its folder list opens upward.

## 1.4.0 (2026-10-29)

15 popular terminal themes in Settings, each with its full 16-color palette, taken from the theme's own repo: Dracula, Nord, Tokyo Night, Catppuccin Mocha, Gruvbox Dark, One Half Dark, Solarized Dark, Rose Pine, Kanagawa, Everforest, GitHub Dark, and the light GitHub Light, Catppuccin Latte, Solarized Light and Rose Pine Dawn. All are open source (MIT; Tokyo Night Apache-2.0). Where a theme's published "bright black" matched its background (Solarized Dark, One Half Dark, Everforest) it uses the usual readable grey instead. The app's own 7 looks are listed above them.

## 1.3.1 (2026-10-29)

- The app now has its own taskbar button with the Claude Sessions icon, instead of being grouped under the Edge or Chrome icon. Pinning that button to the taskbar opens the app the normal way.

## 1.3.0 (2026-10-29)

Settings, an update button, themes and terminal colors.

- **Settings** (gear at the bottom left of the sidebar): Updates (your version, Check now, Install, install automatically), Start with Windows, the app theme and the terminal look. The footer that used to hold these is gone.
- **Update icon** next to All sessions: one click checks for a new version and says what it found. It spins while checking and shows a dot when an update is ready (click it to install) or the last check failed.
- **App theme**: System (follows Windows), Dark or Light.
- **Terminal look**: seven presets (Claude Sessions, Midnight, Graphite, Forest, Plum, Ember, Paper), or pick your own background, text and cursor colors, plus the text size. Changes apply to every terminal in the app right away, with a live sample, and **Reset to default** undoes them.

## 1.2.1 (2026-10-28)

Easier to gather sessions into a project.

- **Add sessions…** on a project's page: a searchable list of every session (open now, recently closed, and every older one Claude still has), tick as many as you like and add them in one go. Sessions in another project move over.
- **Drag and drop**: drag any session card, History row or sidebar session onto a project in the sidebar.
- Sessions put in a project stay on its page however old they are, not just for the 14 days History shows.
- The project chip on a session now reads **+ Add to project**.

## 1.2.0 (2026-10-28)

Projects, plan usage, context, skills and the wiki, all in the app.

- **Projects**: group sessions like the Claude desktop app does. A project has a name, a color and folders; sessions in those folders join it by themselves, and any session can be put in a project (or kept out of one) from the chip on its card. Each project has its own page with its open, closed and past sessions and a **New session** button per folder. The sidebar lists projects with how many sessions are open, working or waiting.
- **Plan usage in the header**: how much of the current 5-hour session and of the week you have used, with the time left until each resets. Claude Code only shares these numbers with its status line, so **Turn on** (under Context and usage) adds a small status line that saves them for the app. It also shows the model, context and usage at the bottom of every Claude terminal. It never replaces a status line you already have, and **Turn off** removes it.
- **Context and usage** view, like `/context`: a square grid of each open session's context window, split into what the session started with, memory files and the conversation, plus free space and where your settings compact it. Every session card and terminal bar shows its context percentage too.
- **Skills**: every skill and command Claude can use (personal, claude.ai, plugins, projects), searchable and filterable, with the full instructions of each one and how many tokens it costs.
- **Wiki**: the pages of the wiki folder and everything in Claude's memory, searchable, with tables and links between pages. **Folders** changes where the wiki lives.

## 1.1.0 (2026-10-28)

Claude sessions can now run inside the app, so there is no need to go back to Windows Terminal.

- Built-in terminals: **+ New session**, **Reopen** and the closed-session banner now open Claude inside the app. The full Claude Code interface runs in it, with colors, scrolling, copy (Ctrl+C on a selection) and paste (Ctrl+V, images via Alt+V).
- New layout: a sidebar lists the sessions in the app and the ones in Windows Terminal with their live status; click to switch.
- **Move here** ends an idle Windows Terminal session and continues the same conversation in the app.
- Sessions in the app run in a separate session host, so closing the window, a crash of the dashboard, or an app update does not end them. Reopening the window shows each session's recent output.
- **End session** (with a confirm) and an "ended" bar with **Reopen** and **Close**.
- Reopening in Windows Terminal is still there (the **Terminal** button on closed and past sessions).
- Security: the API now also refuses cross-site requests, so no web page can read or type into a session.
- Fix: the 3 second refresh no longer rebuilds buttons that did not change, so a click can no longer land on a button that is being replaced.

## 1.0.2 (2026-10-28)

- Fix: right after installing an update the footer still offered that same update. The saved check result is now compared with the running version.

## 1.0.1 (2026-10-28)

- Fix: after an update the restarted server could run its poll loop and update timer several times over (one extra copy per port retry while the old server let go of the port).
- Tests: a request can no longer hang the test run.

## 1.0.0 (2026-10-28)

First release.

- Dashboard of every open Claude Code session: title, folder, last prompt, and live status (Working, Needs you, or Idle).
- Go to tab: jumps to the exact Windows Terminal tab of a session.
- Recently closed: any session whose terminal goes away is listed for 7 days with a one-click Reopen (`claude --resume` in a new tab, same folder). A banner shows closes from the last 15 minutes.
- History of the last 14 days with search and Reopen.
- Rename sessions on the dashboard (stored in the app, Claude itself is untouched).
- New session in any recent folder.
- Self-update from tagged GitHub releases: checks every 6 hours, Install button, optional automatic install.
- Start with Windows switch (runs the server in the background, no window).
