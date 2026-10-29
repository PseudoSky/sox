/** A kind / relation swatch: colour slot AND shape (never colour alone). Decorative; the text beside it names the kind. */
import type { ReactElement } from 'react';
import { normaliseSlot, type NodeShape } from './style-book';

export interface ShapeIconProps {
  colorSlot: number;
  shape: NodeShape;
  /** CSS pixel size of the square box. */
  size?: number;
}

export function ShapeIcon(props: ShapeIconProps): ReactElement {
  const { colorSlot, shape, size = 12 } = props;
  const fill = `var(--gx-slot-${normaliseSlot(colorSlot)})`;
  return (
    <svg className="gx-shape" width={size} height={size} viewBox="0 0 12 12" aria-hidden="true" focusable="false" data-shape={shape} data-slot={normaliseSlot(colorSlot)}>
      {shape === 'circle' ? <circle cx="6" cy="6" r="5" fill={fill} /> : null}
      {shape === 'square' ? <rect x="1" y="1" width="10" height="10" fill={fill} /> : null}
      {shape === 'diamond' ? <polygon points="6,0.5 11.5,6 6,11.5 0.5,6" fill={fill} /> : null}
      {shape === 'triangle' ? <polygon points="6,0.8 11.5,11 0.5,11" fill={fill} /> : null}
    </svg>
  );
}
