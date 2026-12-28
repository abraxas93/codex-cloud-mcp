/* global Response, URL */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Preloaded into the server under test. Replaces fetch with the environment
// catalog, so tests never reach the network.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const ready = { status: 'ready', latestReadyVersionId: 'v1' };
const personal = {
  ...ready,
  id: 'asenvcfg_personal',
  name: 'Personal',
  versionRevision: 2,
};
const pages = {
  'scope=user&limit=100&omitDraft=true': {
    data: [
      { ...ready, id: 'asenvcfg_base', name: 'Default', versionRevision: 2 },
    ],
    nextCursor: 'a+b',
  },
  'scope=user&limit=100&omitDraft=true&cursor=a%2Bb': {
    data: [
      { ...ready, id: 'asenvcfg_setup', name: 'Setup', versionRevision: 1 },
      personal,
      { ...personal, id: 'asenvcfg_old', status: 'archived' },
      { id: 'asenvcfg_unready', name: 'Unready', status: 'ready' },
    ],
    nextCursor: null,
  },
  'scope=workspace&limit=100&omitDraft=true': {
    data: [
      personal,
      { ...personal, id: 'ws~asenvcfg_team', name: 'Team', status: 'pending' },
    ],
  },
};

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(
    url.origin + url.pathname,
    'https://codex-cloud-backend.chatgpt.com/v2/environment-configs',
  );
  assert.equal(init.redirect, 'error');
  assert.match(init.headers.authorization, /^Bearer e30\..+\.secret$/);
  assert.equal(init.headers['chatgpt-account-id'], 'account-1');
  assert.equal(init.headers['x-openai-product-sku'], 'codex');
  const flag = (name) => existsSync(join(process.env.CODEX_CWD, name));
  if (flag('rejected')) return new Response('private detail', { status: 401 });
  if (flag('malformed')) return new Response('{"environments":[]}');
  const page = pages[url.search.slice(1)];
  assert.ok(page, url.search);
  return Response.json(page);
};
