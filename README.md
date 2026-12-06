# BulletinFlow — Scheduled Serverless AI Bulletin Pipeline on AWS

> **Languages:** English | [Türkçe](README.tr.md)

**BulletinFlow** is a production-oriented, event-driven serverless AI pipeline built in **TypeScript + AWS CDK**. On a schedule, it ingests technical bulletins from an allowlisted RSS/Atom/JSON feed, deduplicates them idempotently, classifies and summarizes them with strict schema validation, routes low-confidence items to a human-in-the-loop review queue, isolates poison pills into a Dead-Letter Queue (DLQ), and emits structured CloudWatch EMF observability metrics.

It runs **100% locally at $0 AWS cost** (CLI fault-injection demo, golden AI eval suite, Ops & Review web console, and `cdk synth` + CDK assertion tests), while remaining ready for a one-command live AWS pilot.

![BulletinFlow Ops & Review Console Demo](docs/assets/demo.gif)

---

## Architecture

```mermaid
flowchart LR
    EB[EventBridge Scheduler] --> INGEST[Ingest Lambda\nRSS/Atom/JSON + Allowlist]
    INGEST -->|Idempotency Check| DDB[(DynamoDB\nConditional Writes)]
    INGEST -->|New Bulletins| SQS[SQS Main Queue]
    SQS -->|Partial Batch Failures| PROC[Processor Lambda\nBedrock / Mock LLM + Zod]
    SQS -.->|maxReceiveCount = 3| DLQ[SQS DLQ]
    DLQ --> ALARM[CloudWatch Alarms]
    PROC -->|PROCESSED or NEEDS_REVIEW| DDB
    PROC -->|JSON Logs + EMF Metrics| CW[CloudWatch Dashboard]
```

### Engineering Highlights
- **Idempotency & Deduplication**: Deterministic composite key (`sourceId + externalId`) plus normalized `contentHash`, enforced via DynamoDB `ConditionExpression: attribute_not_exists(pk)` so repeated feed polls or SQS redeliveries never produce duplicate outputs.
- **Resilience & Fault Isolation**: Transient errors retry automatically via SQS partial batch failure reporting (`ReportBatchItemFailures`); permanent/poison-pill failures route cleanly to the DLQ after `maxReceiveCount = 3` and support one-click replay.
- **Structured AI Output + Auto-Repair**: Strict **Zod** schema validation (`category`, `confidence`, `summary`, `keyTakeaways`, `tags`, `reasoning`), 1 automated schema-repair retry on malformed output, and confidence-gated routing (`< 0.75` or `unclassified` → `NEEDS_REVIEW`).
- **Pluggable LLM Layer**: Deterministic local `MockLlmProvider` (zero cost, repeatable demos/CI), real **Amazon Bedrock** (`ConverseCommand`) adapter with least-privilege IAM, and an optional OpenAI-compatible adapter.
- **AI Evaluation Harness**: 18-case golden dataset (`npm run eval`) measuring category accuracy, schema compliance, and review-routing precision/recall as a CI quality gate.
- **Infrastructure as Code + Tests**: Complete **TypeScript AWS CDK** stack (EventBridge Scheduler, ARM64 Node 22 Lambdas, SQS + DLQ, DynamoDB with GSIs, Bedrock IAM, CloudWatch Dashboard & Alarms) verified with `aws-cdk-lib/assertions`.

---

## Quick Start (Zero AWS Cost)

Requires **Node.js 20+**.

```bash
npm install

# 1. Run the fault-injection end-to-end demo (dedupe + transient 429 retry + DLQ + human review + idempotent 2nd run)
npm run demo:chaos

# 2. Run the golden-dataset AI evaluation scorecard
npm run eval

# 3. Launch the local Ops & Review Console (http://127.0.0.1:4173)
npm run ui
```

### Verification & IaC Commands
```bash
npm run typecheck   # Strict TypeScript check
npm run lint        # ESLint
npm test            # Unit, integration, Ops API, AI eval & CDK assertion tests
npm run cdk:synth   # Synthesize CloudFormation template locally (no AWS creds needed)
```

---

## Local Ops & Review Console

Run `npm run ui` and open `http://127.0.0.1:4173` to:
- Trigger pipeline runs with live **chaos toggles** (Transient 429 Retry, Poison Pill → DLQ, Low-Confidence → Review).
- Browse **Processed Bulletins** with confidence scores, summaries, tags, model metadata, and attempt counts.
- Triage the **Human Review Queue** (`NEEDS_REVIEW` → Approve with optional category override, or Reject).
- Inspect and **Replay** failed messages in the **Dead-Letter Queue (DLQ)**.
- Execute the **18-case AI Eval** and inspect **Run History & Latency Metrics**.

---

## Project Structure

```text
├── src/
│   ├── domain/          # Types, Zod schemas, idempotency hashing, CloudWatch EMF observability
│   ├── adapters/        # RSS/Atom/JSON feed parser, Mock/Bedrock/OpenAI-compat LLMs, Local/DynamoDB store, Local/SQS queue
│   ├── handlers/        # Ingest Lambda (EventBridge) & Processor Lambda (SQS partial batch)
│   ├── local/           # CLI fault-injection runner & Ops/Review HTTP server
│   └── eval/            # Golden-dataset AI evaluation harness
├── web/index.html       # Local Ops & Review Console UI
├── infra/               # TypeScript AWS CDK stack + aws-cdk-lib/assertions tests
├── data/                # Sample technical bulletin feed & 18-case golden eval dataset
├── tests/               # Unit, integration, feed, eval, and API tests
└── docs/                # Architecture notes & optional live AWS pilot guide
```

---

## Documentation
- [Architecture & Cost Breakdown](docs/ARCHITECTURE.md)
- [Optional Live AWS Pilot & Teardown Guide](docs/AWS_PILOT_GUIDE.md)
