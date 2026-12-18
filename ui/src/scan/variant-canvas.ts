import {Variant} from '../pose/geometry';

/**
 * Sets up a 2D context so that drawImage(crop, 0, 0) renders the crop as seen through `variant`.
 * Must match forwardVariantPoint() in pose/geometry.ts (checked in a browser by test/browser/).
 */
export function applyVariantTransform(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
                                      variant: Variant, cw: number, ch: number) {
    switch (variant) {
        case 'base':
            break;
        case 'flip':
            ctx.translate(cw, 0);
            ctx.scale(-1, 1);
            break;
        case 'rot90':
            ctx.translate(ch, 0);
            ctx.rotate(Math.PI / 2);
            break;
        case 'rot180':
            ctx.translate(cw, ch);
            ctx.rotate(Math.PI);
            break;
        case 'rot270':
            ctx.translate(0, cw);
            ctx.rotate(-Math.PI / 2);
            break;
    }
}
