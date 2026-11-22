/**
 * Settings → Mate node → "Face preview": a full-screen look at the live, bus-driven face (what the PC sends,
 * with the "PC offline" mark when the link is down) and, one tap away, the gallery of all 13. Hosting the face
 * as the desk screen is MP-N5's; this is the hook that proves the wiring on the phone.
 */
import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useNode } from '../node/NodeProvider';
import { FaceView } from './FaceView';
import { FaceGallery } from './gallery';
import { liveFace } from './liveFace';

export function FacePreviewButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable style={styles.open} onPress={() => setOpen(true)} testID="face-preview-open">
        <Text style={styles.openText}>Face preview</Text>
      </Pressable>
      {open ? <FacePreviewModal onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function FacePreviewModal({ onClose }: { onClose: () => void }) {
  const [gallery, setGallery] = useState(false);
  const { width, height } = useWindowDimensions();
  const size = Math.min(width - 32, height - 220, 480);
  const node = useNode();
  const face = liveFace();
  const thermal = node.lastStatus?.payload.device?.thermal_status ?? null;
  useEffect(() => {
    face.setThermal(thermal);
  }, [face, thermal]);
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.screen}>
        {gallery ? <FaceGallery size={size} /> : <FaceView source={face} size={size} />}
        <View style={styles.row}>
          <Pressable style={styles.button} onPress={() => setGallery((g) => !g)} testID="face-preview-mode">
            <Text style={styles.buttonText}>{gallery ? 'Live face' : 'Gallery of 13'}</Text>
          </Pressable>
          <Pressable style={styles.button} onPress={onClose} testID="face-preview-close">
            <Text style={styles.buttonText}>Close</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'rgb(12, 14, 22)', alignItems: 'center', justifyContent: 'center', gap: 16 },
  row: { flexDirection: 'row', gap: 12 },
  button: { minHeight: 44, paddingHorizontal: 18, borderRadius: 22, borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: 15, color: 'rgb(200, 205, 215)' },
  open: { minHeight: 44, borderRadius: 22, borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', alignItems: 'center', justifyContent: 'center' },
  openText: { fontSize: 15, color: 'rgb(120, 170, 255)', fontWeight: '600' },
});
