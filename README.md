# Tulsa

Meeting intelligence for Orca. Upload a recording or import a transcript, and
Tulsa produces a transcript with speakers, a report (summary, decisions, action
items), a distilled note in central memory, and action items proposed to you as
Orca bot items. Nothing reaches agents or external tools until you approve it.

- Architecture and privacy model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Roadmap, including the live copilot (Mode B): [docs/ROADMAP.md](docs/ROADMAP.md)

## Develop

```sh
mise install        # Node 24, pnpm 10
pnpm install
pnpm check          # typecheck, lint, test
pnpm build
```

## Configure

All configuration comes from environment variables. Copy
[`.env.example`](.env.example) to `~/.config/tulsa/env`, outside the repo, and
fill in your keys there. Never commit keys or real meeting content.

Every meeting has three switches, which you set:

- **Cloud processing.** Must be chosen when you create the meeting. It allows
  cloud STT and the Claude API.
- **Voiceprints.** Off by default.
- **Face tracking.** Off by default.

Biometric identification applies only to people you recorded as notified. If
someone refuses or withdraws consent, they are excluded from it.
Tulsa gives you a ready notice to send to participants, and keeps track of who
was notified. Voice and face templates are encrypted; you can view and delete
them per person.
