import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SkillsCatalog = require('../src/skills-catalog.js');
const Playbooks = require('../src/playbooks.js');

test('skills catalog has 18 universal pattern skills and >=32 verified HTTPS site skills with unique IDs', () => {
  assert.equal(SkillsCatalog.UNIVERSAL_PATTERN_SKILLS.length, 18);
  const allSites = SkillsCatalog.getAllSiteSkills(Playbooks.SERVICE_PLAYBOOKS);
  assert.ok(allSites.length >= 32, `expected >= 32 site skills, got ${allSites.length}`);

  const seen = new Set();
  for (const s of [...allSites, ...SkillsCatalog.UNIVERSAL_PATTERN_SKILLS]) {
    assert.equal(SkillsCatalog.validateSkillSchema(s), true, `invalid skill schema: ${s.id}`);
    assert.equal(seen.has(s.id), false, `duplicate skill id: ${s.id}`);
    seen.add(s.id);
    if (s.kind === 'site') {
      assert.match(s.url, /^https:\/\//i, `site url must be https: ${s.id}`);
    }
  }
});

test('matchSkillForContext matches exact hostnames and Bengali/English keywords lazily (max 1 site + 2 patterns)', () => {
  const m1 = SkillsCatalog.matchSkillForContext(
    { goal: 'বকেয়া চেক করো', url: 'https://ldtax.gov.bd/holding' },
    Playbooks.SERVICE_PLAYBOOKS
  );
  assert.equal(m1.site?.id, 'ldtax');

  const m2 = SkillsCatalog.matchSkillForContext(
    { goal: 'ড্রাইভিং লাইসেন্স নবায়ন', url: 'https://bsp.brta.gov.bd/login' },
    Playbooks.SERVICE_PLAYBOOKS
  );
  assert.equal(m2.site?.id, 'brta-bsp');

  const m3 = SkillsCatalog.matchSkillForContext(
    { goal: 'ট্রেনের টিকিট বুক করে PDF দাও ও পেমেন্ট দেখাও', url: 'https://eticket.railway.gov.bd/' },
    Playbooks.SERVICE_PLAYBOOKS
  );
  assert.equal(m3.site?.id, 'eticket-railway');
  assert.ok(m3.patterns.length <= 2);

  const hint = SkillsCatalog.formatMatchedSkillsHint(m3);
  assert.ok(hint.length > 0 && hint.length <= 480, `hint length out of range: ${hint.length}`);
});

test('searchSkills supports Bengali keywords, English domains, and category filter', () => {
  const byBn = SkillsCatalog.searchSkills('খাজনা', 'all', Playbooks.SERVICE_PLAYBOOKS);
  assert.ok(byBn.some((s) => s.id === 'ldtax'));

  const byDom = SkillsCatalog.searchSkills('brta', 'transport-police', Playbooks.SERVICE_PLAYBOOKS);
  assert.ok(byDom.some((s) => s.id === 'brta-bsp'));

  const patternOnly = SkillsCatalog.searchSkills('', 'pattern', Playbooks.SERVICE_PLAYBOOKS);
  assert.equal(patternOnly.length, 18);
});

test('playbooks merges catalog skills with safe goalTemplate and matchSkillHint', () => {
  const all = Playbooks.getAllPlaybooks();
  assert.ok(all.length >= 32);

  const brta = Playbooks.getPlaybookById('brta-bsp');
  assert.ok(brta);
  assert.equal(typeof brta.goalTemplate, 'function');
  assert.match(brta.goalTemplate(), /bsp\.brta\.gov\.bd/);

  const tin = Playbooks.detectServicePlaybook('ই-টিন নিবন্ধন করতে চাই');
  assert.ok(tin);
  assert.match(tin.url, /^https:\/\//i);

  const hint = Playbooks.matchSkillHint({ goal: 'ড্রাইভিং লাইসেন্স', url: 'https://bsp.brta.gov.bd' });
  assert.ok(hint.length > 0 && hint.length <= 480);
});

test('build.mjs, panel.html, panel.css, and panel.js integrate skill catalog cleanly', () => {
  const buildSrc = fs.readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../src/panel.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../src/panel.css', import.meta.url), 'utf8');
  const panelSrc = fs.readFileSync(new URL('../src/panel.js', import.meta.url), 'utf8');

  assert.ok(buildSrc.indexOf('skills-catalog.js') !== -1);
  assert.ok(buildSrc.indexOf('skills-catalog.js') < buildSrc.indexOf('playbooks.js'));

  assert.ok(html.indexOf('src="skills-catalog.js"') < html.indexOf('src="playbooks.js"'));
  for (const id of ['pb-skill-search', 'pb-cat-pills', 'pb-catalog-meta', 'pb-skill-results']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in panel.html`);
  }

  assert.equal(/\bMuse\b/i.test(html), false);
  assert.equal(/\bMuse\b/i.test(css), false);

  assert.ok(panelSrc.includes('lastSkillHintOrigin'));
  assert.ok(panelSrc.includes('Playbooks.matchSkillHint'));
  assert.ok(panelSrc.includes('SkillsCatalog.searchSkills'));
});
