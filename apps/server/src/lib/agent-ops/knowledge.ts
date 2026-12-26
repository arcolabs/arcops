import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { siteKnowledgeRefs } from '@/db/schema';
import { hashPayload } from './idempotency';

const KNOWLEDGE_ROOT = path.join(process.cwd(), 'agent-knowledge');

export type KnowledgeFile = {
  filePath: string;
  siteDomain: string | null;
  title: string | null;
  contentHash: string;
  content: string;
};

async function markdownFiles(dir: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await markdownFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

function titleFromMarkdown(content: string): string | null {
  const firstHeading = content.split(/\r?\n/).find((line) => line.startsWith('# '));
  return firstHeading ? firstHeading.replace(/^#\s+/, '').trim() || null : null;
}

function siteDomainFromPath(relativePath: string): string | null {
  const parts = relativePath.split(path.sep);
  if (parts[0] === '_global') return null;
  if (parts[0] === 'sites' && parts[1]) return parts[1];
  return null;
}

export async function scanKnowledgeFiles(): Promise<KnowledgeFile[]> {
  const files = await markdownFiles(KNOWLEDGE_ROOT);
  const results: KnowledgeFile[] = [];

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const relativePath = path.relative(KNOWLEDGE_ROOT, file);
    results.push({
      filePath: path.join('agent-knowledge', relativePath).split(path.sep).join('/'),
      siteDomain: siteDomainFromPath(relativePath),
      title: titleFromMarkdown(content),
      contentHash: hashPayload(content),
      content,
    });
  }

  return results.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

export async function indexKnowledgeFiles(
  orgId: string,
): Promise<Array<KnowledgeFile & { siteId: number | null }>> {
  const files = await scanKnowledgeFiles();
  const indexed: Array<KnowledgeFile & { siteId: number | null }> = [];

  for (const file of files) {
    const siteId = await db.transaction(async (tx) => {
      let resolvedSiteId: number | null = null;
      if (file.siteDomain) {
        const sites = (await tx.execute(sql`
          SELECT id FROM sites
          WHERE domain = ${file.siteDomain} AND org_id = ${orgId}
          FOR SHARE
        `)) as unknown as Array<{ id: number }>;
        resolvedSiteId = sites[0]?.id ?? null;
      }

      await tx
        .insert(siteKnowledgeRefs)
        .values({
          orgId,
          siteId: resolvedSiteId,
          filePath: file.filePath,
          title: file.title,
          contentHash: file.contentHash,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [siteKnowledgeRefs.orgId, siteKnowledgeRefs.filePath],
          set: {
            siteId: resolvedSiteId,
            title: file.title,
            contentHash: file.contentHash,
            updatedAt: new Date(),
          },
        });
      return resolvedSiteId;
    });

    indexed.push({ ...file, siteId });
  }

  return indexed;
}

export async function loadKnowledgeForSite(siteDomain: string): Promise<KnowledgeFile[]> {
  const files = await scanKnowledgeFiles();
  return files.filter((file) => file.siteDomain === null || file.siteDomain === siteDomain);
}
