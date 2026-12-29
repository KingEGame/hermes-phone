import { isBridgeError } from './client';

/**
 * The PC answered `404 PROJECT_NOT_FOUND` to «New chat»: the folder is gone on that PC (deleted or
 * renamed), so the stored slug is stale and must be dropped — otherwise every next chat fails the
 * same way. Any other failure (offline, 500, busy) keeps the context: the project may still be there
 * when the PC answers again.
 */
export function isStaleProjectError(err: unknown): boolean {
  return isBridgeError(err) && err.code === 'PROJECT_NOT_FOUND';
}

/**
 * The project the user is "in" right now. `ProjectScreen` publishes it on focus, `ProjectsScreen`
 * drops it, and `BridgeProvider` keeps it for the whole app: Home and Sessions «New chat» then start
 * in that folder instead of a project-less chat. `ProjectScreen`'s own FAB passes its slug
 * explicitly, so an explicit value always wins over the stored one.
 */
export interface ProjectContext {
  slug: string;
  name: string;
}

/**
 * Which project a new chat belongs to: the explicit slug when the caller named one (ProjectScreen),
 * otherwise the context the user last opened. A blank explicit value means "no project" and is not
 * silently replaced by the stored one.
 */
export function resolveChatProject(
  explicit: string | null | undefined,
  current: ProjectContext | null,
): string | undefined {
  if (explicit != null) return explicit.trim() || undefined;
  return current?.slug;
}

/** Chat header subtitle for a chat that starts in the current project (undefined = plain chat). */
export function contextLabel(current: ProjectContext | null): string | undefined {
  return current ? current.name || current.slug : undefined;
}
