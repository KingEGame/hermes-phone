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
