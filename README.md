<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://cophrase.ai/media/readme-banner-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="https://cophrase.ai/media/readme-banner-light.png">
  <img alt="CoPhrase: AI email and calendar. Private and open source. Local AI, your own keys, nothing to host, no account." src="https://cophrase.ai/media/readme-banner-light.png" width="1012">
</picture>
<br><br>
</div>

<p align="center">
  <img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-8A2BE2">
  <img alt="Platform: macOS and Windows" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey">
  <img alt="Status: in development" src="https://img.shields.io/badge/status-in%20development-orange">
</p>

<p align="center">
  <b>CoPhrase</b> is a private, open-source email and calendar app for Gmail, Outlook and IMAP,
  with an AI assistant that runs on your own keys or local models.
</p>

<p align="center">
  <a href="https://cophrase.ai">Website</a> · <a href="https://cophrase.ai/docs">Docs</a>
</p>

> [!NOTE]
> CoPhrase is in active development, and a lot of features are on the way. Expect the interface
> and features to change often until the beta, which is coming soon.

## Why CoPhrase

**Your mail stays yours.** CoPhrase connects straight to Gmail, Outlook or any IMAP server and
keeps your mail on your computer.

**Your AI, your choice.** Bring your own Anthropic or OpenAI key, use any OpenAI-compatible
endpoint, or run a local model through Ollama so nothing leaves your machine.

**Open source.** Read the code, build it yourself and change what you like. There is no account
to create and nothing to host.

## Features

📬 **A full email client.** Gmail, Outlook and IMAP accounts in one inbox, with split inbox tabs,
snooze, send later, undo send and reminders when nobody replies.

📅 **Calendar built in.** Google, Microsoft and CalDAV calendars beside your mail. Answer invites
from the message and schedule a meeting from any conversation.

🏠 **Home.** Start the day with your next meeting, the mail that needs you and a daily brief.

💬 **Ask about your mail.** Chat with your inbox, and every answer cites the messages it comes from.

✍️ **Write with AI.** Draft replies, summarize long threads and rewrite in one click: shorter,
clearer or friendlier.

⚡ **Automations.** Label, archive, draft or get notified on new mail, on a schedule or before a
meeting. Each one can act for you or only suggest.

🧩 **Skills and memory.** Turn your own prompts into slash commands, and let CoPhrase learn how
you write, with your approval.

🔍 **Fast search.** Full-text search with Gmail-style operators, and optional semantic search.

🛡️ **Screener and unsubscribe.** Decide who reaches your inbox, and leave mailing lists in one
click.

⌨️ **Keyboard first.** CoPhrase or Gmail shortcuts, all rebindable, and a command palette for
everything else.

🔌 **MCP server.** Let your other AI apps read your mail, with every change approved in CoPhrase.

✅ **Tasks from mail.** <sup>Coming soon</sup> Turn what people ask of you into a task list.

🗂️ **Saved chats.** <sup>Coming soon</sup> Pick up an earlier conversation with the assistant.

🛠️ **Tools for the assistant.** <sup>Coming soon</sup> Connect MCP servers so the assistant can work
across your other apps.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Home</b><br>
      <sub>Your next meeting and the mail that needs you.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://cophrase.ai/media/home-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="https://cophrase.ai/media/home-light.png">
        <img alt="The Home screen with the time, the next meeting and the conversations that need a reply" src="https://cophrase.ai/media/home-light.png" width="100%">
      </picture>
    </td>
    <td width="50%" valign="top">
      <b>Ask about your mail</b><br>
      <sub>Answers cite the messages they come from.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://cophrase.ai/media/assistant-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="https://cophrase.ai/media/assistant-light.png">
        <img alt="The assistant answering a question about an open conversation, with citations" src="https://cophrase.ai/media/assistant-light.png" width="100%">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Your calendar, next to your mail</b><br>
      <sub>Google, Microsoft and CalDAV calendars.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://cophrase.ai/media/calendar-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="https://cophrase.ai/media/calendar-light.png">
        <img alt="The calendar in week view with meetings and all-day events" src="https://cophrase.ai/media/calendar-light.png" width="100%">
      </picture>
    </td>
    <td width="50%" valign="top">
      <b>Keyboard first</b><br>
      <sub>Shortcuts for everyday actions, and a command palette for the rest.</sub><br><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="https://cophrase.ai/media/command-dark.png">
        <source media="(prefers-color-scheme: light)" srcset="https://cophrase.ai/media/command-light.png">
        <img alt="The command palette listing actions with their keyboard shortcuts" src="https://cophrase.ai/media/command-light.png" width="100%">
      </picture>
    </td>
  </tr>
</table>

## Tech stack

- TypeScript, Node, pnpm and Turborepo
- Electron
- React, Vite, TanStack Router, TanStack DB and TanStack Query
- Tailwind CSS and Base UI components
- Fastify
- Drizzle ORM on PGlite (embedded Postgres) with pgvector
- The AI SDK
- ImapFlow and Nodemailer
- Tiptap
- Vitest and Playwright

## Build from source

Requirements: Node >=24 <25 and pnpm 10.32.0.

```sh
pnpm install
pnpm dev:desktop    # the desktop app
```

Checks:

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test:quick     # the test suite on the embedded database only
pnpm test           # the full suite; with Docker running, the IMAP tests start a GreenMail container
```

## Google and Microsoft sign-in

This repository contains no Google or Microsoft OAuth client. To connect Gmail or Outlook accounts
with one sign-in, register your own OAuth app with Google (an OAuth client of type "Desktop app" in
a Google Cloud project with the Gmail, Google Calendar and People APIs enabled) and with Microsoft
(an app registration in Microsoft Entra), and set its client ID in the environment.

The app reads these variables when it is started in development:

```sh
GOOGLE_DESKTOP_CLIENT_ID=<your Google client ID> \
GOOGLE_DESKTOP_CLIENT_SECRET=<the secret Google issued with it> \
MICROSOFT_DEFAULT_CLIENT_ID=<your Microsoft client ID> \
pnpm dev:desktop
```

and when it is built, which bakes them into that build, so the packaged app signs in with them
however it is opened:

```sh
GOOGLE_DESKTOP_CLIENT_ID=<your Google client ID> \
GOOGLE_DESKTOP_CLIENT_SECRET=<the secret Google issued with it> \
MICROSOFT_DEFAULT_CLIENT_ID=<your Microsoft client ID> \
pnpm --filter @cophrase/desktop package    # or `make` for installers
```

A variable set when the app starts takes precedence over the built-in value. Google issues a client
secret with a "Desktop app" client and expects it when the app signs in; it is not confidential for
an installed app and anyone with the build can read it. Keep your client ID and secret out of the
repository.

A build without a Google client connects Gmail through a Google app added inside the app under
Settings ("Use your own Google app"). IMAP accounts need none of this.

## Layout

| Path | Package | License |
| --- | --- | --- |
| `apps/desktop` | `@cophrase/desktop` | AGPL-3.0-only |
| `packages/ai` | `@cophrase/ai` | AGPL-3.0-only |
| `packages/app` | `@cophrase/app` | AGPL-3.0-only |
| `packages/calendar` | `@cophrase/calendar` | AGPL-3.0-only |
| `packages/client` | `@cophrase/client` | AGPL-3.0-only |
| `packages/config` | `@cophrase/config` | AGPL-3.0-only |
| `packages/contracts` | `@cophrase/contracts` | Apache-2.0 |
| `packages/db` | `@cophrase/db` | AGPL-3.0-only |
| `packages/ids` | `@cophrase/ids` | Apache-2.0 |
| `packages/mail` | `@cophrase/mail` | AGPL-3.0-only |
| `packages/mail-providers` | `@cophrase/mail-providers` | AGPL-3.0-only |
| `packages/mcp-server` | `@cophrase/mcp-server` | AGPL-3.0-only |
| `packages/sanitize` | `@cophrase/sanitize` | AGPL-3.0-only |
| `packages/server` | `@cophrase/server` | AGPL-3.0-only |
| `packages/theme` | `@cophrase/theme` | AGPL-3.0-only |
| `packages/ui` | `@cophrase/ui` | AGPL-3.0-only |

## License

Copyright Exa Labs LLC. The code is licensed under AGPL-3.0-only ([LICENSE](LICENSE)), except the
packages marked Apache-2.0 in the table above. Each package carries its own `LICENSE` file.
