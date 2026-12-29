/**
 * Desktop `StatusMenu`: a button in the column's colour showing where the card is; a tap opens the
 * list of places it can go. Only moves the bridge will carry out are listed (`statusOptions`), so
 * a worker's columns (В работе, Ревью, По расписанию) never appear as targets — the current one
 * still shows, checked, because that is where the card is.
 */
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import { statusOptions } from '../../kanban/actions';
import { columnTone } from '../../kanban/board';
import { columnLabel, ru } from '../../kanban/i18n';
import { usePalette, useThemedStyles, type Palette } from '../../theme';
import { OptionSheet } from './OptionSheet';

interface Props {
  status: string;
  columns: readonly string[];
  /** Disabled while a move is in flight. */
  busy?: boolean;
  onMove: (status: string) => void;
}

export function StatusMenu({ status, columns, busy, onMove }: Props) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const [open, setOpen] = useState(false);
  const tone = columnTone(status, colors.muted);
  const options = useMemo(
    () =>
      statusOptions(status, columns).map((o) => ({
        key: o.name,
        label: o.label,
        dot: columnTone(o.name, colors.muted),
        checked: o.current,
      })),
    [status, columns, colors.muted],
  );
  const canMove = options.some((o) => !o.checked);

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        disabled={busy || !canMove}
        accessibilityRole="button"
        accessibilityLabel={`${ru.statusMenuTitle}: ${columnLabel(status)}`}
        style={[styles.button, { backgroundColor: `${tone}26`, opacity: busy ? 0.6 : 1 }]}
        testID="kanban-status-menu"
      >
        <View style={[styles.dot, { backgroundColor: tone }]} />
        <Text style={[styles.label, { color: tone }]}>{columnLabel(status)}</Text>
        {canMove ? <ChevronDown size={13} color={tone} /> : null}
      </Pressable>
      <OptionSheet
        visible={open}
        title={ru.statusMenuTitle}
        options={options}
        testID="kanban-status-sheet"
        onClose={() => setOpen(false)}
        onPick={(key) => {
          setOpen(false);
          if (key !== status) onMove(key);
        }}
      />
    </>
  );
}

const makeStyles = (_colors: Palette) =>
  StyleSheet.create({
    button: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      alignSelf: 'flex-start',
      paddingHorizontal: 10,
      height: 30,
      borderRadius: 6,
    },
    dot: { width: 6, height: 6, borderRadius: 3 },
    label: { fontSize: 11, fontWeight: '600', letterSpacing: 0.6, textTransform: 'uppercase' },
  });
