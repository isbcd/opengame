/**
 * The cloud workspace's Motion projects as conversation code sees them (OPEND-6673, OPEND-6781).
 *
 * Cloud Motion projects live in the api's database, not in the person's data directory. The cloud bridge registers
 * lookup and listing callbacks per workspace store directory, already bound to that store's workspace, so a cloud
 * turn can check an attached Motion project before it starts and the resource catalog can list attachable Motion
 * projects. Without a registration (the local app) nothing is looked up here.
 */

/** Summary of a non-trashed Motion project in a cloud workspace. */
export type CloudMotionProjectSummary = {
  id: string;
  title: string;
  templateId?: string;
};

/** A Motion project of the workspace that is not in the trash, by its ID; null when there is none. */
export type MotionProjectLookup = (projectId: string) => Promise<{ title: string } | null>;

/** Lists all non-trashed Motion projects of the workspace. */
export type MotionProjectLister = () => Promise<CloudMotionProjectSummary[]>;

const registeredLookups = new Map<string, MotionProjectLookup>();
const registeredListers = new Map<string, MotionProjectLister>();

export function setMotionProjectLookup(directory: string, lookup: MotionProjectLookup | undefined): void {
  if (lookup) registeredLookups.set(directory, lookup);
  else registeredLookups.delete(directory);
}

export function motionProjectLookupFor(directory: string): MotionProjectLookup | undefined {
  return registeredLookups.get(directory);
}

export function setMotionProjectLister(directory: string, lister: MotionProjectLister | undefined): void {
  if (lister) registeredListers.set(directory, lister);
  else registeredListers.delete(directory);
}

export function motionProjectListerFor(directory: string): MotionProjectLister | undefined {
  return registeredListers.get(directory);
}
