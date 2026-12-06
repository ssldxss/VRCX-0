import assert from 'node:assert/strict';
import { once } from 'node:events';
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

test('VRChat webhook retries send one QQ message even with no client connected', async () => {
    const db = new DatabaseSync(':memory:');
    const sent = [];
    const server = createQqWebhook({
        db,
        secret,
        send: async (text) => {
            sent.push(text);
            return { ok: true };
        }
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
        const results = await Promise.all([post(invite), post(invite)]);
        assert.deepEqual(
            results.map(({ status }) => status),
            [204, 204]
        );
        assert.deepEqual(sent, ['邀请\n加入我的世界']);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        db.close();
    }
});
