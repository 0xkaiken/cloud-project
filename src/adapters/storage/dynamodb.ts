import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { BulletinRecord, PipelineRunSummary, ReviewAction } from '../../domain/types.js';
import type {
  BulletinRepository,
  ListBulletinsFilter,
  PutIfAbsentResult,
} from './repository.js';

export interface DynamoDbRepositoryConfig {
  tableName: string;
  region?: string;
  client?: DynamoDBDocumentClient;
}

export class DynamoDbBulletinRepository implements BulletinRepository {
  private readonly tableName: string;
  private readonly docClient: DynamoDBDocumentClient;

  constructor(config: DynamoDbRepositoryConfig) {
    this.tableName = config.tableName;
    this.docClient =
      config.client ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: config.region ?? process.env.AWS_REGION ?? 'eu-central-1' }),
      );
  }

  async exists(idempotencyKey: string, contentHash?: string): Promise<boolean> {
    const byKey = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `BULLETIN#${idempotencyKey}`, sk: 'META' },
        ProjectionExpression: 'pk',
      }),
    );
    if (byKey.Item) return true;

    if (contentHash) {
      const byHash = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'gsi-content-hash',
          KeyConditionExpression: 'contentHash = :h',
          ExpressionAttributeValues: { ':h': contentHash },
          Limit: 1,
        }),
      );
      if ((byHash.Items?.length ?? 0) > 0) return true;
    }
    return false;
  }

  async putIfAbsent(record: BulletinRecord): Promise<PutIfAbsentResult> {
    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: `BULLETIN#${record.idempotencyKey}`,
            sk: 'META',
            gsi1pk: `STATUS#${record.status}`,
            gsi1sk: record.processedAt,
            ...record,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return { inserted: true };
    } catch (err) {
      if (err instanceof Error && err.name === 'ConditionalCheckFailedException') {
        return { inserted: false, reason: 'DUPLICATE_KEY' };
      }
      throw err;
    }
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<BulletinRecord | null> {
    const res = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: `BULLETIN#${idempotencyKey}`, sk: 'META' },
      }),
    );
    return (res.Item as BulletinRecord | undefined) ?? null;
  }

  async list(filter?: ListBulletinsFilter): Promise<BulletinRecord[]> {
    if (filter?.status) {
      const res = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'gsi-status-processedAt',
          KeyConditionExpression: 'gsi1pk = :status',
          ExpressionAttributeValues: { ':status': `STATUS#${filter.status}` },
          ScanIndexForward: false,
        }),
      );
      return (res.Items as BulletinRecord[] | undefined) ?? [];
    }

    const res = await this.docClient.send(
      new ScanCommand({
        TableName: this.tableName,
        FilterExpression: 'begins_with(pk, :prefix)',
        ExpressionAttributeValues: { ':prefix': 'BULLETIN#' },
      }),
    );
    return ((res.Items as BulletinRecord[] | undefined) ?? []).sort((a, b) =>
      b.processedAt.localeCompare(a.processedAt),
    );
  }

  async applyReview(idempotencyKey: string, review: ReviewAction): Promise<BulletinRecord | null> {
    const res = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: `BULLETIN#${idempotencyKey}`, sk: 'META' },
        UpdateExpression: 'SET #status = :status, gsi1pk = :gsi1pk, review = :review',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':status': review.decision,
          ':gsi1pk': `STATUS#${review.decision}`,
          ':review': review,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return (res.Attributes as BulletinRecord | undefined) ?? null;
  }

  async recordRunSummary(summary: PipelineRunSummary): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: 'RUN_SUMMARY',
          sk: summary.startedAt,
          ...summary,
        },
      }),
    );
  }

  async listRunSummaries(limit = 20): Promise<PipelineRunSummary[]> {
    const res = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': 'RUN_SUMMARY' },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (res.Items as PipelineRunSummary[] | undefined) ?? [];
  }

  async clear(): Promise<void> {
    throw new Error('clear() is intentionally disabled for DynamoDB tables');
  }
}
