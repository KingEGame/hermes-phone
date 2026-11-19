import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { contextLabel, resolveChatProject, type ProjectContext } from './projectContext';

const hubApp: ProjectContext = { slug: 'hub-app', name: 'Hub APP' };

describe('resolveChatProject', () => {
  it('uses the project context when the caller names no project (Home / Sessions)', () => {
    assert.equal(resolveChatProject(undefined, hubApp), 'hub-app');
  });

  it('lets an explicit slug win (ProjectScreen FAB)', () => {
    assert.equal(resolveChatProject('other', hubApp), 'other');
  });

  it('stays project-less without a context', () => {
    assert.equal(resolveChatProject(undefined, null), undefined);
  });

  it('treats a blank explicit value as "no project", not as "use the stored one"', () => {
    assert.equal(resolveChatProject('', hubApp), undefined);
    assert.equal(resolveChatProject('   ', hubApp), undefined);
  });
});

describe('contextLabel', () => {
  it('names the project for the chat header', () => {
    assert.equal(contextLabel(hubApp), 'Hub APP');
    assert.equal(contextLabel(null), undefined);
  });
});
