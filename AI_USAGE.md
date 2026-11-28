# AI usage disclosure

Hybrid Scribe is a hybrid AI application: at runtime it uses Gemini Nano on the
device when Chrome provides it, and Gemini through Firebase AI Logic in the
cloud when it does not. This file discloses the AI tools used to **build** the
app, separate from the product's runtime AI.

## Development assistants

- **OpenCode / DeepSeek-based coding agent** — scaffolding, Firebase wiring,
  chunking and grounding logic, UI, tests, audit fixes and documentation.
- **Claude / Codex-style assistants** — code-review suggestions and copy edits
  during the build.
- All generated code was run, tested and reviewed by the operator. The commit
  history and `npm test` are the evidence, not an assistant's claim.

## Data

- The Kilkenny bat-survey example, the long-document fixture and every test
  string are **synthetic**. They do not describe real people or real surveys.
- No production documents, customer data, secret API keys, private keys or
  seed phrases are included in the repository, the demo or the audit records.
  The Firebase web config in `src/firebase-config.js` is a public identifier,
  not a secret.
- The public demo's Firebase App Check debug token is issued by Firebase for
  this web app and is the mechanism the hackathon rules allow for judging. It is
  not a Google Cloud service-account key.

## Runtime AI

- **Cloud path:** `gemini-3.5-flash-lite` through Firebase AI Logic, attested by
  Firebase App Check.
- **On-device path:** Gemini Nano through the Chrome Prompt API when the browser
  and hardware provide it. The Linux demo machine cannot run Nano, so it reports
  `unavailable` and falls back to the cloud.
- **No model is used for retrieval:** chunk ranking is lexical term frequency in
  `src/core.js`; it makes no network call and costs nothing.
- Every response badge is derived from `response.inferenceSource`. Failed calls
  are labelled separately and are never counted as a model path.

## What is not AI-generated

- The Firebase project configuration, App Check registration, deployment and
  Devpost submission were performed through the operator's authenticated
  accounts.
- The demo video shows the running application; it is not a rendered mock-up.
