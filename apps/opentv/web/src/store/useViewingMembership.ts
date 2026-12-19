import { create } from 'zustand';

// Local visibility only. Leaving the tab restores the user's announcement preference.
export const useViewingMembership = create<boolean>(() => false);
