import { z } from 'zod';
import { BULLETIN_CATEGORIES } from './types.js';

export const RawBulletinSchema = z.object({
  id: z.string().min(1, 'Bulletin id is required'),
  sourceId: z.string().min(1, 'sourceId is required').default('default-feed'),
  title: z.string().min(1, 'Bulletin title is required'),
  body: z.string().min(1, 'Bulletin body is required'),
  url: z.string().url().optional(),
  publishedAt: z.string().min(1),
  rawMetadata: z.record(z.unknown()).optional(),
});

export const ClassificationOutputSchema = z.object({
  category: z.enum(BULLETIN_CATEGORIES),
  confidence: z.number().min(0).max(1),
  summary: z.string().min(10).max(500),
  keyTakeaways: z.array(z.string().min(3).max(200)).min(1).max(5),
  tags: z.array(z.string().min(1).max(40)).min(1).max(8),
  reasoning: z.string().min(5).max(400),
});

export const ReviewDecisionSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  overrideCategory: z.enum(BULLETIN_CATEGORIES).optional(),
  reviewerNote: z.string().max(500).optional(),
});

export type ValidatedClassificationOutput = z.infer<typeof ClassificationOutputSchema>;
export type ValidatedReviewDecision = z.infer<typeof ReviewDecisionSchema>;
