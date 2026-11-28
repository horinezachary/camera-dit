// Turning the operator's selection into a job, and the summary shown before it starts: total size, which
// recordings will be split for which destination, and anything that can't be sent as asked.

import type { DestinationDriver } from './destinations/types.js';
import { effectivePartBytes } from './destinations/types.js';
import type { JobItem, NewJob } from './jobs.js';
import type { Recording } from './scan.js';
import type { Splitter } from './transfer.js';

export interface JobRequest {
  recordings: Recording[];
  destinations: DestinationDriver[];
  show?: string;
  driveLabel?: string;
  volumeId?: string;
  priority?: number;
}

export function jobFromRecordings(req: JobRequest): NewJob {
  const items: NewJob['items'] = [];
  for (const rec of req.recordings) {
    for (const f of rec.files) {
      items.push({
        recordingId: rec.id,
        title: f.role === 'main' ? rec.title : f.path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, ''),
        recordingTitle: rec.title,
        typeLabel: f.media?.label ?? (f.role === 'sidecar' ? 'Final Cut XML' : rec.typeLabel),
        duration: f.media?.duration ?? null,
        ...(f.role === 'main' && rec.thumbnails[0] ? { thumbnail: rec.thumbnails[0] } : {}),
        sourcePath: f.path,
        size: f.size,
        ...(f.media
          ? { media: { container: f.media.container, videoCodec: f.media.videoCodec, intraOnly: f.media.intraOnly, fps: f.media.fps, startTimecode: f.media.startTimecode } }
          : {})
      });
    }
  }
  return {
    show: req.show,
    driveLabel: req.driveLabel,
    volumeId: req.volumeId ?? req.recordings[0]?.volumeId,
    priority: req.priority,
    destinationIds: req.destinations.map((d) => d.preset.id),
    items
  };
}

export interface PlanSummary {
  files: number;
  totalBytes: number;
  splits: { title: string; destination: string; parts: number }[];
  problems: { title: string; destination: string; message: string }[];
}

/** What will happen, for the review step before a transfer starts. */
export function summarisePlan(job: NewJob, destinations: DestinationDriver[], splitter?: Splitter): PlanSummary {
  const out: PlanSummary = { files: job.items.length, totalBytes: job.items.reduce((n, it) => n + it.size, 0), splits: [], problems: [] };
  for (const it of job.items) {
    for (const d of destinations) {
      const part = effectivePartBytes(d.preset);
      const cap = d.preset.capBytes;
      const asItem = { ...it, id: '', deliveries: {} } as JobItem;
      if (part && it.size > part) {
        if (splitter?.canSplit(asItem)) out.splits.push({ title: it.title, destination: d.preset.name, parts: Math.ceil(it.size / part) });
        else out.problems.push({ title: it.title, destination: d.preset.name, message: `Over the ${Math.round(part / 1e9)} GB part size and its format can't be split. Skip it or send it somewhere without a limit.` });
      } else if (cap && it.size > cap && !d.preset.modifications.split) {
        out.problems.push({ title: it.title, destination: d.preset.name, message: `Over this destination's ${Math.round(cap / 1e9)} GB limit. Turn on splitting or choose another destination.` });
      }
    }
  }
  return out;
}

/** Warnings the destinations give for a job this size, for the same review step. */
export async function destinationWarnings(job: NewJob, destinations: DestinationDriver[]): Promise<string[]> {
  const total = job.items.reduce((n, it) => n + it.size, 0);
  const out: string[] = [];
  for (const d of destinations) out.push(...((await d.warnings?.(total).catch(() => [])) ?? []));
  return out;
}
