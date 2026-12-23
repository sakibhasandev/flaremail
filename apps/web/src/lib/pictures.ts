// Mailboxes' pictures: where they are, and making one from an image someone chose.

import type { Id } from "@flaremail/api";

/** Pictures are saved as squares of this many pixels a side, enough for the largest place one shows on a sharp screen. */
const SIDE = 256;

export const pictureUrl = (picture: Id) => `/v1/pictures/${encodeURIComponent(picture)}`;

/** The largest square in the middle of an image, which is what a round picture shows of it. */
export function middleSquare(width: number, height: number): { x: number; y: number; side: number } {
  const side = Math.min(width, height);
  return { x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), side };
}

/**
 * The picture to upload for an image file: its middle, scaled down. It is drawn anew, so nothing
 * else in the file goes along, such as where a photo was taken.
 */
export async function makePicture(file: Blob): Promise<Blob> {
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("This file could not be read as an image. Try a PNG or JPEG.");
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIDE;
    const ctx = canvas.getContext("2d")!;
    // JPEG has no transparency: a logo without a background gets a white one, in both themes.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, SIDE, SIDE);
    ctx.imageSmoothingQuality = "high";
    const { x, y, side } = middleSquare(image.width, image.height);
    ctx.drawImage(image, x, y, side, side, 0, 0, SIDE, SIDE);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    if (!blob) throw new Error("This browser could not make a picture from the file.");
    return blob;
  } finally {
    image.close();
  }
}
