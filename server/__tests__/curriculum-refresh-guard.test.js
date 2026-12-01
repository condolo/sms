/* ============================================================
   Guard (v5.297.0, 2026-12-01): every curriculum write in the Subjects
   tabs refreshes the screens that show the curriculum.

   The markbook keeps a class's curriculum (['class-subjects', classId])
   for 5 minutes, and Timetable → Subject allocation keeps its rows for
   15 seconds. The Curriculum and Catalog tabs used to refresh only their
   own list, so an admin who changed a class's subjects and went back to
   the markbook in the same session still saw the old list. Each write
   must now be followed by refreshCurriculumViews(qc) — this test reads
   the source so a new write cannot quietly skip it. A dry run
   (applyCatalog({ …, dryRun: true })) changes nothing and is exempt.
   ============================================================ */
'use strict';

const fs   = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '../../client/src/pages/subjects');
const FILES = ['CurriculumTab.jsx', 'CatalogTab.jsx'];
const WRITE = /csApi\.(assign|remove|update|bulk|applyCatalog)\(([^)]*)\)/g;
const WINDOW = 400; // characters after the write in which the refresh must appear

describe('curriculum writes refresh the markbook and allocation views', () => {
  for (const file of FILES) {
    test(`${file}: every class_subjects write is followed by refreshCurriculumViews`, () => {
      const src = fs.readFileSync(path.join(DIR, file), 'utf8');
      expect(src).toMatch(/import \{ refreshCurriculumViews \} from '\.\/refreshCurriculumViews\.js'/);
      const writes = [...src.matchAll(WRITE)].filter(m => !/dryRun:\s*true/.test(m[2]));
      expect(writes.length).toBeGreaterThan(0);
      const missing = writes
        .filter(m => !src.slice(m.index, m.index + WINDOW).includes('refreshCurriculumViews(qc)'))
        .map(m => `${m[0]} (offset ${m.index})`);
      expect(missing).toEqual([]);
    });
  }

  test('the helper refreshes the markbook and timetable query families', () => {
    const src = fs.readFileSync(path.join(DIR, 'refreshCurriculumViews.js'), 'utf8');
    for (const key of ["['class-subjects']", "['subjects-with-curriculum']", "['timetable']"]) {
      expect(src).toContain(key);
    }
  });
});
