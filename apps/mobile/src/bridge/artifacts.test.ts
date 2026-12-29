import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileName, isImagePath, normalizePath, toolPath } from './artifacts';

describe('artifact paths', () => {
  it('finds the file a tool call wrote or read', () => {
    assert.equal(toolPath('{"path": "/home/kingwar/proj/README.md"}'), '/home/kingwar/proj/README.md');
    assert.equal(toolPath('{"file_path": "/home/kingwar/a.py", "offset": 1}'), '/home/kingwar/a.py');
    assert.equal(toolPath('{"filename": "~/shot.png", "content": "x"}'), '~/shot.png');
  });

  it('looks one level deeper (tools that wrap their arguments)', () => {
    assert.equal(toolPath('{"input": {"filePath": "/srv/app/x.log"}}'), '/srv/app/x.log');
  });

  it('ignores relative paths — the phone cannot resolve the PC working directory', () => {
    assert.equal(toolPath('{"path": "server/adapter.py"}'), null);
    assert.equal(toolPath('{"path": "./out.txt"}'), null);
    assert.equal(toolPath('{"path": "~"}'), null);
  });

  it('ignores URLs and values that are not paths', () => {
    assert.equal(toolPath('{"path": "https://example.com/a.png"}'), null);
    assert.equal(toolPath('{"file": "/a/b", "url": "https://x"}'), '/a/b');
    assert.equal(normalizePath(42), null);
    assert.equal(normalizePath(null), null);
  });

  it('returns null for calls that name no file at all', () => {
    assert.equal(toolPath('{"command": "ls -la /tmp"}'), null);
    assert.equal(toolPath('{}'), null);
    assert.equal(toolPath(''), null);
    assert.equal(toolPath(null), null);
    assert.equal(toolPath('not json'), null);
  });

  it('still finds a path when the PC clipped the arguments mid-JSON', () => {
    const clipped = '{"path": "/home/u/.hermes/cache/images/a.png", "title": "a very long ti';
    assert.equal(toolPath(clipped), '/home/u/.hermes/cache/images/a.png');
  });

  it('prefers the explicit path key over looser ones', () => {
    assert.equal(toolPath('{"target": "/tmp/other.bin", "path": "/tmp/wanted.bin"}'), '/tmp/wanted.bin');
  });

  it('accepts file:// URIs and backslash spellings phones copy from logs', () => {
    assert.equal(normalizePath('file:///home/u/a.png'), '/home/u/a.png');
    assert.equal(normalizePath('~\\dev\\app.log'), '~/dev/app.log');
  });

  it('names images by suffix', () => {
    assert.equal(isImagePath('/a/b/shot.PNG'), true);
    assert.equal(isImagePath('/a/b/shot.jpeg'), true);
    assert.equal(isImagePath('/a/b/notes.md'), false);
    assert.equal(isImagePath(null), false);
  });

  it('shows just the file name in the sheet header', () => {
    assert.equal(fileName('/home/u/proj/README.md'), 'README.md');
    assert.equal(fileName('/home/u/proj/'), 'proj');
    assert.equal(fileName('~/shot.png'), 'shot.png');
  });
});
