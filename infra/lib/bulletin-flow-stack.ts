import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '../..');

export interface BulletinFlowStackProps extends cdk.StackProps {
  feedSourceUrl?: string;
  feedSourceId?: string;
  allowedFeedHosts?: string;
  scheduleExpression?: string;
  bedrockModelId?: string;
  llmProvider?: 'bedrock' | 'mock';
  confidenceThreshold?: number;
  maxReceiveCount?: number;
}

export class BulletinFlowStack extends cdk.Stack {
  public readonly table: dynamodb.Table;
  public readonly dlq: sqs.Queue;
  public readonly queue: sqs.Queue;
  public readonly ingestFunction: NodejsFunction;
  public readonly processorFunction: NodejsFunction;
  public readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: BulletinFlowStackProps = {}) {
    super(scope, id, props);

    const feedSourceUrl =
      props.feedSourceUrl ?? 'https://aws.amazon.com/about-aws/whats-new/recent/feed/';
    const feedSourceId = props.feedSourceId ?? 'aws-whats-new';
    const allowedFeedHosts = props.allowedFeedHosts ?? 'aws.amazon.com';
    const scheduleExpression = props.scheduleExpression ?? 'rate(6 hours)';
    const bedrockModelId = props.bedrockModelId ?? 'amazon.nova-micro-v1:0';
    const llmProvider = props.llmProvider ?? 'bedrock';
    const confidenceThreshold = props.confidenceThreshold ?? 0.75;
    const maxReceiveCount = props.maxReceiveCount ?? 3;

    // 1. DynamoDB Table (On-Demand, zero idle cost, conditional-write idempotency)
    this.table = new dynamodb.Table(this, 'BulletinTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.table.addGlobalSecondaryIndex({
      indexName: 'gsi-status-processedAt',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.table.addGlobalSecondaryIndex({
      indexName: 'gsi-content-hash',
      partitionKey: { name: 'contentHash', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.KEYS_ONLY,
    });

    // 2. SQS Dead-Letter Queue + Main Queue with Redrive Policy
    this.dlq = new sqs.Queue(this, 'BulletinDlq', {
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    this.queue = new sqs.Queue(this, 'BulletinQueue', {
      visibilityTimeout: cdk.Duration.seconds(180), // 6x processor Lambda timeout (30s)
      retentionPeriod: cdk.Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: {
        queue: this.dlq,
        maxReceiveCount,
      },
    });

    const commonBundling = {
      format: OutputFormat.ESM,
      target: 'node22',
      minify: true,
      sourceMap: true,
      externalModules: [],
    };

    // 3. Ingest Lambda (triggered by EventBridge Scheduler)
    const ingestLogGroup = new logs.LogGroup(this, 'IngestLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.ingestFunction = new NodejsFunction(this, 'IngestFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      entry: resolve(PROJECT_ROOT, 'src/handlers/ingest.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      logGroup: ingestLogGroup,
      bundling: commonBundling,
      environment: {
        FEED_SOURCE_URL: feedSourceUrl,
        FEED_SOURCE_ID: feedSourceId,
        ALLOWED_FEED_HOSTS: allowedFeedHosts,
        TABLE_NAME: this.table.tableName,
        QUEUE_URL: this.queue.queueUrl,
      },
    });

    this.table.grantReadData(this.ingestFunction);
    this.queue.grantSendMessages(this.ingestFunction);

    // 4. EventBridge Scheduler -> Ingest Lambda (least-privilege invoke role)
    const schedulerRole = new iam.Role(this, 'SchedulerInvokeRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    this.ingestFunction.grantInvoke(schedulerRole);

    new scheduler.CfnSchedule(this, 'IngestSchedule', {
      flexibleTimeWindow: { mode: 'FLEXIBLE', maximumWindowInMinutes: 15 },
      scheduleExpression,
      description: 'Periodic trigger for BulletinFlow RSS/JSON ingestion Lambda',
      target: {
        arn: this.ingestFunction.functionArn,
        roleArn: schedulerRole.roleArn,
        retryPolicy: {
          maximumRetryAttempts: 2,
          maximumEventAgeInSeconds: 300,
        },
      },
    });

    // 5. Processor Lambda (triggered by SQS with Partial Batch Failure Reporting)
    const processorLogGroup = new logs.LogGroup(this, 'ProcessorLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.processorFunction = new NodejsFunction(this, 'ProcessorFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      entry: resolve(PROJECT_ROOT, 'src/handlers/process.ts'),
      handler: 'handler',
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      reservedConcurrentExecutions: 5,
      logGroup: processorLogGroup,
      bundling: commonBundling,
      environment: {
        TABLE_NAME: this.table.tableName,
        LLM_PROVIDER: llmProvider,
        BEDROCK_MODEL_ID: bedrockModelId,
        CONFIDENCE_THRESHOLD: String(confidenceThreshold),
      },
    });

    this.table.grantReadWriteData(this.processorFunction);

    if (llmProvider === 'bedrock') {
      this.processorFunction.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'AllowScopedBedrockInvoke',
          effect: iam.Effect.ALLOW,
          actions: ['bedrock:InvokeModel'],
          resources: [`arn:aws:bedrock:*::foundation-model/${bedrockModelId}`],
        }),
      );
    }

    this.processorFunction.addEventSource(
      new lambdaEventSources.SqsEventSource(this.queue, {
        batchSize: 5,
        maxBatchingWindow: cdk.Duration.seconds(10),
        reportBatchItemFailures: true,
      }),
    );

    // 6. CloudWatch Alarms & Operational Dashboard
    const dlqAlarm = new cloudwatch.Alarm(this, 'DlqDepthAlarm', {
      alarmDescription: 'Triggers when one or more bulletin messages land in the Dead-Letter Queue',
      metric: this.dlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(5),
        statistic: 'Maximum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const processorErrorsAlarm = new cloudwatch.Alarm(this, 'ProcessorErrorsAlarm', {
      alarmDescription: 'Triggers when Processor Lambda experiences repeated unhandled errors',
      metric: this.processorFunction.metricErrors({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 3,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const emfNamespace = 'BulletinFlow/Pipeline';
    this.dashboard = new cloudwatch.Dashboard(this, 'BulletinFlowDashboard', {
      dashboardName: `${id}-Observability`,
    });

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'AI Pipeline Outcomes (EMF Custom Metrics)',
        width: 12,
        left: [
          new cloudwatch.Metric({
            namespace: emfNamespace,
            metricName: 'ItemsProcessed',
            statistic: 'Sum',
            dimensionsMap: { Service: 'bulletin-processor', Stage: 'Process' },
          }),
          new cloudwatch.Metric({
            namespace: emfNamespace,
            metricName: 'ItemsNeedsReview',
            statistic: 'Sum',
            dimensionsMap: { Service: 'bulletin-processor', Stage: 'Process' },
          }),
          new cloudwatch.Metric({
            namespace: emfNamespace,
            metricName: 'ItemsSkippedDuplicate',
            statistic: 'Sum',
            dimensionsMap: { Service: 'bulletin-ingest', Stage: 'Ingest' },
          }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'SQS Main Queue vs DLQ Depth',
        width: 12,
        left: [
          this.queue.metricApproximateNumberOfMessagesVisible(),
          this.dlq.metricApproximateNumberOfMessagesVisible(),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Processing Latency (p50 / p95) & Retries',
        width: 12,
        left: [
          new cloudwatch.Metric({
            namespace: emfNamespace,
            metricName: 'ProcessingLatencyMs',
            statistic: 'p50',
            dimensionsMap: { Service: 'bulletin-processor', Stage: 'Process' },
          }),
          new cloudwatch.Metric({
            namespace: emfNamespace,
            metricName: 'ProcessingLatencyMs',
            statistic: 'p95',
            dimensionsMap: { Service: 'bulletin-processor', Stage: 'Process' },
          }),
        ],
        right: [
          new cloudwatch.Metric({
            namespace: emfNamespace,
            metricName: 'RetryCount',
            statistic: 'Sum',
            dimensionsMap: { Service: 'bulletin-processor', Stage: 'Process' },
          }),
        ],
      }),
      new cloudwatch.AlarmStatusWidget({
        title: 'Pipeline Health Alarms',
        width: 12,
        alarms: [dlqAlarm, processorErrorsAlarm],
      }),
    );

    // Stack Outputs
    new cdk.CfnOutput(this, 'TableName', { value: this.table.tableName });
    new cdk.CfnOutput(this, 'QueueUrl', { value: this.queue.queueUrl });
    new cdk.CfnOutput(this, 'DlqUrl', { value: this.dlq.queueUrl });
    new cdk.CfnOutput(this, 'DashboardName', { value: this.dashboard.dashboardName });
  }
}
