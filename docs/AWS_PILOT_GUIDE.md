# Optional Live AWS Pilot Guide

> **Zero-Cost Default:** You do **not** need an AWS account to run, test, evaluate, or demo BulletinFlow. Every component works 100% locally with `npm run demo:chaos`, `npm run eval`, `npm run ui`, and `npm run cdk:synth`.

When you are ready to run a live AWS pilot:

## 1. Prerequisites
- AWS CLI configured (`aws configure`) for your target region (default `eu-central-1`).
- Amazon Bedrock model access enabled for `amazon.nova-micro-v1:0` (or set `BEDROCK_MODEL_ID`).
- **Recommended safety guard:** Create a $5 AWS Budgets email alert before deploying.

## 2. Bootstrap & Deploy
```bash
# One-time CDK bootstrap per account/region
npx cdk bootstrap

# Review the CloudFormation diff before creating any resources
npx cdk diff --app "npx tsx infra/bin/app.ts"

# Deploy the stack (example using AWS What's New RSS feed)
FEED_SOURCE_URL="https://aws.amazon.com/about-aws/whats-new/recent/feed/" \
ALLOWED_FEED_HOSTS="aws.amazon.com" \
LLM_PROVIDER="bedrock" \
BEDROCK_MODEL_ID="amazon.nova-micro-v1:0" \
npx cdk deploy --app "npx tsx infra/bin/app.ts"
```

## 3. Verify in AWS Console
1. Open **CloudWatch Dashboards** → `BulletinFlowStack-Observability`.
2. Manually invoke `IngestFunction` once from the Lambda console to trigger an immediate run.
3. Inspect stored records in **DynamoDB** (`BulletinTable`) and custom EMF metrics under namespace `BulletinFlow/Pipeline`.

## 4. Clean Teardown (Stop All Charges)
```bash
npx cdk destroy --app "npx tsx infra/bin/app.ts"
```
All stateful resources in this pilot stack (`BulletinTable`, `IngestLogGroup`, `ProcessorLogGroup`) are configured with `RemovalPolicy.DESTROY` so teardown leaves zero orphaned resources.
