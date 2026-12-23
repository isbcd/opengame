type GuestDraftSaver = () => (() => void) | undefined;
let saveActiveDraft: GuestDraftSaver | undefined;

// Only the visible guest composer owns the snapshot. Keep the composer out of the login bundle.
export function registerGuestDraftSaver(save: GuestDraftSaver) {
  saveActiveDraft = save;
  return () => {
    if (saveActiveDraft === save) saveActiveDraft = undefined;
  };
}

export function redirectWithGuestDraft(url: string, callerOwnsDraft = false) {
  const cancel = callerOwnsDraft ? undefined : saveActiveDraft?.();
  try {
    window.location.assign(url);
  } catch (error) {
    cancel?.();
    throw error;
  }
}
