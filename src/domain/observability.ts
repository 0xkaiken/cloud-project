import type { MetricSample } from './types.js';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  service: string;
  event: string;
  runId?: string;
  idempotencyKey?: string;
  message?: string;
  [key: string]: unknown;
}

export interface ObservabilitySink {
  log(level: LogLevel, event: string, context?: Record<string, unknown>): void;
  metric(
    name: string,
    value: number,
    unit: 'Count' | 'Milliseconds' | 'None',
    dimensions?: Record<string, string>,
    runId?: string,
  ): void;
  getMetrics(): MetricSample[];
}

export class CloudWatchEmfObservability implements ObservabilitySink {
  private readonly namespace: string;
  private readonly service: string;
  private readonly emitToStdout: boolean;
  private readonly recordedMetrics: MetricSample[] = [];

  constructor(options?: {
    namespace?: string;
    service?: string;
    emitToStdout?: boolean;
  }) {
    this.namespace = options?.namespace ?? 'BulletinFlow/Pipeline';
    this.service = options?.service ?? 'bulletin-flow';
    this.emitToStdout = options?.emitToStdout ?? (process.env.EMIT_STRUCTURED_LOGS !== 'false');
  }

  log(level: LogLevel, event: string, context: Record<string, unknown> = {}): void {
    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      service: this.service,
      event,
      ...context,
    };
    if (this.emitToStdout) {
      console.log(JSON.stringify(entry));
    }
  }

  metric(
    name: string,
    value: number,
    unit: 'Count' | 'Milliseconds' | 'None',
    dimensions: Record<string, string> = {},
    runId = 'local',
  ): void {
    const timestamp = new Date().toISOString();
    const mergedDimensions = { Service: this.service, ...dimensions };

    this.recordedMetrics.push({
      timestamp,
      runId,
      metricName: name,
      value,
      unit,
      dimensions: mergedDimensions,
    });

    if (this.emitToStdout) {
      // AWS CloudWatch Embedded Metric Format (EMF)
      const emfPayload = {
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            {
              Namespace: this.namespace,
              Dimensions: [Object.keys(mergedDimensions)],
              Metrics: [{ Name: name, Unit: unit }],
            },
          ],
        },
        ...mergedDimensions,
        [name]: value,
      };
      console.log(JSON.stringify(emfPayload));
    }
  }

  getMetrics(): MetricSample[] {
    return [...this.recordedMetrics];
  }
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}
