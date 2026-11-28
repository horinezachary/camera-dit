import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FfmpegSplitter,
  FolderDestination,
  JobStore,
  TransferRunner,
  describeFolder,
  formatBytes,
  jobFromRecordings,
  parseTheme,
  renderReportHtml,
  reportBranding,
  scanVolume,
  type Job,
  type PdfRenderer
} from '../src/index.js';
import { FakeCloud, preset } from './fakes.js';
import { makeClip } from './media.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const theme = parseTheme({ format: 'rcs-theme/2', name: 'Acme', title: 'Acme Live', light: { colors: { accent: '#0055AA' }, logo: PNG } });

// Playwright's Chromium stands in for Electron's printToPDF where it is installed; the PDF check is skipped elsewhere.
function chromiumPdf(): PdfRenderer | null {
  try {
    const { chromium } = createRequire(import.meta.url)('playwright');
    return async (html) => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.setContent(html);
        return await page.pdf({ format: 'A4', printBackground: true });
      } finally {
        await browser.close();
      }
    };
  } catch {
    return null;
  }
}

let dir: string;
let job: Job;
let raid: FolderDestination;
let box: FakeCloud;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dit-report-'));
  const drive = join(dir, 'drive');
  makeClip(join(drive, 'Keynote.mov'), { seconds: 6, timecode: '09:00:00:00' });
  makeClip(join(drive, 'Panel.mov'), { seconds: 2, timecode: '10:00:00:00', created: '2026-11-28T10:00:00Z' });
  const recs = await scanVolume(await describeFolder(drive, 'drive', null, true), { thumbnailDir: join(dir, 'thumbs') });
  const keynote = recs.find((r) => r.title === 'Keynote')!;
  const cap = Math.ceil(keynote.size / 2.5);
  raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', name: 'Edit RAID', config: { path: join(dir, 'raid') }, modifications: { folderTemplate: '{show}', renameTemplate: null, split: false, sidecars: { sha256: true, md5: true } } }));
  box = new FakeCloud(preset({ id: 'box', kind: 'box', name: 'Client Box', capBytes: cap, partBytes: cap, modifications: { split: true, renameTemplate: null, folderTemplate: '', sidecars: { sha256: true, md5: false } } }));
  const store = new JobStore(join(dir, 'jobs'));
  await store.load();
  const r = new TransferRunner(store, {
    stagingDir: join(dir, 'staging'),
    splitter: new FfmpegSplitter(),
    retryDelayMs: 1,
    report: { branding: () => reportBranding(theme), operator: () => 'Sam' }
  });
  r.setDestination(raid);
  r.setDestination(box);
  const created = await store.create(jobFromRecordings({ recordings: recs, destinations: [raid, box], show: 'Summit', driveLabel: 'Deck 2' }));
  r.start();
  job = await r.waitFor(created.id);
  await r.stop();
});

describe('transfer report', () => {
  it('is written to each destination with the files, splits, thumbnails, sizes and hashes', async () => {
    expect(job.status).toBe('done');
    const reportName = [...box.texts.keys()].find((k) => /^REPORT_Deck_2_\d{4}-\d\d-\d\d_[0-9a-f]{8}\.html$/.test(k));
    expect(reportName).toBeTruthy();
    const html = box.texts.get(reportName!)!;
    const keynote = job.items.find((it) => it.title === 'Keynote')!;
    const parts = keynote.deliveries.box.files;
    expect(parts).toHaveLength(3);

    expect(html).toContain('Acme Live');
    expect(html).toContain(PNG);
    expect(html).toContain('#0055AA');
    expect(html).toContain('Client Box');
    expect(html).toContain('Sam');
    expect(html).toContain('Split into 3 playable parts');
    for (const p of parts) {
      expect(html).toContain(p.relPath.split('/').pop()!);
      expect(html).toContain(p.hashes.sha256!);
    }
    expect(html).toContain(keynote.sourceHashes!.sha256!);
    expect(html).toContain('ProRes 422 LT');
    expect(html.match(/<img src="data:image\/jpeg;base64,/g)?.length).toBe(2);
    const total = parts.reduce((n, f) => n + f.size, 0) + job.items.find((it) => it.title === 'Panel')!.deliveries.box.files[0].size;
    expect(html).toContain(formatBytes(total));
    expect(html).toContain('All verified');
    expect(html).toContain('MANIFEST_Deck_2_');

    // The folder copy was not split and lists MD5 as well.
    const folder = join(dir, 'raid', 'Summit');
    const local = (await readdir(folder)).find((n) => n.startsWith('REPORT_'))!;
    const raidHtml = await readFile(join(folder, local), 'utf8');
    expect(raidHtml).not.toContain('Split into');
    expect(raidHtml).toContain(`MD5 ${keynote.sourceHashes!.md5}`);
    expect(raidHtml).toContain('Edit RAID / Summit');
  });

  it('shows failures and escapes text from the drive', async () => {
    const broken: Job = structuredClone(job);
    broken.show = '<script>alert(1)</script>';
    const it0 = broken.items[0];
    it0.deliveries.box = { ...it0.deliveries.box, status: 'failed', error: 'Upload stopped: quota "full"', files: [] };
    const html = await renderReportHtml({ job: broken, destinationId: 'box', destinationName: 'Client Box', branding: reportBranding(null), folder: '', manifestName: 'm.json' });
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('Upload stopped: quota &quot;full&quot;');
    expect(html).toContain('1 failed');
    expect(html).not.toContain('class="logo"');
  });

  const pdf = chromiumPdf();
  it.skipIf(!pdf)('renders to PDF', async () => {
    const html = await renderReportHtml({ job, destinationId: 'box', destinationName: 'Client Box', branding: reportBranding(theme), folder: '', manifestName: 'm.json' });
    const out = Buffer.from(await pdf!(html));
    expect(out.subarray(0, 5).toString()).toBe('%PDF-');
    expect(out.length).toBeGreaterThan(5000);
  });
});
