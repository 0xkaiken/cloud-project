import * as cdk from 'aws-cdk-lib';
import { BulletinFlowStack } from '../lib/bulletin-flow-stack.js';

const app = new cdk.App();

new BulletinFlowStack(app, 'BulletinFlowStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT ?? '111111111111',
    region: process.env.CDK_DEFAULT_REGION ?? 'eu-central-1',
  },
  feedSourceUrl: process.env.FEED_SOURCE_URL,
  feedSourceId: process.env.FEED_SOURCE_ID,
  allowedFeedHosts: process.env.ALLOWED_FEED_HOSTS,
  scheduleExpression: process.env.SCHEDULE_EXPRESSION,
  bedrockModelId: process.env.BEDROCK_MODEL_ID,
  llmProvider: (process.env.LLM_PROVIDER as 'bedrock' | 'mock' | undefined) ?? 'bedrock',
});
