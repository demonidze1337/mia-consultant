import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KnowledgeBase, splitIntoChunks, tokenize } from '../src/index.js';

const FAQ_MD = `# Atelier Ceramics

Welcome to our small ceramics studio. We make handmade tableware.

## Pricing

The base price for a ceramic mug is 25 euros. Volume discounts are available for bulk orders of handmade ceramics.

## Booking a workshop

To book a workshop, send your name and phone number. We will confirm the time by phone.
`;

const DELIVERY_MD = `# Delivery

Delivery inside the city takes one business day. International shipping takes five to ten business days.
`;

const SERVICES_JSON = JSON.stringify(
  [
    {
      title: 'Gel manicure',
      content: 'Gel manicure costs 40 euros and takes about one hour.',
      lang: 'en',
    },
    {
      title: 'Ceramic workshop',
      content: 'The ceramic workshop lasts two hours and includes all materials.',
    },
  ],
  null,
  2,
);

let dir: string;

async function seed(): Promise<void> {
  await writeFile(join(dir, 'faq.md'), FAQ_MD, 'utf8');
  await mkdir(join(dir, 'nested'), { recursive: true });
  await writeFile(join(dir, 'nested', 'delivery.md'), DELIVERY_MD, 'utf8');
  await writeFile(join(dir, 'services.json'), SERVICES_JSON, 'utf8');
  await writeFile(join(dir, 'notes.txt'), 'Refunds are processed within 14 days after the order is returned.', 'utf8');
  await writeFile(join(dir, 'broken.json'), '{ this is not valid json', 'utf8');
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mia-knowledge-'));
  await seed();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('tokenize', () => {
  it('normalises case and diacritics', () => {
    expect(tokenize('Café CERAMIC')).toEqual(['cafe', 'ceramic']);
    expect(tokenize('Über—Straße')).toEqual(['uber', 'strasse']);
  });

  it('drops single Latin letters but keeps digits', () => {
    expect(tokenize('a I phone 5')).toEqual(['phone', '5']);
  });

  it('emits unigrams and bigrams for CJK text', () => {
    const tokens = tokenize('预约时间');
    expect(tokens).toContain('预');
    expect(tokens).toContain('预约');
    expect(tokens).toContain('时间');
  });

  it('returns an empty array for punctuation/empty input', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize('?!.,')).toEqual([]);
  });
});

describe('splitIntoChunks', () => {
  it('keeps every chunk within the configured limit', () => {
    const chunks = splitIntoChunks('a'.repeat(300), 100, 20);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(100);
  });

  it('never splits surrogate pairs when hard-splitting', () => {
    const chunks = splitIntoChunks('🙂'.repeat(100), 50, 10);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk).toMatch(/^🙂+$/u);
      expect(Array.from(chunk).length).toBeLessThanOrEqual(50);
    }
  });

  it('carries paragraph overlap into the next chunk', () => {
    const first = 'First paragraph content. '.repeat(4).trim();
    const second = 'Second paragraph content. '.repeat(4).trim();
    const chunks = splitIntoChunks(`${first}\n\n${second}`, 120, 30);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain('First paragraph');
    expect(chunks[1]).toContain('Second paragraph');
    expect(chunks[1]!.length).toBeLessThanOrEqual(120);
    // Overlap makes the second chunk longer than the paragraph alone.
    expect(chunks[1]!.length).toBeGreaterThan(second.length);
  });

  it('returns an empty array for blank input', () => {
    expect(splitIntoChunks('   \n\n  ')).toEqual([]);
  });
});

describe('KnowledgeBase loading', () => {
  it('recursively loads md/txt/json, reports stats and skips broken files', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    const stats = await kb.load();

    expect(stats.files).toBe(5);
    expect(stats.byExtension).toEqual({ '.md': 2, '.json': 2, '.txt': 1 });
    expect(stats.chunks).toBe(7);
    expect(stats.totalChars).toBeGreaterThan(100);
    expect(stats.skipped).toHaveLength(1);
    expect(stats.skipped[0]?.source).toBe('broken.json');
    expect(kb.isLoaded).toBe(true);
    expect(kb.getStats()).toEqual(stats);
  });

  it('splits Markdown by heading hierarchy with breadcrumbs and document title', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();

    const pricing = kb.getChunks().find((chunk) => chunk.content.includes('Volume discounts'));
    expect(pricing).toBeDefined();
    expect(pricing?.heading).toBe('Atelier Ceramics > Pricing');
    expect(pricing?.title).toBe('Atelier Ceramics');
    expect(pricing?.source).toBe('faq.md');

    const intro = kb.getChunks().find((chunk) => chunk.content.includes('Welcome to our small'));
    expect(intro?.heading).toBe('Atelier Ceramics');

    const booking = kb.getChunks().find((chunk) => chunk.content.includes('send your name'));
    expect(booking?.heading).toBe('Atelier Ceramics > Booking a workshop');

    const delivery = kb.getChunks().find((chunk) => chunk.source === 'nested/delivery.md');
    expect(delivery?.heading).toBe('Delivery');
  });

  it('parses JSON entries and text files', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();

    const jsonChunks = kb.getChunks().filter((chunk) => chunk.source === 'services.json');
    expect(jsonChunks.map((chunk) => chunk.heading)).toEqual(['Gel manicure', 'Ceramic workshop']);
    expect(jsonChunks[0]?.langHint).toBe('en');

    const textChunk = kb.getChunks().find((chunk) => chunk.source === 'notes.txt');
    expect(textChunk?.content).toContain('Refunds are processed');
  });

  it('handles a single-file root and a missing directory gracefully', async () => {
    const single = new KnowledgeBase({ rootDir: join(dir, 'faq.md') });
    const singleStats = await single.load();
    expect(singleStats.files).toBe(1);
    expect(singleStats.chunks).toBe(3);
    expect(single.search('volume discounts')).toHaveLength(1);

    const missing = new KnowledgeBase({ rootDir: join(dir, 'no-such-dir') });
    const missingStats = await missing.load();
    expect(missingStats.files).toBe(0);
    expect(missingStats.chunks).toBe(0);
    expect(missing.search('anything')).toEqual([]);
  });

  it('load() is idempotent', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    const first = await kb.load();
    const second = await kb.load();
    expect(second).toBe(first);
    expect(second.loadedAt).toBe(first.loadedAt);
  });

  it('throws when searching before load', () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    expect(() => kb.search('pricing')).toThrow(/before load/);
  });
});

describe('BM25 retrieval', () => {
  it('ranks the passage that actually answers the query first', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();

    const results = kb.search('ceramic mug volume discounts');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.heading).toBe('Atelier Ceramics > Pricing');
    expect(results[0]?.score).toBeGreaterThan(0);
    expect(results[0]?.excerpt).toContain('ceramic mug');
  });

  it('finds JSON and TXT knowledge', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();

    const manicure = kb.search('gel manicure price');
    expect(manicure[0]?.source).toBe('services.json');
    expect(manicure[0]?.heading).toBe('Gel manicure');

    const refund = kb.search('refunds returned');
    expect(refund[0]?.source).toBe('notes.txt');
  });

  it('returns no citations for unrelated queries', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();
    expect(kb.search('quantum entanglement')).toEqual([]);
    expect(kb.search('   ')).toEqual([]);
  });

  it('respects topK and returns stable citation shapes', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();

    const results = kb.search('ceramic workshop delivery', { topK: 2 });
    expect(results).toHaveLength(2);
    for (const citation of results) {
      expect(citation.chunkId).toContain('#');
      expect(citation.source).toMatch(/\.(md|txt|json)$/u);
      expect(citation.heading.length).toBeGreaterThan(0);
      expect(citation.excerpt.length).toBeGreaterThan(0);
      expect(typeof citation.score).toBe('number');
      expect(kb.getChunk(citation.chunkId)?.id).toBe(citation.chunkId);
    }
  });

  it('boosts exact phrase matches', async () => {
    const phraseDir = await mkdtemp(join(tmpdir(), 'mia-knowledge-phrase-'));
    try {
      await writeFile(
        join(phraseDir, 'phrase.md'),
        '# Notes\n\nCeramic mug volume discount applies to orders above ten pieces.\n',
        'utf8',
      );
      await writeFile(
        join(phraseDir, 'words.md'),
        '# Notes\n\nA ceramic plate is nice. The mug is elsewhere. Volume and discount are separate words.\n',
        'utf8',
      );
      const kb = new KnowledgeBase({ rootDir: phraseDir });
      await kb.load();
      const results = kb.search('ceramic mug volume discount');
      expect(results[0]?.source).toBe('phrase.md');
    } finally {
      await rm(phraseDir, { recursive: true, force: true });
    }
  });
});

describe('hot reload', () => {
  it('builds the new index completely before the atomic swap', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    const before = await kb.load();
    expect(kb.search('laser engraving')).toEqual([]);

    await writeFile(
      join(dir, 'laser.md'),
      '# Laser engraving\n\nWe offer laser engraving on wooden gifts.\n',
      'utf8',
    );

    // The active index is untouched until hotReload resolves.
    expect(kb.search('laser engraving')).toEqual([]);

    const after = await kb.hotReload();
    expect(after.files).toBe(before.files + 1);
    expect(after.chunks).toBe(before.chunks + 1);
    expect(after.loadedAt.localeCompare(before.loadedAt)).toBeGreaterThanOrEqual(0);

    const results = kb.search('laser engraving');
    expect(results).toHaveLength(1);
    expect(results[0]?.source).toBe('laser.md');
    expect(results[0]?.heading).toBe('Laser engraving');
  });

  it('reflects edited content after reload and keeps serving the old index until then', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    await kb.load();
    expect(kb.search('silver plating')).toEqual([]);

    await writeFile(
      join(dir, 'faq.md'),
      `${FAQ_MD}\n## Silver plating\n\nSilver plating is available for cutlery.\n`,
      'utf8',
    );

    expect(kb.search('silver plating')).toEqual([]);
    await kb.hotReload();
    expect(kb.search('silver plating')[0]?.heading).toBe('Atelier Ceramics > Silver plating');
  });

  it('can hydrate directly via hotReload without an initial load', async () => {
    const kb = new KnowledgeBase({ rootDir: dir });
    expect(kb.isLoaded).toBe(false);
    const stats = await kb.hotReload();
    expect(stats.chunks).toBeGreaterThan(0);
    expect(kb.isLoaded).toBe(true);
    expect(kb.search('delivery')).toHaveLength(1);
  });
});
