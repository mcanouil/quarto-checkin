import type { Locator } from "@playwright/test";

export interface Contrast {
  /** Contrast of the text with the background of the element. */
  text: number;
  /** Contrast of the border with the background around the element. 1 without a border. */
  border: number;
  /** Contrast of the outline with the background around the element. 1 without an outline. */
  outline: number;
}

/** Measures one element as it looks now. A background image is not measured. */
export const contrastOf = (target: Locator): Promise<Contrast> =>
  target.evaluate((element) => {
    type Colour = [number, number, number, number];
    const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
    const context = canvas.getContext("2d", { willReadFrequently: true })!;

    /** The canvas reads each syntax of a colour, such as the result of `color-mix()`. */
    function parse(colour: string): Colour {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
      return [red!, green!, blue!, alpha! / 255];
    }

    function over([red, green, blue, alpha]: Colour, below: Colour): Colour {
      const mix = (top: number, bottom: number) => top * alpha + bottom * (1 - alpha);
      return [mix(red, below[0]), mix(green, below[1]), mix(blue, below[2]), 1];
    }

    function background(of: Element | null): Colour {
      if (of === null) return parse("Canvas");
      const own = parse(getComputedStyle(of).backgroundColor);
      return own[3] === 1 ? own : over(own, background(of.parentElement));
    }

    function luminance([red, green, blue]: Colour): number {
      const linear = (value: number) => {
        const part = value / 255;
        return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    }

    function contrast(top: Colour, below: Colour): number {
      const [light, dark] = [luminance(over(top, below)), luminance(below)].sort((a, b) => b - a);
      return (light! + 0.05) / (dark! + 0.05);
    }

    const style = getComputedStyle(element);
    const own = background(element);
    const hasBorder = style.borderTopStyle !== "none" && parseFloat(style.borderTopWidth) > 0;
    const hasOutline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
    return {
      text: contrast(parse(style.color), own),
      border: hasBorder ? contrast(parse(style.borderTopColor), background(element.parentElement)) : 1,
      outline: hasOutline ? contrast(parse(style.outlineColor), background(element.parentElement)) : 1,
    };
  });

/**
 * Measures a check box from its pixels, because the browser can draw it, and its style then does not tell the colours.
 * `edge` is the weakest side against the page, and `mark` is the strongest contrast inside the box, which is 1 without a tick.
 */
export async function contrastOfBox(box: Locator): Promise<{ edge: number; mark: number }> {
  const margin = 3;
  const { x, y, width, height } = (await box.boundingBox())!;
  const clip = { x: x - margin, y: y - margin, width: width + 2 * margin, height: height + 2 * margin };
  const picture = (await box.page().screenshot({ clip })).toString("base64");
  return box.evaluate(
    async (_, { picture, wide }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${picture}`;
      await image.decode();
      const { width, height } = image;
      // A screen can have several pixels for each one of the page.
      const margin = Math.round((3 * width) / wide);
      const inner = 2 * margin;
      const context = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
      context.drawImage(image, 0, 0);
      const luminance = (x: number, y: number) => {
        const [red, green, blue] = [...context.getImageData(x, y, 1, 1).data].map((value) => {
          const part = value / 255;
          return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
      };
      const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const page = luminance(0, 0);
      const [middleX, middleY] = [Math.floor(width / 2), Math.floor(height / 2)];
      // From the page to a little inside the box, on each side.
      const depths = Array.from({ length: inner + 1 }, (_, depth) => depth);
      const side = (at: (depth: number) => [number, number]) =>
        Math.max(...depths.map((depth) => contrast(luminance(...at(depth)), page)));
      const inside: number[] = [];
      for (let x = inner; x < width - inner; x++) {
        for (let y = inner; y < height - inner; y++) inside.push(luminance(x, y));
      }
      return {
        edge: Math.min(
          side((depth) => [depth, middleY]),
          side((depth) => [width - 1 - depth, middleY]),
          side((depth) => [middleX, depth]),
          side((depth) => [middleX, height - 1 - depth]),
        ),
        mark: contrast(Math.max(...inside), Math.min(...inside)),
      };
    },
    { picture, wide: clip.width },
  );
}
