import React from 'react';
import { DeskMode } from '../desk/DeskMode';
import type { ScreenProps } from '../navigation/types';

/** The `Desk` route: the face, full screen. A long press leaves for the Home dashboard. */
export function DeskScreen({ navigation }: ScreenProps<'Desk'>) {
  return <DeskMode onExit={() => navigation.navigate('Home')} />;
}
