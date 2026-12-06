import { invoke, type InvokeArgs } from '@tauri-apps/api/core';

import { invokeRemote, isRemoteFrontend } from '../remote/session';

export async function invokeTauri<TReturn = unknown>(
    command: string,
    args?: InvokeArgs
): Promise<TReturn> {
    return isRemoteFrontend()
        ? invokeRemote<TReturn>(command, args)
        : invoke<TReturn>(command, args);
}
