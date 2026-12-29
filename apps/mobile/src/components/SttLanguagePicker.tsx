import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { STT_LANGUAGES } from '../speech/language';
import { useSttLanguage } from '../speech/useSttLanguage';
import { radii, spacing, type, weight, useThemedStyles, type Palette } from '../theme';

/**
 * Settings → Dictation → language. The choice is saved (`stt.language` in AsyncStorage) and applied
 * by ChatScreen to every mic open, dictation and «Разговор» alike. «Авто» is the default and what
 * the app did before this setting existed: the phone's own language.
 *
 * The picker reads and writes through `useSttLanguage`, so nothing here knows about storage or the
 * native recognizer — and the section can be dropped into Settings without touching its layout.
 */
export function SttLanguagePicker() {
  const styles = useThemedStyles(makeStyles);
  const { language, choose } = useSttLanguage();

  return (
    <View style={styles.wrap}>
      <Text style={styles.label}>Language</Text>
      <View style={styles.row} accessibilityRole="radiogroup">
        {STT_LANGUAGES.map((option) => {
          const active = option.id === language;
          return (
            <Pressable
              key={option.id}
              style={[styles.option, active && styles.optionActive]}
              onPress={() => choose(option.id)}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              testID={`stt-language-${option.id}`}
            >
              <Text style={[styles.name, active && styles.nameActive]}>{option.label}</Text>
              <Text style={styles.hint}>{option.hint}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.note}>
        The language the mic listens for — in the composer's dictation and in «Разговор». «Авто» leaves it to the
        phone. Recognition still runs in the speech service installed on this phone: one without a model for the
        chosen language reports a plain «network» / «unavailable» error instead of guessing.
      </Text>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  wrap: { gap: spacing.sm },
  label: { fontSize: type.body, color: colors.muted },
  row: { flexDirection: 'row', gap: spacing.xs },
  option: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.xs,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceMuted,
  },
  optionActive: { borderColor: colors.accent, borderWidth: 2, backgroundColor: colors.accentSoft },
  name: { fontSize: type.body, color: colors.text, fontWeight: weight.semibold },
  nameActive: { color: colors.accent },
  hint: { fontSize: 11, color: colors.muted },
  note: { fontSize: type.meta, color: colors.muted, lineHeight: 18 },
});
