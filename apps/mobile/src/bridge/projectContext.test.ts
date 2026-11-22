import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BridgeError } from './client';
import { describeError } from './errors';
import { contextLabel, isStaleProjectError, resolveChatProject, type ProjectContext } from './projectContext';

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

  it('stays project-less when the context was dropped (projects list, PC switch)', () => {
    // ProjectsScreen publishes null and `adopt` drops the context on a hub switch — both end here.
    assert.equal(resolveChatProject(undefined, null), undefined);
    assert.equal(contextLabel(null), undefined);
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

describe('isStaleProjectError', () => {
  it('spots the PC saying the project is gone (404 PROJECT_NOT_FOUND)', () => {
    assert.equal(isStaleProjectError(new BridgeError(404, 'PROJECT_NOT_FOUND', "no project 'gone'")), true);
  });

  it('keeps the context for failures that say nothing about the folder', () => {
    const others: unknown[] = [
      new BridgeError(0, 'UNREACHABLE', 'fetch failed'),
      new BridgeError(0, 'TIMEOUT', 'no answer'),
      new BridgeError(500, 'HTTP_500', 'boom'),
      new BridgeError(404, 'NOT_FOUND', 'old bridge: no error body'),
      new Error('boom'),
      null,
      undefined,
      { code: 'PROJECT_NOT_FOUND' }, // a plain object is not a BridgeError
    ];
    for (const err of others) assert.equal(isStaleProjectError(err), false, String(err));
  });

  it('the message the user sees names the project, not an HTTP status', () => {
    const text = describeError(new BridgeError(404, 'PROJECT_NOT_FOUND', "no project 'gone'"), 'Workstation');
    assert.match(text, /project/i);
    assert.match(text, /without a project/);
    assert.doesNotMatch(text, /404|HTTP/);
  });
});
