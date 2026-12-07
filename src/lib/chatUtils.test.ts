import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildToolPartsFromAttachments,
  createConversation,
  formatFileSize,
  generateTitleFromMessage,
  getHistoryGroup,
  groupConversations,
  parseSseChunkBuffer,
  stripMarkdownForSpeech,
  tryParsePrettyJson,
} from './chatUtils';

test('generateTitleFromMessage truncates at 40 characters cleanly', () => {
  assert.equal(generateTitleFromMessage('   Hello   world  '), 'Hello world');
  assert.equal(generateTitleFromMessage(''), 'New chat');
  const longText =
    'Build a distributed event streaming pipeline using TypeScript and Redis';
  const title = generateTitleFromMessage(longText);
  assert.equal(title, 'Build a distributed event streaming pipe...');
  assert.ok(title.length <= 43);
});

test('getHistoryGroup buckets Today, Previous 7 days, Previous 30 days, and Older', () => {
  const now = new Date('2026-12-07T15:00:00Z').getTime();
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;

  assert.equal(getHistoryGroup(now - 2 * hour, now), 'Today');
  assert.equal(getHistoryGroup(now - 3 * day, now), 'Previous 7 days');
  assert.equal(getHistoryGroup(now - 14 * day, now), 'Previous 30 days');
  assert.equal(getHistoryGroup(now - 45 * day, now), 'Older');
});

test('groupConversations filters by search query and sorts newest first', () => {
  const now = new Date('2026-12-07T15:00:00Z').getTime();
  const day = 24 * 60 * 60 * 1000;

  const c1 = {
    ...createConversation('gemini-4-hydrogen', 'c1', now - 1000),
    title: 'React Table Architecture',
    updatedAt: now - 1000,
  };
  const c2 = {
    ...createConversation('gemini-4-hydrogen', 'c2', now - 2 * day),
    title: 'Postgres Indexing Notes',
    updatedAt: now - 2 * day,
  };
  const c3 = {
    ...createConversation('gemini-4-hydrogen', 'c3', now - 10 * day),
    title: 'Weekend Hiking Plan',
    updatedAt: now - 10 * day,
  };

  const allGroups = groupConversations([c3, c1, c2], '', now);
  assert.deepEqual(
    allGroups.map((g) => g.label),
    ['Today', 'Previous 7 days', 'Previous 30 days'],
  );

  const filtered = groupConversations([c3, c1, c2], 'postgres', now);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].items[0].id, 'c2');
});

test('parseSseChunkBuffer extracts complete events and keeps partial remainder', () => {
  const chunk1 =
    'data: {"type":"thought","text":"Planning"}\n\ndata: {"type":"token","text":"Hel';
  const res1 = parseSseChunkBuffer(chunk1);
  assert.equal(res1.events.length, 1);
  assert.deepEqual(res1.events[0], { type: 'thought', text: 'Planning' });
  assert.equal(res1.remainder, 'data: {"type":"token","text":"Hel');

  const chunk2 = `${res1.remainder}lo"}\n\ndata: {"type":"done"}\n\n`;
  const res2 = parseSseChunkBuffer(chunk2);
  assert.equal(res2.events.length, 2);
  assert.deepEqual(res2.events[0], { type: 'token', text: 'Hello' });
  assert.deepEqual(res2.events[1], { type: 'done' });
  assert.equal(res2.remainder, '');
});

test('tryParsePrettyJson pretty-prints valid JSON objects/arrays and rejects prose', () => {
  assert.equal(
    tryParsePrettyJson('{"a":1,"b":[true]}'),
    '{\n  "a": 1,\n  "b": [\n    true\n  ]\n}',
  );
  assert.equal(tryParsePrettyJson('Here is some text'), null);
  assert.equal(tryParsePrettyJson('{invalid json}'), null);
});

test('stripMarkdownForSpeech removes markdown syntax cleanly', () => {
  const input = '# Summary\nHere is **bold** [link](https://example.com) and ```js\nconst x = 1;\n```';
  const spoken = stripMarkdownForSpeech(input);
  assert.equal(spoken, 'Summary Here is bold link and Code snippet omitted.');
});

test('buildToolPartsFromAttachments and formatFileSize produce readable summaries', () => {
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  const parts = buildToolPartsFromAttachments([
    {
      id: 'a1',
      name: 'schema.json',
      mimeType: 'application/json',
      size: 2048,
      kind: 'file',
      textContent: '{}',
    },
  ]);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].title, 'schema.json');
  assert.equal(parts[0].metadata?.Size, '2.0 KB');
});
