import { useCallback } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { useBridge } from './BridgeProvider';

/**
 * Tell the app which project the screen is showing, so Home/Sessions «New chat» continue in it.
 *
 * No cleanup on blur on purpose: the context follows the user out of the project (that is the point
 * — leave «Hub APP», tap «Новый чат» on Home, land in the same folder). It is replaced by the next
 * project screen and dropped by the projects list (`slug = null`).
 */
export function useProjectContext(slug: string | null, name?: string): void {
  const { setCurrentProject } = useBridge();
  useFocusEffect(
    useCallback(() => {
      setCurrentProject(slug ? { slug, name: name || slug } : null);
    }, [setCurrentProject, slug, name]),
  );
}
