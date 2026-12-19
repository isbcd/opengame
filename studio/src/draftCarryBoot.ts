import { applyDraftCarry, startRequestedMigration } from './utils/draftCarry';

// Imported by the entry right after `publicBaseBoot`, so drafts carried from the original host are written back and
// the `#og_carry` fragment is cleared before any module reads the address bar or a route renders. Inactive without the
// public base element.
export const migratingDrafts = startRequestedMigration(path => window.location.replace(path));
if (!migratingDrafts) applyDraftCarry();
