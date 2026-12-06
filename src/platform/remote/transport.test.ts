import { describe, expect, it } from 'vitest';

import { connectRemoteTransport, RemoteHistoryExpired } from './transport';

const friendOnline = {
    name: 'realtimeFriendProjection',
    payload: { id: 'usr_friend', location: 'wrld_current:2', revision: 18 }
};

describe('remote backend transport', () => {
    it('keeps the generated command arguments and resumes both clients from their own cursor', async () => {
        const connect = () =>
            connectRemoteTransport(async (path, body) => {
                if (path === 'rpc') {
                    expect(body).toEqual({
                        command: 'app__vrchat_user_get',
                        args: { input: { userId: 'usr_friend' } }
                    });
                    return friendOnline.payload;
                }
                if (body === null) {
                    return {
                        cursor: { epoch: 'server', sequence: 17 },
                        events: []
                    };
                }
                expect(body).toEqual({ epoch: 'server', sequence: 17 });
                return {
                    cursor: { epoch: 'server', sequence: 18 },
                    events: [friendOnline]
                };
            });

        const [desktop, browser] = await Promise.all([connect(), connect()]);
        const state = await desktop.invoke('app__vrchat_user_get', {
            input: { userId: 'usr_friend' }
        });
        await expect(desktop.next()).resolves.toEqual([friendOnline]);
        await expect(browser.next()).resolves.toEqual([friendOnline]);
        expect(state).toEqual(friendOnline.payload);
    });

    it('requires rehydration when the server can no longer replay the cursor', async () => {
        const transport = await connectRemoteTransport(async (_, after) => {
            return after === null
                ? {
                      cursor: { epoch: 'before-restart', sequence: 18 },
                      events: []
                  }
                : {
                      cursor: { epoch: 'after-restart', sequence: 0 },
                      events: [],
                      reset: true
                  };
        });
        await expect(transport.next()).rejects.toBeInstanceOf(
            RemoteHistoryExpired
        );
    });
});
