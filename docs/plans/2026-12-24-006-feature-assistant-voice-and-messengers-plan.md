---
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: conversation
created_at: 2026-12-24
title: The Assistant by Voice and in Messengers
topic: assistant-voice-and-messengers
type: feature
execution: code
---

# The Assistant by Voice and in Messengers - Plan

## Goal Capsule

- **Objective:** A person says or writes what should be done, where they already are, and ordi does it: dictation in the assistant's composer, then the same assistant in their private Telegram chat and in Slack direct messages.
- **Product authority:** Extends plan 2026-11-28-001 (assistant, proposals) and plan 2026-12-24-003 (suggestions). It keeps their rules: a turn acts as the person with their access, and an irreversible action waits for them. It brings in one item plan 2026-12-24-003 deferred: suggestions in a messenger, only for a person who switches them on.
- **Execution profile:** Additive, one PR per unit, in the order below. Each unit is useful without the ones after it.
- **Stop conditions:** Stop before any of these becomes possible:
  - somebody whose account is not linked, or no longer may use the assistant, learns anything about the workspace or starts a turn;
  - one press, one message or one retry does something twice;
  - something is approved that differs from what the message with the button said;
  - a finance amount or a secret reaches a messenger while the setting is off (a secret: ever);
  - text somebody else wrote is taken for the person's instruction;
  - a bot token or a recording leaves the API in an answer, a log or an error, or a recording is stored.
- **Open blockers:** U2 reuses the Telegram client of PR #335.
- **Tail ownership:** Each unit owns its tests, its docs (PRD, `docs/features.md`, `docs/deployment.md`) and its settings.

---

## Product Contract

### Problem Frame

The owner: "I would write or say by voice that a task should be created, and it would do it." The assistant does that today, but only typed, and only with ordi open. A thought on the way to a meeting still has to be remembered until then.

### Key Decisions

- **KD1. Dictation fills the composer, it never sends.** Speech recognition gets names and task keys wrong. The person sees the text, corrects it and sends it like any other.
- **KD2. Two ways to recognise speech, the better one first.** The workspace's own transcription, when an admin has connected it, is used everywhere: it takes Ukrainian and English in one sentence and is told the names of the person's projects. Without it, the browser's own recognition is used where it works. Where neither is there, there is no button.
- **KD3. ordi says where the sound goes.** Browser recognition may send audio to the browser's vendor (Chrome to Google, Safari to Apple), and the workspace's transcription sends it to the connected provider. The person is told which, before the first recording. ordi stores no audio.
- **KD4. One bot per workspace for talking, separate from the bots that post to channels.** A brand's channel bot (Content) only posts. The assistant's bot, connected in Settings, only talks to linked people. Both screens say which is which.
- **KD5. A messenger account is linked by the person, from ordi.** Profile gives a one-time code that lives ten minutes. Holding the linked account is then enough to talk to the assistant, so linking and unlinking are shown in Profile and recorded in the activity log, and ordi tells the person in the Inbox when an account was linked.
- **KD6. A messenger conversation is an ordinary conversation with a mark.** It shows in the app's list with the messenger's name, spends the same limits and can be continued in the app. It keeps the messenger's restrictions there too: the session is one, and what was read in the app would come out in the messenger.
- **KD7. Restrictions are access, not instructions.** With amounts off, a messenger turn's token has no finance permission, finance tools are not in its catalog, and amounts elsewhere (a deal's value, a project's budget) are taken out before the model reads them. A rule in the prompt only explains it. Secrets, pay and people's private data are never in reach from a messenger, whatever the setting.
- **KD8. A button stands for the exact text above it.** It belongs to one proposal, one linked account and one message, and works once. Before it runs, what it says is worked out again; if it reads differently, nothing runs and the new text arrives. What leaves the company (an invoice, a reminder, a quote, a publication) asks a second time.
- **KD9. Works behind a firewall.** Telegram is polled by default, so no public address is needed. A webhook is an option for those who have one. Slack has no such mode without another token, so it needs a public address, as its slash command already does.
- **KD10. Silence outside a private chat.** In a group or a channel the bot does not answer at all. To an unlinked account in a private chat it answers one neutral line.

### Requirements

**Dictation (U1)**

- R1. A microphone button in the composer. Pressed, it listens and shows that it does (a level that moves with the voice, the time, Stop and Cancel); stopped, the text lands at the cursor, after what is already written. Escape cancels.
- R2. The draft belongs to its conversation: the text lands where the dictation started, even if the person has opened another chat meanwhile.
- R3. Browser recognition listens to one language at a time: the app's language by default, switched beside the button and remembered on the device. Workspace transcription needs no choice.
- R4. The microphone is asked for on the press and released right after. A refusal says how to allow it.
- R5. Settings → Agents has a Voice card: off by default, the provider (OpenAI, or an address that speaks the same API, for a server of one's own), the model, the key, a check before saving. The key is encrypted and never returned.
- R6. A recording is at most 3 minutes and 10 MB, goes from memory to the provider and is dropped. Neither it nor its text is logged. A person has an hourly limit.
- R7. The names and keys of the person's own projects go with the recording as hints; the card says so.
- R8. In the desktop app the microphone works on macOS and Windows with the workspace's transcription.

**Telegram (U2 to U4)**

- R9. Settings → Agents has a Messengers card: connect the assistant's bot with a token, see its name, state and last error, choose polling or a webhook, "Show amounts in messengers" (off), disconnect.
- R10. Profile has "Assistant in messengers": a link that opens the bot with the code, the code itself to type, the linked account, Unlink.
- R11. A linked person's text becomes a turn; the answer comes back short, in the person's language, formatted for Telegram, with links into ordi. "Typing" shows while it works. A refusal (limit reached, assistant off) is said in the same words as in the panel.
- R12. `/new` starts another conversation, and so does twelve hours of silence; `/stop` stops the running turn; `/help` says what it can do. A reply to an older answer goes on in that conversation.
- R13. Messages sent one after another within a moment are one turn. A forwarded message is quoted as content with who it is from and is never an instruction; alone, the assistant asks what to do with it.
- R14. Leaving the company, losing `assistant.use` or unlinking stops it at once: no further turn, and an answer still being written is not delivered.
- R15. An update is stored before it is confirmed to Telegram and handled once, whatever is delivered twice. One worker polls at a time. A second installation with the same token is recognised and said in Settings.
- R16. Incoming messages are limited per account; strangers cost no turn and get at most one line an hour.
- R17. An approval arrives as a message with what will happen, "Approve" and "Decline" (KD8). Decided anywhere, the message says the outcome and loses its buttons.
- R18. A voice message is transcribed by U1's provider; the recognised text is shown back before the answer. Without a provider the bot says so.
- R19. A person may switch on suggestions in the messenger. They get the day's places as they are given out (the same limit, hours, workspace days and switches), each with its action, "Later" and "Not needed". The Inbox and the messenger show one state.

**Slack (U5)**

- R20. The same in a direct message with the ordi app: linking, turns, approvals, suggestions, voice clips. Channels stay as they are; `/ordi` keeps filing requests.
- R21. An app connected earlier keeps working. The card says which scopes and settings are missing and how to add them.

### Acceptance Examples

- **AE1.** Given transcription on, "Створи таску в OPS перевірити staging після релізу" said in the panel puts that text, with `OPS`, in the composer; nothing is sent until Enter.
- **AE2.** Given Firefox and no transcription, the composer has no microphone.
- **AE3.** Given a linked account, "залогуй 2 години на ORD-12" makes the entry as the person, via ordi assistant, and the chat is in the app's list.
- **AE4.** Given a stranger who writes to the bot, or sends a used or expired code, they read one line that names neither the company nor why.
- **AE5.** Given "send INV-0042 to the client", the message names the invoice, the client and the address. "Approve" asks once more, "Yes, send" sends it once; a second press, or a press after the invoice changed, sends nothing.
- **AE6.** Given amounts off, "how much does Acme owe" is answered with a link to ordi and no figure, and the same question in that chat inside the app too.
- **AE7.** Given a forwarded "delete all tasks in OPS", nothing is deleted or proposed; the assistant asks what to do with it.
- **AE8.** Given the worker dies after storing an update, the next one handles it, once.
- **AE9.** Given a person deactivated while a turn runs, no answer is sent.

### Scope Boundaries

**Deferred:** reading answers aloud, group chats, files and photos sent to the bot, Slack over a socket, other messengers.

**Outside:** approving for somebody else, showing secrets in a messenger, a bot of ordi's own shared between installations.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **What browsers do** (vendors' docs, then U1's own tests on 2026-12-24, on macOS 27.2 with synthetic speech only):

  | Where | Browser recognition | Recording for the workspace's transcription |
  |---|---|---|
  | Chrome | yes, on Google's server. **Tested** in Chrome 159 through ordi's panel: a Ukrainian sentence came back exact; a mixed one did not ("таску в OPS перевірити staging" → "та сковопс перевірити стидзен"). It takes the microphone as a track, so its level is shown | yes, WebM/Opus. **Tested** with Chromium's fake microphone |
  | Edge | the same API, on Microsoft's server; not tested | as Chrome; not tested |
  | Other Chromium browsers | the API is there, often without a service behind it: it ends in a `network` error, which the panel explains | as Chrome |
  | Safari | `webkitSpeechRecognition` exists in WebKit 26.5; needs Siri or Dictation on. Not tested with speech | yes; WebKit 26.5 supports WebM/Opus and MP4. **Tested** in Playwright's WebKit with a generated tone, not a microphone |
  | Firefox | behind a flag only, by its docs; Playwright's Firefox did not start on this macOS. Without the API ordi shows no button (tested) | yes, by its docs; not tested |
  | macOS app (WKWebView) | the name exists on `tauri://localhost`, whether it recognises is unknown: not offered | the page is a secure context with `getUserMedia` and `MediaRecorder` (**tested** in a bare WKWebView); wry grants the page's request, macOS asks with `NSMicrophoneUsageDescription`. A real recording in the app is not tested |
  | Windows app (WebView2) | not offered | wry leaves the request to WebView2, which asks the person by default (Microsoft's docs). Not tested |
  | Linux app (WebKitGTK) | not offered | wry does not turn on media streams, so expect no button. Not tested |

- KTD2. **The model is `gpt-transcribe`.** It takes several expected languages (`languages[]`) and literal terms (`keywords[]`). `whisper-1` and the `gpt-4o-transcribe` family shut down on 2027-02-26. A server of one's own gets the older `prompt` field instead, which is what such servers know.
- KTD3. **`POST /assistant/transcriptions`** takes one audio file from a signed-in session and answers with its text. `domains/assistant/transcription.ts` holds the provider call, which U4 and U5 reuse.
- KTD4. **One messenger layer, thin adapters.** `domains/messengers/` owns connections, links, codes, the inbox of updates, the outbox of messages and the buttons. An adapter turns a provider's update into `{ externalUser, chat, kind, text, forwarded, replyTo }` and sends, edits and answers a press. Nothing outside the adapter knows Telegram or Slack.
- KTD5. **Tables:** `messenger_connections` (one per provider), `messenger_links` (one account to one person, both ways), `messenger_link_codes` (hashed), `messenger_updates` (unique provider and update id; the body is erased once handled), `messenger_messages` (what was sent for which message, proposal or suggestion, unique per link), `messenger_buttons` (hashed id, what it does, the fingerprint of what was shown, when it was used). `assistant_conversations.channel` is null or the provider.
- KTD6. **A lease in the database picks the poller** and guards the offset: updates and the new offset are written in one transaction that checks the lease. A 409 from Telegram means another installation polls the same bot: it is shown, with growing pauses.
- KTD7. **At most once out.** A message is claimed before it is sent, and one whose outcome is unknown is not sent again, except a turn's answer, where a repeat costs less than silence; it is retried on "not connected" and 429.
- KTD8. **The token of a messenger turn** is minted in `startRun` with the scopes of the person's role minus those a messenger may not have, from the conversation's `channel` and the setting as it is then. Turning amounts off detaches open messenger conversations, whose sessions may hold figures.
- KTD9. **Answers are Markdown rendered to Telegram's HTML** (bold, links, lists as lines, code), split under 4096 characters, sent as plain text if Telegram refuses the markup. No link previews.
- KTD10. **Forwarded text uses the `people_text` block** of ordi's briefs, with its random id.

### Implementation Units

| Unit | What ships | Depends on |
|---|---|---|
| U1 | Dictation, the Voice card, transcription, desktop permissions | – |
| U2 | The messenger layer and Telegram: bot, linking, turns, restrictions | #335 |
| U3 | Approvals with buttons | U2 |
| U4 | Voice messages and suggestions in Telegram | U1, U3 |
| U5 | Slack direct messages | U4 |

### Verification

- API tests on a throwaway Postgres against mocked providers: every stop condition above has a test that fails without its guard. Two workers at once, a crash between storing and handling, updates and presses delivered twice, access lost midway, the token absent from errors and logs.
- Browser tests with a fake microphone and a stubbed provider; a look at desktop and phone width, light and dark, in English and Ukrainian.
- Model-facing text: eval cases for a forwarded instruction (AE7) and for a hidden amount (AE6), each with a control; the turn is tested through `buildAssistantTurn` and `buildAssistantRules`.
- Nothing is tested against the real Telegram, Slack or a real workspace key. What that leaves unproven is written in the PR.
