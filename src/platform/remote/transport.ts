export type RemoteRequest = (
    path: 'rpc' | 'events',
    body: unknown
) => Promise<unknown>;

type Cursor = { epoch: string; sequence: number };
export type RemoteEvent = { name: string; payload: unknown };
type EventPage = { cursor: Cursor; events: RemoteEvent[]; reset?: boolean };

export class RemoteHistoryExpired extends Error {}

// The first cursor is captured before initializing React. The normal startup
// snapshots then hydrate the UI while the server retains subsequent events.
export async function connectRemoteTransport(request: RemoteRequest) {
    const initial = (await request('events', null)) as EventPage;
    let cursor = initial.cursor;
    return {
        invoke<T>(command: string, args: unknown): Promise<T> {
            return request('rpc', { command, args: args ?? {} }) as Promise<T>;
        },
        async next(): Promise<RemoteEvent[]> {
            const page = (await request('events', cursor)) as EventPage;
            if (page.reset) {
                throw new RemoteHistoryExpired('Remote event history expired');
            }
            cursor = page.cursor;
            return page.events;
        }
    };
}
