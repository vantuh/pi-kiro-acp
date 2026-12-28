// The plugin's texts: the kind's name, its status line and its Settings part.

import { kiroPlugin } from './plugin.ts';

export const messages = kiroPlugin.messages({
  en: {
    kindTitle: 'Kiro',
    status: 'Signed in through kiro-cli on this machine',
    note: 'Kiro signs in with kiro-cli itself: run `kiro-cli login` on this machine to change the account.',
  },
});
