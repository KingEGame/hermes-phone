import AsyncStorage from '@react-native-async-storage/async-storage';
import { BOARD_PREFS_KEY, defaultBoardPrefs, parseBoardPrefs, serializeBoardPrefs, type BoardPrefs } from './prefs';

/** Never throws: no storage (or a refusing one) is just the defaults / a choice that lasts this run. */
export async function loadBoardPrefs(): Promise<BoardPrefs> {
  try {
    return parseBoardPrefs(await AsyncStorage.getItem(BOARD_PREFS_KEY));
  } catch {
    return defaultBoardPrefs();
  }
}

export async function saveBoardPrefs(prefs: BoardPrefs): Promise<void> {
  try {
    await AsyncStorage.setItem(BOARD_PREFS_KEY, serializeBoardPrefs(prefs));
  } catch {
    // A preference, not a transaction.
  }
}
