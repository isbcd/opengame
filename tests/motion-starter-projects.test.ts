import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TemplateCatalog } from '../prism-templates.ts';
import { motionStarterProjects } from '../shared/motion-starter-projects.ts';
import { getBuiltinTemplateSource } from '../src/services/builtin-template-source.ts';
import { motionCards } from '../studio/src/super-agent/motionStarterCards.ts';

test('Motion shortcuts resolve to editable projects with matching canvas dimensions', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'motion-starters-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = new TemplateCatalog(root, { source: 'repository' });
  for (const card of motionCards) {
    const project = await catalog.get(card.projectTemplate!.id);
    if (project.kind === 'prism') {
      assert.ok(project.hasHtmlProject, project.id);
      const directory = path.join(root, project.id);
      await catalog.copy(project, directory, process.cwd());
      const html = await readFile(path.join(directory, 'index.html'), 'utf8');
      assert.match(html, /data-composition-id/, project.id);
      continue;
    }
    const directory = path.join(root, project.id);
    await catalog.copy(project, directory, process.cwd());
    const html = await readFile(path.join(directory, 'index.html'), 'utf8');
    const portrait = card.motionScene === 'social';
    assert.ok(html.includes(portrait ? 'data-width="1080"' : 'data-width="1920"'), project.id);
    assert.ok(html.includes(portrait ? 'data-height="1920"' : 'data-height="1080"'), project.id);
    assert.ok(html.includes(`data-duration="${project.duration}"`), project.id);
    assert.equal(card.motionOptions?.motionDuration, `${project.duration}s`);
    const cloud = await getBuiltinTemplateSource(project.id);
    assert.ok(cloud?.hasHtmlProject, project.id);
    assert.equal(cloud.metadata.ratio, card.motionOptions?.motionAspect);
  }
  // Retired starters must remain available to existing drafts.
  for (const project of motionStarterProjects) {
    assert.ok((await getBuiltinTemplateSource(project.id))?.hasHtmlProject, project.id);
  }
});
