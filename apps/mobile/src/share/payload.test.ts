import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_SHARE_BYTES,
  guessMime,
  parseSharePayload,
  shareAttachments,
  shareFile,
  shareLine,
  shareText,
  shareTitle,
  fileSize,
} from './payload';

const file = (over: Record<string, unknown> = {}) => ({
  uri: 'file:///data/user/0/local.hermes.phone/cache/share/1_photo.jpg',
  name: 'photo.jpg',
  mime: 'image/jpeg',
  size: 2048,
  ...over,
});

describe('share payload — what the intent carries', () => {
  it('keeps shared text and trims it', () => {
    const p = parseSharePayload({ id: 's1', text: '  look at this  ', subject: 'Page', receivedAt: 5 });
    assert.ok(p);
    assert.equal(p.id, 's1');
    assert.equal(p.text, 'look at this');
    assert.equal(p.subject, 'Page');
    assert.deepEqual(p.files, []);
    assert.deepEqual(p.dropped, []);
    assert.equal(shareText(p), 'look at this');
  });

  it('uses the subject as the message when an app shares only a title (image caption)', () => {
    const p = parseSharePayload({ files: [file()], subject: 'Sunset' });
    assert.ok(p);
    assert.equal(shareText(p), 'Sunset');
    assert.equal(shareTitle(p), 'Sunset');
    assert.equal(shareLine(p), 'текст · 1 файл');
  });

  it('returns null for an empty share', () => {
    assert.equal(parseSharePayload(null), null);
    assert.equal(parseSharePayload({ text: '   ', files: [] }), null);
    assert.equal(parseSharePayload('nope'), null);
  });

  it('keeps a content:// file and guesses the mime from its name', () => {
    const p = parseSharePayload({
      text: 'pic',
      files: [{ uri: 'content://media/external/images/media/42', name: 'IMG_0042.png' }],
    });
    assert.ok(p);
    assert.equal(p.files[0]!.mime, 'image/png');
    assert.equal(p.files[0]!.size, null);
    assert.equal(p.files[0]!.uri, 'content://media/external/images/media/42');
  });

  it('drops addresses that are not local files, with a reason', () => {
    const p = parseSharePayload({
      text: 'x',
      files: [{ uri: 'https://example.com/a.jpg', name: 'a.jpg' }, file()],
    });
    assert.ok(p);
    assert.equal(p.files.length, 1);
    assert.deepEqual(p.dropped, ['файл без адреса пропущен']);
  });

  it('de-duplicates the same uri shared twice', () => {
    const p = parseSharePayload({ files: [file(), file({ name: 'copy.jpg' })] });
    assert.ok(p);
    assert.equal(p.files.length, 1);
  });

  it('keeps at most 10 files per message', () => {
    const files = Array.from({ length: 12 }, (_, i) => file({ uri: `file:///cache/${i}.jpg`, name: `${i}.jpg` }));
    const p = parseSharePayload({ files });
    assert.ok(p);
    assert.equal(p.files.length, 10);
    assert.equal(p.dropped.length, 1);
    assert.match(p.dropped[0]!, /10 файлов/);
  });

  it('drops a file over the bridge cap and keeps the rest', () => {
    const p = parseSharePayload({
      text: 'two',
      files: [file({ uri: 'file:///big.jpg', name: 'big.jpg', size: MAX_SHARE_BYTES + 1 }), file()],
    });
    assert.ok(p);
    assert.equal(p.files.length, 1);
    assert.match(p.dropped[0]!, /big\.jpg.*25 МБ/);
  });

  it('drops files once the total would pass the cap', () => {
    const p = parseSharePayload({
      files: [
        file({ uri: 'file:///a.jpg', name: 'a.jpg', size: 20 * 1024 * 1024 }),
        file({ uri: 'file:///b.jpg', name: 'b.jpg', size: 10 * 1024 * 1024 }),
      ],
    });
    assert.ok(p);
    assert.equal(p.files.length, 1);
    assert.match(p.dropped[0]!, /вместе больше 25 МБ/);
  });

  it('maps files to the bridge attachment shape', () => {
    const p = parseSharePayload({ files: [file()] });
    assert.ok(p);
    assert.deepEqual(shareAttachments(p), [
      {
        uri: 'file:///data/user/0/local.hermes.phone/cache/share/1_photo.jpg',
        name: 'photo.jpg',
        mime: 'image/jpeg',
        size: 2048,
      },
    ]);
  });

  it('accepts only file/content addresses as files', () => {
    assert.equal(shareFile({ uri: '/tmp/a.jpg' }), null);
    assert.equal(shareFile({ uri: 'file:///a.jpg', name: 'a.jpg', size: -1 })?.size, null);
  });

  it('guesses common mimes and sizes', () => {
    assert.equal(guessMime('a.JPEG'), 'image/jpeg');
    assert.equal(guessMime('a.unknown'), 'application/octet-stream');
    assert.equal(fileSize(null), '');
    assert.equal(fileSize(900), '900 Б');
    assert.equal(fileSize(3 * 1024 * 1024), '3.0 МБ');
  });
});
