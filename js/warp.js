/* Standby AV: corner-pin maths, shared by the main page and the projector windows.
   A surface's four corners (TL, TR, BR, BL, as fractions of the output) define a
   perspective transform of the whole picture, given to CSS as matrix3d. */
'use strict';

const Warp = {
  /** Homography taking the rectangle (0,0)-(w,h) to the quad q = [[x,y] TL, TR, BR, BL] (Heckbert). */
  rectToQuad(w, h, q) {
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
    const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
    const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
    let a, b, c, d, e, f, g, i;
    if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
      a = x1 - x0; b = x3 - x0; c = x0; d = y1 - y0; e = y3 - y0; f = y0; g = 0; i = 0;
    } else {
      const den = dx1 * dy2 - dx2 * dy1;
      if (Math.abs(den) < 1e-12) return null;
      g = (dx3 * dy2 - dx2 * dy3) / den;
      i = (dx1 * dy3 - dx3 * dy1) / den;
      a = x1 - x0 + g * x1; b = x3 - x0 + i * x3; c = x0;
      d = y1 - y0 + g * y1; e = y3 - y0 + i * y3; f = y0;
    }
    // From unit square to pixels: divide the u and v columns by w and h.
    return [a / w, b / h, c, d / w, e / h, f, g / w, i / h, 1];
  },
  /** CSS transform for an element of size w x h (transform-origin 0 0). */
  css(w, h, q) {
    const H = Warp.rectToQuad(w, h, q);
    if (!H) return 'none';
    const [h0, h1, h2, h3, h4, h5, h6, h7, h8] = H;
    return `matrix3d(${h0},${h3},0,${h6},${h1},${h4},0,${h7},0,0,1,0,${h2},${h5},0,${h8})`;
  },
  apply(H, x, y) { const w = H[6] * x + H[7] * y + H[8]; return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w]; },
  /** False if the corners are crossed or folded (the picture would turn inside out). */
  usable(q) {
    let sign = 0;
    for (let k = 0; k < 4; k++) {
      const [ax, ay] = q[k], [bx, by] = q[(k + 1) % 4], [cx, cy] = q[(k + 2) % 4];
      const z = (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
      if (Math.abs(z) < 1e-12) return false;
      const s = Math.sign(z);
      if (sign && s !== sign) return false;
      sign = s;
    }
    return true;
  }
};
