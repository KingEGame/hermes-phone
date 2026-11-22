import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { FileText, X } from 'lucide-react-native';
import type { BridgeClient } from '../bridge/client';
import { fileName, isImagePath } from '../bridge/artifacts';
import { describeError } from '../bridge/errors';
import { radii, spacing, type, weight, usePalette, useThemedStyles, type Palette } from '../theme';

/**
 * One file a tool call pointed at: images straight through `Image` (auth header), everything else
 * as a monospace text preview fetched from the PC (≤200 KB, 413 above that).
 */
export function ArtifactSheet({
  path,
  client,
  onClose,
}: {
  path: string | null;
  client: BridgeClient;
  onClose: () => void;
}) {
  const styles = useThemedStyles(makeStyles);
  const colors = usePalette();
  const image = isImagePath(path);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setText(null);
    setError(null);
    setImageFailed(false);
    if (!path || image) return;
    let alive = true;
    client.artifactText(path).then(
      (body) => {
        if (alive) setText(body);
      },
      (err) => {
        if (alive) setError(describeError(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [path, image, client]);

  if (!path) return null;
  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.head}>
            <FileText size={14} color={colors.muted} />
            <View style={{ flex: 1 }}>
              <Text style={styles.name} numberOfLines={1}>
                {fileName(path)}
              </Text>
              <Text style={styles.path} numberOfLines={1}>
                {path}
              </Text>
            </View>
            <Pressable onPress={onClose} hitSlop={8} accessibilityLabel="Close file" testID="artifact-close">
              <X size={20} color={colors.muted} />
            </Pressable>
          </View>
          {image ? (
            imageFailed ? (
              <View style={styles.center} testID="artifact-unavailable">
                <Text style={styles.unavailable}>Файл недоступен офлайн</Text>
                <Text style={styles.unavailableHint}>
                  Превью не загрузилось с ПК: нет связи или файла больше нет. Откройте его на компьютере.
                </Text>
              </View>
            ) : (
              <Image
                source={client.artifactSource(path)}
                style={styles.image}
                resizeMode="contain"
                onError={() => setImageFailed(true)}
                testID="artifact-image"
              />
            )
          ) : error ? (
            <Text style={styles.error}>{error}</Text>
          ) : text === null ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : (
            <ScrollView contentContainerStyle={styles.scroll}>
              <Text style={styles.text} selectable>
                {text}
              </Text>
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.32)', justifyContent: 'flex-end' },
  sheet: {
    height: '86%',
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.xs,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  name: { fontSize: type.body, fontWeight: weight.semibold, color: colors.text },
  path: { fontSize: 11, color: colors.muted },
  image: { flex: 1, width: '100%', backgroundColor: colors.surfaceMuted, borderRadius: radii.sm },
  scroll: { paddingVertical: spacing.xs },
  text: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 17,
    color: colors.text,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.md, gap: 4 },
  error: { fontSize: type.meta, color: colors.dangerText, paddingVertical: spacing.sm },
  unavailable: { fontSize: type.body, color: colors.text, textAlign: 'center' },
  unavailableHint: { fontSize: type.meta, color: colors.muted, textAlign: 'center', lineHeight: 18 },
});
