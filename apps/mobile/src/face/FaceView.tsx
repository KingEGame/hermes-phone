/**
 * The drawing surface (MP-N4): paints draw-list frames with react-native-svg, at the frame rate the source asks
 * for (12 calm/away/sleep, 20 pensive, 30 otherwise, lower when the phone is hot), anti-aliasing ON.
 *
 * `source` is anything with `frame()`: the live `FaceController` or the gallery's `GalleryDriver`. The tree it
 * paints is `toSvg()`'s, the same one the parity tests rasterise. Nothing is drawn while the app is in the
 * background or `paused` is set.
 */
import React, { useEffect, useRef, useState, type ReactElement } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, Defs, Ellipse, G, Line, Mask, Polygon, RadialGradient, Rect, Stop } from 'react-native-svg';
import type { DrawList } from './draw';
import { BG } from './render';
import { toSvg, type SvgNode } from './svg';
import { IndicatorStrip } from './IndicatorStrip';
import type { IndicatorView } from '../node/indicators';

export interface FaceSource {
  frame(): { list: DrawList; caption: string; offline?: boolean; intervalMs: number; indicators?: IndicatorView | null };
}

const COMPONENTS: Record<SvgNode['tag'], React.ComponentType<any>> = {
  svg: Svg,
  g: G,
  defs: Defs,
  rect: Rect,
  circle: Circle,
  ellipse: Ellipse,
  polygon: Polygon,
  line: Line,
  radialGradient: RadialGradient,
  stop: Stop,
  mask: Mask,
};

function renderNode(node: SvgNode, key: number): ReactElement {
  const Component = COMPONENTS[node.tag];
  return React.createElement(Component, { key, ...node.props }, node.children?.map(renderNode));
}

export const CAPTION_COLOUR = 'rgb(200, 205, 215)';
export const CAPTION_H = 56;
const hexBg = `rgb(${BG[0]}, ${BG[1]}, ${BG[2]})`;

export interface FaceViewProps {
  source: FaceSource;
  /** Side of the square face in dp. */
  size: number;
  paused?: boolean;
  /** Draw the caption strip under the face (the PC's `face.caption_enabled`). */
  caption?: boolean;
}

export function FaceView({ source, size, paused = false, caption = true }: FaceViewProps) {
  const [frame, setFrame] = useState(() => source.frame());
  const [active, setActive] = useState(AppState.currentState === 'active');

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setActive(s === 'active'));
    return () => sub.remove();
  }, []);

  const running = active && !paused;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  useEffect(() => {
    if (!running) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const tick = () => {
      if (!alive) return;
      const next = sourceRef.current.frame();
      setFrame(next);
      timer = setTimeout(tick, next.intervalMs);
    };
    tick();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [running]);

  const tree = toSvg(frame.list, { aa: true, pixels: size });
  return (
    <View style={[styles.box, { width: size }]} testID="face-view">
      <View style={{ width: size, height: size }}>
        {renderNode(tree, 0)}
        {frame.offline ? (
          <View style={styles.mark} testID="face-offline-mark">
            <Text style={styles.markText}>PC offline</Text>
          </View>
        ) : null}
        {frame.indicators ? <IndicatorStrip view={frame.indicators} faceSize={size} /> : null}
      </View>
      {caption ? (
        <View style={styles.caption}>
          <Text style={styles.captionText} numberOfLines={1} testID="face-caption">
            {frame.caption}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { backgroundColor: hexBg },
  mark: {
    position: 'absolute',
    top: 8,
    left: 8,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.10)',
  },
  markText: { fontSize: 12, color: CAPTION_COLOUR },
  caption: { height: CAPTION_H, alignItems: 'center', justifyContent: 'center' },
  captionText: { fontSize: 18, color: CAPTION_COLOUR },
});
