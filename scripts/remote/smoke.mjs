import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const base = process.env.VRCX_REMOTE_URL ?? 'http://127.0.0.1:8789';
const token = process.env.VRCX_REMOTE_TOKEN;
assert(token, 'VRCX_REMOTE_TOKEN is required');
const apiOnly = process.argv.includes('--api-only');

function post(path, body, key = token) {
    return fetch(new URL(`/remote/v1/${path}`, base), {
        method: 'POST',
        headers: {
            authorization: `Bearer ${key}`,
            'content-type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000)
    });
}

const index = await fetch(base);
assert.equal((await fetch(new URL('/healthz', base))).status, 204);
if (apiOnly) {
    assert.equal(index.status, 404);
} else {
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<title>VRCX-0<\/title>/);
}
assert.equal((await post('events', null, 'wrong')).status, 401);
assert.equal(
    (await post('rpc', { command: 'app__start_game', args: {} })).status,
    400
);

const registered = await readFile(
    new URL('../../src-tauri/src/bindings_export.rs', import.meta.url),
    'utf8'
);
const allowed = await readFile(
    new URL('../../src-tauri/src/remote/commands.txt', import.meta.url),
    'utf8'
);
const desktop = await readFile(
    new URL('../../src-tauri/src/remote/client-commands.txt', import.meta.url),
    'utf8'
);
for (const name of new Set([
    ...allowed.trim().split('\n'),
    ...desktop.trim().split('\n')
])) {
    assert(
        registered.includes(`::${name},`),
        `Remote command no longer registered: ${name}`
    );
}

for (const command of [
    'app__read_config_file_safe',
    'app__write_config_file',
    'asset_bundle__get_cache_size',
    'app__registry_backup_list',
    'app__vrchat_log_files_list',
    'app__start_game',
    'app__vr_overlay_enabled_set',
    'app__chatbox_send'
]) {
    assert(desktop.trim().split('\n').includes(command), command);
    assert.equal(
        (await post('rpc', { command, args: {} })).status,
        400,
        command
    );
}

async function rpc(command, args = {}) {
    const response = await post('rpc', { command, args });
    const result = await response.json();
    assert(response.ok, JSON.stringify(result));
    assert('ok' in result, JSON.stringify(result));
    return result.ok;
}

// Distinct connections see the same original storage command and data.
const testKey = `remote-smoke-${randomUUID()}`;
try {
    assert.equal(
        await rpc('storage__set', { key: testKey, value: 'shared' }),
        null
    );
    assert.equal((await rpc('storage__get_all'))[testKey], 'shared');
} finally {
    await rpc('storage__remove', { key: testKey });
}

const initial = await (await post('events', null)).json();
assert.equal(initial.reset, false);
const restarted = await (
    await post('events', { epoch: 'previous-server', sequence: 0 })
).json();
assert.equal(restarted.reset, true);
assert.equal(restarted.cursor.epoch, initial.cursor.epoch);
console.log(
    'Remote HTTP, authentication, IPC, shared storage and event cursor checks passed.'
);
