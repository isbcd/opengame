import { useLayoutEffect, useState } from 'react';
import {
  getPrivateSwrIdentity, subscribePrivateAccountChanged, subscribePrivateSwrIdentity, subscribeRemoteAccountChange,
} from '../motion/swrCache';
import { useIsKnownCloudGuest } from '../utils/cloudRuntime';

/** Bind mounted content to its first owner. A session notice before that binding makes the content unsafe to adopt. */
export function usePrivateViewKey() {
  const guest = useIsKnownCloudGuest();
  const [generation, setGeneration] = useState(0);
  const [owner, setOwner] = useState(getPrivateSwrIdentity);
  useLayoutEffect(() => {
    let current = owner;
    const retire = () => setGeneration(value => value + 1);
    const sync = () => {
      const next = getPrivateSwrIdentity();
      if (current && current !== next) retire();
      current = next;
      setOwner(next);
    };
    const identity = subscribePrivateSwrIdentity(sync);
    // A storage event can already contain the next scope before the account event fires.
    const remote = subscribeRemoteAccountChange(() => {
      if (!current && getPrivateSwrIdentity()) retire();
    });
    const notice = subscribePrivateAccountChanged(() => {
      if (!getPrivateSwrIdentity()) retire();
    });
    sync();
    return () => { identity(); remote(); notice(); };
  }, [owner]);
  return guest || (!owner && generation > 0) ? null : generation;
}
