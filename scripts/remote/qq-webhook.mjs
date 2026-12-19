import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const supported = new Set([
    'Online',
    'Offline',
    'GPS',
    'Status',
    'invite',
    'requestInvite',
    'inviteResponse',
    'requestInviteResponse',
    'boop',
    'group.announcement',
    'test'
]);

async function readJson(request) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 32_768) {
            throw new Error('Webhook body too large');
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks));
}

export function createQqWebhook({ db, secret, send }) {
    db.exec(
        'CREATE TABLE IF NOT EXISTS qq_deliveries (id TEXT PRIMARY KEY, status INTEGER NOT NULL)'
    );
    const reserve = db.prepare(
        'INSERT OR IGNORE INTO qq_deliveries VALUES (?, 0)'
    );
    const lookup = db.prepare('SELECT status FROM qq_deliveries WHERE id = ?');
    const record = db.prepare(
        'UPDATE qq_deliveries SET status = ? WHERE id = ?'
    );
    const inFlight = new Map();
    const expectedPath = Buffer.from(`/${secret}`);

    async function deliver(id, text) {
        const previous = inFlight.get(id);
        if (previous) {
            return previous;
        }
        // QQ offers no idempotency key for active messages. Persist the claim
        // before sending so a lost response cannot cause a duplicate message.
        if (!reserve.run(id).changes) {
            return lookup.get(id).status || 502;
        }
        const sending = Promise.resolve()
            .then(() => send(text))
            .then(
                (result) => (result?.ok ? 204 : 502),
                () => 502
            );
        inFlight.set(id, sending);
        try {
            const status = await sending;
            record.run(status, id);
            return status;
        } finally {
            inFlight.delete(id);
        }
    }

    return createServer(async (request, response) => {
        const supplied = Buffer.from(request.url ?? '');
        if (
            request.method !== 'POST' ||
            supplied.length !== expectedPath.length ||
            !timingSafeEqual(supplied, expectedPath)
        ) {
            response.writeHead(404).end();
            return;
        }
        try {
            const { eventId, event, title, message, timestamp } =
                await readJson(request);
            if (typeof event !== 'string' || !event) {
                response.writeHead(400).end();
                return;
            }
            if (!supported.has(event)) {
                response.writeHead(204).end();
                return;
            }
            // The upstream test payload supplies a timestamp instead of an event ID.
            const deliveryId =
                eventId ??
                (event === 'test' && typeof timestamp === 'string' && timestamp
                    ? `webhook-test:${timestamp}`
                    : undefined);
            if (
                typeof deliveryId !== 'string' ||
                !deliveryId ||
                typeof title !== 'string' ||
                typeof message !== 'string'
            ) {
                response.writeHead(400).end();
                return;
            }
            response
                .writeHead(await deliver(deliveryId, `${title}\n${message}`))
                .end();
        } catch (error) {
            console.error('QQ webhook:', error.message);
            if (!response.headersSent) {
                response.writeHead(500).end();
            }
        }
    });
}

function required(name) {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} is required`);
    }
    return value;
}

function main() {
    const require = createRequire(import.meta.url);
    const { createQqManager } = require(
        resolve(required('VRCNOTIFIER_DIR'), 'src/qq.js')
    );
    const appId = required('QQ_APP_ID');
    const openid = required('QQ_OPENID');
    const appSecret = required('QQ_APP_SECRET');
    const secret = required('VRCX_QQ_WEBHOOK_TOKEN');
    if (!/^[a-zA-Z0-9_-]{32,}$/.test(secret)) {
        throw new Error(
            'VRCX_QQ_WEBHOOK_TOKEN must have at least 32 base64url characters'
        );
    }
    const qq = createQqManager({
        db: {
            getQqBinding: (requestedId) =>
                requestedId === appId ? { openid } : null,
            updateGlobalSettings() {}
        },
        logger: console,
        config: { qqSendRetries: 0 },
        fetchImpl: (url, options) =>
            fetch(url, { ...options, signal: AbortSignal.timeout(8000) })
    });
    qq.sync(1, { qq_enabled: 1, qq_app_id: appId, qq_app_secret: appSecret });
    const db = new DatabaseSync(required('VRCX_QQ_DATABASE'));
    const server = createQqWebhook({
        db,
        secret,
        send: (text) => qq.sendText(1, text)
    });
    const port = Number(process.env.VRCX_QQ_WEBHOOK_PORT ?? 8790);
    server.listen(port, '127.0.0.1', () =>
        console.log(`QQ webhook listening on port ${port}`)
    );
    process.once('SIGTERM', () => {
        qq.stopAll();
        server.close(() => db.close());
    });
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
    main();
}
