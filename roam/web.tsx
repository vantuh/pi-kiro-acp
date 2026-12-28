// The Kiro model provider on the page: its name and icon, the status line under its name, and its Settings part (its
// models, when kiro-cli last listed them with Refresh models for Manage, and how to change the account). No make form:
// nothing is handed over.

import { Stack, Text } from '@earendil-works/elanor-react';
import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import {
  ErrorLine,
  RowList,
  RowNote,
  TerminalIcon,
  type ThingSettingsProps,
  thingPage,
  useAction,
  useMessages,
} from '@earendil-works/pi-roam/v1/web';
import {
  ModelsRefreshedRow,
  ModelsRow,
} from '@earendil-works/pi-roam/v1/web/providers';

import { KiroModels } from './contract.ts';
import { messages } from './messages.ts';

/** What the status line reads. */
const STATUS_READ = ['info'] as const;

/** What the Settings part reads. */
const SETTINGS_READ = ['info', 'models', 'modelsRefreshedAt'] as const;

export default defineFacet((_host, self) => {
  thingPage(self, KiroModels, {
    title: messages.message('kindTitle'),
    icon: TerminalIcon,
    views: [],
    configuration: true,
    settings: { component: KiroSettings, read: SETTINGS_READ },
    status: { component: KiroStatus, read: STATUS_READ },
  });
  self.contribute(Translations, messages.translations);
});

/** The status line: see the file's head. */
function KiroStatus(
  _props: ThingSettingsProps<typeof KiroModels, typeof STATUS_READ>,
) {
  const { t } = useMessages(messages);
  return <Text>{t('status')}</Text>;
}

/** The Settings part: see the file's head. */
function KiroSettings({
  held,
  readOnly,
}: ThingSettingsProps<typeof KiroModels, typeof SETTINGS_READ>) {
  const { t } = useMessages(messages);
  const { info, models, modelsRefreshedAt: refreshed } = held.data;
  const refresh = readOnly ? undefined : held.can.manage?.refreshModels;
  const refreshing = useAction(held.can.manage);
  return (
    <Stack align="stretch" gap="small">
      <RowList>
        <ModelsRow models={models.rows} providerName={info.providerName} />
        <ModelsRefreshedRow
          refresh={
            refresh === undefined
              ? undefined
              : {
                  run: () => void refreshing.run((ctx) => refresh({}, ctx)),
                  pending: refreshing.pending,
                }
          }
          refreshedAt={refreshed}
        />
      </RowList>
      <ErrorLine text={refreshing.error} />
      <RowNote>{t('note')}</RowNote>
    </Stack>
  );
}
