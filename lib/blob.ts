import { BlobServiceClient } from "@azure/storage-blob";
import { storageCredential } from "./adf";

const account = process.env.STORAGE_ACCOUNT_NAME!;
const sas = process.env.STORAGE_ACCOUNT_SAS_URL!;
const CONTAINER = process.env.AZURE_STORAGE_CONTAINER ?? "adf-logs";

/** Each day's CSV is written once and never changes, so day content is cached
 *  forever. Only the *list* of days changes (a new blob appears once a day), so
 *  it gets a short TTL to pick up a new day without re-listing on every request. */
const DAY_LIST_TTL_MS = 300_000;

function getServiceClient(): BlobServiceClient {
  return new BlobServiceClient(`https://${account}.blob.core.windows.net/?${sas}`);
}

export function isBlobConfigured(): boolean {
  return account.length > 0 && sas.length > 0;
}

let dayListCache: { days: string[]; ts: number } | null = null;

/** Returns available day strings sorted newest-first, e.g. ["2026-06-12", "2026-06-11"] */
export async function listAvailableDays(): Promise<string[]> {
  if (dayListCache && Date.now() - dayListCache.ts < DAY_LIST_TTL_MS) {
    return dayListCache.days;
  }
  const container = getServiceClient().getContainerClient(CONTAINER);
  const days: string[] = [];
  for await (const blob of container.listBlobsFlat()) {
    const m = blob.name.match(/^(\d{4}-\d{2}-\d{2})\.csv$/);
    if (m) days.push(m[1]);
  }
  days.sort((a, b) => b.localeCompare(a));
  dayListCache = { days, ts: Date.now() };
  return days;
}

const csvCache = new Map<string, string>();

/** Downloads the CSV text for a given day. Each day's blob is written once and
 *  never changes, so once fetched it is cached for the life of the process. */
export async function loadDayCsv(day: string): Promise<string> {
  const cached = csvCache.get(day);
  if (cached !== undefined) return cached;

  const container = getServiceClient().getContainerClient(CONTAINER);
  const blob = container.getBlobClient(`${day}.csv`);
  const download = await blob.download();
  const stream = download.readableStreamBody;
  if (!stream) throw new Error(`Empty blob for day ${day}`);
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  csvCache.set(day, text);
  return text;
}

/** Run-log blob name shape: "{pipeline}/{date}_{HHMM}.csv" (the per-run captures). */
const RUN_LOG_NAME = /^[^/]+\/\d{4}-\d{2}-\d{2}_\d{4}\.csv$/;

/** List saved per-run log blob names, newest first. Excludes the root daily CSVs. */
export async function listRunLogs(): Promise<string[]> {
  const container = getServiceClient().getContainerClient(CONTAINER);
  const names: string[] = [];
  for await (const blob of container.listBlobsFlat()) {
    if (RUN_LOG_NAME.test(blob.name)) names.push(blob.name);
  }
  // Names embed date_HHMM, so a plain descending sort is newest-first per pipeline.
  names.sort((a, b) => b.localeCompare(a));
  return names;
}

/** Download a blob's text by its full name (e.g. a run-log path). */
export async function loadBlobText(name: string): Promise<string> {
  const blob = getServiceClient().getContainerClient(CONTAINER).getBlobClient(name);
  const download = await blob.download();
  const stream = download.readableStreamBody;
  if (!stream) throw new Error(`Empty blob ${name}`);
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Write a text blob using the service principal — needs the "Storage Blob Data
 *  Contributor" role on the account. Overwrites any existing blob at that name. */
async function uploadText(blobName: string, text: string, contentType: string): Promise<void> {
  const client = new BlobServiceClient(
    `https://${account}.blob.core.windows.net`,
    storageCredential(),
  );
  const blob = client.getContainerClient(CONTAINER).getBlockBlobClient(blobName);
  await blob.upload(text, Buffer.byteLength(text), {
    blobHTTPHeaders: { blobContentType: contentType },
  });
}

/** Write a CSV blob (e.g. "MyPipeline/2026-06-30_0802.csv"). */
export async function uploadCsv(blobName: string, text: string): Promise<void> {
  return uploadText(blobName, text, "text/csv");
}

/** Resolved-flag sidecar for a day, keyed by IntegrationRun id (e.g. "run0"). Kept
 *  separate from the day's CSV so the CSV can stay immutable/cache-forever while
 *  this mutates freely. */
const resolvedBlobName = (day: string) => `${day}.resolved.json`;

export type ResolvedInfo = { note: string };

/** Which of a day's integrations have been marked resolved, with their notes. Empty when none yet. */
export async function loadResolvedFlags(day: string): Promise<Record<string, ResolvedInfo>> {
  try {
    const raw: Record<string, true | ResolvedInfo> = JSON.parse(await loadBlobText(resolvedBlobName(day)));
    // Older blobs stored plain `true`; normalise.
    return Object.fromEntries(
      Object.entries(raw).map(([k, v]) => [k, v === true ? { note: "" } : v]),
    );
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) return {};
    throw e;
  }
}

/** Mark (with optional note) or unmark one integration resolved for a day, persisted to blob. */
export async function setResolvedFlag(
  day: string,
  runId: string,
  resolved: boolean,
  note = "",
): Promise<void> {
  const flags = await loadResolvedFlags(day);
  if (resolved) flags[runId] = { note };
  else delete flags[runId];
  await uploadText(resolvedBlobName(day), JSON.stringify(flags), "application/json");
}
