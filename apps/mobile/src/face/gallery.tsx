/**
 * Debug gallery of the 13 expressions (the PC's `--gallery`): auto-advances every 6 s, ‹ › step by hand.
 * Opened from Settings → Mate node → "Face preview".
 */
import React, { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { GalleryDriver } from './galleryModel';
import { defaultSpec } from './defaultSpec';
import { FaceView } from './FaceView';
import { EXPRESSIONS } from './spec';

export function FaceGallery({ size = 320 }: { size?: number }) {
  const driver = useRef<GalleryDriver | null>(null);
  if (driver.current === null) driver.current = new GalleryDriver(defaultSpec);
  const [, bump] = useState(0);
  const step = (delta: number) => {
    driver.current?.step(delta);
    bump((n) => n + 1);
  };
  return (
    <View style={styles.wrap} testID="face-gallery">
      <FaceView source={driver.current} size={size} />
      <View style={styles.row}>
        <Pressable style={styles.button} onPress={() => step(-1)} accessibilityLabel="Previous expression" testID="gallery-prev">
          <Text style={styles.buttonText}>‹</Text>
        </Pressable>
        <Text style={styles.count}>{EXPRESSIONS.length} expressions · auto 6 s</Text>
        <Pressable style={styles.button} onPress={() => step(1)} accessibilityLabel="Next expression" testID="gallery-next">
          <Text style={styles.buttonText}>›</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { alignItems: 'center', gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  button: { minWidth: 48, minHeight: 48, borderRadius: 24, borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: 26, color: 'rgb(200, 205, 215)' },
  count: { fontSize: 13, color: 'rgb(150, 156, 170)' },
});
