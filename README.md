# Night Shift

Overnight tech-debt crew for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift).

A small team of Omega agents reads SonarQube issues on a target repo, picks safe fixes, hands each code change to Tirion, and opens a pull request only after the quality gate passes. Progress is saved to disk so a crash resumes from the last finished step. Every step is written to `runs/`.

The target application lives in a separate public repo so this project's `main` branch can keep a passing SonarQube quality gate:

- Target: [swapnachoudhary43/night-shift-ledger](https://github.com/swapnachoudhary43/night-shift-ledger)

## Status

Setup is in progress. The agent crew will be built with Tirion and run on Omega.

## Requirements

- Node.js 22.18 or later
- Tirion, connected to Google Gemini
- Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`)
- A public GitHub repo imported into SonarQube Cloud

Copy `.env.example` to `.env` and fill in local values. Do not commit secrets.

## License

Apache-2.0
