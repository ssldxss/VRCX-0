import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { isRemoteBrowser, isRemoteDesktop } from '@/platform/remote/session';
import i18n from '@/services/i18nService';
import { isUpdateCheckDisabledBuild } from '@/shared/buildLabel';
import type { SettingsManifestEntry } from '@/shared/constants/settingsManifest';
import {
    buildSettingsSearchIndex,
    searchSettingsIndex
} from '@/shared/utils/settingsSearch';
import { useRuntimeStore } from '@/state/runtimeStore';

export function useSettingsSearch(
    query: string,
    limit?: number
): SettingsManifestEntry[] {
    const { t } = useTranslation();
    const platform = useRuntimeStore(
        (state) => state.hostCapabilities.platform
    );
    const gameLogIngest = useRuntimeStore(
        (state) => state.hostCapabilities.runtimeGameLogIngest.supported
    );
    const remoteBrowser = isRemoteBrowser();
    const remoteDesktop = isRemoteDesktop();
    const index = useMemo(
        () =>
            buildSettingsSearchIndex([(key) => t(key), i18n.getFixedT('en')], {
                platform,
                gameLogIngest,
                remoteBrowser,
                remoteDesktop,
                updateCheckDisabledBuild: isUpdateCheckDisabledBuild()
            }),
        [gameLogIngest, platform, remoteBrowser, remoteDesktop, t]
    );
    return useMemo(
        () => searchSettingsIndex(index, query, limit),
        [index, query, limit]
    );
}
