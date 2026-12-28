import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PitDataset } from '../src/quant/pitRiskFilter';

const DEFAULT_PIT_CANDIDATES = [
  process.env.PIT_FUNDAMENTALS_FILE || '',
  path.resolve(process.cwd(), 'src/quant/data/pitFundamentals.json.gz'),
  path.resolve(process.cwd(), 'src/quant/data/pitFundamentals.json'),
  '/tmp/fuyao_pit_fundamentals.json.gz',
].filter(Boolean);

const DELISTED_STRESS_PATH = path.resolve(
  process.cwd(),
  'src/quant/data/delistedStressPool.json.gz'
);

let cachedPitPath = '';
let cachedPitMtimeMs = -1;
let cachedPitDataset: PitDataset | null = null;

export function loadLocalPitDataset(): PitDataset | null {
  for (const filePath of DEFAULT_PIT_CANDIDATES) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const stat = fs.statSync(filePath);
      if (filePath === cachedPitPath && stat.mtimeMs === cachedPitMtimeMs && cachedPitDataset) {
        return cachedPitDataset;
      }
      const rawBuf = fs.readFileSync(filePath);
      const jsonStr = filePath.endsWith('.gz')
        ? zlib.gunzipSync(rawBuf).toString('utf8')
        : rawBuf.toString('utf8');
      const parsed = JSON.parse(jsonStr) as PitDataset;
      if (parsed && parsed.byCode && typeof parsed.byCode === 'object') {
        const normalized: PitDataset = {
          generatedAt: parsed.generatedAt || new Date(stat.mtimeMs).toISOString(),
          source: parsed.source || 'local_pit_file',
          stockCount: Object.keys(parsed.byCode).length,
          byCode: parsed.byCode,
        };
        cachedPitPath = filePath;
        cachedPitMtimeMs = stat.mtimeMs;
        cachedPitDataset = normalized;
        return normalized;
      }
    } catch {
      // Gracefully skip unreadable/corrupted PIT file
    }
  }
  return null;
}

export function getDelistedStressPoolStatus(): { loaded: boolean; count: number; path: string } {
  try {
    if (!fs.existsSync(DELISTED_STRESS_PATH)) {
      return { loaded: false, count: 0, path: 'src/quant/data/delistedStressPool.json.gz' };
    }
    const raw = JSON.parse(
      zlib.gunzipSync(fs.readFileSync(DELISTED_STRESS_PATH)).toString('utf8')
    ) as { stocks?: unknown[] };
    const count = Array.isArray(raw?.stocks) ? raw.stocks.length : 0;
    return { loaded: count > 0, count, path: 'src/quant/data/delistedStressPool.json.gz' };
  } catch {
    return { loaded: false, count: 0, path: 'src/quant/data/delistedStressPool.json.gz' };
  }
}
