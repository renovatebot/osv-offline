import readline from 'node:readline';
import path from 'path';
import { setTimeout } from 'timers/promises';
import fs from 'fs-extra';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseIndexBuilder, type DatabaseRecord } from './db-index.ts';
import { OsvOfflineDb } from './db.ts';
import type { Vulnerability } from './osv.ts';

describe('packages/osv-offline-db/src/lib/db.int', () => {
  const rootDir = OsvOfflineDb.rootDirectory;
  const sampleVuln: Vulnerability & { _id: string } = {
    id: 'GHSA-7jfh-2xc9-ccv7',
    summary: 'Cross-Site Scripting in public',
    details:
      'All versions of `public` are vulnerable to stored cross-site scripting (XSS). \n\n\n## Recommendation\n\nNo fix is currently available for this vulnerability. It is our recommendation to not install or use this module at this time.',
    modified: '2020-08-31T18:29:45Z',
    published: '2019-05-31T23:46:40Z',
    database_specific: {
      cwe_ids: ['CWE-79'],
      severity: 'LOW',
      github_reviewed: true,
    },
    references: [
      { type: 'WEB', url: 'https://hackerone.com/reports/316346' },
      { type: 'WEB', url: 'https://www.npmjs.com/advisories/609' },
    ],
    affected: [
      {
        package: { name: 'public', ecosystem: 'npm', purl: 'pkg:npm/public' },
        ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '0.1.4' }] }],
        database_specific: {
          source:
            'https://github.com/github/advisory-database/blob/main/advisories/github-reviewed/2019/05/GHSA-7jfh-2xc9-ccv7/GHSA-7jfh-2xc9-ccv7.json',
        },
      },
      {
        package: { name: 'public', ecosystem: 'npm', purl: 'pkg:npm/public' },
        versions: ['0.1.5'],
        database_specific: {
          source:
            'https://github.com/github/advisory-database/blob/main/advisories/github-reviewed/2019/05/GHSA-7jfh-2xc9-ccv7/GHSA-7jfh-2xc9-ccv7.json',
        },
      },
    ],
    schema_version: '1.3.0',
    _id: 'OBOFX1JDZQVO4hVE',
  };

  afterAll(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  async function createDbWithContent(fileName: string, content: string) {
    await fs.ensureDir(rootDir);
    await fs.writeFile(path.join(rootDir, fileName), content, 'utf8');
    return OsvOfflineDb.create();
  }

  describe('create', () => {
    it('create', () => {
      expect(() => OsvOfflineDb.create()[Symbol.dispose]()).not.toThrow();
    });

    it('silently skips missing ecosystem files', async () => {
      await fs.ensureDir(rootDir);
      await fs.emptyDir(rootDir);

      using db = OsvOfflineDb.create();

      const result = await db.query('npm', 'public');
      expect(result).toEqual([]);
    });

    it('ignores records with missing affected field', async () => {
      using osvOfflineDb = await createDbWithContent(
        'npm.nedb',
        JSON.stringify({
          ...sampleVuln,
          affected: undefined,
        }),
      );

      const result = await osvOfflineDb.query('npm', 'public');
      expect(result).toHaveLength(0);
    });

    it('skips malformed JSON lines without crashing', async () => {
      const lines = [
        JSON.stringify(sampleVuln),
        'THIS IS NOT A VALID JSON LINE',
        JSON.stringify({ ...sampleVuln, id: 'GHSA-VALID-2' }),
      ].join('\n');

      using osvOfflineDb = await createDbWithContent('npm.nedb', lines);
      const result1 = await osvOfflineDb.query('npm', 'public');

      expect(result1).toHaveLength(2);
      expect(result1[0].id).toBe('GHSA-7jfh-2xc9-ccv7');
      expect(result1[1].id).toBe('GHSA-VALID-2');
    });

    it('returns multiple matching vulnerabilities for the same package', async () => {
      const vuln1 = { ...sampleVuln, id: 'VULN-1', _id: 'UNIQUE_ID_1' };
      const vuln2 = { ...sampleVuln, id: 'VULN-2', _id: 'UNIQUE_ID_2' };

      const content = [JSON.stringify(vuln1), JSON.stringify(vuln2)].join('\n');
      using osvOfflineDb = await createDbWithContent('npm.nedb', content);

      const result = await osvOfflineDb.query('npm', 'public');
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'VULN-1' }),
          expect.objectContaining({ id: 'VULN-2' }),
        ]),
      );
    });

    it('deduplicates multiple entries for the same package in one record', async () => {
      const multiRangeVuln = {
        ...sampleVuln,
        affected: [
          {
            package: {
              name: 'public',
              ecosystem: 'npm',
              purl: 'pkg:npm/public',
            },
            ranges: [{ type: 'SEMVER', events: [{ introduced: '1.0.0' }] }],
          },
          {
            package: {
              name: 'public',
              ecosystem: 'npm',
              purl: 'pkg:npm/public',
            },
            ranges: [{ type: 'SEMVER', events: [{ introduced: '2.0.0' }] }],
          },
        ],
      };

      using osvOfflineDb = await createDbWithContent('npm.nedb', JSON.stringify(multiRangeVuln));

      const result = await osvOfflineDb.query('npm', 'public');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe(sampleVuln.id);
    });

    it('returns no results if disposed during the first query', async () => {
      const db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));

      const queryPromise = db.query('npm', 'public');
      db[Symbol.dispose]();

      expect(await queryPromise).toEqual([]);
    });

    it('registers exit handler that invokes Symbol.dispose', () => {
      const processOnSpy = vi.spyOn(process, 'on');

      using db = OsvOfflineDb.create();
      const closeHandlesSpy = vi.spyOn(db, Symbol.dispose);
      const exitCallback = processOnSpy.mock.calls.find(
        ([event]) => event === 'exit',
      )?.[1] as () => void;

      exitCallback();
      expect(closeHandlesSpy).toHaveBeenCalled();
    });
  });

  describe('query', () => {
    let osvOfflineDb: OsvOfflineDb;

    beforeEach(async () => {
      osvOfflineDb = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));
    });

    afterEach(() => {
      osvOfflineDb?.[Symbol.dispose]();
    });

    it('works', async () => {
      const result = await osvOfflineDb.query('npm', 'public');
      expect(result).toStrictEqual([sampleVuln]);
    });

    it('returns empty array for invalid package', async () => {
      const result = await osvOfflineDb.query('npm', 'this-package-doesnt-exist');

      expect(result).toEqual([]);
    });

    it('returns empty array for ecosystem that was not loaded', async () => {
      expect(await osvOfflineDb.query('Maven', 'public')).toEqual([]);
    });

    it('works with ecosystem suffixes', async () => {
      const ecosystemVuln: Vulnerability & { _id: string } = {
        id: 'DRUPAL-CONTRIB-2026-027',
        published: '2026-03-04T18:02:59Z',
        modified: '2026-03-04T19:01:55.854399Z',
        affected: [
          {
            package: {
              name: 'drupal/openid_connect',
              ecosystem: 'Packagist:https://packages.drupal.org/8',
              purl: 'pkg:composer/drupal/openid_connect',
            },
          },
        ],
        _id: '7ONtcn2IGYE8U39z',
      };

      osvOfflineDb = await createDbWithContent('packagist.nedb', JSON.stringify(ecosystemVuln));
      expect(await osvOfflineDb.query('Packagist', 'drupal/openid_connect')).toStrictEqual([
        ecosystemVuln,
      ]);
    });

    // The first two spellings occur in OSV npm data. The other two are allowed
    // by the Package type.
    it.each`
      description                 | purl
      ${'scope separator as "/"'} | ${'pkg:npm/%40better-auth/oauth-provider'}
      ${'scope separator as %2F'} | ${'pkg:npm/%40better-auth%2Foauth-provider'}
      ${'unencoded "@" and "/"'}  | ${'pkg:npm/@better-auth/oauth-provider'}
      ${'no purl'}                | ${undefined}
    `(
      'matches by name and ecosystem with $description',
      async ({ purl }: { purl: string | undefined }) => {
        const scopedVuln: Vulnerability & { _id: string } = {
          id: 'GHSA-p2fr-6hmx-4528',
          published: '2026-08-05T20:34:26Z',
          modified: '2026-08-05T20:34:26Z',
          affected: [
            {
              package: {
                name: '@better-auth/oauth-provider',
                ecosystem: 'npm',
                ...(purl === undefined ? {} : { purl }),
              },
            },
          ],
          _id: 'SCOPEDPURL0000001',
        };

        osvOfflineDb = await createDbWithContent('npm.nedb', JSON.stringify(scopedVuln));
        expect(await osvOfflineDb.query('npm', '@better-auth/oauth-provider')).toStrictEqual([
          scopedVuln,
        ]);
      },
    );

    it('returns only the advisories of the queried package', async () => {
      const scopedVuln: Vulnerability & { _id: string } = {
        id: 'GHSA-p2fr-6hmx-4528',
        published: '2026-08-05T20:34:26Z',
        modified: '2026-08-05T20:34:26Z',
        affected: [
          {
            package: {
              name: '@better-auth/oauth-provider',
              ecosystem: 'npm',
              purl: 'pkg:npm/%40better-auth%2Foauth-provider',
            },
          },
        ],
        _id: 'SCOPEDPURL0000001',
      };

      osvOfflineDb = await createDbWithContent(
        'npm.nedb',
        [sampleVuln, scopedVuln].map((vuln) => JSON.stringify(vuln)).join('\n'),
      );
      expect(await osvOfflineDb.query('npm', 'public')).toStrictEqual([sampleVuln]);
      expect(await osvOfflineDb.query('npm', '@better-auth/oauth-provider')).toStrictEqual([
        scopedVuln,
      ]);
    });

    it('matches PyPI advisories by name and ecosystem', async () => {
      const pypiVuln: Vulnerability & { _id: string } = {
        id: 'GHSA-8q59-q68h-6hv4',
        published: '2021-03-25T21:26:26Z',
        modified: '2026-02-04T03:33:10.792778Z',
        affected: [
          {
            package: { name: 'pyyaml', ecosystem: 'PyPI', purl: 'pkg:pypi/pyyaml' },
          },
        ],
        _id: 'PYPIPURL00000001',
      };

      osvOfflineDb = await createDbWithContent('pypi.nedb', JSON.stringify(pypiVuln));
      expect(await osvOfflineDb.query('PyPI', 'pyyaml')).toStrictEqual([pypiVuln]);
    });

    it('works with purl qualifiers', async () => {
      const qualifiedVuln: Vulnerability & { _id: string } = {
        id: 'DRUPAL-CONTRIB-2026-027',
        published: '2026-03-04T18:02:59Z',
        modified: '2026-03-04T19:01:55.854399Z',
        affected: [
          {
            package: {
              name: 'drupal/openid_connect',
              ecosystem: 'Packagist:https://packages.drupal.org/8',
              purl: 'pkg:composer/drupal/openid_connect?repository_url=https:%2F%2Fpackages.drupal.org%2F8',
            },
          },
        ],
        _id: '7ONtcn2IGYE8U39z',
      };

      osvOfflineDb = await createDbWithContent('packagist.nedb', JSON.stringify(qualifiedVuln));
      expect(await osvOfflineDb.query('Packagist', 'drupal/openid_connect')).toStrictEqual([
        qualifiedVuln,
      ]);
    });
  });

  describe('precomputed index', () => {
    const vuln1 = { ...sampleVuln, id: 'VULN-1', _id: 'UNIQUE_ID_1' };
    const vuln2 = { ...sampleVuln, id: 'VULN-2', _id: 'UNIQUE_ID_2' };

    function buildIndex(records: DatabaseRecord[]): string {
      const builder = new DatabaseIndexBuilder();
      for (const record of records) {
        builder.add(JSON.stringify(record), record);
      }
      return builder.serialize();
    }

    async function writeDb(records: DatabaseRecord[], index: string) {
      await fs.ensureDir(rootDir);
      await fs.writeFile(
        path.join(rootDir, 'npm.nedb'),
        records.map((record) => `${JSON.stringify(record)}\n`).join(''),
        'utf8',
      );
      await fs.writeFile(path.join(rootDir, 'npm.idx.json'), index, 'utf8');
    }

    afterEach(async () => {
      await fs.rm(path.join(rootDir, 'npm.idx.json'), { force: true });
      vi.restoreAllMocks();
    });

    it('uses a precomputed index instead of scanning the database', async () => {
      await writeDb([vuln1, vuln2], buildIndex([vuln1, vuln2]));
      const scan = vi.spyOn(readline, 'createInterface');

      using db = OsvOfflineDb.create();
      const result = await db.query('npm', 'public');

      expect(result.map(({ id }) => id)).toEqual(['VULN-1', 'VULN-2']);
      expect(scan).not.toHaveBeenCalled();
    });

    it('uses an index without a last record', async () => {
      const withoutId1 = { ...vuln1, _id: undefined };
      const withoutId2 = { ...vuln2, _id: undefined };
      await writeDb([withoutId1, withoutId2], buildIndex([withoutId1, withoutId2]));
      const scan = vi.spyOn(readline, 'createInterface');

      using db = OsvOfflineDb.create();
      const result = await db.query('npm', 'public');

      expect(result).toHaveLength(2);
      expect(scan).not.toHaveBeenCalled();
    });

    it.each`
      reason                                       | index
      ${'is no index'}                             | ${() => 'not json'}
      ${'was built from a database of other size'} | ${() => buildIndex([vuln1])}
      ${'was built with another last record'}      | ${() => buildIndex([vuln1, { ...vuln2, _id: 'UNIQUE_ID_3' }])}
      ${'points the last record elsewhere'}        | ${() => buildIndex([vuln1, vuln2]).replace('"last":{"offset":', '"last":{"offset":1')}
    `('scans the database when the index $reason', async ({ index }: { index: () => string }) => {
      await writeDb([vuln1, vuln2], index());
      const scan = vi.spyOn(readline, 'createInterface');

      using db = OsvOfflineDb.create();
      const result = await db.query('npm', 'public');

      expect(result.map(({ id }) => id)).toEqual(['VULN-1', 'VULN-2']);
      expect(scan).toHaveBeenCalledOnce();
    });
  });

  describe('dispose', () => {
    it('throws on query after sync dispose', async () => {
      using db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));
      db[Symbol.dispose]();
      await expect(db.query('npm', 'public')).rejects.toThrow('Database disposed');
    });

    it('double dispose does not throw', async () => {
      const db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));
      db[Symbol.dispose]();
      expect(() => db[Symbol.dispose]()).not.toThrow();
    });

    it('ignores stale exit callback after disposal', () => {
      const processOnSpy = vi.spyOn(process, 'on');

      const db = OsvOfflineDb.create();
      const disposeSpy = vi.spyOn(db, Symbol.dispose);
      const exitCallback = processOnSpy.mock.calls.find(
        ([event]) => event === 'exit',
      )?.[1] as () => void;

      db[Symbol.dispose]();
      exitCallback();

      expect(disposeSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('hot reload', () => {
    async function queryUntil(
      db: OsvOfflineDb,
      ecosystem: Parameters<OsvOfflineDb['query']>[0],
      packageName: string,
      predicate: (results: Vulnerability[]) => boolean,
      timeoutMs = 3000,
      intervalMs = 50,
    ): Promise<Vulnerability[]> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const results = await db.query(ecosystem, packageName);
        if (predicate(results)) {
          return results;
        }
        await setTimeout(intervalMs);
      }

      return db.query(ecosystem, packageName);
    }

    /**
     * Replaces the file like a download does, so a concurrent reload reads the old or the new content, never a
     * partially written file.
     */
    async function replaceFile(filePath: string, content: unknown, mtime: Date): Promise<void> {
      const tmpPath = `${filePath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(content), 'utf8');
      await fs.utimes(tmpPath, mtime, mtime);
      await fs.rename(tmpPath, filePath);
    }

    it('picks up new file content on next query when file changes', async () => {
      const filePath = path.join(rootDir, 'npm.nedb');

      using db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));

      // First query returns original data
      const result1 = await db.query('npm', 'public');
      expect(result1).toHaveLength(1);
      expect(result1[0].id).toBe('GHSA-7jfh-2xc9-ccv7');

      // Overwrite file with a different vulnerability
      // Force mtime to differ (file system mtime resolution can be 1s)
      await replaceFile(
        filePath,
        { ...sampleVuln, id: 'GHSA-UPDATED' },
        new Date(Date.now() + 5000),
      );

      // Next query should eventually return the updated data
      const result2 = await queryUntil(
        db,
        'npm',
        'public',
        (r) => r.length === 1 && r[0].id === 'GHSA-UPDATED',
      );
      expect(result2).toHaveLength(1);
      expect(result2[0].id).toBe('GHSA-UPDATED');
    });

    it('returns empty when file is deleted after initial load', async () => {
      const filePath = path.join(rootDir, 'npm.nedb');

      using db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));

      // First query loads data
      const result1 = await db.query('npm', 'public');
      expect(result1).toHaveLength(1);

      await fs.remove(filePath);

      // Next query should eventually return empty
      const result2 = await queryUntil(db, 'npm', 'public', (r) => r.length === 0);
      expect(result2).toEqual([]);
    });

    it('only reloads the changed ecosystem, not others', async () => {
      const npmPath = path.join(rootDir, 'npm.nedb');

      const mavenVuln: Vulnerability = {
        ...sampleVuln,
        id: 'MAVEN-VULN-1',
        affected: [
          {
            package: {
              name: 'public',
              ecosystem: 'Maven',
              purl: 'pkg:maven/public',
            },
            ranges: [
              {
                type: 'SEMVER',
                events: [{ introduced: '0' }],
              },
            ],
          },
        ],
      };

      await fs.ensureDir(rootDir);
      await fs.writeFile(npmPath, JSON.stringify(sampleVuln), 'utf8');
      await fs.writeFile(path.join(rootDir, 'maven.nedb'), JSON.stringify(mavenVuln), 'utf8');

      using db = OsvOfflineDb.create();

      const npmResult1 = await db.query('npm', 'public');
      const mavenResult1 = await db.query('Maven', 'public');
      expect(npmResult1).toHaveLength(1);
      expect(mavenResult1).toHaveLength(1);

      await replaceFile(npmPath, { ...sampleVuln, id: 'NPM-UPDATED' }, new Date(Date.now() + 5000));

      // npm should eventually reflect the update
      const npmResult2 = await queryUntil(
        db,
        'npm',
        'public',
        (r) => r.length === 1 && r[0].id === 'NPM-UPDATED',
      );
      expect(npmResult2).toHaveLength(1);
      expect(npmResult2[0].id).toBe('NPM-UPDATED');

      // Maven should still return original data
      const mavenResult2 = await db.query('Maven', 'public');
      expect(mavenResult2).toHaveLength(1);
      expect(mavenResult2[0].id).toBe('MAVEN-VULN-1');
    });

    it('concurrent queries during file change all resolve consistently', async () => {
      const filePath = path.join(rootDir, 'npm.nedb');
      using db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));
      await db.query('npm', 'public');

      // Change file
      await replaceFile(
        filePath,
        { ...sampleVuln, id: 'RACE-UPDATED' },
        new Date(Date.now() + 5000),
      );

      // Fire many concurrent queries — some will hit mid-reload
      const results = await Promise.all([
        db.query('npm', 'public'),
        db.query('npm', 'public'),
        (async () => {
          await replaceFile(
            filePath,
            { ...sampleVuln, id: 'RACE-UPDATED-2' },
            new Date(Date.now() + 10000),
          );
          return db.query('npm', 'public');
        })(),
        db.query('npm', 'public'),
        ...Array.from({ length: 16 }, () => db.query('npm', 'public')),
      ]);

      // Each result should be either the old data or the new data, never empty or mixed
      for (const result of results) {
        expect(result).toHaveLength(1);
        expect(['GHSA-7jfh-2xc9-ccv7', 'RACE-UPDATED', 'RACE-UPDATED-2']).toContain(result[0].id);
      }
    });

    it('returns empty when disposed during reload', async () => {
      const filePath = path.join(rootDir, 'npm.nedb');
      const db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));
      await db.query('npm', 'public');

      // Change file to trigger reload
      await replaceFile(
        filePath,
        { ...sampleVuln, id: 'DISPOSE-RACE' },
        new Date(Date.now() + 5000),
      );

      // Start a query that will detect the file change, then dispose immediately. Reload completes on the disposed
      // instance but query returns [] because the post-read disposed check catches it.
      const queryPromise = db.query('npm', 'public');
      db[Symbol.dispose]();

      expect(await queryPromise).toEqual([]);
    });

    it('double file change converges to latest content', async () => {
      const filePath = path.join(rootDir, 'npm.nedb');
      using db = await createDbWithContent('npm.nedb', JSON.stringify(sampleVuln));

      await db.query('npm', 'public');

      // Two rapid overwrites
      await replaceFile(filePath, { ...sampleVuln, id: 'V1' }, new Date(Date.now() + 5000));
      await replaceFile(filePath, { ...sampleVuln, id: 'V2' }, new Date(Date.now() + 10000));

      const result = await queryUntil(
        db,
        'npm',
        'public',
        (r) => r.length === 1 && r[0].id === 'V2',
      );
      expect(result[0].id).toBe('V2');
    });
  });
});
