# BulletinFlow — Architecture & Design Decisions

## 1. End-to-End Flow

```mermaid
flowchart LR
    EB[EventBridge Scheduler\nrate(6 hours)] --> INGEST[Ingest Lambda\nNode 22 ARM64]
    FEED[(Allowed RSS/JSON\nFeed Source)] --> INGEST
    INGEST -->|Dedupe check| DDB[(DynamoDB\nOn-Demand)]
    INGEST -->|New items| SQS[SQS Main Queue\nVisibility 180s]
    SQS -->|Batch=5 + Partial Failures| PROC[Processor Lambda\nNode 22 ARM64]
    SQS -.->|maxReceiveCount=3| DLQ[SQS Dead-Letter Queue\n14d retention]
    DLQ --> ALARM1[CloudWatch Alarm\nDLQ Depth >= 1]
    PROC -->|Converse API| LLM[Amazon Bedrock\nor Local Mock]
    PROC -->|Conditional Put\nattribute_not_exists| DDB
    PROC -->|JSON Logs + EMF| CW[CloudWatch Logs,\nMetrics & Dashboard]
```

## 2. Key Reliability & AI Engineering Guarantees

| Concern | Implementation |
| --- | --- |
| **Source Allowlisting** | `assertAllowedHost` blocks any remote HTTP feed outside `ALLOWED_FEED_HOSTS`. |
| **At-Least-Once Idempotency** | Dual protection: deterministic `idempotencyKey = sha256(sourceId::externalId)` + `contentHash = sha256(title + body)`, enforced via DynamoDB `ConditionExpression: attribute_not_exists(pk)` and `gsi-content-hash`. |
| **Transient Retries & Isolation** | Processor Lambda returns `SQSBatchResponse.batchItemFailures` so only failed records retry; healthy items in the same batch commit normally. |
| **Dead-Letter Queue (DLQ)** | After `maxReceiveCount = 3` failed deliveries, SQS routes poison pills to `BulletinDlq` and trips `DlqDepthAlarm`. |
| **Structured AI Output & Repair** | Every LLM response is validated against `ClassificationOutputSchema` (Zod). On validation failure, the processor performs 1 automated repair call passing the exact Zod error before falling back to `NEEDS_REVIEW` (`SCHEMA_VALIDATION_FAILED`). |
| **Human-in-the-Loop Gate** | Items with `confidence < 0.75` (`LOW_CONFIDENCE`) or `category === 'unclassified'` (`UNCLASSIFIED`) are persisted as `NEEDS_REVIEW` for operator approval/reclassification instead of polluting auto-processed outputs. |
| **Zero-Extra-Cost Metrics** | Custom metrics (`ItemsProcessed`, `ItemsNeedsReview`, `ProcessingLatencyMs`, `RetryCount`, `EstimatedCostUsd`) are emitted via AWS CloudWatch Embedded Metric Format (EMF) in stdout logs. |

## 3. Cost Profile (Local vs. Optional Low-Volume AWS Pilot)

| Mode | Monthly Cost | Notes |
| --- | --- | --- |
| **Local Development & Demo (Default)** | **$0.00** | Uses `MockLlmProvider`, `.local-state/` JSON store, local SQS/DLQ simulator, and local Ops Console. No AWS account required. |
| **Optional AWS Pilot (~300 bulletins/month)** | **~$0.05 – $0.50** | EventBridge Scheduler, Lambda (ARM64), SQS, and DynamoDB On-Demand fall well within AWS Free Tier; Bedrock `amazon.nova-micro-v1:0` costs ~$0.035 / 1M input tokens. |
