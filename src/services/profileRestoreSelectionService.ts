import { userFacingErrorMessage } from '@/lib/errorDisplay';
import { pickBrowserImportFiles } from '@/platform/remote/importFiles';
import {
    isRemoteBrowser,
    isRemoteFrontend,
    uploadRemoteImport
} from '@/platform/remote/session';
import type { ProfileRestoreValidationOutcome } from '@/platform/tauri/bindings';
import { profileRestoreFailureKey } from '@/services/profileBackupI18n';
import { validateProfileRestore } from '@/services/profileBackupService';
import { openFileSelectorDialog } from '@/services/shellIntegrationService';
import { toast } from '@/services/toastService';
import { useProfileBackupStore } from '@/state/profileBackupStore';

import i18n from './i18nService';

let selectionPending = false;

export async function selectProfileBackupToRestore(
    defaultPath: string = ''
): Promise<boolean> {
    if (selectionPending) {
        return false;
    }

    selectionPending = true;
    try {
        let selected: File | string | undefined;
        try {
            if (isRemoteBrowser()) {
                [selected] = await pickBrowserImportFiles(
                    '.vrcx0backup,.sqlite3'
                );
            } else {
                const filter = isRemoteFrontend()
                    ? 'VRCX-0 (*.vrcx0backup;*.sqlite3)|*.vrcx0backup;*.sqlite3'
                    : `${i18n.t('profile_backup.file_filter')} (*.vrcx0backup)|*.vrcx0backup`;
                selected = await openFileSelectorDialog(
                    defaultPath,
                    '.vrcx0backup',
                    filter
                );
            }
        } catch {
            toast.add({
                type: 'error',
                title: i18n.t('profile_backup.file_selection_failed')
            });
            return false;
        }

        if (!selected) {
            return false;
        }

        const store = useProfileBackupStore.getState();
        store.beginRestoreValidation();
        try {
            const outcome = isRemoteFrontend()
                ? await uploadRemoteImport<ProfileRestoreValidationOutcome>(
                      'profile',
                      selected,
                      store.setRestoreUploadPercent
                  )
                : await validateProfileRestore(selected as string);
            if (!outcome.validation) {
                toast.add({
                    type: 'error',
                    title: i18n.t(
                        outcome.failure
                            ? profileRestoreFailureKey(outcome.failure.code)
                            : 'profile_backup.error.unknown'
                    )
                });
                useProfileBackupStore.getState().closeRestoreFlow();
                return false;
            }
            useProfileBackupStore
                .getState()
                .showRestoreConfirmation(outcome.validation);
            return true;
        } catch (error) {
            useProfileBackupStore.getState().closeRestoreFlow();
            toast.add({
                type: 'error',
                title: i18n.t('profile_backup.restore_validation_failed'),
                description: userFacingErrorMessage(error)
            });
            return false;
        }
    } finally {
        selectionPending = false;
    }
}
