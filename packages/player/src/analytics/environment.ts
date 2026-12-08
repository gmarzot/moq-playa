/**
 * The `environment` set: what the browser lets a page observe of the device and its network.
 *
 * @see draft-marzot-moq-analytics, environment
 * @module
 */

import { metricSet } from './report.js';
import type { MetricSet } from './report.js';

interface ObserverLike { disconnect(): void }
interface LongTaskObserver extends ObserverLike {
  observe(options: { type: string }): void;
  takeRecords(): ReadonlyArray<{ readonly duration: number }>;
}
interface PressureObserverInstance extends ObserverLike {
  observe(source: 'cpu', options: { sampleInterval: number }): Promise<void>;
}

/** The browser interfaces read here; each can be missing. Injectable for tests. */
export interface EnvironmentScope {
  readonly document?: { readonly visibilityState?: string };
  readonly navigator?: {
    readonly connection?: {
      readonly type?: string;
      /** Mb/s. */
      readonly downlink?: number;
      /** ms. */
      readonly rtt?: number;
      readonly saveData?: boolean;
    };
  };
  readonly PerformanceObserver?: {
    readonly supportedEntryTypes?: readonly string[];
    new (callback: (list: { getEntries(): ReadonlyArray<{ readonly duration: number }> }) => void): LongTaskObserver;
  };
  readonly PressureObserver?: {
    new (callback: (records: ReadonlyArray<{ readonly state: string }>) => void): PressureObserverInstance;
  };
}

/** Network Information types as reported; `none` and `unknown` are left out. */
const NETWORK_TYPES: Readonly<Record<string, string>> = {
  ethernet: 'ethernet', wifi: 'wifi', cellular: 'cellular',
  bluetooth: 'other', wimax: 'other', mixed: 'other', other: 'other',
};
const CPU_PRESSURE = ['nominal', 'fair', 'serious', 'critical'];

/** Observes the page's environment from construction until `stop()`. */
export class EnvironmentMonitor {
  private longTasks: LongTaskObserver | null = null;
  private pressure: PressureObserverInstance | null = null;
  private blockedMs = 0;
  private cpuPressure: string | undefined;

  /** @param intervalMs How often the CPU pressure is sampled: the report interval. */
  constructor(intervalMs: number, private readonly scope: EnvironmentScope = globalThis as unknown as EnvironmentScope) {
    const Tasks = scope.PerformanceObserver;
    if (Tasks?.supportedEntryTypes?.includes('longtask')) {
      try {
        const observer = new Tasks((list) => this.addBlocked(list.getEntries()));
        observer.observe({ type: 'longtask' });
        this.longTasks = observer;
      } catch { /* not observable here */ }
    }
    const Pressure = scope.PressureObserver;
    if (Pressure) {
      try {
        const observer = new Pressure((records) => { this.cpuPressure = records[records.length - 1]?.state; });
        this.pressure = observer;
        observer.observe('cpu', { sampleInterval: intervalMs }).catch(() => { /* not allowed or no sensor */ });
      } catch { /* not observable here */ }
    }
  }

  /** The set at `now`; members the browser does not offer are left out. */
  sample(id: string, now: number): MetricSet {
    if (this.longTasks) this.addBlocked(this.longTasks.takeRecords());
    const visibility = this.scope.document?.visibilityState;
    const net = this.scope.navigator?.connection;
    return metricSet('environment', id, now, {
      visible: visibility !== undefined ? visibility === 'visible' : undefined,
      networkType: net?.type !== undefined ? NETWORK_TYPES[net.type] : undefined,
      downlinkEstimate: net?.downlink !== undefined ? Math.round(net.downlink * 1e6) : undefined,
      networkRttEstimate: net?.rtt !== undefined ? net.rtt / 1000 : undefined,
      saveData: net?.saveData,
      // A hidden page gets no updates.
      cpuPressure: visibility !== 'hidden' && this.cpuPressure !== undefined && CPU_PRESSURE.includes(this.cpuPressure)
        ? this.cpuPressure : undefined,
      blockedTime: this.longTasks ? this.blockedMs / 1000 : undefined,
    });
  }

  stop(): void {
    this.longTasks?.disconnect();
    this.pressure?.disconnect();
    this.longTasks = null;
    this.pressure = null;
  }

  private addBlocked(entries: ReadonlyArray<{ readonly duration: number }>): void {
    for (const e of entries) this.blockedMs += e.duration;
  }
}
