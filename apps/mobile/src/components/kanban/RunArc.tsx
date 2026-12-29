/**
 * The running card's travelling highlight (desktop `.kanban-arc`): a comet that laps the card's
 * border while an agent is actually working it — brisk and in the column's tone when running, a slow
 * amber crawl when the worker's heartbeat is gone.
 *
 * react-native-svg strokes the rounded border with three dashes that share one moving head
 * (`arcLayers`); `strokeDashoffset` is the only animated value, driven from JS because SVG props
 * cannot use the native driver. Only running cards mount this, so the cost is a handful of rings.
 * With the system's «reduce motion» on, the comet stands still instead of lapping.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, StyleSheet } from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { ARC_PERIOD_MS, ARC_STALE_PERIOD_MS, STALE_TONE, arcLayers, ringPerimeter } from '../../kanban/arc';

const AnimatedRect = Animated.createAnimatedComponent(Rect);

const STROKE = 1.5;

function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => alive && setReduce(v))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return reduce;
}

interface Props {
  width: number;
  height: number;
  radius: number;
  tone: string;
  stale: boolean;
}

export function RunArc({ width, height, radius, tone, stale }: Props) {
  const reduce = useReduceMotion();
  const w = Math.max(0, width - STROKE);
  const h = Math.max(0, height - STROKE);
  const r = Math.max(0, radius - STROKE / 2);
  const perimeter = useMemo(() => ringPerimeter(w, h, r), [w, h, r]);
  const layers = useMemo(() => arcLayers(perimeter), [perimeter]);
  const head = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    head.setValue(0);
    if (reduce || perimeter <= 1) {
      head.setValue(perimeter * 0.25);
      return undefined;
    }
    const loop = Animated.loop(
      Animated.timing(head, {
        toValue: perimeter,
        duration: stale ? ARC_STALE_PERIOD_MS : ARC_PERIOD_MS,
        easing: Easing.linear,
        useNativeDriver: false,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [head, perimeter, stale, reduce]);

  if (width <= 0 || height <= 0) return null;
  const color = stale ? STALE_TONE : tone;

  return (
    <Svg width={width} height={height} style={styles.ring} pointerEvents="none" testID="kanban-arc">
      {layers.map((layer, i) => (
        <AnimatedRect
          key={i}
          x={STROKE / 2}
          y={STROKE / 2}
          width={w}
          height={h}
          rx={r}
          ry={r}
          fill="none"
          stroke={color}
          strokeWidth={STROKE}
          strokeLinecap="round"
          strokeDasharray={layer.dash}
          strokeDashoffset={head.interpolate({
            inputRange: [0, perimeter],
            outputRange: [layer.behind, layer.behind - perimeter],
          })}
          opacity={layer.opacity}
        />
      ))}
    </Svg>
  );
}

const styles = StyleSheet.create({
  // Sits on the card's own border line: RN absolute children start inside the border box, and the
  // card's left border is 2 px (the tone rule), the others 1 px.
  ring: { position: 'absolute', top: -1, left: -2 },
});
