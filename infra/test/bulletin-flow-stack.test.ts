import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, it } from 'vitest';
import { BulletinFlowStack } from '../lib/bulletin-flow-stack.js';

function synthTemplate(props?: ConstructorParameters<typeof BulletinFlowStack>[2]): Template {
  const app = new cdk.App();
  const stack = new BulletinFlowStack(app, 'TestBulletinFlowStack', props);
  return Template.fromStack(stack);
}

describe('BulletinFlowStack CDK assertions', () => {
  const template = synthTemplate({
    bedrockModelId: 'amazon.nova-micro-v1:0',
    maxReceiveCount: 3,
  });

  it('provisions an on-demand DynamoDB table with idempotency keys and status/content GSIs', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({ IndexName: 'gsi-status-processedAt' }),
        Match.objectLike({ IndexName: 'gsi-content-hash' }),
      ]),
    });
  });

  it('configures SQS main queue with DLQ redrive policy (maxReceiveCount=3) and 180s visibility timeout', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 180,
      RedrivePolicy: {
        maxReceiveCount: 3,
        deadLetterTargetArn: Match.anyValue(),
      },
    });
  });

  it('configures EventBridge Scheduler targeting the Ingest Lambda', () => {
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'rate(6 hours)',
      Target: Match.objectLike({
        Arn: Match.anyValue(),
        RoleArn: Match.anyValue(),
      }),
    });
  });

  it('enables SQS partial batch failure reporting on the Processor Lambda', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 5,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
    });
  });

  it('grants least-privilege bedrock:InvokeModel scoped to the configured foundation model', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'bedrock:InvokeModel',
            Effect: 'Allow',
            Resource: 'arn:aws:bedrock:*::foundation-model/amazon.nova-micro-v1:0',
          }),
        ]),
      },
    });
  });

  it('creates CloudWatch alarms for DLQ depth and Lambda errors plus an observability dashboard', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
    template.hasResourceProperties('AWS::CloudWatch::Dashboard', {
      DashboardName: 'TestBulletinFlowStack-Observability',
    });
  });
});
