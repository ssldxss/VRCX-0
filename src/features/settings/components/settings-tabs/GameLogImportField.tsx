import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { pickBrowserImportFiles } from '@/platform/remote/importFiles';
import { isRemoteBrowser, uploadRemoteImport } from '@/platform/remote/session';
import { commands } from '@/platform/tauri/bindings';
import type { GameLogImportFile } from '@/platform/tauri/bindings';
import { toast } from '@/services/toastService';
import { Button } from '@/ui/shadcn/button';
import { Progress } from '@/ui/shadcn/progress';

import { GameLogImportDialog } from '../settings-dialogs/GameLogImportDialog';
import { Field } from '../SettingsField';

const keyPrefix = 'view.settings.advanced.advanced_ui.import_recovery.game_log';

export function GameLogImportField() {
    const { t } = useTranslation();
    const [selecting, setSelecting] = useState(false);
    const [files, setFiles] = useState<GameLogImportFile[]>([]);
    const [uploadPercent, setUploadPercent] = useState<number | null>(null);

    async function selectFiles() {
        setSelecting(true);
        try {
            if (isRemoteBrowser()) {
                const selected = await pickBrowserImportFiles('.txt', true);
                const totalBytes = selected.reduce(
                    (sum, file) => sum + file.size,
                    0
                );
                let completedBytes = 0;
                const staged = [];
                for (const file of selected) {
                    staged.push(
                        await uploadRemoteImport<GameLogImportFile>(
                            'log',
                            file,
                            (percent) =>
                                setUploadPercent(
                                    totalBytes
                                        ? Math.floor(
                                              (100 * completedBytes +
                                                  percent * file.size) /
                                                  totalBytes
                                          )
                                        : percent
                                )
                        )
                    );
                    completedBytes += file.size;
                }
                setFiles(staged);
            } else {
                setFiles(await commands.appGameLogImportSelectFiles());
            }
        } catch (error: unknown) {
            toast.add({
                type: 'error',
                title: t(`${keyPrefix}.failed`),
                description:
                    error instanceof Error ? error.message : String(error)
            });
        } finally {
            setUploadPercent(null);
            setSelecting(false);
        }
    }

    return (
        <Field
            settingId="advanced.import-recovery.gamelog-import"
            label={t(`${keyPrefix}.label`)}
            description={t(`${keyPrefix}.description`)}
        >
            <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={selecting}
                onClick={() => void selectFiles()}
            >
                {t(`${keyPrefix}.select`)}
            </Button>
            {uploadPercent === null ? null : (
                <div className="space-y-2 text-sm">
                    <p aria-live="polite">
                        {uploadPercent === 100
                            ? t('common.file_upload_processing')
                            : t('common.file_upload_progress', {
                                  percent: uploadPercent
                              })}
                    </p>
                    <Progress value={uploadPercent} />
                </div>
            )}
            {files.length > 0 ? (
                <GameLogImportDialog
                    files={files}
                    onOpenChange={(open) => {
                        if (!open) {
                            setFiles([]);
                        }
                    }}
                />
            ) : null}
        </Field>
    );
}
