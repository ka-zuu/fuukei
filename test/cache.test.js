import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { saveLastShown, loadLastShown } from '../js/cache.js';

const KEY = 'fuukei.last.v1';

beforeEach(() => {
  localStorage.clear();
});

describe('saveLastShown / loadLastShown', () => {
  test('保存したものが往復し、必要なフィールドだけが残る', () => {
    saveLastShown(
      { id: 'a', src: 'https://example.com/a.jpg', title: 'T', author: 'X', preloaded: true, revoke: true },
      'sig'
    );
    assert.deepEqual(loadLastShown(), {
      signature: 'sig',
      item: { id: 'a', src: 'https://example.com/a.jpg', title: 'T', author: 'X' }
    });
  });

  test('blob: / data: の src は保存しない', () => {
    saveLastShown({ id: 'b', src: 'blob:https://fuukei.test/xyz' }, 'sig');
    saveLastShown({ id: 'c', src: 'data:image/png;base64,AAAA' }, 'sig');
    assert.equal(loadLastShown(), null);
  });

  test('未保存なら null', () => {
    assert.equal(loadLastShown(), null);
  });

  test('壊れた JSON や形式違いは null', () => {
    localStorage.setItem(KEY, '{not json');
    assert.equal(loadLastShown(), null);
    localStorage.setItem(KEY, JSON.stringify({ signature: 1, item: {} }));
    assert.equal(loadLastShown(), null);
    localStorage.setItem(KEY, JSON.stringify({ signature: 's', item: { id: 'x' } }));
    assert.equal(loadLastShown(), null);
  });
});
