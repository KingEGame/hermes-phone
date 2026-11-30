/**
 * Draws the question the agent put on this phone (MATE-A3): `phone_ask` (buttons or a text box) and the yes/no
 * confirmations of `phone_location` / `phone_open_url`. Pure presentation over `PromptStore`; the answers go back to it.
 */
import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { phonePrompts } from './live';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

export function PhoneToolHost() {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  // `current()` is the same object until the head of the queue changes, so this is a stable snapshot.
  const open = useSyncExternalStore(
    (fn) => phonePrompts.subscribe(fn),
    () => phonePrompts.current(),
  );
  const [text, setText] = useState('');
  const id = open?.id;
  useEffect(() => setText(''), [id]);
  if (!open) return null;
  const spec = open.spec;
  const answer = (a: Parameters<typeof phonePrompts.answer>[1]) => phonePrompts.answer(open.id, a);

  return (
    <Modal transparent animationType="fade" visible onRequestClose={() => answer({ type: 'dismissed' })}>
      <KeyboardAvoidingView style={styles.backdrop} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={styles.card} testID="phone-tool-prompt">
          <Text style={styles.title}>{spec.title}</Text>
          <Text style={styles.text}>{spec.text}</Text>
          {spec.kind === 'ask' ? (
            <>
              <View style={styles.options}>
                {spec.options.map((o) => (
                  <Pressable key={o} style={styles.option} onPress={() => answer({ type: 'choice', value: o })} accessibilityRole="button">
                    <Text style={styles.optionText}>{o}</Text>
                  </Pressable>
                ))}
              </View>
              {spec.freeText ? (
                <>
                  <TextInput
                    style={styles.input}
                    value={text}
                    onChangeText={setText}
                    placeholder="Ваш ответ"
                    placeholderTextColor={colors.muted}
                    multiline
                    autoFocus
                    testID="phone-tool-input"
                  />
                  <Pressable
                    style={[styles.option, !text.trim() && styles.disabled]}
                    disabled={!text.trim()}
                    onPress={() => answer({ type: 'text', value: text.trim() })}
                    accessibilityRole="button"
                  >
                    <Text style={styles.optionText}>Отправить</Text>
                  </Pressable>
                </>
              ) : null}
              <Pressable style={styles.ghost} onPress={() => answer({ type: 'dismissed' })} accessibilityRole="button">
                <Text style={styles.ghostText}>Закрыть без ответа</Text>
              </Pressable>
            </>
          ) : (
            <View style={styles.options}>
              <Pressable style={styles.option} onPress={() => answer({ type: 'yes' })} accessibilityRole="button" testID="phone-tool-yes">
                <Text style={styles.optionText}>{spec.yes}</Text>
              </Pressable>
              <Pressable style={styles.ghost} onPress={() => answer({ type: 'no' })} accessibilityRole="button" testID="phone-tool-no">
                <Text style={styles.ghostText}>{spec.no}</Text>
              </Pressable>
            </View>
          )}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'center', padding: spacing.lg },
    card: { backgroundColor: colors.surface, borderRadius: radii.md, padding: spacing.lg, gap: spacing.sm, borderWidth: 1, borderColor: colors.border },
    title: { fontSize: type.meta, color: colors.muted, fontWeight: weight.semibold },
    text: { fontSize: type.body, color: colors.text, lineHeight: 22 },
    options: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xxs },
    option: {
      minHeight: 44,
      paddingHorizontal: spacing.md,
      borderRadius: radii.pill,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    optionText: { fontSize: type.body, color: colors.accent, fontWeight: weight.semibold },
    disabled: { opacity: 0.4 },
    input: {
      minHeight: 44,
      maxHeight: 140,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      padding: spacing.sm,
      color: colors.text,
      fontSize: type.body,
    },
    ghost: { minHeight: 44, paddingHorizontal: spacing.md, alignItems: 'center', justifyContent: 'center' },
    ghostText: { fontSize: type.body, color: colors.muted },
  });
