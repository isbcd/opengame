/** Simulate native browser events in DOM tests without changing application state directly. */
export function simulateBrowserEvent(target: EventTarget, event: Event) {
  target.dispatchEvent(event);
}

export function returnToTab(type = 'focus') {
  const event = new Event(type);
  if (type === 'pageshow') Object.assign(event, { persisted: true });
  simulateBrowserEvent(type === 'visibilitychange' ? document : window, event);
}
