import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { createQqWebhook } from './qq-webhook.mjs';

const secret = 'local-test-webhook-token';
const invite = {
    eventId: 'notification:invite:one',
    event: 'invite',
    title: '邀请',
    message: '加入我的世界'
};

async function withWebhook(database, send, check) {
    const db = new DatabaseSync(database);
    const server = createQqWebhook({
        db,
        secret,
        send
    });
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = `http://127.0.0.1:${server.address().port}/${secret}`;
        const post = (data) =>
            fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(data)
            });
        await check(post);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        db.close();
    }
}

test('VRChat webhook retries send one QQ message even across a relay restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'vrcx-qq-test-'));
    const database = join(directory, 'deliveries.db');
    const sent = [];
    const send = async (text) => {
        sent.push(text);
        return { ok: true };
    };
    try {
        await withWebhook(database, send, async (post) => {
            const responses = await Promise.all([post(invite), post(invite)]);
            assert.deepEqual(
                responses.map(({ status }) => status),
                [204, 204]
            );
        });
        await withWebhook(database, send, async (post) => {
            assert.equal((await post(invite)).status, 204);
        });
        assert.deepEqual(sent, ['邀请\n加入我的世界']);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test('the VRCX-0 test webhook reaches QQ and a retry of that test is deduplicated', async () => {
    const message = {
        event: 'test',
        title: 'VRCX-0 webhook test',
        message: 'Webhook delivery is configured.',
        timestamp: '2026-12-08T10:00:00Z'
    };
    const sent = [];
    await withWebhook(
        ':memory:',
        async (text) => {
            sent.push(text);
            return { ok: true };
        },
        async (post) => {
            assert.equal((await post(message)).status, 204);
            assert.equal((await post(message)).status, 204);
            assert.equal(
                (
                    await post({
                        ...message,
                        timestamp: '2026-12-08T10:00:01Z'
                    })
                ).status,
                204
            );
        }
    );
    assert.deepEqual(sent, [
        'VRCX-0 webhook test\nWebhook delivery is configured.',
        'VRCX-0 webhook test\nWebhook delivery is configured.'
    ]);
});
